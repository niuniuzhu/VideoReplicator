"""Persistence and lifecycle of MV records, version snapshots and their media."""
import base64
import hashlib
import io
import json
from pathlib import Path
import shutil
import wave

from PIL import Image

from . import media
from .mv_clip import sync_vocal_revision, clip_inputs, get_clip, legacy_clip_inputs, reference_count, validate_prompt, validate_excluded_images
from .music_listening import saved_analysis, report_versions
from .storage import decode_job, identifier, now, process_lock


def song_bytes(request, max_upload_mb):
    if request.song_data:
        if len(request.song_data) > (max_upload_mb * 1024**2 + 2) // 3 * 4:
            raise ValueError("歌曲超过上传大小上限")
        audio = base64.b64decode(request.song_data, validate=True)
        mime = {".mp3": "audio/mpeg", ".wav": "audio/wav", ".flac": "audio/flac"}.get(
            Path(request.song_name).suffix.lower())
        if not mime or not audio:
            raise ValueError("无效的歌曲文件")
    else:
        stream = io.BytesIO()
        with wave.open(stream, "wb") as wav:
            wav.setparams((1, 2, 16000, 0, "NONE", ""))
            wav.writeframes(base64.b64decode(request.pcm, validate=True))
        audio, mime = stream.getvalue(), "audio/wav"
    return audio, mime


def save_version(store, record_id, request, clips, max_upload_mb, *, create=False, trace=None):
    """Commit the record, original media and immutable generation result together."""
    audio, mime = song_bytes(request, max_upload_mb)
    stamp = now()
    with store.connect() as con:
        con.execute("BEGIN IMMEDIATE")
        if record_id is None or create:
            record_id = record_id or identifier("mv")
            name = Path(request.song_name).stem.strip() or "MV 制作"
            con.execute("INSERT INTO mv_records(id,name,created_at) VALUES (?,?,?)", (record_id, name, stamp))
        row = con.execute("UPDATE mv_records SET last_version=last_version+1 WHERE id=? RETURNING last_version",
                          (record_id,)).fetchone()
        if not row:
            raise KeyError("MV 制作记录已删除")
        number = row[0]

        def save_media(data, media_type, name, selected=None):
            if selected and hasattr(store,"catalog"):
                # The model may have finished after a permanent deletion.
                row=con.execute("SELECT id,deleted FROM pictures WHERE id=?",(selected,)).fetchone()
                if row and row["deleted"]:
                    key=hashlib.sha256(("deleted:"+selected).encode()).hexdigest()
                    url=f"/api/mv/records/{record_id}/media/{key}"
                    con.execute("INSERT OR IGNORE INTO picture_sources VALUES(?,?,?,?,?)",
                                (url,selected,record_id,"旧版 MV",""))
                    return {"name":name,"url":url}
            digest = store.save_mv_media(con,record_id,media_type,data,name)
            return {"name": name, "url": f"/api/mv/records/{record_id}/media/{digest}"}

        song = save_media(audio, mime, request.song_name)
        images = []
        for i, uri in enumerate(request.images):
            header, encoded = uri.split(",", 1)
            name = request.image_names[i] if i < len(request.image_names) else f"参考图 {i+1}"
            images.append(save_media(base64.b64decode(encoded, validate=True), header[5:-7], name,
                                     request.image_asset_ids[i] if request.image_asset_ids else None))
        snapshot = {"strategy": request.strategy, "listening_version": request.listening_version, "song": song, "images": images, "instruction": request.instruction,
                    "duration": request.duration, "max_shot": request.max_shot, "seed": request.seed,
                    "clips": clips, "prompt": "\n".join(c["prompt"] for c in clips)}
        if request._writer_model:
            snapshot["writer_model"] = request._writer_model
        if request._lyric_ranges is not None:
            snapshot["lyric_ranges"] = request._lyric_ranges
        con.execute("INSERT INTO mv_versions VALUES (?,?,?,?)",
                    (record_id, number, stamp, json.dumps(snapshot, ensure_ascii=False)))
        if trace:
            con.execute("""UPDATE mv_operations SET status='succeeded', result=?
                WHERE record_id=? AND trace=?""", (json.dumps({"number": number}), record_id, trace))
    attach_listening(store, snapshot)
    return {"record_id": record_id, "number": number, **snapshot}


def attach_listening(store, snapshot):
    if "script_version" in snapshot:
        snapshot.update(listening_versions=[], music_listening={"text": snapshot["listening"]} if snapshot["listening"] else None)
        return
    digest = snapshot["song"]["url"].split("/")[-1]
    versions = report_versions(store.root, digest)
    number = snapshot.get("listening_version", 1 if 1 in versions else 0)
    snapshot.update(listening_version=number, listening_versions=versions,
                    music_listening=saved_analysis(store.root, digest, number) if number else None)


def list_records(store):
    with store.connect() as con:
        return [dict(row) for row in con.execute("""
            SELECT r.id, r.name, r.created_at, COUNT(v.number) AS versions, MAX(v.created_at) AS updated_at
            FROM mv_records r JOIN mv_versions v ON v.record_id=r.id
            WHERE r.id NOT GLOB 'mv2_*' GROUP BY r.id ORDER BY updated_at DESC, r.id DESC""")]


def operations(store, record_id):
    with store.connect() as con:
        active = con.execute("""SELECT trace FROM mv_operations
            WHERE record_id=? AND status='running'""", (record_id,)).fetchall()
        for row in active:
            lock = store.root / "mv-calls" / record_id / row["trace"] / "active.lock"
            try:
                with process_lock(lock) as idle:
                    pass
            except FileNotFoundError:
                idle = True
            if idle:
                con.execute("""UPDATE mv_operations SET status='interrupted', error=?
                    WHERE trace=? AND status='running'""", ("服务中断，可重试", row["trace"]))
        rows = con.execute("SELECT scope,trace,status,error,result FROM mv_operations WHERE record_id=?", (record_id,))
        return {row["scope"]: {**dict(row), "result": json.loads(row["result"]) if row["result"] else None}
                for row in rows}


def claim_operation(store, owner, scope, trace, expected):
    # Reconcile a worker that stopped while its model request was in flight.
    operations(store, owner)
    with store.connect() as con:
        con.execute("BEGIN IMMEDIATE")
        if not con.execute("SELECT 1 FROM mv_records WHERE id=?", (owner,)).fetchone():
            raise KeyError("找不到 MV 制作记录")
        previous = con.execute("SELECT trace,status FROM mv_operations WHERE record_id=? AND scope=?",
                               (owner, scope)).fetchone()
        if previous and (previous["status"] == "running" or
                         (expected is not None and expected != previous["trace"])):
            return previous["trace"]
        con.execute("INSERT OR REPLACE INTO mv_operations VALUES (?,?,?,'running',NULL,NULL)",
                    (owner, scope, trace))
    return None


def finish_operation(store, trace, summary):
    with store.connect() as con:
        con.execute("UPDATE mv_operations SET status='succeeded', result=? WHERE trace=?",
                    (json.dumps(summary, ensure_ascii=False), trace))


def fail_operation(store, trace, error):
    with store.connect() as con:
        con.execute("UPDATE mv_operations SET status='failed', error=? WHERE trace=? AND status='running'",
                    (error, trace))


def get_record(store, record_id, version):
    with store.connect() as con:
        con.execute("BEGIN")
        record = con.execute("SELECT id,name,created_at FROM mv_records WHERE id=?", (record_id,)).fetchone()
        if not record:
            raise KeyError("找不到 MV 制作记录")
        versions = [dict(row) for row in con.execute(
            "SELECT number, created_at FROM mv_versions WHERE record_id=? ORDER BY number DESC", (record_id,))]
        number = version or versions[0]["number"]
        selected = con.execute("SELECT snapshot FROM mv_versions WHERE record_id=? AND number=?",
                               (record_id, number)).fetchone()
        if not selected:
            raise KeyError("找不到该分镜版本")
        snapshot = json.loads(selected[0])
        attach_listening(store, snapshot)
        return {**dict(record), "versions": versions, "number": number, "snapshot": snapshot}


def read_board(con, owner, version):
    row = con.execute("SELECT snapshot FROM mv_versions WHERE record_id=? AND number=?", (owner, version)).fetchone()
    if not row:
        raise KeyError("找不到分镜版本")
    return json.loads(row[0])


def save_board(con, owner, version, board):
    con.execute("UPDATE mv_versions SET snapshot=? WHERE record_id=? AND number=?",
                (json.dumps(board, ensure_ascii=False), owner, version))


def replace_board_image(store, owner, version, slot, body, limit):
    mime, data = uploaded_frame(body.data)
    if len(data) > limit * 1024**2:
        raise ValueError("参考图超过模型输入上限")
    try:
        with Image.open(io.BytesIO(data), formats=("JPEG", "PNG", "WEBP")) as image:
            if Image.MIME[image.format] != mime:
                raise ValueError("图片格式与文件类型不符")
            image.verify()
    except (OSError, SyntaxError, Image.DecompressionBombError) as exc:
        raise ValueError("无法读取参考图，请重新选择图片") from exc
    with store.connect() as con:
        con.execute("BEGIN IMMEDIATE")
        digest=store.save_mv_media(con,owner,mime,data,body.name)
        replacement={"name":body.name,"url":f"/api/mv/records/{owner}/media/{digest}"}
        board = read_board(con, owner, version)
        if not 1 <= slot <= len(board["images"]):
            raise ValueError("参考图编号无效")
        original = board["images"][slot - 1]
        affected = [i for i,c in enumerate(board["clips"]) if str(slot) not in c.get("image_overrides", {})
                    and slot not in c.get("excluded_images", [])]
        if getattr(body, "expected_shots", None) is not None and affected != body.expected_shots:
            raise ValueError("引用镜头已变更，请重新打开")
        if original["url"] != replacement["url"]:
            if original["url"] != body.expected_url:
                raise ValueError("这张参考图已更新，请重新打开后核对")
            history = board.setdefault("image_history", {}).setdefault(str(slot), [])
            if not any(item["url"] == original["url"] for item in history):
                history.append(original)
            board["images"][slot - 1] = replacement
            sizes = dict(con.execute("SELECT digest,length(content) FROM mv_media WHERE record_id=?", (owner,)))
            def check_size(images):
                if sum(sizes.get(img["url"].rsplit("/", 1)[-1],0) for img in images) > limit * 1024**2:
                    raise ValueError("替换后参考图总大小超过模型输入上限，请缩小图片")
            check_size(board["images"])
            for i, clip in enumerate(board["clips"]):
                if str(slot) not in clip.get("image_overrides", {}):
                    check_size(clip_inputs(board, i)["images"])
                # Even a custom slot can be restored to the shared image in an open editor.
                clip["edit_number"] = clip.get("edit_number", 0) + 1
            legacy = con.execute("""SELECT id, request FROM jobs WHERE kind='video_generation'
                AND json_extract(request,'$.mv_record_id')=? AND json_extract(request,'$.version')=?
                AND json_extract(request,'$.clip_inputs') IS NULL AND json_extract(request,'$.upscale_of') IS NULL""",
                (owner, version)).fetchall()
            for row in legacy:
                request = json.loads(row["request"])
                request["clip_inputs"] = legacy_clip_inputs(board, request["clip_index"])
                con.execute("UPDATE jobs SET request=? WHERE id=?", (json.dumps(request, ensure_ascii=False), row["id"]))
            save_board(con, owner, version, board)
        return {key: board[key] for key in ("images", "clips", "image_history") if key in board}


def edit_clip(store, owner, version, index, body, limit, *, opening=None):
    with store.connect() as con:
        con.execute("BEGIN IMMEDIATE")
        board = read_board(con, owner, version)
        clip = get_clip(board, index)
        if clip.get("edit_number", 0) != body.expected:
            raise ValueError("此镜已在其他页面修改，请重新打开后编辑")
        current = clip_inputs(board, index)
        count = reference_count(len(current["images"]), body.images, body.image_count, len(board["images"]))
        excluded = current.get("excluded_images", []) if body.excluded_images is None else sorted(set(body.excluded_images))
        validate_excluded_images(excluded, count)
        validate_prompt(body.prompt, clip, count, excluded)
        if opening is not None:
            clip.setdefault("plan", {})["opening"] = opening
        if body.prompt.strip() != current["prompt"]:
            if "script_version" in board:
                sync_vocal_revision(clip, body.prompt)
            clip.setdefault("revisions", []).append(body.prompt.strip())
        if body.excluded_images is not None:
            clip["excluded_images"] = excluded
        overrides = clip.setdefault("image_overrides", {})
        for slot in range(count + 1, len(current["images"]) + 1):
            overrides.pop(str(slot), None)
        for slot, image in body.images.items():
            if image is None:
                if slot > len(board["images"]):
                    raise ValueError("新增参考图没有对应的整版图")
                overrides.pop(str(slot), None)
                continue
            mime, data = uploaded_frame(image.data)
            digest=store.save_mv_media(con,owner,mime,data,image.name)
            overrides[str(slot)] = {"name": image.name, "url": f"/api/mv/records/{owner}/media/{digest}"}
        sizes = []
        for slot,image in enumerate(clip_inputs(board,index)["images"],1):
            if slot in excluded:
                continue
            row=con.execute("SELECT length(content) FROM mv_media WHERE record_id=? AND digest=?",
                            (owner,image["url"].rsplit("/",1)[-1])).fetchone()
            if not row:
                raise ValueError(f"图 {slot} 缺失资产，请重新选图或取消选用")
            sizes.append(row[0])
        if sum(sizes) > limit * 1024**2:
            raise ValueError("本镜参考图总大小超过模型输入上限")
        clip["edit_number"] = body.expected + 1
        save_board(con, owner, version, board)
        return clip


def adopt_video(store, owner, version, index, job_id, *, expected=None, clear=False):
    with store.connect() as con:
        con.execute("BEGIN IMMEDIATE")
        board = read_board(con, owner, version)
        clip = get_clip(board, index)
        if clear:
            if clip.get("selected_video") not in (None, job_id):
                raise ValueError("其他页签已更换选用的成片，请核对后重试")
            clip.pop("selected_video", None)
            save_board(con, owner, version, board)
            return {"selected_video": None}
        job = con.execute("SELECT request FROM jobs WHERE id=? AND kind='video_generation' AND status='succeeded'",
                          (job_id,)).fetchone()
        req = json.loads(job[0]) if job else {}
        if req.get("upscale_of") or (req.get("mv_record_id"), req.get("version"), req.get("clip_index")) != (owner, version, index):
            raise ValueError("请选择本镜已成功的成片")
        if expected is not None and (clip.get("selected_video") or "") not in (expected, job_id):
            raise ValueError("其他页签已选用另一条成片，请核对后再选用")
        clip["selected_video"] = job_id
        save_board(con, owner, version, board)
        return {"selected_video": job_id}


def require_record(store, record_id):
    with store.connect() as con:
        if not con.execute("SELECT 1 FROM mv_records WHERE id=?", (record_id,)).fetchone():
            raise KeyError("找不到 MV 制作记录")


def video_jobs(store, record_id, version):
    with store.connect() as con:
        rows = con.execute("""SELECT * FROM jobs WHERE kind='video_generation'
            AND json_extract(request,'$.mv_record_id')=? AND json_extract(request,'$.version')=?
            ORDER BY created_at DESC, rowid DESC""", (record_id, version))
        takes, upscales = [], {}
        for row in rows:
            job = decode_job(row)
            source = job["request"].get("upscale_of")
            if source:
                upscales.setdefault(source, {}).setdefault(job["request"]["scale"], job)
            else:
                takes.append(job)
        for take in takes:
            if take["id"] in upscales:
                variants = list(upscales[take["id"]].values())
                take["upscale"] = variants[0]
                if len(variants) > 1:
                    take["upscales"] = variants
        return takes


def upscale_spec(store, app, record_id, version, clip_index, job_id, scale=None):
    with store.connect() as con:
        store.mv_take(con, record_id, version, clip_index, job_id)
    path = store.resolve(f"jobs/{job_id}/result.mp4")
    if not path.is_file():
        raise KeyError("来源成片文件不存在")
    if path.stat().st_size >= 32 * 1024**2:
        raise ValueError("来源成片超过超分服务的 32 MiB 上传上限")
    info = media.probe(path, app)
    width, height = info["width"], info["height"]
    if scale is None:
        short, long = sorted((width, height))
        target = 1080 if short < 1080 else 2160
        scale = min(8, target / short) if short < target else 2
        pixels = long * scale
        if round(pixels) % 2:
            odd = round(pixels)
            # Cross the closer rounding boundary while keeping the short edge at its target.
            scale = (odd + (0.500001 if pixels >= odd else -0.500001)) / long
    target_width, target_height = round(width * scale), round(height * scale)
    if min(target_width, target_height) < 2 or target_width % 2 or target_height % 2:
        raise ValueError(f"目标尺寸 {target_width} × {target_height} 无法编码。宽高须为正偶数，请调整倍率。")
    return {"width": width, "height": height, "target_width": target_width,
            "target_height": target_height, "scale": scale}


def set_sequence_video(store, record_id, version, clip_index, job_id, video_id):
    with store.connect() as con:
        con.execute("BEGIN IMMEDIATE")
        request = store.mv_take(con, record_id, version, clip_index, job_id)
        if video_id == job_id:
            request.pop("sequence_video", None)
        else:
            if not con.execute("""SELECT 1 FROM jobs WHERE id=? AND status='succeeded'
                AND json_extract(request,'$.upscale_of')=?""", (video_id, job_id)).fetchone():
                raise ValueError("请选择此成片已完成的超分版")
            request["sequence_video"] = video_id
        con.execute("UPDATE jobs SET request=? WHERE id=?", (json.dumps(request, ensure_ascii=False), job_id))
        return {"sequence_video": video_id}


def delete_clip_video(store, record_id, version, clip_index, job_id):
    trash = store.root / ".trash" / identifier("delete")
    with store.connect() as con:
        con.execute("BEGIN IMMEDIATE")
        store.mv_take(con, record_id, version, clip_index, job_id)
        children = con.execute("SELECT id,status FROM jobs WHERE json_extract(request,'$.upscale_of')=?",
                               (job_id,)).fetchall()
        if any(row["status"] in ("queued", "running") for row in children):
            raise ValueError("此成片正在超分，请等待任务完成后再删除")
        ids = [job_id, *(row["id"] for row in children)]
        folders = [store.resolve("jobs/" + item) for item in ids]
        if any(folder.parent != (store.root / "jobs").resolve() for folder in folders):
            raise ValueError("成片目录无效")
        con.executemany("DELETE FROM jobs WHERE id=?", [(item,) for item in ids])
        board = read_board(con, record_id, version)
        clip = get_clip(board, clip_index)
        if clip.get("selected_video") == job_id:
            del clip["selected_video"]
            save_board(con, record_id, version, board)
        moved = []
        try:
            for folder in folders:
                if folder.exists():
                    trash.mkdir(parents=True, exist_ok=True)
                    folder.rename(trash / folder.name)
                    moved.append(folder)
            con.commit()
        except BaseException as exc:
            for folder in reversed(moved):
                (trash / folder.name).rename(folder)
            if trash.is_dir():
                trash.rmdir()
            if isinstance(exc, OSError):
                raise ValueError("成片文件正被占用，请关闭播放或下载后重试") from exc
            raise
    if trash.exists():
        try:
            shutil.rmtree(trash)
        except OSError:
            return {"cleanup_pending": True}
    return {"deleted": True}


def rename_record(store, record_id, name, *, expected=None):
    name = name.strip()
    if not name:
        raise ValueError("请填写记录名称")
    with store.connect() as con:
        if not con.execute("""UPDATE mv_records SET name=? WHERE id=? AND (? IS NULL OR name IN (?,?))""",
                           (name, record_id, expected, expected, name)).rowcount:
            if con.execute("SELECT 1 FROM mv_records WHERE id=?", (record_id,)).fetchone():
                raise ValueError("名称已在其他页签修改，请重新打开名称编辑后再保存")
            raise KeyError("找不到 MV 制作记录")
    return {"name": name}


def delete_record(store, record_id, *, version=None, delete_if_last=False):
    operations(store, record_id)
    next_version = None
    with store.connect() as con:
        con.execute("BEGIN IMMEDIATE")
        if con.execute("SELECT 1 FROM mv_batches WHERE owner=? AND state='running' AND (? IS NULL OR version=?)",
                       (record_id, version, version)).fetchone():
            raise ValueError("批量生成正在执行，请等待队列结束")
        if con.execute("""SELECT 1 FROM mv_operations WHERE record_id=? AND status='running'
            AND (? IS NULL OR scope='version' OR scope=? OR scope LIKE ?)""",
            (record_id, version, f"listening/{version}", f"rewrite/{version}/%")).fetchone():
            raise ValueError("相关分镜任务正在运行，请稍后删除")
        if version is not None:
            con.execute("""DELETE FROM mv_operations WHERE record_id=? AND (scope=? OR scope LIKE ?
                OR (scope='version' AND json_extract(result,'$.number')=?))""",
                (record_id, f"listening/{version}", f"rewrite/{version}/%", version))
            removed = con.execute("DELETE FROM mv_versions WHERE record_id=? AND number=?", (record_id, version))
            if not removed.rowcount:
                raise KeyError("找不到该分镜版本")
            next_version = con.execute("SELECT MAX(number) FROM mv_versions WHERE record_id=?",
                                       (record_id,)).fetchone()[0]
            if next_version is None and not delete_if_last:
                raise ValueError("当前只剩最后一个分镜版本，请刷新后确认删除整条制作记录")
        job_version = version if next_version is not None else None
        jobs = con.execute("""SELECT id,status FROM jobs WHERE json_extract(request,'$.mv_record_id')=?
            AND (? IS NULL OR json_extract(request,'$.version')=?)""", (record_id, job_version, job_version)).fetchall()
        if any(job["status"] in ("queued", "running") for job in jobs):
            raise ValueError("请等待相关视频任务完成后再删除")
        folders = [store.resolve("jobs/" + job["id"]) for job in jobs]
        if any(folder.parent != (store.root / "jobs").resolve() for folder in folders):
            raise ValueError("成片目录无效")
        con.executemany("DELETE FROM jobs WHERE id=?", [(job["id"],) for job in jobs])
        if next_version is not None:
            con.execute("""WITH used(url) AS (
                SELECT j.value FROM mv_versions v, json_tree(v.snapshot) j
                    WHERE v.record_id=? AND j.key='url'
                UNION SELECT j.value FROM jobs t, json_tree(t.request) j
                    WHERE json_extract(t.request,'$.mv_record_id')=? AND j.key='url')
                DELETE FROM mv_media WHERE record_id=? AND '/api/mv/records/' || record_id || '/media/' || digest
                    NOT IN (SELECT url FROM used)""", (record_id, record_id, record_id))
        elif not con.execute("DELETE FROM mv_records WHERE id=?", (record_id,)).rowcount:
            raise KeyError("找不到 MV 制作记录")
    store.prune_media()
    pending = False
    for folder in folders:
        if folder.is_dir():
            try:
                shutil.rmtree(folder)
            except OSError:
                pending = True
    if next_version is None:
        traces = store.resolve("mv-calls/" + record_id)
        for trace in traces.glob("mvtrace_*"):
            # A version request already in flight may still need its diagnostics after deletion.
            with process_lock(trace / "active.lock") as idle:
                if not idle:
                    continue
            try:
                shutil.rmtree(trace)
            except OSError:
                pending = True
    return {"deleted": True, "next_version": next_version, "cleanup_pending": pending}


def media_source(store, record_id, digest, *, load=True):
    """(mime, file path or None, bytes or None): songs saved since the media/ folder are files.
    With load=False a stored item is only looked up, so a revalidation costs no read or hash."""
    with store.connect() as con:
        row = con.execute("""SELECT m.mime, f.path FROM mv_media m LEFT JOIN mv_media_files f
            USING(record_id, digest) WHERE m.record_id=? AND m.digest=?""", (record_id, digest)).fetchone()
    if not row:
        raise KeyError("缺失资产：找不到此版本的素材")
    if row["path"]:
        return row["mime"], store.media_file(row["path"]), None
    if not load:
        return row["mime"], None, None
    mime, content = get_media(store, record_id, digest)
    return mime, None, content


def get_media(store, record_id, digest):
    with store.connect() as con:
        row = con.execute("""SELECT m.mime, m.content, f.path FROM mv_media m LEFT JOIN mv_media_files f
            USING(record_id, digest) WHERE m.record_id=? AND m.digest=?""", (record_id, digest)).fetchone()
        if not row:
            raise KeyError("缺失资产：找不到此版本的素材")
        if row["path"]:
            return row["mime"], store.media_file(row["path"]).read_bytes()
        expected = digest
        if row["mime"].startswith("image/") and hasattr(store,"catalog"):
            key=f"/api/mv/records/{record_id}/media/{digest}"
            if con.execute("SELECT 1 FROM picture_sources WHERE source=?",(key,)).fetchone():
                meta,_ = store.catalog.bytes(con,key)
                expected=meta["digest"]
        if row["mime"].startswith("image/") and hashlib.sha256(row["content"]).hexdigest()!=expected:
            raise ValueError("缺失资产：参考图内容已损坏")
        return row["mime"], row["content"]

def frame_sources(store, record_id):
    with store.connect() as con:
        return [dict(row) for row in con.execute("""SELECT id, created_at,
            json_extract(request,'$.version') AS version, json_extract(request,'$.clip_index') AS clip_index
            FROM jobs WHERE kind='video_generation' AND status='succeeded'
            AND json_extract(request,'$.upscale_of') IS NULL
            AND json_extract(request,'$.mv_record_id')=? ORDER BY created_at DESC,rowid DESC""", (record_id,))]


def extract_frame(store, app, owner, job_id, edge, *, thumbnail=False):
    job = store.job(job_id)
    if job["status"] != "succeeded" or job["request"].get("upscale_of") or job["request"].get("mv_record_id") != owner:
        raise KeyError("找不到该记录的来源成片")
    path = store.resolve(f"jobs/{job_id}/result.mp4")
    args = media.ffmpeg_input(path, app)
    filters = []
    if edge == "last_frame":
        count = media.run([app.ffprobe, "-v", "error", "-select_streams", "v:0", "-count_frames",
                           "-show_entries", "stream=nb_read_frames", "-of", "csv=p=0", str(path)])
        filters.append(f"select=eq(n\\,{int(count.strip()) - 1})")
    if thumbnail:
        filters.append("scale=320:180:force_original_aspect_ratio=decrease")
        args += ["-q:v", "4"]
    if filters:
        args += ["-vf", ",".join(filters)]
    data = media.run(args + ["-map", "0:v:0", "-frames:v", "1", "-c:v", "mjpeg" if thumbnail else "png",
                             "-f", "image2pipe", "pipe:1"])
    if not data:
        raise ValueError("无法读取成片画面")
    return job, data


def uploaded_frame(uri):
    header, _, encoded = uri.partition(",")
    if header not in ("data:image/png;base64", "data:image/jpeg;base64", "data:image/webp;base64"):
        raise ValueError("请选择 PNG、JPEG 或 WebP 图片")
    data = base64.b64decode(encoded, validate=True)
    if not data:
        raise ValueError("图片为空")
    return header[5:-7], data
