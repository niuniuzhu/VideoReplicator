"""Persistence and lifecycle of MV records, version snapshots and their media."""
import base64
import hashlib
import io
import json
from pathlib import Path
import shutil
import wave

from . import media
from .music_listening import saved_analysis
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


def save_version(store, record_id, request, clips, max_upload_mb, *, create=False):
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

        def save_media(data, media_type, name):
            digest = hashlib.sha256(data).hexdigest()
            con.execute("INSERT OR IGNORE INTO mv_media VALUES (?,?,?,?)", (record_id, digest, media_type, data))
            return {"name": name, "url": f"/api/mv/records/{record_id}/media/{digest}"}

        song = save_media(audio, mime, request.song_name)
        images = []
        for i, uri in enumerate(request.images):
            header, encoded = uri.split(",", 1)
            name = request.image_names[i] if i < len(request.image_names) else f"参考图 {i+1}"
            images.append(save_media(base64.b64decode(encoded, validate=True), header[5:-7], name))
        snapshot = {"strategy": request.strategy, "song": song, "images": images, "instruction": request.instruction,
                    "duration": request.duration, "max_shot": request.max_shot, "seed": request.seed,
                    "clips": clips, "prompt": "\n".join(c["prompt"] for c in clips)}
        con.execute("INSERT INTO mv_versions VALUES (?,?,?,?)",
                    (record_id, number, stamp, json.dumps(snapshot, ensure_ascii=False)))
    snapshot["music_listening"] = saved_analysis(store.root, song["url"].split("/")[-1])
    return {"record_id": record_id, "number": number, **snapshot}


def list_records(store):
    with store.connect() as con:
        return [dict(row) for row in con.execute("""
            SELECT r.id, r.name, r.created_at, COUNT(v.number) AS versions, MAX(v.created_at) AS updated_at
            FROM mv_records r JOIN mv_versions v ON v.record_id=r.id
            GROUP BY r.id ORDER BY updated_at DESC, r.id DESC""")]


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
        snapshot["music_listening"] = saved_analysis(store.root, snapshot["song"]["url"].split("/")[-1])
        return {**dict(record), "versions": versions, "number": number, "snapshot": snapshot}


def require_record(store, record_id):
    with store.connect() as con:
        if not con.execute("SELECT 1 FROM mv_records WHERE id=?", (record_id,)).fetchone():
            raise KeyError("找不到 MV 制作记录")


def video_jobs(store, record_id, version):
    with store.connect() as con:
        rows = con.execute("""SELECT * FROM jobs WHERE kind='video_generation'
            AND json_extract(request,'$.mv_record_id')=? AND json_extract(request,'$.version')=?
            ORDER BY created_at DESC, rowid DESC""", (record_id, version))
        return [decode_job(row) for row in rows]


def delete_clip_video(store, record_id, version, clip_index, job_id):
    trash = store.root / ".trash" / identifier("delete")
    folder = store.resolve("jobs/" + job_id)
    if folder.parent != (store.root / "jobs").resolve():
        raise ValueError("成片目录无效")
    with store.connect() as con:
        con.execute("BEGIN IMMEDIATE")
        removed = con.execute("""DELETE FROM jobs WHERE id=? AND kind='video_generation' AND status='succeeded'
            AND json_extract(request,'$.mv_record_id')=? AND json_extract(request,'$.version')=?
            AND json_extract(request,'$.clip_index')=?""", (job_id, record_id, version, clip_index))
        if not removed.rowcount:
            raise KeyError("找不到此分镜的指定成片")
        if folder.exists():
            trash.parent.mkdir(exist_ok=True)
            try:
                folder.rename(trash)
            except OSError as exc:
                raise ValueError("成片文件正被占用，请关闭播放或下载后重试") from exc
        try:
            con.commit()
        except BaseException:
            if trash.exists():
                trash.rename(folder)
            raise
    if trash.exists():
        try:
            shutil.rmtree(trash)
        except OSError:
            return {"cleanup_pending": True}
    return {"deleted": True}


def rename_record(store, record_id, name):
    name = name.strip()
    if not name:
        raise ValueError("请填写记录名称")
    with store.connect() as con:
        if not con.execute("UPDATE mv_records SET name=? WHERE id=?", (name, record_id)).rowcount:
            raise KeyError("找不到 MV 制作记录")
    return {"name": name}


def delete_record(store, record_id, *, version=None, delete_if_last=False):
    next_version = None
    with store.connect() as con:
        con.execute("BEGIN IMMEDIATE")
        if version is not None:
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


def get_media(store, record_id, digest):
    with store.connect() as con:
        row = con.execute("SELECT mime, content FROM mv_media WHERE record_id=? AND digest=?",
                          (record_id, digest)).fetchone()
        if not row:
            raise KeyError("找不到此版本的素材")
        return row["mime"], row["content"]

def frame_sources(store, record_id):
    with store.connect() as con:
        return [dict(row) for row in con.execute("""SELECT id, created_at,
            json_extract(request,'$.version') AS version, json_extract(request,'$.clip_index') AS clip_index
            FROM jobs WHERE kind='video_generation' AND status='succeeded'
            AND json_extract(request,'$.mv_record_id')=? ORDER BY created_at DESC,rowid DESC""", (record_id,))]


def extract_frame(store, app, owner, job_id, edge):
    job = store.job(job_id)
    if job["status"] != "succeeded" or job["request"].get("mv_record_id") != owner:
        raise KeyError("找不到该记录的来源成片")
    path = store.resolve(f"jobs/{job_id}/result.mp4")
    args = media.ffmpeg_input(path, app)
    if edge == "last_frame":
        count = media.run([app.ffprobe, "-v", "error", "-select_streams", "v:0", "-count_frames",
                           "-show_entries", "stream=nb_read_frames", "-of", "csv=p=0", str(path)])
        args += ["-vf", f"select=eq(n\\,{int(count.strip()) - 1})"]
    data = media.run(args + ["-map", "0:v:0", "-frames:v", "1", "-c:v", "png", "-f", "image2pipe", "pipe:1"])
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
