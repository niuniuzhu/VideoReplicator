"""A reader-local, rebuildable index of global call summaries."""
import json
import os
import stat
from pathlib import Path
from threading import Lock
from typing import NamedTuple


if os.name == "nt":
    # Windows DirEntry.stat exposes creation time instead of metadata change time.
    from ._win_file_versions import file_versions
else:
    def file_versions(directory):
        versions = {}
        with os.scandir(directory) as files:
            for entry in files:
                if entry.name.endswith(".json"):
                    info = entry.stat()
                    if not stat.S_ISREG(info.st_mode) or not info.st_ino:
                        raise OSError("File has no reliable local version")
                    versions[entry.name] = (info.st_mtime_ns, info.st_ctime_ns, info.st_size, info.st_dev, info.st_ino)
        return versions


_MISSING = object()


class CallSummary(NamedTuple):
    owner: Path
    started_at: str
    status: str
    is_poll: bool
    payload: bytes | dict

    @classmethod
    def from_entry(cls, owner, entry, payload=None):
        return cls(owner, entry.get("started_at", _MISSING), entry["status"],
                   entry.get("role") == "video" and entry.get("tag") == "poll",
                   entry if payload is None else payload)

    def sort_time(self):
        if self.started_at is _MISSING:
            raise KeyError("started_at")
        return self.started_at

    def item(self, status):
        # Only materialize the requested page. Callers may mutate nested fields.
        item = json.loads(self.payload) if isinstance(self.payload, bytes) else self.payload.copy()
        item.update(status=status, job_id=self.owner.name)
        if self.owner.name.startswith("mvtrace_"):
            item["mv_record_id"] = self.owner.parent.name
        return item


def versions_or_empty(directory):
    try:
        return file_versions(directory)
    except (FileNotFoundError, NotADirectoryError):
        if directory.is_dir():
            raise  # A child disappeared during enumeration. Use the normal scan.
        return {}


def index_owner(owner, previous):
    full = versions_or_empty(owner / "calls")
    summaries = {os.path.normcase(name): (name, version) for name, version in
                 versions_or_empty(owner / "call-summaries").items()}
    current = {}
    for name, version in full.items():
        summary = summaries.get(os.path.normcase(name))
        use_summary = summary is not None and summary[1][0] >= version[0]
        stamp = (use_summary, summary[1] if use_summary else version)
        cached = previous.get(name)
        if cached is not None and cached[0] == stamp:
            current[name] = cached
            continue
        path = owner / "call-summaries" / summary[0] if use_summary else owner / "calls" / name
        try:
            raw = path.read_bytes()
            entry = json.loads(raw.decode("utf-8"))
            if not use_summary:
                entry.pop("request", None)
                entry.pop("response", None)
                raw = json.dumps(entry, separators=(",", ":")).encode()
            if "status" in entry:
                current[name] = (stamp, CallSummary.from_entry(owner, entry, raw))
        except FileNotFoundError:
            continue
    return current


class CallIndex:
    def __init__(self):
        self._owners = {}
        self._lock = Lock()

    def rows(self, owners, scan):
        rows = []
        with self._lock:
            updated = {}
            for owner in owners:
                try:
                    group = index_owner(owner, self._owners.get(owner, {}))
                except OSError:
                    # Unsupported filesystem, reparse point or restricted directory.
                    rows.extend(CallSummary.from_entry(owner, entry) for entry in scan(owner) if "status" in entry)
                    continue
                rows.extend(row for _, row in group.values())
                updated[owner] = group
            self._owners = updated
        return rows
