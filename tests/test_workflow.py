from concurrent.futures import ThreadPoolExecutor
from threading import Event
import base64
import json
from email.parser import BytesParser
from email.policy import default as email_policy
from pathlib import Path
import re
import shutil
import subprocess
import tempfile
import unittest
from unittest.mock import patch

import httpx
from fastapi.testclient import TestClient

from image_fixture import png_uri
from videoreplicator.config import Config, initialize
from videoreplicator.models import ModelClient
from videoreplicator.media import audio_clip
from videoreplicator.schema import Analysis, PromptClip, h3_prompt
from videoreplicator.service import Service
from videoreplicator.storage import process_lock
from videoreplicator.web import create_app


@unittest.skipUnless(shutil.which("ffmpeg") and shutil.which("ffprobe"), "FFmpeg required")
class WorkflowTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.root = Path(self.temp.name)
        self.config_path = initialize(self.root / "config.toml")
        text = self.config_path.read_text(encoding="utf-8")
        text = text.replace('base_url = ""', 'base_url = "https://mock.test/v1"')
        text = text.replace('model = ""', 'model = "rewrite-test"').replace('api_key = ""', 'api_key = "test-secret-key"')
        text = text.replace('keyframe_count = 8', 'keyframe_count = 2').replace('clip_seconds = 15', 'clip_seconds = 1')
        self.config_path.write_text(text, encoding="utf-8")
        self.config = Config(self.config_path)
        self.service = Service(self.config)
        self.video = self.root / "reference.mp4"
        subprocess.run(["ffmpeg", "-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i",
                        "color=c=blue:s=160x120:r=10:d=2", "-f", "lavfi", "-i", "sine=frequency=440:duration=2",
                        "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", str(self.video)],
                       check=True, capture_output=True)
        self.requests = []
        self.bad_vision = False
        self.fail_status = None
        self.fail_asr = False
        real_client = httpx.Client
        self.mock_client = patch("videoreplicator.models.httpx.Client", side_effect=lambda **kw:
                                 real_client(**kw, transport=httpx.MockTransport(self.router)))
        self.mock_client.start()

    def tearDown(self):
        self.mock_client.stop()
        self.temp.cleanup()

    def router(self, request):
        if request.method == "GET":
            return httpx.Response(200, content=self.video.read_bytes(), headers={"Content-Type": "video/mp4"})
        self.requests.append(request)
        if self.fail_status:
            return httpx.Response(self.fail_status, json={"error": "test-secret-key"})
        if request.url.path.endswith("/audio/transcriptions"):
            self.assertIn(b'name="file"', request.content)
            self.assertIn(b'qwen-audio-3.1-asr-flash', request.content)
            return httpx.Response(200, json={"text": "你好，咖啡。"})
        if request.url.path.endswith(("/images/generations", "/images/edits")):
            return httpx.Response(200, json={"data": [{"b64_json": png_uri().split(",")[1]}]})
        payload = json.loads(request.content)
        if request.url.path.endswith(":generateContent"):
            self.assertEqual(payload["contents"][0]["parts"][0]["inline_data"]["mime_type"], "audio/mpeg")
            return httpx.Response(200, json={"candidates": [{"finishReason":"STOP",
                "content":{"parts":[{"text":"独唱转为齐唱"}]}}]})
        if "input" in payload:
            self.assertTrue(payload["input"]["messages"][-1]["content"][0]["input_audio"]["data"].startswith("data:audio/wav;base64,"))
            return httpx.Response(200, json={"output": {"text": "你好，咖啡。"}})
        self.assertFalse(payload["stream"])
        self.assertEqual(payload["messages"][0]["role"], "system")
        content = payload["messages"][1]["content"]
        if payload["model"] == "qwen3.7-plus" and any(x.get("text", "").startswith("Analyze") for x in content):
            if self.bad_vision:
                answer = "this is not JSON"
            else:
                prompt = next(x["text"] for x in content if x.get("text", "").startswith("Analyze"))
                duration = float(re.search(r"duration ([\d.]+)", prompt)[1])
                answer = json.dumps({"summary": "蓝色画面", "shots": [{"start": 0, "end": duration,
                    "description": "蓝色背景中的产品", "camera": "固定镜头", "visible_text": ""}], "uncertainties": []})
        elif payload["model"] == "qwen-audio-3.1-asr-flash":
            if self.fail_asr:
                return httpx.Response(503, json={"error": "temporary failure"})
            self.assertEqual(content[0]["type"], "input_audio")
            self.assertEqual(content[0]["input_audio"]["format"], "wav")
            answer = "你好，咖啡。"
        elif payload["messages"][0]["content"] == self.config.prompts["mv_storyboard"]:
            answer = json.dumps({"shots": [{"start": 0, "end": 1, "picture": 1,
                                            "action": "Singer turns.", "camera": "Static."}]})
        elif payload["messages"][0]["content"] == self.config.prompts["mv-direction"]:
            answer = json.dumps({"prompt": "暖光下独唱，视线缓缓抬起，镜头由中景推至近景。"})
        elif any(x.get("text", "").startswith('{"duration_seconds"') for x in content):
            brief = json.loads(next(x["text"] for x in content if x.get("text", "").startswith('{"duration_seconds"')))
            self.assertEqual(brief["lyric_ranges"][-1]["end"], brief["duration_seconds"])
            self.assertTrue(all(row["text"] == "你好，咖啡。" for row in brief["lyric_ranges"]))
            self.assertEqual(brief["music_listening"], "独唱转为齐唱")
            self.assertEqual(brief["max_shot_seconds"], 1)
            self.assertTrue(any(x["type"] == "image_url" for x in content))
            duration = int(brief["duration_seconds"])
            boundaries = [0, duration] if brief.get("direction") == "live performance" else list(range(duration + 1))
            answer = json.dumps({"shots": [{"start": start, "end": end, "picture": 1,
                "entry": "开场" if start == 0 else "新镜硬切", "reason": "关注主唱", "opening": "近景",
                "ending": "侧面", "action": "主唱转身", "continuity": "同一舞台",
                "cues": [{"song_time": start + 0.25, "action": "转身"}]}
                for start, end in zip(boundaries, boundaries[1:])]})
        elif any(x.get("text", "").startswith('{"planned_shots"') for x in content):
            shots = json.loads(next(x["text"] for x in content if x.get("text", "").startswith('{"planned_shots"')))["planned_shots"]
            self.assertTrue(all(shot["cues"][0]["seconds"] == 0.25 for shot in shots))
            answer = json.dumps({"shots": [{"number": shot["number"], "prompt": "<Picture 1> Singer turns."}
                                          for shot in shots]})
        elif any(x.get("text", "").startswith('{"scene"') for x in content):
            answer = json.dumps({"views": self.scene_plan})
        elif any(x.get("text", "").startswith('{"instruction"') for x in content):
            prompt = json.loads(next(x["text"] for x in content if x.get("text", "").startswith('{"instruction"')))
            subject = prompt["instruction"]
            answer = json.dumps({"title": "咖啡广告", "narrative": subject, "visual_style": "warm light",
                                 "assets": [{"kind": "prop", "name": "cup", "design": subject}]})
        else:
            prompt = json.loads(next(x["text"] for x in content if x.get("text", "").startswith('{"story_id"')))
            duration = prompt["target_total_duration"]
            answer = json.dumps({"title": "咖啡广告", "summary": "替换产品，保留运镜", "visual_context": "A white ceramic coffee cup in warm light.",
                "target_duration": duration, "shots": [{"start": i*duration/2, "end": (i+1)*duration/2,
                "description": "Live-action. A white coffee cup sits on a wooden table. The camera holds a static shot.",
                "source_start": i, "source_end": i+1,
                **({"asset_indices": [0], "scene_view_keys": [list(prompt["scene_view_keys"])[i % len(prompt["scene_view_keys"])]]}
                   if prompt.get("scene_view_keys") else {})} for i in range(2)],
                "overall_soundscape": "Quiet room tone. No dialogue.", "non_diegetic_music": "None"})
        return httpx.Response(200, json={"choices": [{"message": {"content": answer}, "finish_reason": "stop"}], "usage": {"total_tokens": 12}})

    def execute(self, job):
        result = self.service.run_until(job["id"])
        self.assertEqual(result["status"], "succeeded", result.get("error"))
        return self.service.store.get(result["result_id"])

    def import_video(self):
        return self.execute(self.service.store.enqueue("import", {"path": str(self.video)}))

    def storyboard_job(self, analysis_id, instruction="", target_duration=None):
        story = self.execute(self.service.enqueue_story(analysis_id, instruction, target_duration))
        return self.service.enqueue_from_story(story["id"])

    def test_full_pipeline_persistence_revision_export(self):
        video = self.import_video()
        self.assertEqual(self.service.store.resolve(video["path"]).read_bytes(), self.video.read_bytes())
        analysis = self.execute(self.service.enqueue_analysis(video["id"]))
        self.assertEqual(len(analysis["result"]["shots"]), 1)
        self.assertEqual(len(analysis["result"]["transcript"]), 1)
        self.assertEqual(analysis["result"]["transcript"][0]["end"], video["duration"])
        self.assertEqual(len(self.requests), 2)
        storyboard = self.execute(self.storyboard_job(analysis["id"], "将产品替换成咖啡"))
        self.assertEqual(len(storyboard["result"]["clips"]), 2)
        self.assertEqual(len(self.requests), 4)
        self.assertEqual(len(storyboard["full_script"]["shots"]), 2)
        self.assertIn("integrated_multimodal_description:", self.service.export(storyboard["id"], "txt"))
        self.assertIn("overall_soundscape:", self.service.export(storyboard["id"], "markdown"))
        self.assertEqual(len(json.loads(self.service.export(storyboard["id"], "json"))["h3_prompts"]), 2)
        modified = json.loads(json.dumps(storyboard["result"]))
        modified["title"] = "edited"
        edited = self.service.edit(storyboard["id"], modified)
        self.assertNotEqual(edited["id"], storyboard["id"])
        self.assertEqual(edited["revision_of"], storyboard["id"])
        reopened = Service(Config(self.config_path))
        self.assertEqual(reopened.store.get(storyboard["id"])["result"]["title"], "咖啡广告")
        snapshots = list((self.config.data / "jobs").rglob("*.json"))
        self.assertTrue(snapshots)
        for file in snapshots:
            self.assertNotIn("test-secret-key", file.read_text(encoding="utf-8"))

    def test_invalid_model_response_and_retry(self):
        video = self.import_video()
        self.bad_vision = True
        job = self.service.enqueue_analysis(video["id"])
        failed = self.service.run_until(job["id"])
        self.assertEqual(failed["status"], "failed")
        self.assertEqual(self.service.store.list("analysis"), [])
        self.assertTrue(list((self.config.data / "jobs" / job["id"]).glob("vision-*-attempt-1.json")))
        self.bad_vision = False
        retried = self.service.retry(job["id"])
        self.assertEqual(retried["id"], job["id"])
        self.execute(retried)
        self.assertEqual(len(self.requests), 3)  # ASR succeeded first time; only vision retries.

    def test_both_analysis_failures_are_collected_and_retry_keeps_round(self):
        video = self.import_video()
        job = self.service.enqueue_analysis(video["id"])
        self.bad_vision = self.fail_asr = True
        failed = self.service.run_until(job["id"])
        self.assertEqual(failed["status"], "failed")
        self.assertIn("视觉分析：", failed["error"])
        self.assertIn("语音识别：", failed["error"])
        self.assertEqual(len(self.requests), 2)
        self.assertEqual(self.service.round_detail(job["id"])["completed_roles"], [])
        self.bad_vision = self.fail_asr = False
        retry = self.service.retry(job["id"])
        self.assertEqual(retry["id"], job["id"])
        self.execute(retry)
        self.assertEqual(len(self.requests), 4)
        self.assertEqual(len(self.service.store.rounds(video["id"])), 1)

    def test_saved_analysis_recovers_without_duplicate_calls_or_records(self):
        video = self.import_video()
        job = self.service.enqueue_analysis(video["id"])
        analysis = self.execute(job)
        # Simulate a crash after saving analysis but before completing its job.
        self.service.store.update_job(job["id"], status="interrupted", result_id=None)
        with patch("videoreplicator.service.media.video_clip", side_effect=AssertionError("cached video")), \
             patch("videoreplicator.service.media.audio_clip", side_effect=AssertionError("cached audio")), \
             patch("videoreplicator.service.media.frame", side_effect=AssertionError("cached frame")):
            recovered = self.execute(self.service.retry(job["id"]))
        self.assertEqual(recovered["id"], analysis["id"])
        self.assertEqual(len(self.requests), 2)
        self.assertEqual(len(self.service.store.list("analysis", video["id"])), 1)

    def test_direct_url_and_invalid_file(self):
        record = self.execute(self.service.store.enqueue("import", {"url": "https://mock.test/movie.mp4?token=local"}))
        self.assertTrue(record["sha256"])
        invalid = self.root / "invalid.mp4"
        invalid.write_text("not a video")
        failed = self.service.run_until(self.service.store.enqueue("import", {"path": str(invalid)})["id"])
        self.assertEqual(failed["status"], "failed")
        self.assertEqual(len(self.service.store.list("video")), 1)

    def test_asr_wire_protocols_and_retries(self):
        client = ModelClient(self.config, "asr", self.root / "raw")
        audio = self.root / "speech.wav"
        audio_clip(self.video, audio, self.config.app, 0, 1)
        for protocol, endpoint in (("audio_transcriptions", "audio/transcriptions"), ("dashscope", "native/asr")):
            client.settings.update(protocol=protocol, endpoint=endpoint)
            self.assertEqual(client.transcribe(audio, protocol), "你好，咖啡。")
        self.fail_status = 429
        with patch("videoreplicator.models.time.sleep"):
            with self.assertRaisesRegex(ValueError, "HTTP 429"):
                client.transcribe(audio, "limited")
        self.assertEqual(len(list((self.root / "raw").glob("limited-attempt-*.json"))), 3)
        self.fail_status = 401
        with self.assertRaisesRegex(ValueError, "HTTP 401"):
            client.transcribe(audio, "unauthorized")
        self.assertEqual(len(list((self.root / "raw").glob("unauthorized-attempt-*.json"))), 1)
        with patch("httpx.Response.json", return_value={
            "code": "CLIENT_ERROR", "message": "ASR_RESPONSE_HAVE_NO_WORDS"
        }):
            self.fail_status = 400
            self.assertEqual(client.transcribe(audio, "instrumental"), "")
        with self.assertRaisesRegex(ValueError, "HTTP 400"):
            client.transcribe(audio, "other-client-error")

    def test_lock_and_interrupted_job_recovery(self):
        job = self.service.store.enqueue("analyze", {"video_id": "missing"})
        self.service.store.update_job(job["id"], status="running")
        with process_lock(self.config.data / "worker.lock") as acquired:
            self.assertTrue(acquired)
            self.service.tick()
            self.assertEqual(self.service.store.job(job["id"])["status"], "running")
        self.service.tick()
        self.assertEqual(self.service.store.job(job["id"])["status"], "interrupted")
        with self.assertRaises(ValueError):
            self.service.store.resolve("../secret.txt")

    def test_lanes_recover_and_take_only_their_own_jobs(self):
        store = self.service.store
        model = store.enqueue("analyze", {"video_id": "missing"})
        store.update_job(model["id"], status="running")
        with store.connect() as con:
            con.execute("""INSERT INTO jobs(id,kind,status,created_at,updated_at,progress,request)
                VALUES('job_video','video_generation','queued','t','t','','{}')""")
        video = {"id": "job_video"}
        # A model task running in the other lane survives the video lane's recovery.
        self.assertEqual(store.next_job("video")["id"], video["id"])
        self.assertEqual(store.job(model["id"])["status"], "running")
        self.assertIsNone(store.next_job("model"))
        self.assertEqual(store.job(model["id"])["status"], "interrupted")

    def test_deleting_an_unrelated_record_does_not_wait_for_a_model_task(self):
        target = self.service.store.save("video", {"name": "unrelated"})
        with process_lock(self.config.data / "worker.lock") as acquired:
            self.assertTrue(acquired)
            self.service.delete("video", target["id"])
        with self.assertRaises(KeyError):
            self.service.store.get(target["id"], "video")

    def test_mv_storyboard_stops_on_oversized_shot(self):
        self.config_path.write_text(self.config_path.read_text(encoding="utf-8").replace(
            "max_duration_seconds = 300", "max_duration_seconds = 20"), encoding="utf-8")
        app = create_app(self.config_path, start_worker=False)
        with TestClient(app) as web:
            response = web.post("/api/mv/storyboard", headers={"X-VideoReplicator": "1"}, json={
                "instruction": "live performance", "duration": 31, "max_shot": 1,
                "images": [png_uri()],
                "pcm": base64.b64encode(bytes(32000 * 31)).decode()})
        self.assertEqual(response.status_code, 400, response.text)
        self.assertEqual(len(self.requests), 4)  # Two ASR chunks, listening and one planning call.

    def test_mv_strategy_selection_persists_per_version(self):
        body = {"duration": 1, "max_shot": 1, "instruction": "",
                "images": [png_uri()],
                "pcm": base64.b64encode(bytes(32000)).decode()}
        with TestClient(create_app(self.config_path, start_worker=False), headers={"X-VideoReplicator":"1"}) as web:
            classic = web.post("/api/mv/storyboard", json={**body, "strategy":"classic"}).json()
            self.assertIn("Static.", classic["clips"][0]["prompt"])
            self.assertNotIn("plan", classic["clips"][0])
            path = "/api/mv/records/" + classic["record_id"]
            rows = classic["lyric_ranges"]
            self.assertEqual(rows[0]["text"], "你好，咖啡。")
            config_text = self.config_path.read_text(encoding="utf-8")
            self.config_path.write_text(config_text.replace("timeout_seconds = 180", "timeout_seconds = 181"),
                                        encoding="utf-8")
            vision = web.post(path + "/versions", json={**body, "strategy":"vision_planned"}).json()
            self.assertEqual(vision["clips"][0]["plan"]["entry"], "开场")
            self.assertEqual(vision["music_listening"], classic["music_listening"])
            self.assertEqual(web.get(path).json()["snapshot"]["lyric_ranges"], rows)
            asr_count = lambda: sum(b'qwen-audio-3.1-asr-flash' in r.content for r in self.requests)
            self.assertEqual(asr_count(), 1)
            self.assertEqual(sum(r.url.path.endswith(":generateContent") for r in self.requests), 1)
            report = web.post(path + "/versions/1/listening").json()
            self.assertEqual(report["version"], 2)
            self.assertEqual(web.get(path + "?version=1").json()["snapshot"]["listening_version"], 1)
            third = web.post(path + "/versions", json={**body, "strategy":"vision_planned", "listening_version":2}).json()
            self.assertEqual(third["music_listening"], report)
            self.assertEqual(sum(r.url.path.endswith(":generateContent") for r in self.requests), 2)
            self.assertEqual(web.get(path).json()["snapshot"]["strategy"], "vision_planned")
            self.assertEqual(web.get(path + "?version=1").json()["snapshot"]["strategy"], "classic")

    def test_mv_direction_uses_saved_music_and_current_draft_without_saving_a_version(self):
        image = png_uri()
        with TestClient(create_app(self.config_path, start_worker=False), headers={"X-VideoReplicator":"1"}) as web:
            body = {"duration":1, "max_shot":1, "instruction":"原先的创作方向", "strategy":"classic",
                    "images":[image], "pcm":base64.b64encode(bytes(32000)).decode()}
            board = web.post("/api/mv/storyboard", json=body).raise_for_status().json()
            owner = board["record_id"]
            calls_before = len(self.requests)
            self.assertEqual(web.post("/api/mv/direction", json={}).status_code, 400)
            result = web.post("/api/mv/direction", json={"instruction":"室内独唱", "images":[image],
                "record_id":owner, "version":1, "listening_version":1}).raise_for_status()
            self.assertIn("独唱", result.json()["prompt"])
            self.assertIn("X-Call-Trace", result.headers)
            self.assertEqual(len(self.requests), calls_before + 1)
            messages = json.loads(self.requests[-1].content)["messages"]
            content = messages[-1]["content"]
            brief = json.loads(content[1]["text"])
            self.assertEqual(brief["current_direction"], "室内独唱")
            self.assertEqual(brief["music_listening"], "独唱转为齐唱")
            self.assertEqual(brief["lyrics"], "你好，咖啡。")
            self.assertEqual(content[-1]["type"], "image_url")
            web.post("/api/mv/direction", json={"instruction":"呼吸平稳", "song_name":"另一首歌",
                "record_id":owner, "version":1}).raise_for_status()
            brief = json.loads(json.loads(self.requests[-1].content)["messages"][-1]["content"][1]["text"])
            self.assertNotIn("music_listening", brief)
            self.assertNotIn("lyrics", brief)
            record = web.get("/api/mv/records/" + owner).json()
            self.assertEqual(len(record["versions"]), 1)
            self.assertEqual(record["snapshot"]["instruction"], body["instruction"])

    def test_failed_mv_calls_survive_restart_without_a_record(self):
        self.fail_status = 401
        body = {"duration": 1, "max_shot": 1, "instruction": "",
                "images": [png_uri()],
                "pcm": base64.b64encode(bytes(32000)).decode()}
        with TestClient(create_app(self.config_path, start_worker=False)) as web:
            failed = web.post("/api/mv/storyboard", headers={"X-VideoReplicator": "1"}, json=body)
            self.assertEqual(failed.status_code, 400)
            trace = failed.headers["X-Call-Trace"]
        with TestClient(create_app(self.config_path, start_worker=False)) as web:
            self.assertEqual(web.get("/api/mv/records").json(), [])
            page = web.get("/api/calls", params={"job_id": trace, "status": "failed"}).json()
            self.assertEqual(page["total"], 1)
            call = page["items"][0]
            self.assertNotIn("request", call)
            self.assertEqual(call["job_id"], trace)
            self.assertEqual(web.get("/api/calls", params={"status": "succeeded"}).json()["total"], 0)
            detail = web.get(f"/api/jobs/{trace}/calls/{call['id']}")
            self.assertEqual(detail.json()["http_status"], 401)
            self.assertNotIn("test-secret-key", detail.text)
            self.assertNotIn(body["pcm"][:100], detail.text)
            self.assertEqual(len(self.requests), 1)

    def test_duplicate_imports_and_new_mv(self):
        app = create_app(self.config_path, start_worker=False)
        headers = {"X-VideoReplicator":"1"}
        with TestClient(app, headers=headers) as tab, TestClient(app, headers=headers) as other:
            for endpoint, payload in [("/api/videos/url", {"json":{"url":"https://example.org/test.mp4"}}),
                                      ("/api/videos/upload", {"content":b"same raw upload"})]:
                job = tab.post(endpoint, **payload)
                self.assertEqual(job.status_code, 202)
                self.assertEqual(other.post(endpoint, **payload).status_code, 400)
                app.state.service.store.update_job(job.json()["id"], status="failed")
                self.assertEqual(other.post(endpoint, **payload).status_code, 202)
            self.assertEqual(len(list((self.config.data / "uploads").glob("*.bin"))), 2)
            body = {"duration":2, "max_shot":1, "images":[png_uri()],
                    "pcm":"AAAA", "instruction":""}
            entered, release = Event(), Event()
            def generate(*args, **kwargs):
                entered.set()
                self.assertTrue(release.wait(10))
                return [{"prompt":"shot", "start":0, "end":2, "picture":1}]
            with patch("videoreplicator.web.generate_mv_prompt", side_effect=generate) as model, ThreadPoolExecutor(1) as pool:
                first = pool.submit(tab.post, "/api/mv/storyboard", json=body)
                try:
                    self.assertTrue(entered.wait(10))
                    self.assertEqual(other.post("/api/mv/storyboard", json=body).status_code, 400)
                finally:
                    release.set()
                owner = "/api/mv/records/" + first.result().json()["record_id"]
                model.assert_called_once()
            name = tab.get(owner).json()["name"]
            self.assertEqual(tab.patch(owner, json={"name":"renamed"}).status_code, 200)
            from urllib.parse import quote
            self.assertEqual(other.patch(owner, json={"name":"stale"},
                                         headers={"X-Previous-Name":quote(name)}).status_code, 400)
            self.assertEqual(other.get(owner).json()["name"], "renamed")

    def test_mv_version_concurrent_tabs_and_recovery(self):
        app = create_app(self.config_path, start_worker=False)
        body = {"duration": 2, "max_shot": 1, "images": [png_uri()],
                "pcm": "AAAA", "instruction": ""}
        headers = {"X-VideoReplicator": "1", "X-MV-Previous": ""}
        clips = [{"prompt": "example", "start": 0, "end": 2, "picture": 1}]
        with TestClient(app, headers=headers) as tab, TestClient(app, headers=headers) as other:
            with patch("videoreplicator.web.generate_mv_prompt", return_value=clips):
                first = tab.post("/api/mv/storyboard", json=body).json()
            owner = "/api/mv/records/" + first["record_id"]
            entered, release = Event(), Event()

            def wait_for_model(*args, **kwargs):
                entered.set()
                self.assertTrue(release.wait(10))
                return clips

            with patch("videoreplicator.web.generate_mv_prompt", side_effect=wait_for_model) as model, ThreadPoolExecutor(1) as pool:
                running = pool.submit(tab.post, owner + "/versions", json=body)
                try:
                    self.assertTrue(entered.wait(10))
                    active = other.get(owner).json()["operations"]["version"]
                    self.assertEqual(active["status"], "running")
                    duplicate = other.post(owner + "/versions", json=body)
                    self.assertEqual(duplicate.status_code, 409)
                    self.assertEqual(duplicate.json()["task_id"], active["trace"])
                finally:
                    release.set()
                self.assertEqual(running.result().json()["number"], 2)
                self.assertEqual(other.post(owner + "/versions", json=body).status_code, 409)
                model.assert_called_once()
            self.assertEqual(other.get(owner + "/operations").json()["version"]["result"], {"number": 2})
            with app.state.service.store.connect() as con:
                con.execute("UPDATE mv_operations SET status='running',result=NULL")
            self.assertEqual(other.get(owner + "/operations").json()["version"]["status"], "interrupted")
            with patch("videoreplicator.web.generate_mv_prompt", return_value=clips):
                self.assertEqual(other.post(owner + "/versions", headers={"X-MV-Previous": active["trace"]},
                                            json=body).json()["number"], 3)

    def test_mv_record_versions_survive_reopen_and_delete_together(self):
        app = create_app(self.config_path, start_worker=False)
        body = {"duration": 2, "max_shot": 1, "instruction": "first",
                "images": [png_uri()],
                "pcm": base64.b64encode(bytes(64000)).decode(), "song_name": "音乐.wav"}
        headers = {"X-VideoReplicator": "1"}
        with TestClient(app, headers=headers) as web:
            with patch("videoreplicator.web.generate_mv_prompt", side_effect=ValueError("failed")):
                self.assertEqual(web.post("/api/mv/storyboard", json=body).status_code, 400)
            self.assertEqual(web.get("/api/mv/records").json(), [])
            v1 = web.post("/api/mv/storyboard", json=body).json()
            url = "/api/mv/records/" + v1["record_id"]
            v2 = web.post(url + "/versions", json={**body, "instruction": "second", "seed": "42"}).json()
            self.assertEqual(v2["number"], 2)
            self.assertEqual(web.patch(url, json={"name":"正式版"}).json()["name"], "正式版")
            with patch("videoreplicator.web.generate_mv_prompt", side_effect=ValueError("failed")):
                self.assertEqual(web.post(url + "/versions", json=body).status_code, 400)
        with TestClient(create_app(self.config_path, start_worker=False), headers=headers) as web:
            listing = web.get("/api/mv/records").json()
            self.assertEqual([(r["name"], r["versions"]) for r in listing], [("正式版", 2)])
            self.assertEqual(web.get(url).json()["snapshot"]["instruction"], "second")
            old = web.get(url + "?version=1").json()["snapshot"]
            self.assertEqual((old["instruction"], old["seed"], old["clips"]), ("first", "", v1["clips"]))
            self.assertEqual(web.get(old["song"]["url"]).content[:4], b"RIFF")
            calls = web.get("/api/calls", params={"mv_record_id": v1["record_id"]}).json()
            self.assertGreater(calls["total"], 1)
            self.assertTrue(all(c["mv_record_id"] == v1["record_id"] for c in calls["items"]))
            with self.service.store.connect() as con:
                self.assertEqual(con.execute("SELECT count(*) FROM mv_media").fetchone()[0], 2)
            self.assertEqual(web.delete(url).status_code, 200)
            self.assertEqual(web.get(url).status_code, 404)
            self.assertEqual(web.get(old["song"]["url"]).status_code, 404)
            self.assertEqual(web.get("/api/calls", params={"mv_record_id": v1["record_id"]}).json()["total"], 0)
            self.assertEqual(web.get("/api/mv/records").json(), [])

    def test_api_upload_preview_and_safety(self):
        # TestClient owns its transport; only outbound model/download calls use MockTransport.
        app = create_app(self.config_path, start_worker=False)
        with TestClient(app) as web:
            for url in ("/", "/static/app.js?v=2"):
                response = web.get(url)
                self.assertEqual(response.status_code, 200)
                self.assertEqual(response.headers["cache-control"], "no-cache")
                self.assertIn("media-src 'self' blob:", response.headers["content-security-policy"])
            params = web.get("/openapi.json").json()["paths"]["/api/videos/url"]["post"]["parameters"]
            self.assertTrue(any(p["name"] == "x-videoreplicator" and p["schema"]["default"] == "1" for p in params))
            self.assertIn("https://cdn.jsdelivr.net", web.get("/docs").headers["content-security-policy"])
            self.assertEqual(web.post("/api/videos/url", json={"url": "https://mock.test/a.mp4"}).status_code, 403)
            headers = {"X-VideoReplicator": "1", "X-Filename": "upload.mp4"}
            self.assertEqual(web.post("/api/videos/url", headers={**headers, "Origin": "https://evil.test"}, json={"url":"x"}).status_code, 403)
            response = web.post("/api/videos/upload", headers=headers, content=self.video.read_bytes())
            self.assertEqual(response.status_code, 202)
            record = self.execute(response.json())
            preview = web.get(f"/api/videos/{record['id']}/preview", headers={"Range": "bytes=0-99"})
            self.assertEqual(preview.status_code, 206)
            self.assertEqual(len(preview.content), 100)
            self.assertEqual(web.get("/api/records/missing").status_code, 404)
            self.assertEqual(web.get("/api/records?kind=video").json()[0]["id"], record["id"])
            self.assertNotIn("test-secret-key", web.get("/api/status").text)
            self.assertEqual(list((self.config.data / "uploads").glob("*")), [])

    def test_frames_mode_and_invalid_edit(self):
        self.config_path.write_text(self.config_path.read_text(encoding="utf-8").replace('input_mode = "video"', 'input_mode = "frames"'), encoding="utf-8")
        video = self.import_video()
        analysis = self.execute(self.service.enqueue_analysis(video["id"]))
        vision_request = json.loads(self.requests[0].content)
        self.assertTrue(any(c["type"] == "image_url" for c in vision_request["messages"][1]["content"]))
        bad = json.loads(json.dumps(analysis["result"]))
        bad["shots"][0]["start"] = 1.8
        with self.assertRaises(ValueError):
            self.service.edit(analysis["id"], bad)
        self.assertEqual(len(self.service.store.list("analysis")), 1)

    def test_silent_video_skips_asr_and_size_limits(self):
        silent = self.root / "silent.mp4"
        subprocess.run(["ffmpeg", "-hide_banner", "-loglevel", "error", "-i", str(self.video), "-an", "-c:v", "copy", str(silent)], check=True, capture_output=True)
        video = self.execute(self.service.store.enqueue("import", {"path": str(silent)}))
        result = self.execute(self.service.enqueue_analysis(video["id"]))
        self.assertEqual(result["result"]["audio_status"], "no_audio_track")
        self.assertEqual(result["result"]["transcript"], [])
        self.config_path.write_text(self.config_path.read_text(encoding="utf-8").replace('max_duration_seconds = 600', 'max_duration_seconds = 1'), encoding="utf-8")
        job = self.service.store.enqueue("import", {"path": str(self.video)})
        self.assertEqual(self.service.run_until(job["id"])["status"], "failed")

    def test_round_resume_preserves_success_and_frozen_prompt(self):
        video = self.import_video()
        self.fail_asr = True
        job = self.service.enqueue_analysis(video["id"])
        with self.assertRaises(ValueError):
            self.service.enqueue_analysis(video["id"])
        self.assertEqual(self.service.run_until(job["id"])["status"], "failed")
        self.assertEqual(len(self.requests), 2)  # no implicit network retries in an analysis round
        self.assertEqual(self.service.round_detail(job["id"])["completed_roles"], ["vision"])
        original_prompt = json.loads(self.requests[-1].content)["messages"][0]["content"]
        (self.root / "prompts/asr.txt").write_text("CHANGED PROMPT", encoding="utf-8")
        self.fail_asr = False
        self.execute(self.service.retry(job["id"]))
        self.assertEqual(len(self.requests), 3)
        self.assertEqual(json.loads(self.requests[-1].content)["messages"][0]["content"], original_prompt)
        calls = self.service.store.calls(job["id"])
        self.assertEqual(calls["total"], 3)
        self.assertEqual(sum(c["role"] == "vision" for c in calls["items"]), 1)
        self.assertEqual(sorted(c["attempt"] for c in calls["items"] if c["role"] == "asr"), [1, 2])
        for path in (self.config.data / "jobs" / job["id"] / "calls").glob("*.json"):
            entry = json.loads(path.read_text(encoding="utf-8"))
            self.assertNotIn("test-secret-key", json.dumps(entry))
            self.assertNotIn("data:video", json.dumps(entry["request"]))
            self.assertIsNotNone(entry["elapsed_seconds"])
        second = self.service.enqueue_analysis(video["id"])
        self.assertEqual(second["request"]["round_number"], 2)
        self.execute(second)
        self.assertEqual(json.loads(self.requests[-1].content)["messages"][0]["content"], "CHANGED PROMPT")

    def test_storyboard_history_isolated_by_analysis_and_retry(self):
        video = self.import_video()
        first = self.execute(self.service.enqueue_analysis(video["id"]))
        second = self.execute(self.service.enqueue_analysis(video["id"]))
        with TestClient(create_app(self.config_path, start_worker=False)) as web:
            headers = {"X-VideoReplicator": "1"}
            self.assertEqual(web.post("/api/storyboards", headers=headers, json={"analysis_id": first["id"]}).status_code, 404)
            story = self.execute(self.service.enqueue_story(first["id"], "Make a coffee commercial"))
            endpoint = f"/api/stories/{story['id']}/storyboards"
            url = f"/api/stories/{story['id']}/workspace"
            response = web.post(endpoint, headers=headers)
            self.assertEqual(response.status_code, 202)
            job = response.json()
            self.assertEqual(web.post(endpoint, headers=headers).status_code, 400)
            self.assertEqual(web.get(url).json()["board_jobs"][0]["id"], job["id"])
            self.assertEqual(web.get(f"/api/analyses/{second['id']}/stories").json()["stories"], [])
            record = self.execute(job)
            result = web.get(f"/api/records/{record['id']}").json()
            self.assertEqual(result["parent_id"], story["id"])
            self.assertEqual(len(result["h3_prompts"]), 2)
            self.assertTrue(all(p.startswith("integrated_multimodal_description: [Shot 1]") for p in result["h3_prompts"]))
            failed = self.service.enqueue_from_story(story["id"])
            self.fail_status = 401
            self.assertEqual(self.service.run_until(failed["id"])["status"], "failed")
            self.fail_status = None
            retry = web.post(f"/api/jobs/{failed['id']}/retry", headers=headers).json()
            self.execute(retry)
            history = web.get(url).json()["board_jobs"]
            self.assertEqual(len(history), 3)
            self.assertEqual(history[0]["retry_of"], failed["id"])
            self.assertEqual(history[0]["request"]["story_id"], story["id"])
            self.assertEqual(web.get(f"/api/analyses/{second['id']}/stories").json()["stories"], [])
            self.assertEqual(web.get(f"/api/stories/{video['id']}/workspace").status_code, 400)
            self.assertEqual(web.get("/api/stories/story_missing/workspace").status_code, 404)

    def test_timestamps_persist_backfill_and_rewrite_evidence(self):
        content = self.config_path.read_text(encoding="utf-8").replace('protocol = "chat_completions"', 'protocol = "dashscope"')
        self.config_path.write_text(content, encoding="utf-8")
        original_router = self.router
        def timestamp_router(request):
            if request.method == "POST" and "input" in json.loads(request.content):
                self.requests.append(request)
                return httpx.Response(200, json={"output": {"text": "你好。再见。", "sentences": [
                    {"begin_time": 200, "end_time": 600, "text": "你好。"},
                    {"begin_time": 1200, "end_time": 1800, "text": "再见。"}]}})
            return original_router(request)
        self.router = timestamp_router
        video = self.import_video()
        analysis = self.execute(self.service.enqueue_analysis(video["id"]))
        self.assertEqual([t["start"] for t in analysis["result"]["transcript"]], [.2, 1.2])
        self.execute(self.storyboard_job(analysis["id"], "Preserve dialogue"))
        payload = json.loads(self.requests[-2].content)
        evidence = json.loads(next(c["text"] for c in payload["messages"][1]["content"] if c.get("text", "").startswith('{"instruction"')))["source_evidence"]
        self.assertEqual([t["start"] for t in evidence["transcript"]], [.2, 1.2])
        analysis["result"]["transcript"] = [{"start": 0, "end": 2, "text": "你好。再见。", "timing": "whole_audio"}]
        with self.service.store.connect() as con:
            con.execute("UPDATE records SET payload=? WHERE id=?", (json.dumps(analysis), analysis["id"]))
        count = len(self.requests)
        self.assertEqual(self.service.backfill_transcript_times(), [analysis["id"]])
        self.assertEqual(self.service.backfill_transcript_times(), [])
        self.assertEqual(len(self.requests), count)
        self.assertEqual(self.service.store.get(analysis["id"])["result"]["transcript"][0]["start"], .2)

    def test_optional_brief_defaults_to_original_script_and_duration(self):
        video = self.import_video()
        analysis = self.execute(self.service.enqueue_analysis(video["id"]))
        with TestClient(create_app(self.config_path, start_worker=False)) as web:
            for extra in ({}, {"instruction": "   "}):
                response = web.post('/api/stories', headers={"X-VideoReplicator": "1"},
                                    json={"analysis_id": analysis["id"], **extra})
                self.assertEqual(response.status_code, 202)
                job = response.json()
                self.assertEqual(job['request']['target_duration'], video['duration'])
                self.assertIn('Follow the original video script', job['request']['instruction'])
                self.execute(job)
                payload = json.loads(self.requests[-1].content)
                prompt = json.loads(next(c['text'] for c in payload['messages'][1]['content'] if c.get('text','').startswith('{"instruction"')))
                self.assertIn('Preserve the original plot', prompt['instruction'])

    def test_scene_views_resume_select_and_reuse(self):
        analysis = self.execute(self.service.enqueue_analysis(self.import_video()["id"]))
        store = self.service.store
        for count in (1, 3):
            self.scene_plan = ["街对面朝店门", "从店门沿路灯看", "从路灯反看店门"][:count]
            story_id = store.save("story", {"result": {"title": "街道", "narrative": "经过路灯进入店里",
                "visual_style": "卡通", "assets": [{"kind": "scene", "name": "街道", "design": "店门临街"}]},
                "target_duration": 2}, analysis["id"])["id"]
            main = self.execute(self.service.enqueue_from_story(story_id, 0, quality="low"))
            self.assertEqual(store.get(story_id)["scene_views"]["0"], self.scene_plan)
            self.assertEqual(self.requests[-1].url.path, "/v1/images/generations")
            self.assertEqual(json.loads(self.requests[-1].content)["quality"], "low")
            jobs = store.child_jobs(story_id, "asset")
            if count == 1:
                self.assertEqual(len(jobs), 1)
                continue
            side = self.execute(jobs[0])
            self.assertEqual(self.requests[-1].url.path, "/v1/images/edits")
            self.assertEqual(self.requests[-1].content.count(b'name="image[]"'), 1)
            self.assertIn(b'name="quality"\r\n\r\nlow\r\n', self.requests[-1].content)
            third_job = store.child_jobs(story_id, "asset")[0]
            self.assertEqual(third_job["request"]["selected_images"], {"0": main["id"], "0:1": side["id"]})
            self.fail_status = 400
            self.assertEqual(self.service.run_until(third_job["id"])["status"], "failed")
            self.fail_status = None
            original_group = store.list("scene_group", story_id)[0]
            partial = self.execute(self.service.enqueue_asset_edit(side["id"], "关闭门", original_group["id"]))
            branch = store.get(partial["group_id"], "scene_group")
            self.assertEqual(branch["images"], [main["id"], partial["id"]])
            self.assertEqual(branch["view_count"], 3)
            missing = self.execute(self.service.enqueue_from_story(story_id, 0, 2, branch["id"]))
            self.assertEqual(store.get(branch["id"])["images"][2], missing["id"])
            self.service.delete("scene_group", branch["id"])
            third = self.execute(self.service.retry(third_job["id"]))
            self.assertEqual(self.requests[-1].content.count(b'name="image[]"'), 2)
            self.assertIn(b'name="quality"\r\n\r\nlow\r\n', self.requests[-1].content)
            self.assertEqual(len(store.list("asset", story_id)), 3)
            group = store.list("scene_group", story_id)[0]
            with self.assertRaisesRegex(ValueError, "候选组"):
                store.select_image(story_id, 0, side["id"])
            store.select_scene_group(story_id, 0, group["id"])
            board = self.execute(self.service.enqueue_from_story(story_id))
            self.assertEqual(board["full_script"]["shots"][1]["scene_view_keys"], ["0:1"])
            edit_job = self.service.enqueue_asset_edit(side["id"], "移走路灯", group["id"], quality="medium")
            edited = self.execute(edit_job)
            edited_group = store.get(edited["group_id"], "scene_group")
            self.assertEqual(edited_group["images"], [main["id"], edited["id"], third["id"]])
            self.assertEqual(store.get(group["id"])["images"], [main["id"], side["id"], third["id"]])
            self.assertEqual(store.get(story_id)["selected_scene_groups"]["0"], group["id"])
            self.assertEqual(store.get(board["id"])["selected_images"]["0:1"], side["id"])
            self.assertFalse(any(j["status"] == "queued" for j in store.child_jobs(story_id, "asset")))
            self.assertEqual(self.requests[-1].content.count(b'name="image"'), 1)
            self.assertEqual(self.service.delete("scene_group", edited_group["id"])["deleted_records"], 2)
            spare = self.execute(self.service.enqueue_from_story(story_id, 0, 1, group["id"], quality="high"))
            self.assertIn(b'name="quality"\r\n\r\nhigh\r\n', self.requests[-1].content)
            new_group = store.list("scene_group", story_id)[0]["id"]
            with self.assertRaisesRegex(ValueError, "完整候选组"):
                store.select_scene_group(story_id, 0, new_group)
            last = self.execute(store.child_jobs(story_id,"asset")[0])
            store.select_scene_group(story_id, 0, new_group)
            with self.assertRaises(ValueError):
                store.select_scene_group(story_id, 0, group["id"], deselect=True)
            next_board = self.execute(self.service.enqueue_from_story(story_id))
            self.assertEqual(next_board["selected_images"], {"0": main["id"], "0:1": spare["id"], "0:2": last["id"]})
            self.assertEqual(store.get(board["id"])["selected_images"]["0:1"], side["id"])
            with self.assertRaisesRegex(ValueError, "分镜版本"):
                self.service.delete("scene_group", group["id"])
            self.service.delete("storyboard", next_board["job_id"])
            self.service.delete("scene_group", new_group)
            self.assertEqual(store.get(story_id).get("selected_images", {}), {})
            self.assertTrue(store.resolve(main["path"]).exists())
            self.assertFalse(store.resolve(spare["path"]).exists())

    def test_edit_candidate_text_region_retry_and_edit_again(self):
        store = self.service.store
        analysis = store.save("analysis", {})
        story = store.save("story", {"result": {"assets": [
            {"kind": "prop", "name": "茶杯", "design": "蓝色陶瓷"}], "visual_style": "写实"}}, analysis["id"])
        source = self.execute(self.service.enqueue_from_story(story["id"], 0))
        path = store.resolve(source["path"])
        subprocess.run(["ffmpeg", "-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i",
                        "color=c=red:s=16x16", "-frames:v", "1", str(path)], check=True, capture_output=True)
        store.select_image(story["id"], 0, source["id"])
        with TestClient(create_app(self.config_path, start_worker=False)) as web:
            headers = {"X-VideoReplicator": "1"}
            endpoint = f"/api/assets/{source['id']}/edits"
            for invalid in ({"instruction": " "}, {"instruction": "调色", "region": [0.7,0,0.2,1]},
                            {"instruction": "调色", "region": [-1,0,0.2,1]}):
                self.assertGreaterEqual(web.post(endpoint, headers=headers, json=invalid).status_code, 400)
            response = web.post(endpoint, headers=headers, json={"instruction": "加上一朵花",
                "region": [0.25,0.25,0.75,0.75], "quality": "low"})
            self.assertEqual(response.status_code, 202)
            job = response.json()
            with self.assertRaises(ValueError):
                self.service.delete("asset", source["id"])
            self.fail_status = 400
            self.assertEqual(self.service.run_until(job["id"])["status"], "failed")
            self.fail_status = None
            result = self.execute(self.service.retry(job["id"]))
            request = self.requests[-1]
            self.assertEqual(request.url.path, "/v1/images/edits")
            mime = BytesParser(policy=email_policy).parsebytes(
                b"Content-Type: " + request.headers["content-type"].encode() + b"\r\n\r\n" + request.content)
            fields = {part.get_param("name", header="content-disposition"): part.get_payload(decode=True)
                      for part in mime.iter_parts()}
            self.assertEqual(fields["image"], path.read_bytes())
            self.assertIn("加上一朵花", fields["prompt"].decode())
            self.assertEqual(fields["quality"], b"low")
            alpha = subprocess.run(["ffmpeg", "-loglevel", "error", "-i", "pipe:0", "-vf", "alphaextract",
                "-f", "rawvideo", "-pix_fmt", "gray", "pipe:1"], input=fields["mask"],
                capture_output=True, check=True).stdout
            self.assertEqual(len(alpha), 256)
            self.assertEqual((alpha[0], alpha[8*16+8], alpha[-1]), (255,0,255))
            self.assertEqual(result["edited_from"], source["id"])
            self.assertEqual(store.get(story["id"])["selected_images"], {"0": source["id"]})
            again = self.execute(self.service.enqueue_asset_edit(result["id"], "换成白色"))
            self.assertEqual(again["edited_from"], result["id"])
            self.assertNotIn(b'name="mask"', self.requests[-1].content)
            self.assertEqual(len(store.list("asset", story["id"])), 3)

    def test_asset_quality_is_resolved_when_submitted(self):
        analysis = self.service.store.save("analysis", {})
        story = self.service.store.save("story", {"result": {"assets": [
            {"kind": "prop", "name": "茶杯", "design": "蓝色陶瓷"}], "visual_style": "写实"}}, analysis["id"])
        original = self.config_path.read_text(encoding="utf-8")
        with TestClient(create_app(self.config_path, start_worker=False)) as web:
            path = f"/api/stories/{story['id']}/assets/0"
            headers = {"X-VideoReplicator": "1"}
            self.assertEqual(web.post(path, headers=headers, params={"quality": "invalid"}).status_code, 422)
            for selection, configured in [(None, None), (None, "xhigh"), ("medium", "max")]:
                settings = f'\n[models.image.parameters]\nquality = "{configured}"\n' if configured else ""
                self.config_path.write_text(original + settings, encoding="utf-8")
                response = web.post(path, headers=headers, params={"quality": selection} if selection else {})
                self.assertEqual(response.status_code, 202)
                job = response.json()
                self.assertEqual(job["request"]["quality"], selection or configured)
                self.config_path.write_text(original + '\n[models.image.parameters]\nquality = "high"\n', encoding="utf-8")
                self.execute(job)
                body = json.loads(self.requests[-1].content)
                if selection or configured:
                    self.assertEqual(body["quality"], selection or configured)
                else:
                    self.assertNotIn("quality", body)

    def test_assets_and_storyboards_use_selected_saved_version_after_restart(self):
        video = self.import_video()
        analysis = self.execute(self.service.enqueue_analysis(video["id"]))
        headers = {"X-VideoReplicator": "1"}
        with TestClient(create_app(self.config_path, start_worker=False)) as web:
            stories = [self.execute(web.post("/api/stories", headers=headers, json={
                "analysis_id": analysis["id"], "instruction": brief}).json())
                for brief in ("A dog at the door", "A man in an office")]
            self.assertEqual(self.service.store.list("storyboard"), [])
        self.service = Service(self.config)
        with TestClient(create_app(self.config_path, start_worker=False)) as web:
            story, other = stories
            base = "/api/stories/" + story["id"]
            history = web.get("/api/analyses/" + analysis["id"] + "/stories").json()
            self.assertEqual([s["id"] for s in history["stories"]], [other["id"], story["id"]])
            job = web.post(base + "/assets/0", headers=headers).json()
            self.assertEqual(web.post(base + "/assets/0", headers=headers).status_code, 400)
            self.assertEqual(web.post(base + "/assets/1", headers=headers).status_code, 400)
            image = self.execute(job)
            self.assertEqual(image["parent_id"], story["id"])
            self.assertIn(story["instruction"], json.loads(self.requests[-1].content)["prompt"])
            self.assertTrue(web.get("/api/assets/" + image["id"] + "/image").content.startswith(b"\x89PNG"))
            board = self.execute(web.post(base + "/storyboards", headers=headers).json())
            self.assertEqual(board["parent_id"], story["id"])
            reports = web.get(f"/api/rounds/{analysis['job_id']}/calls").json()
            self.assertEqual({c["job_id"] for c in reports["items"]},
                {analysis["job_id"], job["id"], board["job_id"], *(s["origin_job_id"] for s in stories)})
            content = json.loads(self.requests[-1].content)["messages"][1]["content"]
            self.assertEqual(json.loads(content[-1]["text"])["story"], story["result"])
            self.assertNotIn(other["instruction"], json.dumps(content))
            self.assertFalse(any(c["type"] == "image_url" for c in content))
            another = self.execute(self.service.enqueue_analysis(video["id"]))
            separate = web.get(f"/api/rounds/{another['job_id']}/calls").json()
            self.assertEqual({c["job_id"] for c in separate["items"]}, {another["job_id"]})
            pick = f"/assets/0/select/{image['id']}"
            self.assertEqual(web.post(f"/api/stories/{other['id']}" + pick, headers=headers).status_code, 400)
            self.assertEqual(web.post(base + pick, headers=headers).status_code, 200)
            next_job = web.post(base + "/storyboards", headers=headers).json()
            self.assertEqual(web.delete("/api/assets/" + image["id"], headers=headers).status_code, 400)
            self.assertEqual(web.delete(base, headers=headers).status_code, 400)
            self.assertEqual(web.delete(base + pick, headers=headers).status_code, 200)
            second_board = self.execute(next_job)
            self.assertEqual(second_board["selected_images"], {"0": image["id"]})
            self.assertEqual(second_board["version_number"], 2)
            self.assertTrue(any(c["type"] == "image_url" for c in json.loads(self.requests[-1].content)["messages"][1]["content"]))
            workspace = web.get(base + "/workspace").json()
            self.assertEqual(workspace["selected_images"], {})
            self.assertEqual(workspace["boards"][0]["selected_images"], {"0": image["id"]})
            self.assertEqual(web.delete("/api/assets/" + image["id"], headers=headers).status_code, 400)
            self.assertEqual(self.execute(web.post(base + "/storyboards", headers=headers).json())["selected_images"], {})
            spare = self.execute(web.post(base + "/assets/0", headers=headers).json())
            self.assertEqual(web.post(base + pick, headers=headers).status_code, 200)
            self.assertEqual(web.post(base + "/assets/0/select/" + spare["id"], headers=headers).status_code, 200)
            self.assertEqual(web.delete(base + pick, headers=headers).status_code, 400)
            self.assertEqual(web.get(base + "/workspace").json()["selected_images"], {"0": spare["id"]})
            self.assertEqual(web.delete("/api/assets/" + spare["id"], headers=headers).status_code, 200)
            workspace = web.get(base + "/workspace").json()
            self.assertEqual(workspace["selected_images"], {})
            self.assertEqual([a["id"] for a in workspace["images"]], [image["id"]])
            self.assertFalse(self.service.store.resolve(spare["path"]).exists())
            self.assertEqual(web.delete(base, headers=headers).status_code, 200)
            self.assertEqual(web.get(base + "/workspace").status_code, 404)
            self.assertEqual(web.get(f"/api/assets/{image['id']}/image").status_code, 404)
            self.assertEqual(web.get(f"/api/stories/{other['id']}/workspace").status_code, 200)
            self.assertEqual(web.get(f"/api/records/{analysis['id']}").status_code, 200)

    def test_delete_only_storyboard_preserves_analysis(self):
        video = self.import_video()
        analysis = self.execute(self.service.enqueue_analysis(video['id']))
        first = self.execute(self.storyboard_job(analysis['id']))
        second = self.execute(self.storyboard_job(analysis['id']))
        self.service.delete('storyboard', first['job_id'])
        with self.assertRaises(KeyError):
            self.service.store.get(first['id'])
        self.assertFalse((self.config.data/'jobs'/first['job_id']).exists())
        self.assertEqual(self.service.store.get(analysis['id'])['id'], analysis['id'])
        self.assertEqual(self.service.store.get(second['id'])['id'], second['id'])
        self.assertTrue(self.service.store.resolve(video['path']).exists())

    def test_positive_integer_duration_validation(self):
        video = self.import_video()
        analysis = self.execute(self.service.enqueue_analysis(video['id']))
        count = len(self.requests)
        with TestClient(create_app(self.config_path, start_worker=False)) as web:
            for duration in (0, -1, 1.5, 2.0, True, '2', '1e2', 601):
                response = web.post('/api/stories', headers={'X-VideoReplicator': '1'},
                    json={'analysis_id': analysis['id'], 'target_duration': duration})
                self.assertIn(response.status_code, (400, 422), duration)
                with self.assertRaises(ValueError):
                    self.service.enqueue_story(analysis['id'], target_duration=duration)
        self.assertEqual(len(self.requests), count)
        self.assertEqual(self.service.store.child_jobs(analysis['id'], "story"), [])

    def test_partition_failure_preserves_script_and_retry_makes_no_model_call(self):
        video = self.import_video()
        analysis = self.execute(self.service.enqueue_analysis(video['id']))
        job = self.storyboard_job(analysis['id'], target_duration=4)
        failed = self.service.run_until(job['id'])
        self.assertEqual(failed['status'], 'failed')
        self.assertIn('不能自动截断镜头', failed['error'])
        original = self.config.data / 'jobs' / job['id'] / 'full-script.json'
        self.assertTrue(original.exists())
        count = len(self.requests)
        self.assertEqual(count, 4)
        self.config_path.write_text(self.config_path.read_text(encoding='utf-8').replace('clip_seconds = 1', 'clip_seconds = 3'), encoding='utf-8')
        result = self.execute(self.service.retry(job['id']))
        self.assertEqual(len(self.requests), count)
        self.assertEqual([c['duration'] for c in result['result']['clips']], [2, 2])
        self.assertEqual(json.loads(original.read_text(encoding='utf-8')), result['full_script'])

    def test_round_and_video_delete_cascade_keep_source(self):
        video = self.import_video()
        first_job = self.service.enqueue_analysis(video["id"])
        analysis = self.execute(first_job)
        storyboard = self.execute(self.storyboard_job(analysis["id"], "coffee"))
        second_job = self.service.enqueue_analysis(video["id"])
        with self.assertRaises(ValueError):
            self.service.delete("video", video["id"])
        self.execute(second_job)
        self.service.delete("round", first_job["id"])
        self.assertEqual(len(self.service.store.rounds(video["id"])), 1)
        self.assertTrue(self.service.store.resolve(video["path"]).is_file())
        self.assertFalse((self.config.data / "jobs" / first_job["id"]).exists())
        with self.assertRaises(KeyError):
            self.service.store.get(storyboard["id"])
        third = self.service.enqueue_analysis(video["id"])
        self.assertEqual(third["request"]["round_number"], 3)
        self.execute(third)
        self.service.delete("video", video["id"])
        self.assertEqual(self.service.store.list(), [])
        self.assertEqual(self.service.store.jobs(), [])
        self.assertEqual(self.service.store.calls()["total"], 0)
        self.assertFalse((self.config.data / "videos" / video["id"]).exists())
        self.assertTrue(self.video.is_file())

    def test_failed_cover_regeneration_cleans_only_its_partial_file(self):
        video = self.import_video()
        preview = self.service.store.resolve(video['preview'])
        cover = preview.parent / 'cover.jpg'
        cover.unlink()
        existing = set(cover.parent.iterdir())

        def fail_frame(source, destination, app, timestamp):
            destination.write_bytes(b'partial')
            raise ValueError('frame failed')

        with TestClient(create_app(self.config_path, start_worker=False)) as web:
            url = f"/api/videos/{video['id']}/cover"
            with patch('videoreplicator.web.media.frame', side_effect=fail_frame):
                self.assertEqual(web.get(url).status_code, 400)
            self.assertEqual(set(cover.parent.iterdir()), existing)
            self.assertEqual(web.get(url).status_code, 200)
            self.assertTrue(cover.is_file())

    def test_paginated_library_and_round_api(self):
        video = self.import_video()
        for i in range(12):
            self.service.store.save("video", {"name": f"fixture-{i}", "duration": 2, "size": 1})
        app = create_app(self.config_path, start_worker=False)
        headers = {"X-VideoReplicator": "1"}
        with TestClient(app) as web:
            first = web.get("/api/videos?page=1").json()
            last = web.get("/api/videos?page=2").json()
            self.assertEqual(first["total"], 13)
            self.assertEqual(len(first["items"]), 12)
            self.assertEqual(len(last["items"]), 1)
            self.assertEqual(web.get("/api/videos?page=0").status_code, 422)
            self.assertEqual(web.delete(f"/api/videos/{video['id']}").status_code, 403)
            result = web.post("/api/analyses", headers=headers, json={"video_id": video["id"]})
            self.assertEqual(result.status_code, 202)
            job = result.json()
            self.assertEqual(web.delete(f"/api/rounds/{job['id']}", headers=headers).status_code, 400)
            self.execute(job)
            self.assertEqual(web.get(f"/api/rounds/{job['id']}").json()["analysis"]["parent_id"], video["id"])
            calls = web.get(f"/api/calls?job_id={job['id']}").json()
            self.assertEqual(calls["total"], 2)
            call = calls["items"][0]
            detail = web.get(f"/api/jobs/{job['id']}/calls/{call['id']}")
            self.assertEqual(detail.status_code, 200)
            self.assertNotIn("test-secret-key", detail.text)
            self.assertEqual(web.delete(f"/api/videos/{video['id']}", headers=headers).status_code, 200)
            clamped = web.get("/api/videos?page=2").json()
            self.assertEqual(clamped["page"], 1)
            self.assertEqual(clamped["total"], 12)

    def test_single_audio_limit_fails_before_any_model_call(self):
        self.config_path.write_text(self.config_path.read_text(encoding="utf-8").replace('max_duration_seconds = 300', 'max_duration_seconds = 1'), encoding="utf-8")
        video = self.import_video()
        job = self.service.enqueue_analysis(video["id"])
        failed = self.service.run_until(job["id"])
        self.assertEqual(failed["status"], "failed")
        self.assertIn("不自动分段", failed["error"])
        self.assertEqual(len(self.requests), 0)

    def test_delete_rolls_back_files_when_database_fails(self):
        video = self.import_video()
        with self.service.store.connect() as con:
            con.execute("CREATE TRIGGER reject_delete BEFORE DELETE ON records BEGIN SELECT RAISE(ABORT, 'test failure'); END")
        import sqlite3
        with self.assertRaises(sqlite3.IntegrityError):
            self.service.delete("video", video["id"])
        self.assertTrue(self.service.store.resolve(video["path"]).exists())
        self.assertEqual(self.service.store.get(video["id"])["id"], video["id"])


class TimelineTest(unittest.TestCase):
    def test_h3_cut_format_and_gaps(self):
        clip = {"duration": 5, "shots": [{"start": 0, "end": 2, "source_start": 0, "source_end": 2, "description": "A cup."},
            {"start": 2, "end": 5, "source_start": 2, "source_end": 5, "description": "Coffee pours."}],
            "overall_soundscape": "Pouring.", "non_diegetic_music": "None"}
        PromptClip.model_validate(clip)
        prompt = h3_prompt(clip)
        self.assertIn("[Shot 2] At 00:02.000", prompt)
        self.assertNotIn("[Shot 1] At", prompt)
        clip["shots"][1]["start"] = 3
        with self.assertRaises(ValueError):
            PromptClip.model_validate(clip)


if __name__ == "__main__":
    unittest.main()
