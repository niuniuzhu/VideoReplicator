from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

import httpx

from videoreplicator.config import Config, initialize
from videoreplicator.models import ModelClient


class ModelRetryTest(unittest.TestCase):
    """Only a request that never reached the service is sent again: anything else may already be billed."""

    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        root = Path(self.temp.name)
        path = initialize(root / "config.toml")
        text = path.read_text(encoding="utf-8").replace('base_url = ""', 'base_url = "https://mock.test/v1"')
        path.write_text(text.replace('model = ""', 'model = "m"'), encoding="utf-8")
        self.config = Config(path)
        self.folder = root / "calls"
        self.sent = 0

    def tearDown(self):
        self.temp.cleanup()

    def post(self, answer):
        def route(request):
            self.sent += 1
            return answer(request)
        real = httpx.Client
        with patch("videoreplicator.models.httpx.Client",
                   side_effect=lambda **kw: real(**kw, transport=httpx.MockTransport(route))), \
                patch("videoreplicator.models.time.sleep") as sleep:
            client = ModelClient(self.config, "rewrite", self.folder)
            try:
                return client.request("t", json={})
            finally:
                self.sleeps = sleep.call_count

    def test_read_timeout_is_not_sent_again(self):
        def timeout(request):
            raise httpx.ReadTimeout("timed out", request=request)
        with self.assertRaisesRegex(ValueError, "可能已处理.*未自动重发"):
            self.post(timeout)
        self.assertEqual(self.sent, 1)

    def test_server_error_is_not_sent_again(self):
        with self.assertRaisesRegex(ValueError, "HTTP 502"):
            self.post(lambda request: httpx.Response(502, json={"message": "bad gateway"}))
        self.assertEqual(self.sent, 1)

    def test_unsent_request_and_rate_limit_are_retried(self):
        answers = iter([httpx.ConnectError, 429, 200])
        def answer(request):
            step = next(answers)
            if step is httpx.ConnectError:
                raise httpx.ConnectError("refused", request=request)
            return httpx.Response(step, json={"ok": True} if step == 200 else {"message": "slow down"})
        self.assertEqual(self.post(answer), {"ok": True})
        self.assertEqual((self.sent, self.sleeps), (3, 2))

    def test_attempt_numbers_continue_from_an_index_built_once(self):
        from videoreplicator.models import ATTEMPTS
        from videoreplicator.storage import write_json
        # A folder from before the index: its old call logs are scanned once.
        write_json(self.folder / "calls" / "old.json", {"role": "rewrite", "tag": "t", "attempt": 4})
        ok = lambda request: httpx.Response(200, json={"ok": True})
        self.post(ok)
        self.assertTrue((self.folder / ATTEMPTS).exists())
        (self.folder / "calls" / "old.json").unlink()
        self.post(ok)
        attempts = sorted(int(p.stem.rsplit("-", 1)[1]) for p in self.folder.glob("t-attempt-*.json"))
        self.assertEqual(attempts, [5, 6])


class CurrentConfigTest(unittest.TestCase):
    def test_edits_apply_without_restart_and_new_keys_are_redacted(self):
        from videoreplicator.config import current
        from videoreplicator.web import redact
        with tempfile.TemporaryDirectory() as tmp:
            path = initialize(Path(tmp) / "config.toml")
            loaded = Config(path)
            self.assertIs(current(path), current(path))
            text = path.read_text(encoding="utf-8")
            path.write_text(text.replace('api_key = ""', 'api_key = "fresh-secret-key"', 1), encoding="utf-8")
            self.assertEqual(redact(loaded, "HTTP 401 fresh-secret-key"), "HTTP 401 [REDACTED]")
            self.assertIsNot(current(path), loaded)


if __name__ == "__main__":
    unittest.main()
