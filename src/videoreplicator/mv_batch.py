"""Persistent MV sequence planner. The service's video lane holds video-worker.lock while advancing it."""
import json
import sqlite3

from typing import Literal

from pydantic import BaseModel, Field

from . import media
from .config import current as current_config
from .mv_clip import MVOutputOptions, validate_ending
from .mv_records import extract_frame, read_board
from .storage import decode_job, identifier


class ShotChoice(BaseModel):
    ending_seconds: float = Field(default=0, ge=0, le=30, allow_inf_nan=False)
    generate: bool
    tail: bool = False
    motion: bool = False
    next_opening: bool = False
    source_job: str | None = Field(default=None, max_length=100)


class BatchPlan(MVOutputOptions):
    shots: list[ShotChoice]
    previous: str = ""
    seed_mode: Literal["random", "reuse"] = "random"


def setup(con, owner, version):
    board = read_board(con, owner, version)
    takes, active, take_seeds = {}, {}, {}
    for row in con.execute("""SELECT id,status,json_extract(request,'$.clip_index') AS idx,
            COALESCE(NULLIF(json_extract(request,'$.seed'),''), NULLIF(json_extract(request,'$.result_seed'),'')) AS seed
            FROM jobs
            WHERE status IN ('succeeded','queued','running') AND kind='video_generation' AND json_extract(request,'$.mv_record_id')=?
            AND json_extract(request,'$.version')=? AND json_extract(request,'$.upscale_of') IS NULL
            ORDER BY created_at DESC,rowid DESC""", (owner, version)):
        if row["status"] == "succeeded":
            takes.setdefault(row["idx"], []).append(row["id"])
            if row["seed"] is not None:
                take_seeds[row["id"]] = str(row["seed"]).strip() or None
        else:
            active.setdefault(row["idx"], row["id"])
    default_seed = str(board.get("seed") or "").strip() or None
    shots = []
    for i, clip in enumerate(board["clips"]):
        history = takes.get(i, [])
        take = clip.get("selected_video")
        if take not in history:
            take = history[0] if history else None
        first_frame = clip.get("first_frame")
        opening_frame = first_frame["url"] if isinstance(first_frame, dict) and first_frame.get("planned") and first_frame.get("url") else None
        shots.append({"start": clip["start"], "end": clip["end"], "existing": take, "active": active.get(i),
                      "seed_source": "take" if take_seeds.get(take) else "board" if default_seed else "random",
                      "seed": (take_seeds.get(take) if take else None) or default_seed,
                      "opening_frame": opening_frame,
                      "image": (clip.get("image_overrides", {}).get(str(clip["picture"])) or
                                board["images"][clip["picture"]-1])["url"]})
    return shots


def view(store, owner, version):
    with store.connect() as con:
        con.execute("BEGIN")
        shots = setup(con, owner, version)
        row = con.execute("SELECT state,plan FROM mv_batches WHERE owner=? AND version=?", (owner, version)).fetchone()
        name = con.execute("SELECT name FROM mv_records WHERE id=?", (owner,)).fetchone()[0]
        return {"name": name, "shots": shots, "state": row[0] if row else "draft",
                "run": json.loads(row[1]) if row else None}


def start(store, owner, version, body):
    with store.connect() as con:
        con.execute("BEGIN IMMEDIATE")
        shots = setup(con, owner, version)
        row = con.execute("SELECT state,plan FROM mv_batches WHERE owner=? AND version=?", (owner, version)).fetchone()
        if row and (row[0] == "running" or json.loads(row[1])["id"] != body.previous):
            raise ValueError("队列已更新，请刷新页面")
        if len(shots) != len(body.shots) or not any(s.generate for s in body.shots):
            raise ValueError("请选择需要生成的分镜")
        items = []
        for i, (shot, choice) in enumerate(zip(shots, body.shots)):
            validate_ending({"clips": shots}, i, choice.ending_seconds)
            if (choice.tail and (not i or not choice.generate)) or (choice.motion and not choice.tail):
                raise ValueError("衔接设置无效")
            if choice.next_opening and (not choice.generate or i + 1 >= len(shots) or not shots[i + 1].get("opening_frame")):
                raise ValueError(f"分镜 {i + 1} 无法衔接下一镜分镜首帧")
            if choice.tail and not body.shots[i-1].generate:
                source = choice.source_job or shots[i-1]["active"]
                if choice.source_job and not con.execute("""SELECT 1 FROM jobs WHERE id=? AND kind='video_generation'
                    AND status IN ('queued','running','succeeded') AND json_extract(request,'$.mv_record_id')=?
                    AND json_extract(request,'$.version')=? AND json_extract(request,'$.clip_index')=?
                    AND json_extract(request,'$.upscale_of') IS NULL""", (source, owner, version, i-1)).fetchone():
                    raise ValueError(f"分镜 {i} 的来源任务已失效，请重新打开批量生成并配置衔接。")
                if source:
                    items[-1].update(job=source, external=True)
                elif not items[-1]["job"]:
                    raise ValueError(f"分镜 {i} 没有成片或进行中的任务，请取消分镜 {i+1} 的尾帧衔接或勾选生成分镜 {i}")
            item = {**choice.model_dump(exclude={"source_job"}), "state": "waiting" if choice.generate else "skipped",
                    "job": None if choice.generate else shot["existing"], "attempt": 1}
            if choice.generate and body.seed_mode == "reuse" and shot.get("seed"):
                item["seed"] = shot["seed"]
            items.append(item)
        plan = {"id": identifier("batch"), "items": items, "error": "",
                "model": body.model, "resolution": body.resolution, "ratio": body.ratio,
                "seed_mode": body.seed_mode}
        con.execute("INSERT OR REPLACE INTO mv_batches VALUES (?,?,?,?)",
                    (owner, version, "running", json.dumps(plan)))


def _paused(con, owner, version, run_id, state="failed"):
    row = con.execute("SELECT plan FROM mv_batches WHERE owner=? AND version=? AND state=?",
                      (owner, version, state)).fetchone()
    if not row or (plan := json.loads(row[0]))["id"] != run_id:
        raise ValueError("队列状态已更新，请刷新")
    return plan


def _save(con, owner, version, state, plan):
    con.execute("UPDATE mv_batches SET state=?, plan=? WHERE owner=? AND version=?",
                (state, json.dumps(plan), owner, version))


def resume(store, owner, version, run_id):
    with store.connect() as con:
        con.execute("BEGIN IMMEDIATE")
        plan = _paused(con, owner, version, run_id)
        # A queue paused by hand has no failed shot: it picks up where it stopped.
        if not plan.pop("stopped", False):
            item = next(i for i in plan["items"] if i["state"] in ("failed", "source_failed"))
            old = con.execute("SELECT * FROM jobs WHERE id=?", (item["job"],)).fetchone()
            if old and (decode_job(old).get("can_resume_query") or old["status"] in ("queued","running","succeeded")):
                item["state"] = "resume"
            else:
                item.update(state="waiting", job=None, attempt=item["attempt"]+1)
        plan["error"] = ""
        _save(con, owner, version, "running", plan)


def stop(store, owner, version, run_id):
    """Pause a running queue: no further shots are submitted. A shot already submitted keeps generating."""
    with store.connect() as con:
        con.execute("BEGIN IMMEDIATE")
        plan = _paused(con, owner, version, run_id, "running")
        plan.update(stopped=True, error="")
        _save(con, owner, version, "failed", plan)


def skip(store, owner, version, run_id):
    """Leave the failed shot without footage and go on with the next one."""
    with store.connect() as con:
        con.execute("BEGIN IMMEDIATE")
        plan = _paused(con, owner, version, run_id)
        if plan.get("stopped"):
            raise ValueError("队列是手动暂停的，没有失败的分镜可跳过")
        index = next(i for i, item in enumerate(plan["items"]) if item["state"] in ("failed", "source_failed"))
        plan["items"][index].update(state="skipped", job=None)
        following = plan["items"][index + 1] if index + 1 < len(plan["items"]) else None
        # The next shot can no longer start from this shot's last frame.
        if following and following.get("tail"):
            following.update(tail=False, motion=False)
        plan["error"] = ""
        _save(con, owner, version, "running", plan)


def _advance_item(store, config, row, plan, index, output, token):
    item = plan["items"][index]
    with store.connect() as con:
        if item["job"]:
            job = con.execute("SELECT id,status,error FROM jobs WHERE id=?", (item["job"],)).fetchone()
        else:
            # Recover a submission committed just before a service interruption.
            job = con.execute("SELECT id,status,error FROM jobs WHERE json_extract(request,'$.batch_token')=?",
                              (token,)).fetchone()
    if job:
        if item["state"] == "resume" and store.job(job["id"]).get("can_resume_query"):
            job = store.resume_video_query(job["id"])
        if job["status"] in ("queued", "running") and item["state"] == "running":
            return "running"
        item["job"] = job["id"]
        if job["status"] not in ("queued", "running", "succeeded"):
            raise ValueError(job["error"] or "生成中断")
        item["state"] = "done" if job["status"] == "succeeded" else "running"
        return "running"
    if item["job"]:
        raise ValueError("任务已删除")

    owner, version = row["owner"], row["version"]
    current = current_config(config.path)
    frames = []
    if item["tail"]:
        previous = plan["items"][index - 1]
        source = previous["job"]
        if previous.get("external"):
            with store.connect() as con:
                source_job = con.execute("SELECT status FROM jobs WHERE id=?", (source,)).fetchone()
            if source_job and source_job["status"] in ("queued", "running"):
                item["state"] = "waiting_source"
                return "running"
            if not source_job or source_job["status"] != "succeeded":
                item["state"] = "source_failed"
                plan["error"] = f"分镜 {index} 的单镜任务未生成成片。请先在单镜恢复该任务，或重新配置队列。"
                return "failed"
        _, png = extract_frame(store, current.app, owner, source, "last_frame")
        frames.append(("first_frame", f"镜 {index:02d} · 尾帧", "image/png", png,
                       {"job_id": source, "edge": "last_frame"}))
        if item["motion"]:
            motion = media.motion_tail(store.resolve(f"jobs/{source}/result.mp4"), current.app)
            frames.append(("video_url", "上一镜运镜", "video/mp4", motion, {"job_id": source}))
    request = {"mv_record_id": owner, "version": version, "clip_index": index, "batch_token": token,
               "ending_seconds": item.get("ending_seconds", 0),
               **output, "base_url": current.model("video")["base_url"].rstrip("/")}
    if item.get("next_opening"):
        with store.connect() as con:
            next_planned = store._planned_first_frame(con, {"mv_record_id": owner, "version": version, "clip_index": index + 1})
        if not next_planned:
            raise ValueError(f"分镜 {index + 2} 的分镜首帧已不存在，请重新配置队列")
        request["last_frame"] = {**next_planned, "name": f"镜 {index + 2:02d} · 分镜首帧"}
    if plan.get("seed_mode") == "reuse":
        request["seed"] = item.get("seed")
    elif "seed_mode" in plan:
        request["seed"] = None
    item.update(job=store.enqueue("video_generation", request, frame_images=frames)["id"], state="running")
    return "running"


def advance_batches(store, config):
    with store.connect() as con:
        rows = con.execute("SELECT * FROM mv_batches WHERE state='running'").fetchall()
    for row in rows:
        owner, version = row["owner"], row["version"]
        plan = json.loads(row["plan"])
        output = MVOutputOptions.model_validate({"model": "h3", **plan}).model_dump()
        state = "done"
        for index, item in enumerate(plan["items"]):
            if item["state"] in ("done", "skipped"):
                continue
            token = f"{plan['id']}/{index}/{item['attempt']}"
            try:
                state = _advance_item(store, config, row, plan, index, output, token)
            except sqlite3.Error:
                raise
            except Exception as exc:
                state = item["state"] = "failed"
                plan["error"] = config.redact(str(exc))[:2500]
            break
        data = json.dumps(plan)
        if state != row["state"] or data != row["plan"]:
            with store.connect() as con:
                con.execute("UPDATE mv_batches SET state=?,plan=? WHERE owner=? AND version=? AND plan=?",
                            (state, data, owner, version, row["plan"]))
