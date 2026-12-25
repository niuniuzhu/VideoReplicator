from contextlib import contextmanager
from datetime import datetime, timedelta, timezone
from itertools import chain
import json
import os
from pathlib import Path
import hashlib
import sqlite3
import time
import uuid

from .call_index import CallIndex, CallSummary
from .mv_clip import clip_inputs, get_clip, reference_count, validate_prompt, validate_ending, validate_excluded_images


def identifier(prefix):
    return f"{prefix}_{uuid.uuid4().hex}"


def image_key(index, view=0):
    return f"{index}:{view}" if view else str(index)


def now():
    return datetime.now(timezone.utc).isoformat()


def decode_job(row):
    """Convert a database row to the job shape shared by all callers."""
    job = {**dict(row), "request": json.loads(row["request"])}
    request = job["request"]
    if job["kind"] == "video_generation" and request.get("mv_record_id"):
        if (job["status"] == "failed" and not request.get("remote_id")
                and job["error"] == "Server disconnected without sending a response."):
            job["error"] = "提交时连接中断，未收到远端任务编号。请先在视频服务端核对任务，确认未接单后再重新生成。"
        job["can_resume_query"] = bool(job["status"] in ("failed", "interrupted")
                                       and request.get("remote_id") and not request.get("remote_failed"))
        if job["can_resume_query"]:
            job.update(status="interrupted", progress="状态查询中断")
    return job


def merge_mv_metadata(request, payload):
    if "mv_record_id" not in request or not isinstance(payload, dict):
        return
    if payload.get("seed") is not None:
        request["result_seed"] = str(payload["seed"])
    fields = ("workflow", "effective_params", "submitted_at", "completed_at", "total_seconds",
              "queue_seconds", "generation_seconds", "usage", "video", "error_code", "expires_at")
    metadata = dict(request.get("remote_metadata", {}))
    progress_fields = ("stage", "queue_ahead", "current_step", "total_steps", "progress_percent",
                       "processed_blocks", "total_blocks",
                       "current_node", "nodes_completed", "nodes_total", "elapsed_seconds")
    if payload.get("status") in ("queued", "running"):
        metadata["remote_status"] = payload["status"]
        for key in progress_fields:
            metadata[key] = payload.get(key)
    elif payload.get("status") in ("failed", "succeeded"):
        for key in ("remote_status", *progress_fields):
            metadata.pop(key, None)
    metadata.pop("error_code", None)
    for field in fields:
        value = payload.get(field)
        if isinstance(value, dict):
            value = {**(metadata.get(field) or {}), **{k: v for k, v in value.items() if v is not None}}
        if value is not None:
            metadata[field] = value
    if metadata:
        request["remote_metadata"] = metadata
    else:
        request.pop("remote_metadata", None)


def read_json(path):
    return json.loads(path.read_text(encoding="utf-8"))


def call_summaries(owner):
    """Scan each sibling directory once. The full log determines row membership."""
    summary_dir = owner / "call-summaries"
    try:
        with os.scandir(summary_dir) as files:
            summaries = {os.path.normcase(f.name): f for f in files}
    except (FileNotFoundError, NotADirectoryError):
        summaries = {}
    except PermissionError:
        summaries = None  # A directory can allow lookup by name but disallow listing.
    try:
        files = os.scandir(owner / "calls")
    except (FileNotFoundError, NotADirectoryError, PermissionError):
        return
    with files:
        for full in files:
            name = os.path.normcase(full.name)
            if not name.endswith(".json"):
                continue
            try:
                summary = summary_dir / full.name if summaries is None else summaries.get(name)
                if summary and summary.is_file() and summary.stat().st_mtime_ns >= full.stat().st_mtime_ns:
                    yield read_json(Path(summary))
                else:
                    yield {k: v for k, v in read_json(Path(full.path)).items() if k not in ("request", "response")}
            except FileNotFoundError:
                continue  # The writer or a concurrent delete removed the file.


def write_json(path, value):
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_suffix(path.suffix + ".tmp")
    with temporary.open("w", encoding="utf-8") as handle:
        handle.write(json.dumps(value, ensure_ascii=False, indent=2))
        handle.flush()
        os.fsync(handle.fileno())  # A crash right after the rename must not leave an empty file.
    # On Windows a reader that has the file open makes the rename fail for a moment; it is local, so try again.
    for attempt in range(5):
        try:
            temporary.replace(path)
            return
        except PermissionError:
            if os.name != "nt" or attempt == 4:
                raise
            time.sleep(0.05 * (attempt + 1))


MEDIA_SUFFIXES = {"audio/mpeg": ".mp3", "audio/flac": ".flac", "audio/wav": ".wav", "audio/x-wav": ".wav",
                  "audio/mp4": ".m4a", "audio/aac": ".aac", "audio/ogg": ".ogg"}


@contextmanager
def process_lock(path):
    """One cross-process worker for this data directory, on Windows and POSIX."""
    with Path(path).open("a+b") as handle:
        if handle.tell() == 0:
            handle.write(b"0")
            handle.flush()
        handle.seek(0)
        acquired = False
        try:
            if os.name == "nt":
                import msvcrt
                msvcrt.locking(handle.fileno(), msvcrt.LK_NBLCK, 1)
            else:
                import fcntl
                fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
            acquired = True
        except (BlockingIOError, OSError):
            pass
        try:
            yield acquired
        finally:
            if acquired:
                handle.seek(0)
                if os.name == "nt":
                    msvcrt.locking(handle.fileno(), msvcrt.LK_UNLCK, 1)
                else:
                    fcntl.flock(handle, fcntl.LOCK_UN)


class Store:
    def __init__(self, root):
        self._call_index = CallIndex()
        self.root = Path(root)
        self.root.mkdir(parents=True, exist_ok=True)
        self.db = self.root / "library.sqlite3"
        with self.connect() as con:
            con.execute("PRAGMA journal_mode=WAL")
            con.executescript("""
                CREATE TABLE IF NOT EXISTS records (
                    id TEXT PRIMARY KEY, kind TEXT NOT NULL,
                    parent_id TEXT REFERENCES records(id),
                    created_at TEXT NOT NULL, payload TEXT NOT NULL
                );
                CREATE INDEX IF NOT EXISTS records_kind ON records(kind, created_at);
                CREATE INDEX IF NOT EXISTS records_parent ON records(parent_id);
                CREATE TABLE IF NOT EXISTS mv_records (
                    id TEXT PRIMARY KEY, name TEXT NOT NULL, created_at TEXT NOT NULL
                );
                CREATE TABLE IF NOT EXISTS mv_operations (
                    record_id TEXT NOT NULL REFERENCES mv_records(id) ON DELETE CASCADE,
                    scope TEXT NOT NULL, trace TEXT NOT NULL, status TEXT NOT NULL,
                    result TEXT, error TEXT, PRIMARY KEY(record_id, scope)
                );
                CREATE TABLE IF NOT EXISTS mv_versions (
                    record_id TEXT NOT NULL REFERENCES mv_records(id) ON DELETE CASCADE,
                    number INTEGER NOT NULL, created_at TEXT NOT NULL, snapshot TEXT NOT NULL,
                    PRIMARY KEY(record_id, number)
                );
                CREATE TABLE IF NOT EXISTS mv_batches (
                    owner TEXT NOT NULL, version INTEGER NOT NULL, state TEXT NOT NULL, plan TEXT NOT NULL,
                    PRIMARY KEY(owner,version), FOREIGN KEY(owner,version) REFERENCES mv_versions(record_id,number) ON DELETE CASCADE
                );
                CREATE TABLE IF NOT EXISTS mv_media (
                    record_id TEXT NOT NULL REFERENCES mv_records(id) ON DELETE CASCADE,
                    digest TEXT NOT NULL, mime TEXT NOT NULL, content BLOB NOT NULL,
                    PRIMARY KEY(record_id, digest)
                );
                -- Songs live in content-named files under media/ (served with Range); their mv_media row
                -- keeps an empty content. A separate table, so code that inserts mv_media rows by
                -- position keeps working on a database this version has opened.
                CREATE TABLE IF NOT EXISTS mv_media_files (
                    record_id TEXT NOT NULL, digest TEXT NOT NULL, path TEXT NOT NULL,
                    PRIMARY KEY(record_id, digest),
                    FOREIGN KEY(record_id, digest) REFERENCES mv_media(record_id, digest) ON DELETE CASCADE
                );
                CREATE TABLE IF NOT EXISTS jobs (
                    id TEXT PRIMARY KEY, kind TEXT NOT NULL, status TEXT NOT NULL,
                    created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
                    progress TEXT NOT NULL, request TEXT NOT NULL,
                    result_id TEXT, error TEXT, retry_of TEXT
                );
            """)

            con.execute("BEGIN IMMEDIATE")
            # Existing workspaces never rerun CREATE TABLE: every schema change needs a migration below,
            # and tests/fixtures/api-contract.json must be regenerated (scripts/update_fixtures.py).
            if "cancel_state" not in {row["name"] for row in con.execute("PRAGMA table_info(jobs)")}:
                con.execute("ALTER TABLE jobs ADD COLUMN cancel_state TEXT")
            if con.execute("PRAGMA user_version").fetchone()[0] < 3:
                # Earlier story-linked boards were indexed under their analysis.
                con.execute("""UPDATE records SET parent_id=json_extract(payload,'$.story_id'),
                    payload=json_remove(json_set(payload,'$.parent_id',json_extract(payload,'$.story_id')),
                                        '$.story_id','$.instruction')
                    WHERE kind='storyboard' AND json_extract(payload,'$.story_id') IN
                        (SELECT id FROM records WHERE kind='story')""")
            if con.execute("PRAGMA user_version").fetchone()[0] == 0:
                self._migrate_scene_groups(con)
                con.execute("PRAGMA user_version=1")
            if con.execute("PRAGMA user_version").fetchone()[0] == 1:
                self._migrate_mv_metadata(con)
                con.execute("PRAGMA user_version=2")
            if con.execute("PRAGMA user_version").fetchone()[0] == 2:
                # The worker, task strips and shot workspaces poll jobs by state and by MV board.
                con.execute("CREATE INDEX IF NOT EXISTS jobs_state ON jobs(status, kind)")
                con.execute("""CREATE INDEX IF NOT EXISTS jobs_mv_board ON jobs(
                    json_extract(request,'$.mv_record_id'), json_extract(request,'$.version'))""")
                con.execute("PRAGMA user_version=3")
            if "last_version" not in {row["name"] for row in con.execute("PRAGMA table_info(mv_records)")}:
                con.execute("ALTER TABLE mv_records ADD COLUMN last_version INTEGER NOT NULL DEFAULT 0")
                con.execute("""UPDATE mv_records SET last_version=(SELECT COALESCE(MAX(number),0)
                    FROM mv_versions WHERE record_id=mv_records.id)""")

    def _migrate_mv_metadata(self, con):
        rows = con.execute("""SELECT id, request FROM jobs WHERE kind='video_generation'
            AND json_extract(request,'$.mv_record_id') IS NOT NULL
            AND json_extract(request,'$.remote_metadata') IS NULL""")
        for row in rows:
            request = json.loads(row["request"])
            responses = []
            for path in (self.root / "jobs" / row["id"] / "calls").glob("*.json"):
                try:
                    call = read_json(path)
                except (OSError, ValueError):
                    continue
                if call.get("tag") in ("submit", "poll") or (call.get("http_status") or 0) >= 400:
                    responses.append((call["started_at"], call.get("response")))
            for _, response in sorted(responses, key=lambda item: item[0]):
                merge_mv_metadata(request, response)
            if request.get("remote_metadata"):
                con.execute("UPDATE jobs SET request=? WHERE id=?", (json.dumps(request), row["id"]))

    @staticmethod
    def _new_scene_group(con, story, index, images, count, stamp):
        group = {"id": identifier("group"), "kind": "scene_group", "parent_id": story,
                 "asset_index": index, "images": images, "view_count": count, "created_at": stamp}
        con.execute("INSERT INTO records VALUES (?, 'scene_group', ?, ?, ?)",
                    (group["id"], story, stamp, json.dumps(group)))
        return group["id"]

    def _migrate_scene_groups(self, con):
        for row in con.execute("SELECT payload FROM records WHERE kind='story'").fetchall():
            story = json.loads(row[0])
            indices = {i for i, a in enumerate(story.get("result", {}).get("assets", [])) if a["kind"] == "scene"}
            if not indices:
                continue
            members = self._migrate_scene_jobs(con, story, indices)
            # Translate complete old selections to group IDs. Board snapshots keep their original image IDs.
            selected = story.get("selected_images", {})
            selected_groups = {}
            for index in indices:
                keys = [k for k in selected if k.split(":")[0] == str(index)]
                count = len(story.get("scene_views", {}).get(str(index), [])) or 1
                for gid, (i, imgs) in members.items():
                    if i == index and len(keys) == len(imgs) == count and all(
                            im and selected.get(image_key(i,v)) == im for v, im in enumerate(imgs)):
                        selected_groups[str(index)] = gid
                        break
                for key in keys:
                    del selected[key]
            con.execute("""UPDATE records SET payload=json_set(payload,'$.selected_images',json(?),
                           '$.selected_scene_groups',json(?)) WHERE id=?""",
                        (json.dumps(selected), json.dumps(selected_groups), story["id"]))

    def _migrate_scene_jobs(self, con, story, scene_indices):
        """Reconstruct groups from the per-view jobs in their original execution order."""
        jobs = con.execute("""SELECT * FROM jobs WHERE kind='asset' AND json_extract(request,'$.story_id')=?
                              ORDER BY created_at, rowid""", (story["id"],)).fetchall()
        available = {r[0] for r in con.execute("SELECT id FROM records WHERE kind='asset' AND parent_id=?", (story["id"],))}
        group_by_job, group_by_image, members = {}, {}, {}
        for row in jobs:
            job = decode_job(row)
            request = job["request"]
            index, view = request["asset_index"], request.get("view_index", 0)
            if index not in scene_indices:
                continue
            prefix = [request.get("selected_images", {}).get(image_key(index, v)) for v in range(view)]
            group_id = group_by_job.get(job["retry_of"])
            if not group_id and request.get("generate_set") and prefix:
                group_id = group_by_image.get(prefix[-1])
            prefix = [im if im in available else None for im in prefix]
            if not group_id:
                count = len(story.get("scene_views", {}).get(str(index), [])) or 1
                group_id = self._new_scene_group(con, story["id"], index, prefix, count, job["created_at"])
            group_by_job[job["id"]] = group_id
            con.execute("UPDATE jobs SET request=json_set(request,'$.group_id',?) WHERE id=?", (group_id, job["id"]))
            if job["result_id"] in available:
                group_by_image[job["result_id"]] = group_id
                images = prefix + [job["result_id"]]
                members[group_id] = (index, images)
                con.execute("UPDATE records SET payload=json_set(payload,'$.images',json(?)) WHERE id=?",
                            (json.dumps(images), group_id))
        return members

    @contextmanager
    def connect(self):
        con = sqlite3.connect(self.db, timeout=30)
        con.row_factory = sqlite3.Row
        con.execute("PRAGMA foreign_keys=ON")
        try:
            with con:
                yield con
        finally:
            con.close()

    def save(self, kind, payload, parent_id=None, record_id=None):
        record = {"id": record_id or identifier(kind), "kind": kind,
                  "parent_id": parent_id, "created_at": now(), **payload}
        with self.connect() as con:
            if kind in ("story", "storyboard"):
                con.execute("BEGIN IMMEDIATE")
                count = con.execute("SELECT count(*) FROM records WHERE parent_id=? AND kind=?", (parent_id, kind)).fetchone()[0]
                counter = "$." + kind + "_counter"
                previous = con.execute("SELECT json_extract(payload, ?) FROM records WHERE id=?", (counter, parent_id)).fetchone()
                record["version_number"] = max(count, previous[0] or 0) + 1
                con.execute("UPDATE records SET payload=json_set(payload, ?, ?) WHERE id=?", (counter, record["version_number"], parent_id))
            con.execute("INSERT INTO records VALUES (?, ?, ?, ?, ?)",
                        (record["id"], kind, parent_id, record["created_at"], json.dumps(record, ensure_ascii=False)))
        return record

    def get(self, record_id, kind=None):
        with self.connect() as con:
            con.execute("BEGIN")
            row = con.execute("SELECT payload FROM records WHERE id=?", (record_id,)).fetchone()
            if not row:
                raise KeyError(f"找不到记录 {record_id}")
            record = json.loads(row[0])
            selected_groups = record.get("selected_scene_groups", {}) if record["kind"] == "story" else {}
            for index, gid in selected_groups.items():
                group = con.execute("SELECT payload FROM records WHERE id=? AND parent_id=?", (gid, record_id)).fetchone()
                for view, image in enumerate(json.loads(group[0])["images"]):
                    record.setdefault("selected_images", {})[image_key(index,view)] = image
        if kind and record["kind"] != kind:
            raise ValueError(f"{record_id} 不是 {kind} 记录")
        return record

    def list(self, kind=None, parent_id=None):
        conditions, args = [], []
        if kind:
            conditions.append("kind=?")
            args.append(kind)
        if parent_id:
            conditions.append("parent_id=?")
            args.append(parent_id)
        query = "SELECT payload FROM records"
        if conditions:
            query += " WHERE " + " AND ".join(conditions)
        with self.connect() as con:
            return [json.loads(r[0]) for r in con.execute(query + " ORDER BY created_at DESC", args)]

    def save_mv_media(self, con, owner, mime, data, name):
        digest = hashlib.sha256(data).hexdigest()
        key = digest
        if mime.startswith("image/") and hasattr(self, "catalog"):
            prefix = f"/api/mv/records/{owner}/media/"
            # A new upload after permanent deletion must never revive the old URL.
            while True:
                source = prefix + key
                prior = con.execute("""SELECT p.id,p.deleted FROM picture_sources s
                    JOIN pictures p ON p.id=s.picture WHERE s.source=?""", (source,)).fetchone()
                if not prior:
                    project = owner.removeprefix("mv2_")
                    kind = "MV 制作 v2" if project != owner else "旧版 MV"
                    self.catalog.add(con,source,project,kind,name,mime,data,now())
                    break
                if not prior["deleted"]:
                    self.catalog.bytes(con,prior["id"])
                    break
                key = hashlib.sha256((key+prior["id"]).encode()).hexdigest()
        if mime.startswith("image/"):
            con.execute("INSERT OR IGNORE INTO mv_media VALUES (?,?,?,?)", (owner,key,mime,data))
            return key
        # Audio is written as a file named by its content, shared by every record holding the same
        # song. Callers hold BEGIN IMMEDIATE, so prune_media cannot remove it before the row exists.
        # A song already stored in its row (before media/ files) keeps that row.
        name = key + MEDIA_SUFFIXES.get(mime, ".bin")
        target = self.root / "media" / name
        if not target.exists():
            target.parent.mkdir(exist_ok=True)
            temporary = target.with_name(name + ".tmp")
            temporary.write_bytes(data)
            temporary.replace(target)
        if con.execute("INSERT OR IGNORE INTO mv_media VALUES (?,?,?,?)", (owner,key,mime,b"")).rowcount:
            con.execute("INSERT INTO mv_media_files VALUES (?,?,?)", (owner,key,name))
        return key

    def media_file(self, name):
        path = self.root / "media" / name
        if path.parent != self.root / "media" or not path.is_file():
            raise KeyError("缺失资产：找不到此版本的素材")
        return path

    def prune_media(self):
        """Remove song files no media row refers to any more (after records or versions are deleted)."""
        folder = self.root / "media"
        if not folder.is_dir():
            return
        with self.connect() as con:
            con.execute("BEGIN IMMEDIATE")
            used = {row[0] for row in con.execute("SELECT path FROM mv_media_files")}
            for path in folder.iterdir():
                if path.name not in used:
                    try:
                        path.unlink()
                    except OSError:
                        pass  # Still open by a download; the next deletion tries again.

    def enqueue(self, kind, request, retry_of=None, *, frame_images=()):
        with self.connect() as con:
            if kind == "mv2_directions":
                con.execute("BEGIN IMMEDIATE")
                active = con.execute("""SELECT * FROM jobs WHERE kind=? AND status IN ('queued','running')
                    AND json_extract(request,'$.project_id')=?""", (kind, request["project_id"])).fetchone()
                if active:
                    return decode_job(active)
            elif kind == "mv2_operation":
                # One long operation per project at a time: a second would only wait for the first.
                con.execute("BEGIN IMMEDIATE")
                if con.execute("""SELECT 1 FROM jobs WHERE kind=? AND status IN ('queued','running')
                    AND json_extract(request,'$.project_id')=?""", (kind, request["project_id"])).fetchone():
                    raise ValueError("这个项目已有排队或进行中的操作，完成后再试")
            elif kind == "import":
                con.execute("BEGIN IMMEDIATE")
                field = next((key for key in ("url", "digest", "staged") if request.get(key)), None)
                if field and con.execute("""SELECT 1 FROM jobs WHERE kind='import' AND status IN ('queued','running')
                    AND json_extract(request,?)=?""", ("$." + field, request[field])).fetchone():
                    raise ValueError("此视频已有导入任务正在处理")
            elif kind == "video_generation":
                con.execute("BEGIN IMMEDIATE")
                if request.get("upscale_of"):
                    self.mv_take(con, request["mv_record_id"], request["version"], request["clip_index"], request["upscale_of"])
                    row = con.execute("""SELECT * FROM jobs WHERE json_extract(request,'$.upscale_of')=?
                        AND json_extract(request,'$.scale')=? ORDER BY rowid DESC LIMIT 1""",
                        (request["upscale_of"], request["scale"])).fetchone()
                    if row:
                        existing = decode_job(row)
                        if existing["status"] in ("queued", "running", "succeeded") or existing.get("can_resume_query"):
                            return existing
                else:
                    self._require_available_clip(con, request, {role: True for role, *_ in frame_images if isinstance(role, int)})
                    if (not request.get("skip_planned_first_frame") and "first_frame" not in request
                            and all(role != "first_frame" for role, *_ in frame_images)):
                        planned = self._planned_first_frame(con, request)
                        if planned:
                            request["first_frame"] = planned
            elif kind in ("story", "rewrite", "asset"):
                con.execute("BEGIN IMMEDIATE")
                self._validate_story_job(con, kind, request)
                if hasattr(self,"catalog"):
                    for image_id in request.get("selected_images",{}).values():
                        self.asset_path(self.get(image_id,"asset"))
                if kind == "asset":
                    request = self._prepare_asset_group(con, request)
            for role, name, mime, data, source in frame_images:
                owner = request["mv_record_id"]
                digest = self.save_mv_media(con,owner,mime,data,name)
                asset = {"url": f"/api/mv/records/{owner}/media/{digest}", "name": name, **source}
                if isinstance(role, int):
                    pictures = request["clip_inputs"]["images"]
                    if role == len(pictures) + 1:
                        pictures.append(asset)
                    else:
                        pictures[role - 1] = asset
                else:
                    request[role] = asset
            if kind=="video_generation" and hasattr(self,"catalog") and not request.get("upscale_of"):
                inputs=request.get("clip_inputs",{})
                excluded=inputs.get("excluded_images",[])
                pictures=[pic for n,pic in enumerate(inputs.get("images",[]),1) if n not in excluded]
                pictures.extend(request[k] for k in ("first_frame","last_frame") if request.get(k))
                for pic in pictures:
                    key=pic.get("url")
                    if key and con.execute("SELECT 1 FROM picture_sources WHERE source=?",(key,)).fetchone():
                        self.catalog.bytes(con,key)
                if request.get("storyboard_id"):
                    board=self.get(request["storyboard_id"],"storyboard")
                    for key in board.get("selected_images",{}).values():
                        self.asset_path(self.get(key,"asset"))
            job_id = self._insert_job(con, kind, request, retry_of)
        return self.job(job_id)

    @staticmethod
    def mv_take(con, owner, version, index, job_id):
        row = con.execute("SELECT * FROM jobs WHERE id=? AND kind='video_generation' AND status='succeeded'",
                          (job_id,)).fetchone()
        request = json.loads(row["request"]) if row else {}
        if request.get("upscale_of") or (request.get("mv_record_id"), request.get("version"),
                request.get("clip_index")) != (owner, version, index):
            raise KeyError("找不到此分镜的来源成片")
        return request

    @staticmethod
    def _planned_first_frame(con, request):
        """The first frame made for the shot on the director desk's storyboard, used when a take names none."""
        if "mv_record_id" not in request:
            return None
        row = con.execute("SELECT snapshot FROM mv_versions WHERE record_id=? AND number=?",
                          (request["mv_record_id"], request["version"])).fetchone()
        return get_clip(json.loads(row[0]), request["clip_index"]).get("first_frame") if row else None

    @staticmethod
    def _require_available_clip(con, request, picture_changes=None):
        if "mv_record_id" in request:
            owner = (request["mv_record_id"], request["version"])
            row = con.execute("SELECT snapshot FROM mv_versions WHERE record_id=? AND number=?", owner).fetchone()
            if not row:
                raise KeyError("MV 分镜版本不存在")
            board = json.loads(row[0])
            clip = get_clip(board, request["clip_index"])
            if "clip_inputs" not in request:
                if request.get("edit_number", clip.get("edit_number", 0)) != clip.get("edit_number", 0):
                    raise ValueError("本镜设置已更新，请刷新后生成")
                request["clip_inputs"] = clip_inputs(board, request["clip_index"])
            inputs = request["clip_inputs"]
            count = reference_count(len(inputs["images"]), picture_changes or {})
            if "excluded_images" in request:
                inputs["excluded_images"] = sorted(set(request.pop("excluded_images")))
            excluded = inputs.get("excluded_images", [])
            validate_excluded_images(excluded, count)
            validate_ending(board, request["clip_index"], request.get("ending_seconds", 0), inputs)
            inputs.setdefault("picture", clip.get("picture"))
            request.setdefault("seed", board.get("seed"))
            if "prompt_override" in request:
                prompt = request.pop("prompt_override").strip()
                validate_prompt(prompt, clip, count, excluded)
                inputs["prompt"] = prompt
            elif excluded:
                validate_prompt(inputs["prompt"], clip, count, excluded)
            lookup = "json_extract(request,'$.mv_record_id')=? AND json_extract(request,'$.version')=?"
        else:
            owner = (request["storyboard_id"],)
            board = con.execute("SELECT parent_id FROM records WHERE kind='storyboard' AND id=?", owner).fetchone()
            if not board or board[0] != request["story_id"]:
                raise KeyError("分镜版本不存在")
            lookup = "json_extract(request,'$.storyboard_id')=?"
        if con.execute(f"""SELECT 1 FROM jobs WHERE kind=? AND status IN ('queued','running')
                AND {lookup} AND json_extract(request,'$.clip_index')=? AND json_extract(request,'$.upscale_of') IS NULL""",
                ("video_generation", *owner, request["clip_index"])).fetchone():
            raise ValueError("此片段已有视频生成任务正在处理")

    @staticmethod
    def _validate_story_job(con, kind, request):
        owner_kind = "analysis" if kind == "story" else "story"
        owner_key = owner_kind + "_id"
        owner = request[owner_key]
        for index, gid in request.get("selected_scene_groups", {}).items():
            row = con.execute("SELECT payload FROM records WHERE kind='scene_group' AND id=? AND parent_id=?",
                              (gid,owner)).fetchone()
            if not row or json.loads(row[0])["asset_index"] != int(index):
                raise ValueError("分镜引用的候选组已删除，请重新生成")
        for key, image_id in request.get("selected_images", {}).items():
            row = con.execute("SELECT payload FROM records WHERE kind='asset' AND id=? AND parent_id=?",
                              (image_id, owner)).fetchone()
            if not row:
                raise ValueError("参考图已删除，请重新生成")
            image = json.loads(row[0])
            if image_key(image["asset_index"], image.get("view_index", 0)) != key:
                raise ValueError("参考图与资产视角不匹配")
        if not con.execute("SELECT id FROM records WHERE id=? AND kind=?", (owner, owner_kind)).fetchone():
            raise KeyError("上级记录不存在")
        if con.execute("""SELECT id FROM jobs WHERE kind=? AND json_extract(request, ?)=? AND json_extract(request, '$.asset_index') IS ?
                AND status IN ('queued','running')""",
                (kind, "$." + owner_key, owner, request.get("asset_index"))).fetchone():
            raise ValueError("已有相同类型的任务在排队或处理中")

    def _prepare_asset_group(self, con, request):
        owner = request["story_id"]
        if request.get("generate_set") and not request.get("group_id"):
            parent = json.loads(con.execute("SELECT payload FROM records WHERE id=?", (owner,)).fetchone()[0])
            index = request["asset_index"]
            count = len(parent.get("scene_views", {}).get(str(index), []))
            prefix = list(request.get("selected_images", {}).values())
            group_id = self._new_scene_group(con, owner, index, prefix, count, now())
            request = {**request, "group_id": group_id}
        elif request.get("group_id"):
            group = con.execute("SELECT payload FROM records WHERE id=? AND parent_id=? AND kind='scene_group'",
                                (request["group_id"], owner)).fetchone()
            if not group or len(json.loads(group[0])["images"]) != request.get("view_index", 0):
                raise ValueError("候选组已删除或该视角已生成")
        return request

    @staticmethod
    def _insert_job(con, kind, request, retry_of=None):
        job_id, stamp = identifier("job"), now()
        con.execute("INSERT INTO jobs(id,kind,status,created_at,updated_at,progress,request,retry_of) VALUES (?, ?, 'queued', ?, ?, '', ?, ?)",
                    (job_id, kind, stamp, stamp, json.dumps(request, ensure_ascii=False), retry_of))
        return job_id

    def save_scene_plan(self, story_id, index, views):
        with self.connect() as con:
            con.execute("UPDATE records SET payload=json_set(payload, ?, json(?)) WHERE id=? AND kind='story'",
                        (f'$.scene_views."{index}"', json.dumps(views, ensure_ascii=False), story_id))

    def finish_asset(self, request, job_id, name, path, view_count):
        index, view = request["asset_index"], request.get("view_index", 0)
        record = {"id": identifier("asset"), "kind": "asset", "parent_id": request["story_id"],
                  "job_id": job_id, "asset_index": index, "view_index": view, "name": name,
                  "path": self.relative(path), "created_at": now()}
        with self.connect() as con:
            if request.get("edit_source"):
                con.execute("BEGIN IMMEDIATE")
                record["edited_from"] = request["edit_source"]
                record["edit_instruction"] = request["instruction"]
                if request.get("selected_scene_groups"):
                    refs = request["selected_images"]
                    images = [refs.get(image_key(index, v)) for v in range(request["group_image_count"])]
                    images[view] = record["id"]
                    gid = self._new_scene_group(con, record["parent_id"], index, images, request["group_view_count"], record["created_at"])
                    record["group_id"] = gid
                    con.execute("UPDATE jobs SET request=json_set(request, '$.group_id', ?) WHERE id=?", (gid, job_id))
            con.execute("INSERT INTO records VALUES (?, 'asset', ?, ?, ?)",
                        (record["id"], record["parent_id"], record["created_at"], json.dumps(record, ensure_ascii=False)))
            con.execute("UPDATE jobs SET status='succeeded', result_id=?, progress='已完成', updated_at=? WHERE id=?",
                        (record["id"], now(), job_id))
            if request.get("group_id"):
                con.execute("""UPDATE records SET payload=json_set(payload,'$.images[#]',?,'$.view_count',?)
                               WHERE id=?""", (record["id"], view_count, request["group_id"]))
            if request.get("generate_set") and view + 1 < view_count:
                refs = {**request.get("selected_images", {}), image_key(index, view): record["id"]}
                self._insert_job(con, "asset", {**request, "view_index": view + 1, "selected_images": refs})
            if hasattr(self,"catalog"):
                self.catalog.add(con,record["id"],record["parent_id"],"故事制作",name,"image/png",
                                 path.read_bytes(),record["created_at"],record["path"])
        return record

    def child_jobs(self, owner_id, kind):
        owner_kind = "analysis" if kind == "story" else "story"
        self.get(owner_id, owner_kind)
        with self.connect() as con:
            rows = con.execute("""SELECT * FROM jobs WHERE kind=? AND json_extract(request, ?)=?
                ORDER BY created_at DESC, id DESC""", (kind, "$." + owner_kind + "_id", owner_id)).fetchall()
        return [decode_job(row) for row in rows]

    def board_versions(self, story_id):
        with self.connect() as con:
            rows = con.execute("""SELECT id, created_at, json_extract(payload,'$.job_id') AS job_id,
                json_extract(payload,'$.version_number') AS version_number,
                json_extract(payload,'$.result.title') AS title, json_array_length(payload,'$.result.clips') AS clip_count,
                json_extract(payload,'$.selected_images') AS selected_images,
                json_extract(payload,'$.selected_scene_groups') AS selected_scene_groups FROM records
                WHERE parent_id=? AND kind='storyboard' ORDER BY created_at DESC, id DESC""", (story_id,))
            return [{**dict(row), "selected_images": json.loads(row["selected_images"] or "{}"),
                     "selected_scene_groups": json.loads(row["selected_scene_groups"] or "{}")} for row in rows]

    def select_image(self, story_id, index, image_id):
        with self.connect() as con:
            con.execute("BEGIN IMMEDIATE")
            self._require_single_image_asset(con, story_id, index)
            if hasattr(self,"catalog"):
                self.asset_path(self.get(image_id,"asset"))
            candidate = con.execute("""SELECT coalesce(json_extract(payload,'$.view_index'),0) FROM records WHERE id=? AND parent_id=? AND kind='asset'
                    AND json_extract(payload,'$.asset_index')=?""", (image_id, story_id, index)).fetchone()
            if not candidate:
                raise ValueError("候选图不属于此故事的这项资产")
            con.execute("UPDATE records SET payload=json_set(payload, ?, ?) WHERE id=? AND kind='story'",
                        (f'$.selected_images."{image_key(index, candidate[0])}"', image_id, story_id))
        return {"selected": image_id}

    def deselect_image(self, story_id, index, image_id):
        with self.connect() as con:
            con.execute("BEGIN IMMEDIATE")
            self._require_single_image_asset(con, story_id, index)
            row = con.execute("SELECT payload FROM records WHERE kind='asset' AND id=? AND parent_id=?", (image_id, story_id)).fetchone()
            if not row or json.loads(row[0])["asset_index"] != index:
                raise ValueError("候选图不属于此故事的这项资产")
            key = f'$.selected_images."{image_key(index, json.loads(row[0]).get("view_index", 0))}"'
            changed = con.execute("""UPDATE records SET payload=json_remove(payload, ?)
                WHERE kind='story' AND id=? AND json_extract(payload, ?)=?""", (key, story_id, key, image_id))
            if not changed.rowcount:
                raise ValueError("这张图已不是当前选用的图片，请刷新后重试")
        return {"selected": None}

    @staticmethod
    def _require_single_image_asset(con, story_id, index):
        row = con.execute("SELECT payload FROM records WHERE id=? AND kind='story'", (story_id,)).fetchone()
        if not row:
            raise KeyError("故事不存在")
        assets = json.loads(row[0])["result"]["assets"]
        if not 0 <= index < len(assets) or assets[index]["kind"] == "scene":
            raise ValueError("场景请按候选组选用")

    def select_scene_group(self, story_id, index, group_id, deselect=False):
        with self.connect() as con:
            con.execute("BEGIN IMMEDIATE")
            row = con.execute("SELECT payload FROM records WHERE kind='scene_group' AND parent_id=? AND id=?",
                              (story_id, group_id)).fetchone()
            if not row:
                raise KeyError("此故事没有该候选组")
            group = json.loads(row[0])
            images = group["images"]
            if group["asset_index"] != index or not images or len(images) != group["view_count"] or not all(images):
                raise ValueError("请选择此场景的完整候选组")
            key = f'$.selected_scene_groups."{index}"'
            if deselect:
                changed = con.execute("UPDATE records SET payload=json_remove(payload,?) WHERE id=? AND json_extract(payload,?)=?",
                                      (key, story_id, key, group_id))
                if not changed.rowcount:
                    raise ValueError("此候选组已不是当前选用组")
            else:
                if hasattr(self,"catalog"):
                    for image in images:
                        self.asset_path(self.get(image,"asset"))
                con.execute("UPDATE records SET payload=json_set(payload,?,?) WHERE id=?", (key,group_id,story_id))
        return {"selected": None if deselect else group_id}

    def job(self, job_id):
        with self.connect() as con:
            row = con.execute("SELECT * FROM jobs WHERE id=?", (job_id,)).fetchone()
        if not row:
            raise KeyError(f"找不到任务 {job_id}")
        return decode_job(row)

    def jobs(self):
        with self.connect() as con:
            rows = con.execute("SELECT * FROM jobs ORDER BY created_at DESC LIMIT 100").fetchall()
        return [decode_job(row) for row in rows]

    def job_activity(self, hours=24, limit=30):
        """Running and queued jobs plus unresolved recent failures, without request payloads.

        A failure stays listed until a newer job for the same target (the same shot,
        video, story or project) replaces it."""
        since = (datetime.now(timezone.utc) - timedelta(hours=hours)).isoformat()
        keys = ("mv_record_id", "version", "clip_index", "upscale_of", "project_id", "operation", "video_id",
                "storyboard_id", "story_id", "remote_id", "remote_failed")
        extract = ",".join(f"json_extract(request,'$.{key}') AS {key}" for key in keys)
        with self.connect() as con:
            rows = con.execute(f"""SELECT id,kind,status,progress,error,created_at,updated_at,{extract} FROM jobs
                WHERE status IN ('queued','running') OR updated_at>=? ORDER BY updated_at DESC LIMIT 500""",
                (since,)).fetchall()
        active, failed, seen = [], [], set()
        for row in map(dict, rows):
            target = {key: value for key in keys if (value := row.pop(key)) is not None}
            remote_id, remote_failed = target.pop("remote_id", None), target.pop("remote_failed", None)
            key = (row["kind"], *(target.get(k) for k in ("mv_record_id", "version", "clip_index", "upscale_of",
                                                          "project_id", "operation", "video_id", "storyboard_id", "story_id")))
            newest = key not in seen
            seen.add(key)
            resumable = row["status"] in ("failed", "interrupted") and bool(remote_id) and not remote_failed
            item = {**row, "error": (row["error"] or "")[:300] or None, "target": target,
                    "can_resume_query": resumable, "status": "interrupted" if resumable else row["status"]}
            if row["status"] in ("queued", "running"):
                active.append(item)
            elif newest and item["status"] in ("failed", "interrupted"):
                failed.append(item)
        return {"active": active[:limit], "failed": failed[:limit],
                "counts": {"active": len(active), "failed": len(failed)}}

    @staticmethod
    def _video_job(con, job_id):
        row = con.execute("SELECT * FROM jobs WHERE id=?", (job_id,)).fetchone()
        if not row:
            raise KeyError("找不到视频任务")
        return decode_job(row)

    def resume_video_query(self, job_id):
        with self.connect() as con:
            con.execute("BEGIN IMMEDIATE")
            job = self._video_job(con, job_id)
            if not job.get("can_resume_query"):
                raise ValueError("此任务没有可继续查询的 H3 任务")
            self._require_available_clip(con, job["request"])
            con.execute("UPDATE jobs SET status='queued', progress='等待继续查询', error=NULL, updated_at=? WHERE id=?",
                        (now(), job_id))
        return self.job(job_id)

    def request_video_cancel(self, job_id):
        with self.connect() as con:
            con.execute("BEGIN IMMEDIATE")
            job = self._video_job(con, job_id)
            req = job["request"]
            if (job["kind"] == "video_generation" and req.get("mv_record_id") and not req.get("remote_id")
                    and job["status"] == "queued"):
                con.execute("UPDATE jobs SET status='cancelled', progress='已取消', updated_at=? WHERE id=?", (now(), job_id))
                return self._video_job(con, job_id)
            if (job["kind"] != "video_generation" or not req.get("mv_record_id") or not req.get("remote_id")
                    or job["status"] not in ("queued", "running") and not job.get("can_resume_query")):
                raise ValueError("此任务没有可取消的 H3 生成")
            if job.get("can_resume_query"):
                self._require_available_clip(con, req)
                con.execute("UPDATE jobs SET status='queued', error=NULL WHERE id=?", (job_id,))
            con.execute("UPDATE jobs SET cancel_state=coalesce(cancel_state,'pending') WHERE id=?", (job_id,))
        return self.job(job_id)

    def start_queued_job(self, job_id):
        with self.connect() as con:
            return con.execute("UPDATE jobs SET status='running', progress='开始处理', updated_at=? WHERE id=? AND status='queued'",
                               (now(), job_id)).rowcount == 1

    def update_job(self, job_id, **values):
        if not set(values) <= {"status", "progress", "result_id", "error", "request", "cancel_state"}:
            raise ValueError("Invalid job update")
        if "request" in values:
            values["request"] = json.dumps(values["request"], ensure_ascii=False)
        values["updated_at"] = now()
        with self.connect() as con:
            con.execute("UPDATE jobs SET " + ", ".join(f"{k}=?" for k in values) + " WHERE id=?",
                        (*values.values(), job_id))

    def next_job(self, lane=None):
        """The next job of a worker lane: "model" runs model tasks, "video" submits and polls remote
        videos; None takes either. Called only while holding that lane's process lock, so no job of
        the lane can still be running: one marked running was left by a process that stopped."""
        model = "kind!='video_generation'"
        video = "kind='video_generation'"
        with self.connect() as con:
            if lane != "video":
                con.execute(f"UPDATE jobs SET status='interrupted', error=?, updated_at=? WHERE status='running' AND {model}",
                            ("上次执行中断，可重试。", now()))
            if lane != "model":
                con.execute(f"""UPDATE jobs SET status='interrupted', error=?, updated_at=? WHERE status='running'
                            AND {video} AND json_extract(request,'$.remote_id') IS NULL""",
                            ("上次执行中断，可重试。", now()))
            row = con.execute(f"""SELECT id FROM jobs WHERE
                    (status='queued' AND {model} AND ? != 'video')
                    OR (? != 'model' AND {video} AND (
                        (status='queued' AND (json_extract(request,'$.remote_id') IS NOT NULL
                         OR (SELECT count(*) FROM jobs WHERE kind='video_generation' AND status='running') < 4))
                        OR (status='running'
                            AND julianday(updated_at) + coalesce(json_extract(request,'$.retry_delay'),3)/86400.0
                                <= julianday('now'))))
                    ORDER BY updated_at, created_at LIMIT 1""", (lane or "", lane or "")).fetchone()
        return self.job(row[0]) if row else None

    def rounds(self, video_id):
        self.get(video_id, "video")
        with self.connect() as con:
            rows = con.execute("SELECT * FROM jobs WHERE kind='analyze' AND json_extract(request, '$.video_id')=? ORDER BY created_at, id", (video_id,)).fetchall()
        result = []
        for index, row in enumerate(rows, 1):
            item = decode_job(row)
            item["round_number"] = item["request"].get("round_number", index)
            result.append(item)
        return list(reversed(result))

    @staticmethod
    def _require_idle_round(con, video_id):
        active = con.execute("""
            SELECT id FROM jobs
            WHERE kind='analyze' AND json_extract(request, '$.video_id')=?
                AND status IN ('queued','running')
        """, (video_id,)).fetchone()
        if active:
            raise ValueError("此视频已有等待或执行中的分析轮次")

    def new_round(self, video_id):
        with self.connect() as con:
            con.execute("BEGIN IMMEDIATE")
            row = con.execute("SELECT payload FROM records WHERE id=? AND kind='video'", (video_id,)).fetchone()
            if not row:
                raise KeyError("视频不存在")
            self._require_idle_round(con, video_id)
            video = json.loads(row[0])
            count = con.execute("SELECT count(*) FROM jobs WHERE kind='analyze' AND json_extract(request, '$.video_id')=?", (video_id,)).fetchone()[0]
            number = max(video.get("round_counter", 0), count) + 1
            video["round_counter"] = number
            con.execute("UPDATE records SET payload=? WHERE id=?", (json.dumps(video, ensure_ascii=False), video_id))
            job_id, stamp = identifier("job"), now()
            request = json.dumps({"video_id": video_id, "round_number": number})
            con.execute("INSERT INTO jobs(id,kind,status,created_at,updated_at,progress,request) VALUES (?, 'analyze', 'queued', ?, ?, '', ?)", (job_id, stamp, stamp, request))
        return self.job(job_id)

    def resume_round(self, job_id):
        with self.connect() as con:
            con.execute("BEGIN IMMEDIATE")
            row = con.execute("SELECT * FROM jobs WHERE id=? AND kind='analyze'", (job_id,)).fetchone()
            if not row:
                raise KeyError("分析轮次不存在")
            if row["status"] not in ("failed", "interrupted"):
                raise ValueError("只能继续失败或中断的轮次")
            video_id = json.loads(row["request"])["video_id"]
            self._require_idle_round(con, video_id)
            con.execute("UPDATE jobs SET status='queued', error=NULL, progress='等待继续分析', updated_at=? WHERE id=?", (now(), job_id))
        return self.job(job_id)

    def video_page(self, page=1, page_size=12, *, q='', status=None):
        if page < 1 or not 1 <= page_size <= 48:
            raise ValueError("分页参数无效")
        with self.connect() as con:
            prefix = """WITH rounds AS (
                SELECT id, json_extract(request,'$.video_id') AS video_id, status,
                       row_number() OVER (PARTITION BY json_extract(request,'$.video_id')
                                          ORDER BY created_at DESC,id DESC) AS position,
                       count(*) OVER (PARTITION BY json_extract(request,'$.video_id')) AS round_count,
                       max(status IN ('queued','running')) OVER (PARTITION BY json_extract(request,'$.video_id')) AS busy
                FROM jobs WHERE kind='analyze'
            ) """
            body = """ FROM records v LEFT JOIN rounds r ON r.video_id=v.id AND r.position=1
            WHERE v.kind='video' AND (?='' OR instr(lower(json_extract(v.payload,'$.name')),lower(?))>0)
                AND (? IS NULL OR coalesce(r.status,'not_started')=?)"""
            filters = (q, q, status, status)
            total = con.execute(prefix + " SELECT count(*)" + body, filters).fetchone()[0]
            pages = max(1, (total + page_size - 1) // page_size)
            page = min(page, pages)
            rows = con.execute(prefix + " SELECT v.payload,r.id,r.status,r.round_count,r.busy" + body
                               + " ORDER BY v.created_at DESC,v.id DESC LIMIT ? OFFSET ?",
                               (*filters, page_size, (page-1)*page_size))
            items = [dict(json.loads(payload), latest_round_id=rid, analysis_status=state or "not_started",
                          round_count=count or 0, busy=bool(busy)) for payload,rid,state,count,busy in rows]
        return {"items": items, "total": total, "page": page, "page_size": page_size, "pages": pages}

    def call_folder(self, owner):
        if owner.startswith("mv2_") and len(owner) == 36 and all(ch in "0123456789abcdef" for ch in owner[4:]):
            folder = self.root / "mv2" / owner[4:]
            if not (folder / "project.json").is_file():
                raise KeyError("MV 项目不存在")
            return folder
        if owner.startswith("mvtrace_") and owner[8:].isalnum():
            folder = next((self.root / "mv-calls").glob("*/" + owner), None)
            if folder is None:
                raise KeyError("调用跟踪记录不存在")
            return folder
        self.job(owner)
        return self.resolve("jobs/" + owner)

    def call_state(self, folder, entry):
        if entry["status"] == "running":
            if folder.parent == self.root / "mv2":
                with process_lock(folder / "project.lock") as idle:
                    if idle:
                        entry["status"] = "interrupted"
            elif folder.name.startswith("mvtrace_"):
                with process_lock(folder / "active.lock") as idle:
                    if idle:
                        entry["status"] = "interrupted"
            elif self.job(folder.name)["status"] not in ("running", "queued"):
                entry["status"] = "interrupted"
        return entry

    def _work_call_sources(self, name):
        """Map matching project, trace and job owners back to the creator's work."""
        needle = name.casefold()
        with self.connect() as con:
            sources = {rid: {"kind": "mv_record", "id": rid, "name": title}
                       for rid, title in con.execute("SELECT id,name FROM mv_records")
                       if needle in title.casefold()}
            for path in (self.root / "mv2").glob("*/project.json"):
                try:
                    project = read_json(path)
                except FileNotFoundError:
                    continue
                title = project["name"]
                song = (project.get("song") or {}).get("name", "")
                owner = "mv2_" + path.parent.name
                if owner in sources or any(needle in value.casefold() for value in (title, song)):
                    sources[owner] = {"kind": "project", "id": path.parent.name, "name": title}
            groups = json.dumps(list(sources))
            for job, owner in con.execute("""SELECT id, coalesce(json_extract(request,'$.mv_record_id'),
                    'mv2_' || json_extract(request,'$.project_id')) AS owner
                    FROM jobs WHERE owner IN (SELECT value FROM json_each(?))""", (groups,)):
                sources[job] = sources[owner]
            # A clip or asset job can belong to a story several levels below the video.
            for job, video, title in con.execute("""WITH RECURSIVE related(id,video,title) AS (
                    SELECT id,id,json_extract(payload,'$.name') FROM records
                    WHERE kind='video' AND instr(lower(json_extract(payload,'$.name')),lower(?))>0
                    UNION ALL SELECT r.id,parent.video,parent.title FROM records r JOIN related parent
                        ON r.parent_id=parent.id WHERE r.kind IN ('analysis','story','storyboard')
                ) SELECT jobs.id,related.video,related.title FROM jobs JOIN related
                    ON related.id=coalesce(json_extract(request,'$.video_id'),json_extract(request,'$.story_id'),
                        json_extract(request,'$.analysis_id'),json_extract(request,'$.storyboard_id'))""", (name,)):
                sources[job] = {"kind": "video", "id": video, "name": title}
        return sources

    def calls(self, job_id=None, page=1, page_size=20, *, round_id=None, mv_record_id=None, status=None, fold_polls=False, q=""):
        if page < 1 or not 1 <= page_size <= 100:
            raise ValueError("分页参数无效")
        if round_id:
            if self.job(round_id)["kind"] != "analyze":
                raise ValueError("不是分析轮次")
            with self.connect() as con:
                rows = con.execute("""WITH analyses AS (
                        SELECT id FROM records WHERE kind='analysis' AND json_extract(payload,'$.job_id')=?
                    ), stories AS (
                        SELECT id FROM records WHERE kind='story' AND parent_id IN (SELECT id FROM analyses)
                    )
                    SELECT id FROM jobs WHERE id=? OR json_extract(request,'$.analysis_id') IN (SELECT id FROM analyses)
                        OR json_extract(request,'$.story_id') IN (SELECT id FROM stories)""", (round_id, round_id)).fetchall()
            owners = (self.root / "jobs" / row["id"] for row in rows)
        elif job_id:
            owners = [self.call_folder(job_id)]
        elif mv_record_id:
            with self.connect() as con:
                jobs = con.execute("""SELECT id FROM jobs WHERE json_extract(request,'$.mv_record_id')=?
                                      OR 'mv2_' || json_extract(request,'$.project_id')=?""", (mv_record_id, mv_record_id)).fetchall()
            traces = (p for p in (self.root / "mv-calls").glob("*") if p.name == mv_record_id)
            projects = (p.parent for p in self.root.glob("mv2/*/project.json") if "mv2_" + p.parent.name == mv_record_id)
            owners = chain(projects, (self.root / "jobs" / job["id"] for job in jobs),
                           (calls.parent for trace in traces for calls in trace.glob("*/calls")))
        else:
            owners = (calls.parent for calls in chain(self.root.glob("jobs/*/calls"), self.root.glob("mv-calls/*/*/calls"), self.root.glob("mv2/*/calls")))
        if round_id or job_id or mv_record_id:
            rows = (CallSummary.from_entry(owner, item) for owner in owners
                    for item in call_summaries(owner) if "status" in item)
        else:
            rows = self._call_index.rows(owners, call_summaries)
        def source_key(owner):
            if owner.parent == self.root / "mv2":
                return "mv2_" + owner.name
            return owner.parent.name if owner.name.startswith("mvtrace_") else owner.name

        sources = self._work_call_sources(q.strip()) if q.strip() else None
        if sources is not None:
            rows = (row for row in rows if source_key(row.owner) in sources)
        entries = []
        for row in rows:
            current = row.status
            if current == "running":
                try:
                    current = self.call_state(row.owner, {"status": current})["status"]
                except (FileNotFoundError, KeyError):
                    continue
            if not status or current == status:
                entries.append((row, current))
        entries.sort(key=lambda pair: pair[0].sort_time(), reverse=True)
        total = len(entries)
        polls = {}
        if fold_polls:
            visible = []
            for row, current in entries:
                if row.is_poll and current == "succeeded":
                    owner = row.owner.name
                    polls[owner] = polls.get(owner, 0) + 1
                    if polls[owner] > 1:
                        continue
                visible.append((row, current))
            entries = visible
        pages = max(1, (len(entries) + page_size - 1) // page_size)
        page = min(page, pages)
        page_entries = entries[(page - 1) * page_size:page * page_size]
        page_sources = sources if sources is not None else (self._work_call_sources("") if page_entries else {})
        # A shot's video calls name the shot, so a project's many calls can be told apart.
        job_ids = [row.owner.name for row, _ in page_entries if row.owner.parent.name == "jobs"]
        with self.connect() as con:
            shots = {r[0]: r[1] for r in con.execute("""SELECT id, json_extract(request,'$.clip_index') FROM jobs
                WHERE kind='video_generation' AND json_extract(request,'$.clip_index') IS NOT NULL
                AND id IN (SELECT value FROM json_each(?))""", (json.dumps(job_ids),))}
        items = []
        for row, current in page_entries:
            item = row.item(current)
            if row.owner.parent == self.root / "mv2":
                item["job_id"] = item["mv_record_id"] = "mv2_" + row.owner.name
            source = page_sources.get(source_key(row.owner))
            if source is not None:
                item["source"] = source
            if fold_polls and row.is_poll and current == "succeeded":
                item["poll_count"] = polls[row.owner.name]
            if row.owner.name in shots:
                item["shot"] = shots[row.owner.name] + 1
            items.append(item)
        return {"items": items, "total": total, "visible_total": len(entries), "page": page, "pages": pages}

    def asset_path(self, record):
        path = self.resolve(record["path"])
        if not path.is_file():
            raise ValueError("缺失资产：" + record["name"])
        if hasattr(self, "catalog"):
            with self.connect() as db:
                alias = db.execute("SELECT picture FROM picture_sources WHERE source=?", (record["id"],)).fetchone()
                if alias:
                    row, _ = self.catalog.bytes(db, alias[0])
                    digest = record.get("file_digest", row["digest"])
                    if hashlib.sha256(path.read_bytes()).hexdigest() != digest:
                        raise ValueError("缺失资产：图片已损坏 · " + record["name"])
        return path

    def resolve(self, relative):
        path = (self.root / relative).resolve()
        if not path.is_relative_to(self.root.resolve()):
            raise ValueError("文件路径超出数据目录")
        return path

    def relative(self, path):
        return Path(path).resolve().relative_to(self.root.resolve()).as_posix()
