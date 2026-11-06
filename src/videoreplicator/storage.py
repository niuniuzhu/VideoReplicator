from contextlib import contextmanager
from datetime import datetime, timezone
import json
import os
from pathlib import Path
import sqlite3
import uuid


def identifier(prefix):
    return f"{prefix}_{uuid.uuid4().hex}"


def now():
    return datetime.now(timezone.utc).isoformat()


def decode_job(row):
    """Convert a database row to the job shape shared by all callers."""
    return {**dict(row), "request": json.loads(row["request"])}


def write_json(path, value):
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_suffix(path.suffix + ".tmp")
    temporary.write_text(json.dumps(value, ensure_ascii=False, indent=2), encoding="utf-8")
    temporary.replace(path)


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
                CREATE TABLE IF NOT EXISTS jobs (
                    id TEXT PRIMARY KEY, kind TEXT NOT NULL, status TEXT NOT NULL,
                    created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
                    progress TEXT NOT NULL, request TEXT NOT NULL,
                    result_id TEXT, error TEXT, retry_of TEXT
                );
            """)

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
            con.execute("INSERT INTO records VALUES (?, ?, ?, ?, ?)",
                        (record["id"], kind, parent_id, record["created_at"], json.dumps(record, ensure_ascii=False)))
        return record

    def get(self, record_id, kind=None):
        with self.connect() as con:
            row = con.execute("SELECT payload FROM records WHERE id=?", (record_id,)).fetchone()
        if not row:
            raise KeyError(f"找不到记录 {record_id}")
        record = json.loads(row[0])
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

    def enqueue(self, kind, request, retry_of=None):
        job_id = identifier("job")
        stamp = now()
        with self.connect() as con:
            if kind == "rewrite":
                con.execute("BEGIN IMMEDIATE")
                if not con.execute("SELECT id FROM records WHERE id=? AND kind='analysis'", (request["analysis_id"],)).fetchone():
                    raise KeyError("分析结果不存在")
                if con.execute("SELECT id FROM jobs WHERE kind='rewrite' AND json_extract(request, '$.analysis_id')=? AND status IN ('queued','running')", (request["analysis_id"],)).fetchone():
                    raise ValueError("此分析结果已有等待或执行中的分镜生成任务")
            con.execute("INSERT INTO jobs VALUES (?, ?, 'queued', ?, ?, '', ?, NULL, NULL, ?)",
                        (job_id, kind, stamp, stamp, json.dumps(request, ensure_ascii=False), retry_of))
        return self.job(job_id)

    def storyboard_jobs(self, analysis_id):
        self.get(analysis_id, "analysis")
        with self.connect() as con:
            rows = con.execute("SELECT * FROM jobs WHERE kind='rewrite' AND json_extract(request, '$.analysis_id')=? ORDER BY created_at DESC, id DESC", (analysis_id,)).fetchall()
        return [decode_job(row) for row in rows]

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

    def update_job(self, job_id, **values):
        if not set(values) <= {"status", "progress", "result_id", "error"}:
            raise ValueError("Invalid job update")
        values["updated_at"] = now()
        with self.connect() as con:
            con.execute("UPDATE jobs SET " + ", ".join(f"{k}=?" for k in values) + " WHERE id=?",
                        (*values.values(), job_id))

    def next_job(self):
        # Called only while holding the process lock: no other worker can be running.
        with self.connect() as con:
            con.execute("UPDATE jobs SET status='interrupted', error=?, updated_at=? WHERE status='running'",
                        ("上次执行中断，可重试。", now()))
            row = con.execute("SELECT id FROM jobs WHERE status='queued' ORDER BY created_at LIMIT 1").fetchone()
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

    def new_round(self, video_id):
        with self.connect() as con:
            con.execute("BEGIN IMMEDIATE")
            row = con.execute("SELECT payload FROM records WHERE id=? AND kind='video'", (video_id,)).fetchone()
            if not row:
                raise KeyError("视频不存在")
            active = con.execute("SELECT id FROM jobs WHERE kind='analyze' AND json_extract(request, '$.video_id')=? AND status IN ('queued','running')", (video_id,)).fetchone()
            if active:
                raise ValueError("此视频已有等待或执行中的分析轮次")
            video = json.loads(row[0])
            count = con.execute("SELECT count(*) FROM jobs WHERE kind='analyze' AND json_extract(request, '$.video_id')=?", (video_id,)).fetchone()[0]
            number = max(video.get("round_counter", 0), count) + 1
            video["round_counter"] = number
            con.execute("UPDATE records SET payload=? WHERE id=?", (json.dumps(video, ensure_ascii=False), video_id))
            job_id, stamp = identifier("job"), now()
            request = json.dumps({"video_id": video_id, "round_number": number})
            con.execute("INSERT INTO jobs VALUES (?, 'analyze', 'queued', ?, ?, '', ?, NULL, NULL, NULL)", (job_id, stamp, stamp, request))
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
            active = con.execute("SELECT id FROM jobs WHERE kind='analyze' AND json_extract(request, '$.video_id')=? AND status IN ('queued','running')", (video_id,)).fetchone()
            if active:
                raise ValueError("此视频已有等待或执行中的分析轮次")
            con.execute("UPDATE jobs SET status='queued', error=NULL, progress='等待继续分析', updated_at=? WHERE id=?", (now(), job_id))
        return self.job(job_id)

    def video_page(self, page=1, page_size=12):
        if page < 1 or not 1 <= page_size <= 48:
            raise ValueError("分页参数无效")
        with self.connect() as con:
            total = con.execute("SELECT count(*) FROM records WHERE kind='video'").fetchone()[0]
            pages = max(1, (total + page_size - 1) // page_size)
            page = min(page, pages)
            rows = con.execute("SELECT payload FROM records WHERE kind='video' ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?", (page_size, (page - 1) * page_size)).fetchall()
        items = []
        for row in rows:
            item = json.loads(row[0])
            rounds = self.rounds(item["id"])
            item["round_count"] = len(rounds)
            item["analysis_status"] = rounds[0]["status"] if rounds else "not_started"
            item["busy"] = any(r["status"] in ("queued", "running") for r in rounds)
            items.append(item)
        return {"items": items, "total": total, "page": page, "page_size": page_size, "pages": pages}

    def calls(self, job_id=None, page=1, page_size=20):
        if page < 1 or not 1 <= page_size <= 100:
            raise ValueError("分页参数无效")
        if job_id:
            self.job(job_id)
        pattern = f"jobs/{job_id}/calls/*.json" if job_id else "jobs/*/calls/*.json"
        entries = []
        for path in self.root.glob(pattern):
            item = json.loads(path.read_text(encoding="utf-8"))
            item["job_id"] = path.parent.parent.name
            if item["status"] == "running" and self.job(item["job_id"])["status"] not in ("running", "queued"):
                item["status"] = "interrupted"
            entries.append({k: v for k, v in item.items() if k not in ("request", "response")})
        entries.sort(key=lambda x: x["started_at"], reverse=True)
        total = len(entries)
        pages = max(1, (total + page_size - 1) // page_size)
        page = min(page, pages)
        return {"items": entries[(page - 1) * page_size:page * page_size], "total": total, "page": page, "pages": pages}

    def resolve(self, relative):
        path = (self.root / relative).resolve()
        if not path.is_relative_to(self.root.resolve()):
            raise ValueError("文件路径超出数据目录")
        return path

    def relative(self, path):
        return Path(path).resolve().relative_to(self.root.resolve()).as_posix()
