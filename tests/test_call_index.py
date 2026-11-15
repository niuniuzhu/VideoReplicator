"""Global pages must track the filesystem and live task state across processes."""
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

from videoreplicator.storage import Store, process_lock, write_json


class CallIndexTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.store = Store(directory.name)
        self.job = self.store.enqueue("analyze", {"video_id": "v"})["id"]
        self.owner = self.store.root / "jobs" / self.job

    def write_elsewhere(self, action):
        prelude = """
import json, os, sys
from pathlib import Path
from videoreplicator.storage import Store, write_json
from videoreplicator.config import Config, initialize
from videoreplicator.call_log import write_call
owner = Path(sys.argv[1])
root = owner.parent.parent
full = owner / "calls" / "a.json"
summary = owner / "call-summaries" / "a.json"
entry = {"id":"a", "started_at":"2026", "status":"running", "role":"video", "tag":"poll"}
"""
        subprocess.run([sys.executable, "-c", prelude + action, str(self.owner)], check=True, timeout=30)

    def assert_same_pages(self):
        for options in ({}, {"status": "failed"}, {"status": "interrupted"},
                        {"page_size": 1, "page": 2}, {"fold_polls": True, "page": 999}):
            self.assertEqual(self.store.calls(**options), self.store.calls(self.job, **options))

    def test_warm_reader_observes_other_process_and_exact_page_contents(self):
        self.assertEqual(self.store.calls()["total"], 0)
        self.write_elsewhere('write_call(Config(initialize(root / "bench.toml")), full, entry)')
        self.assert_same_pages()
        self.assertEqual(self.store.calls()["items"][0]["status"], "running")
        self.write_elsewhere('Store(root).update_job(owner.name, status="failed")')
        self.assert_same_pages()
        self.assertEqual(self.store.calls(status="interrupted")["total"], 1)
        # Edit the chosen summary in place with equal length and the original mtime.
        self.write_elsewhere('''
times = summary.stat()
summary.write_bytes(summary.read_bytes().replace(b"running", b"unknown"))
os.utime(summary, ns=(times.st_atime_ns, times.st_mtime_ns))
''')
        self.assert_same_pages()
        self.assertEqual(self.store.calls()["items"][0]["status"], "unknown")
        self.write_elsewhere('''
config = Config(initialize(root / "bench.toml"))
write_call(config, full, {**entry, "status":"succeeded", "response":{"raw":1}})
write_json(full.with_name("b.json"), {**entry, "id":"b", "status":"succeeded", "started_at":"2027"})
''')
        self.assert_same_pages()
        page = self.store.calls(fold_polls=True)
        self.assertEqual((page["total"], page["visible_total"], page["items"][0]["poll_count"]), (2, 1, 2))
        self.write_elsewhere('''
write_json(full, {**entry, "started_at":"2028", "status":"failed", "request":"private"})
os.utime(summary, (1, 1))
full.with_name("b.json").unlink()
''')
        self.assert_same_pages()
        self.assertEqual(self.store.calls()["items"], [
            {"id":"a", "started_at":"2028", "status":"failed", "role":"video", "tag":"poll", "job_id":self.job}
        ])
        self.write_elsewhere('full.unlink()')
        self.assert_same_pages()
        self.assertEqual(self.store.calls()["total"], 0)
        self.write_elsewhere('''
owner.rename(root / "removed-owner")
write_json(root / "mv-calls/mv_new/mvtrace_new/calls/c.json",
           {**entry, "id":"c", "status":"succeeded"})
''')
        self.assertEqual(self.store.calls()["items"][0]["mv_record_id"], "mv_new")

    def test_only_changed_logs_are_read_and_results_are_isolated(self):
        calls = self.owner / "calls"
        entry = {"status": "succeeded", "started_at": "2026", "usage":{"tokens":4}}
        for name in ("a", "b"):
            write_json(calls / (name + ".json"), dict(entry, id=name))
        baseline = self.store.calls(self.job)
        self.assertEqual(self.store.calls(), baseline)
        if self.owner not in self.store._call_index._owners:
            self.skipTest("filesystem requires the direct-scan fallback")
        write_json(calls / "b.json", dict(entry, id="b", started_at="2027"))
        reads = []
        read_bytes = Path.read_bytes

        def count_reads(path):
            reads.append(path)
            return read_bytes(path)

        with patch.object(Path, "read_bytes", count_reads):
            with ThreadPoolExecutor(4) as pool:
                pages = list(pool.map(lambda _: self.store.calls(), range(8)))
            self.assertEqual(reads, [calls / "b.json"])
        self.assertEqual(pages[0]["items"][0]["id"], "b")
        pages[0]["items"][0]["usage"]["tokens"] = 0
        self.assertEqual(self.store.calls()["items"][0]["usage"]["tokens"], 4)
        with patch("videoreplicator.call_index.file_versions", side_effect=OSError("unsupported filesystem")):
            self.assert_same_pages()

    def test_large_owner_tied_times_and_directory_removal(self):
        # A single directory spans several native enumeration buffers on Windows.
        for i in range(640):
            name = f"调用-{i:04d}-abcdefghijklmnop.json"
            write_json(self.owner / "calls" / name, {"id":name, "status":"failed", "started_at":"same"})
        for page in (1, 16, 32, 100):
            self.assertEqual(self.store.calls(page=page), self.store.calls(self.job, page=page))
        self.write_elsewhere('owner.rename(root / "removed-owner")')
        self.assertEqual(self.store.calls()["total"], 0)

    def test_live_trace_lock_is_checked_even_when_file_does_not_change(self):
        trace = self.store.root / "mv-calls/mv_test/mvtrace_test"
        write_json(trace / "calls/test.json", {"id":"test", "status":"running", "started_at":"2026"})
        self.assertEqual(self.store.calls(status="interrupted")["total"], 1)
        with process_lock(trace / "active.lock") as locked:
            self.assertTrue(locked)
            self.assertEqual(self.store.calls(status="running")["total"], 1)
        self.assertEqual(self.store.calls(status="interrupted")["total"], 1)
