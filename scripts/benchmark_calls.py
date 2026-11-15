"""Measure Store.calls on an isolated fixture. Run with --create once, then reuse the directory."""
import argparse
from datetime import datetime, timedelta, timezone
import hashlib
import json
from pathlib import Path
from statistics import median
import subprocess
import sys
import tempfile
from time import perf_counter
from unittest.mock import patch

from videoreplicator.call_index import CallSummary
from videoreplicator.storage import Store


def create_fixture(root, count):
    root.mkdir(parents=True, exist_ok=False)
    store = Store(root)
    first_job = None
    epoch = datetime(2026, 1, 1, tzinfo=timezone.utc)
    owners = count // 100
    for owner in range(owners):
        if owner % 10 == 9:
            folder = root / "mv-calls" / f"mv_{owner}" / f"mvtrace_{owner}"
        else:
            job = store.enqueue("analyze", {"video_id": f"video_{owner}"})
            folder = root / "jobs" / job["id"]
            first_job = first_job or job["id"]
        calls, summaries = folder / "calls", folder / "call-summaries"
        calls.mkdir(exist_ok=True, parents=True)
        summaries.mkdir()
        for index in range(100):
            seq = owners * index + owner
            name = f"call_{seq:05d}"
            entry = {"id": name, "role": "video", "model": "fixture",
                     "tag": "submit" if index % 5 == 0 else "poll",
                     "status": "failed" if seq % 13 == 0 else "succeeded",
                     "started_at": (epoch + timedelta(seconds=seq)).isoformat()}
            full = dict(entry, request={"prompt": "x" * 2048}, response={"text": "y" * 2048})
            (calls / (name + ".json")).write_text(json.dumps(full), encoding="utf-8")
            if seq % 10:  # Include legacy records without the optional summary.
                (summaries / (name + ".json")).write_text(json.dumps(entry), encoding="utf-8")
    (root / "benchmark-fixture.json").write_text(json.dumps({"job": first_job, "count": count}), encoding="utf-8")


def verify_changes(store, count):
    """Compare a warmed reader with an uncached scan after independent writes."""
    def direct_rows(owners, scan):
        return (CallSummary.from_entry(owner, entry) for owner in owners
                for entry in scan(owner) if "status" in entry)

    writer = """
from pathlib import Path
import sys
from videoreplicator.storage import write_json
path = Path(sys.argv[1]) / "calls" / "benchmark.json"
if sys.argv[2] == "delete":
    path.unlink()
else:
    write_json(path, {"id": "benchmark", "started_at": "9999", "role": "video", "tag": "poll",
                      "status": "succeeded" if sys.argv[2] == "add" else "failed"})
"""
    with tempfile.TemporaryDirectory(dir=store.root / "jobs") as owner:
        for action in ("add", "update", "delete"):
            subprocess.run([sys.executable, "-c", writer, owner, action], check=True)
            start = perf_counter()
            page = store.calls(fold_polls=True)
            elapsed = (perf_counter() - start) * 1000
            with patch.object(store._call_index, "rows", direct_rows):
                reference = store.calls(fold_polls=True)
            if page != reference:
                raise RuntimeError(f"Cross-process {action} differed from direct scan")
            if page["total"] != count + (action != "delete"):
                raise RuntimeError(f"Cross-process {action} returned the wrong number of calls")
            first = page["items"][0]
            if action == "delete":
                if first["id"] == "benchmark":
                    raise RuntimeError("Deleted probe still visible")
            elif first["id"] != "benchmark" or first["status"] != ("succeeded" if action == "add" else "failed"):
                raise RuntimeError(f"Cross-process {action} returned the wrong first call")
            print(json.dumps({"case": action, "ms": round(elapsed, 2), "total": page["total"],
                              "visible_total": page["visible_total"], "matched_scan": True}), flush=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("directory", type=Path)
    parser.add_argument("--create", action="store_true", help="create calls in a new directory")
    parser.add_argument("--count", type=int, choices=(10000, 50000, 100000), default=10000)
    parser.add_argument("--runs", type=int, choices=range(1, 101), default=5)
    parser.add_argument("--verify-changes", action="store_true",
                        help="verify the warmed index against full scans after cross-process writes")
    args = parser.parse_args()
    if args.create:
        create_fixture(args.directory, args.count)
    fixture = json.loads((args.directory / "benchmark-fixture.json").read_text(encoding="utf-8"))
    store = Store(args.directory)
    cases = {"first": {}, "deep": {"page": fixture.get("count", 10000) * 9 // 200}, "failed": {"status": "failed"},
             "folded": {"fold_polls": True}, "one_job": {"job_id": fixture["job"], "page": 3}}
    for name, options in cases.items():
        timings = []
        signature = None
        for _ in range(args.runs + 1):
            start = perf_counter()
            page = store.calls(**options)
            timings.append(round((perf_counter() - start) * 1000, 2))
            digest = hashlib.sha256(json.dumps(page, sort_keys=True).encode()).hexdigest()
            if signature is not None and digest != signature:
                raise RuntimeError(f"{name}: response changed between runs")
            signature = digest
        print(json.dumps({"case": name, "total": page["total"], "visible_total": page["visible_total"],
                          "first_ms": timings[0], "median_ms": median(timings[1:]),
                          "samples_ms": timings[1:], "sha256": signature}), flush=True)
    if args.verify_changes:
        verify_changes(store, fixture.get("count", 10000))


if __name__ == "__main__":
    main()
