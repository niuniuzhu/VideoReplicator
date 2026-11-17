import base64
from http.server import BaseHTTPRequestHandler, HTTPServer
import json
import io
import wave
import os
from pathlib import Path
import subprocess
import tempfile
import threading
import unittest
from unittest.mock import patch

import httpx
from fastapi.testclient import TestClient

from videoreplicator.config import initialize
from videoreplicator.web import create_app

HTTP_CLIENT = httpx.Client


class VideoGenerationTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.path = initialize(Path(temp.name) / "config.toml")
        self.app = create_app(self.path, start_worker=False)
        self.api = TestClient(self.app, headers={"X-VideoReplicator": "1"})
        self.service = self.app.state.service
        self.store = self.service.store
        analysis = self.store.save("analysis", {})
        self.story = self.store.save("story", {"result": {"assets": [{"name": "Cat"}]}}, analysis["id"])
        self.png = self.store.root / "asset.png"
        subprocess.run(["ffmpeg", "-v", "error", "-f", "lavfi", "-i", "color=red:s=64x64",
                        "-frames:v", "1", str(self.png)], check=True)
        image = self.store.save("asset", {"path": "asset.png"}, self.story["id"])
        self.clip = {"duration": 3.25, "shots": [{"description": "Cat waits."}],
                     "overall_soundscape": "Quiet", "non_diegetic_music": "None"}
        self.board = self.store.save("storyboard", {"result": {"clips": [self.clip]},
            "selected_images": {"0": image["id"]}}, self.story["id"])
        self.route = "/api/storyboards/" + self.board["id"] + "/clips/0/videos"
        self.requests = []
        self.transport = None
        client = httpx.Client
        def record(request):
            self.requests.append(request)
            return self.transport(request)
        self.enterContext(patch("videoreplicator.video_generation.httpx.Client", side_effect=lambda **kw:
                                client(**kw, transport=httpx.MockTransport(record))))
        self.enterContext(patch.dict(os.environ, VIDEOREPLICATOR_VIDEO_KEY=""))

    def poll_now(self, job):
        with self.store.connect() as con:
            con.execute("UPDATE jobs SET updated_at='2000-01-01' WHERE id=?", (job["id"],))
        self.service.tick()

    def test_export_selected_versions_with_matching_and_mixed_tracks(self):
        ids = []
        for index, size in enumerate(["64x64", "64x64", "96x54"]):
            job = self.store.enqueue("video_generation", {"storyboard_id": self.board["id"],
                "story_id": self.story["id"], "clip_index": index})
            folder = self.store.root / "jobs" / job["id"]
            folder.mkdir(parents=True, exist_ok=True)
            command = ["ffmpeg", "-v", "error", "-f", "lavfi", "-i", "color=red:s=" + size]
            if index == 2:
                command += ["-f", "lavfi", "-i", "sine=frequency=600"]
            subprocess.run(command + ["-t", "0.6", "-c:v", "libx264", str(folder / "result.mp4")], check=True)
            self.store.update_job(job["id"], status="succeeded")
            ids.append(job["id"])
        for selection in (ids[:2], ids):
            response = self.api.post("/api/videos/export-sequence", json=selection)
            self.assertEqual(response.status_code, 200, response.text if response.status_code != 200 else "")
            output = self.store.root / "export.mp4"
            output.write_bytes(response.content)
            info = json.loads(subprocess.check_output(["ffprobe", "-v", "error", "-show_format", "-show_streams",
                                                       "-of", "json", str(output)]))
            self.assertAlmostEqual(float(info["format"]["duration"]), len(selection) * 0.6, delta=0.15)
            video = next(t for t in info["streams"] if t["codec_type"] == "video")
            self.assertEqual((video["width"], video["height"]), (64, 64))
            self.assertEqual(any(t["codec_type"] == "audio" for t in info["streams"]), len(selection) == 3)
        self.assertEqual(self.api.post("/api/videos/export-sequence", json=ids[::2]).status_code, 400)
        route = "/api/videos/junction-preview"
        from videoreplicator import media
        with patch.object(media, "junction_preview", wraps=media.junction_preview) as render:
            for pair in (ids[:2], ids[:2], ids[1:], ids[:2]):
                preview = self.api.post(route, json=pair)
                self.assertEqual(preview.status_code, 200)
                self.assertAlmostEqual(float(preview.headers["X-Junction-Gap-Ms"]), 40, places=2)
                output.write_bytes(preview.content)
                self.assertAlmostEqual(media.probe(output, self.service.config.app)["duration"], 1.2, places=2)
            self.assertEqual(render.call_count, 3)
        self.assertEqual(self.api.post(route, json=ids[::2]).status_code, 400)

    def test_join_preserves_frames_across_h264_frame_rates(self):
        from videoreplicator.media import join_clips
        folder = self.store.root
        paths = []
        for rate in (24, 25):
            path = folder / f"shot-{rate}.mp4"
            subprocess.run(["ffmpeg", "-v", "error", "-f", "lavfi", "-i",
                            f"testsrc2=size=96x64:rate={rate}:duration=1",
                            "-c:v", "libx264", str(path)], check=True)
            paths.append(path)

        def frame_hashes(path):
            data = subprocess.check_output(["ffmpeg", "-v", "error", "-xerror", "-i", str(path),
                                            "-map", "0:v:0", "-fps_mode", "passthrough", "-f", "framemd5", "-"])
            return [line.rsplit(b",", 1)[1] for line in data.splitlines() if not line.startswith(b"#")]

        output = join_clips(paths, folder, self.service.config.app)
        self.assertEqual(frame_hashes(output), frame_hashes(paths[0]) + frame_hashes(paths[1]))

    def test_submit_resume_and_download_without_key(self):
        movie = self.store.root / "mock.mp4"
        subprocess.run(["ffmpeg", "-v", "error", "-f", "lavfi", "-i", "color=red:s=64x64:d=1",
                        "-c:v", "libx264", str(movie)], check=True)
        responses = iter([httpx.Response(202, json={"job_id": "remote-1"}),
                          httpx.Response(200, json={"status": "running"}),
                          httpx.Response(200, json={"status": "succeeded"}),
                          httpx.Response(403, json={"error": "access denied"}),
                          httpx.Response(200, json={"status": "succeeded"}),
                          httpx.Response(200, content=movie.read_bytes())])
        self.transport = lambda request: next(responses)
        job = self.api.post(self.route).json()
        self.assertEqual(self.api.post(self.route).status_code, 400)
        self.service.tick()
        sent = json.loads(self.requests[0].content)
        self.assertEqual(sent["model"], "Pika_Flex_Ref2VA_FirstLast")
        self.assertEqual(sent["duration"], 4)
        text, image = sent["content"]
        self.assertIn("Cat waits.", text["text"])
        self.assertIn("<Picture 1> Cat", text["text"])
        self.assertEqual(image["role"], "reference_image")
        self.assertEqual(base64.b64decode(image["image_url"]["url"].split(",")[1]), self.png.read_bytes())
        self.assertEqual(self.requests[0].url.path, "/v1/pika/ref2va-firstlast/jobs")
        # Reopen the same database with a new worker. A known ID must only be queried.
        self.service = create_app(self.path, start_worker=False).state.service
        self.poll_now(job)
        self.assertEqual(self.store.job(job["id"])["progress"], "正在生成视频")
        self.poll_now(job)
        self.assertEqual(self.store.job(job["id"])["status"], "failed")
        retry = self.api.post("/api/jobs/" + job["id"] + "/retry").json()
        self.service.tick()
        download = self.api.get("/api/jobs/" + retry["id"] + "/video")
        self.assertEqual(download.status_code, 200)
        self.assertEqual(download.content, movie.read_bytes())
        self.assertIn("attachment", download.headers["content-disposition"])
        self.assertEqual([r.method for r in self.requests], ["POST", "GET", "GET", "GET", "GET", "GET"])
        self.assertEqual(self.requests[-1].url.path, "/v1/jobs/remote-1/result")
        logs = [json.loads(p.read_text(encoding="utf-8")) for p in self.store.root.glob("jobs/*/calls/*.json")]
        self.assertCountEqual([c["tag"] for c in logs], ["submit", "poll", "poll", "download", "poll", "download"])
        self.assertFalse(any("data:image/" in json.dumps(c) for c in logs))
        downloaded = next(c for c in logs if c["tag"] == "download" and c["status"] == "succeeded")
        self.assertEqual(downloaded["response"], {"media_bytes": movie.stat().st_size})
        self.assertTrue(all("X-API-Key" not in r.headers for r in self.requests))
        self.assertEqual(self.api.get("/api/jobs/" + job["id"] + "/video").status_code, 404)

    def test_mv_clip_history_and_request(self):
        body = {"duration": 8.25, "max_shot": 15, "instruction": "", "seed": "42",
                "images": ["data:image/png;base64," + base64.b64encode(self.png.read_bytes()).decode()],
                "pcm": base64.b64encode(bytes(80000) + b"\x12\x34" * 92000).decode()}
        clips = [{"start": 2.5, "end": 8.25, "prompt": "Pan <Picture 1>", "picture": 1}]
        with patch("videoreplicator.web.generate_mv_prompt", return_value=clips):
            board = self.api.post("/api/mv/storyboard", json=body).json()
        owner = "/api/mv/records/" + board["record_id"]
        version = owner + "/versions/1"
        route = version + "/clips/0/videos"
        movie = self.store.root / "mv-test.mp4"
        subprocess.run(["ffmpeg", "-v", "error", "-f", "lavfi", "-i", "color=blue:s=64x64:d=1",
                        "-c:v", "libx264", str(movie)], check=True)
        ids = []
        for resolution, ratio in (("480p", "2:3"), ("832p", "3:2"), ("240p", "16:9")):
            params = {"resolution": resolution, "ratio_source": "explicit", "start": 2.5}
            output = {"width": 64, "height": 64, "duration_seconds": 1, "audio_tracks": []}
            responses = iter([httpx.Response(202, json={"job_id":"mv-test", "seed":"42",
                                                        "workflow":"h3/music-video", "effective_params":params}),
                              httpx.Response(200, json={"status":"running", "queue_seconds":0, "usage":None}),
                              httpx.Response(200, json={"status":"succeeded", "video":output, "effective_params":None}),
                              httpx.Response(200, content=movie.read_bytes())])
            self.transport = lambda request: next(responses)
            options = {"resolution":resolution, "ratio":ratio}
            if ids:
                options["first_frame"] = {"job_id":ids[0], "edge":"last_frame"}
                options["last_frame"] = {"name":"end.png", "data":body["images"][0]}
                preview = self.api.get(owner + "/frame-sources/" + ids[0] + "/last_frame")
                self.assertEqual(preview.status_code, 200)
                self.assertEqual(preview.headers["content-type"], "image/png")
                tile = self.api.get(f"{owner}/frame-sources/{ids[0]}/first_frame?thumbnail=true")
                self.assertEqual(tile.headers["content-type"], "image/jpeg")
                self.assertTrue(tile.content.startswith(bytes.fromhex("ffd8")))
            job = self.api.post(route, json=options).json()
            ids.insert(0, job["id"])
            self.assertEqual(self.api.post(route, json={}).status_code, 400)
            self.service.tick()
            sent = json.loads(self.requests[-1].content)
            self.assertEqual(self.requests[-1].url.path, "/v1/h3/music-video/jobs")
            self.assertNotIn("start", sent)
            self.assertNotIn("duration", sent)
            self.assertEqual((sent["resolution"], sent["ratio"], sent["seed"]), (resolution, ratio, "42"))
            audio_url = sent["content"][2]["audio_url"]["url"]
            self.assertTrue(audio_url.startswith("data:audio/wav;base64,"))
            with wave.open(io.BytesIO(base64.b64decode(audio_url.split(",")[1]))) as audio:
                self.assertEqual(audio.readframes(audio.getnframes()), b"\x12\x34" * 92000)
            self.assertEqual([item["type"] for item in sent["content"][:3]], ["text", "image_url", "audio_url"])
            if "first_frame" in options:
                first, last = sent["content"][3:]
                self.assertEqual([first["role"], last["role"]], ["first_frame", "last_frame"])
                self.assertEqual(base64.b64decode(first["image_url"]["url"].split(",")[1]), preview.content)
                self.assertEqual(last["image_url"]["url"], body["images"][0])
                self.assertEqual(self.api.get(job["request"]["last_frame"]["url"]).content, self.png.read_bytes())
            self.poll_now(job)
            self.assertEqual(self.api.get(version + "/videos").json()[0]["request"]["remote_metadata"]["queue_seconds"], 0)
            self.poll_now(job)
            self.assertEqual(self.store.job(job["id"])["request"]["remote_metadata"], {
                "workflow":"h3/music-video", "effective_params":params, "queue_seconds":0, "video":output})
            self.assertEqual(self.api.get("/api/jobs/" + job["id"] + "/video").content, movie.read_bytes())
        history = self.api.get(version + "/videos").json()
        self.assertEqual([job["id"] for job in history], ids)
        # Older installations retained the provider response only in their call logs.
        with self.store.connect() as con:
            con.execute("UPDATE jobs SET request=json_remove(request, '$.remote_metadata')")
            con.execute("PRAGMA user_version=1")
        restored = create_app(self.path, start_worker=False).state.service.store
        self.assertEqual([restored.job(job["id"])["request"] for job in history],
                         [job["request"] for job in history])
        self.assertEqual(self.api.get(owner + "/versions/2/videos").json(), [])
        self.assertEqual(self.api.delete(version + "/clips/1/videos/" + ids[1]).status_code, 404)
        self.assertEqual(self.api.delete(route + "/" + ids[1]).status_code, 200)
        self.assertEqual([job["id"] for job in self.api.get(version + "/videos").json()], [ids[0], ids[2]])
        self.assertEqual(self.api.get("/api/jobs/" + ids[1] + "/video").status_code, 404)
        self.assertEqual(self.api.get(history[0]["request"]["first_frame"]["url"]).content, preview.content)
        self.assertEqual(self.api.delete(owner).status_code, 200)
        for job_id in ids:
            self.assertFalse((self.store.root / "jobs" / job_id).exists())

    def test_clip_edits_freeze_job_inputs_and_duration(self):
        from videoreplicator.video_generation import build_mv_request
        body = {"duration": 6, "max_shot": 5, "instruction": "", "pcm": base64.b64encode(bytes(192000)).decode(),
                "images": ["data:image/png;base64,AAAA"]}
        clips = [{"start": 0, "end": 3, "prompt": "3-second wide <Picture 1>", "picture": 1},
                 {"start": 3, "end": 6, "prompt": "3-second close <Picture 1>", "picture": 1}]
        with patch("videoreplicator.web.generate_mv_prompt", return_value=clips):
            board = self.api.post("/api/mv/storyboard", json=body).json()
        owner = "/api/mv/records/" + board["record_id"]
        clip = owner + "/versions/1/clips/0"
        edited = {"prompt": "3-second pan <Picture 1>", "expected": 0,
                  "images": {"1": {"name": "new.png", "data": "data:image/png;base64,AQID"}}}
        self.assertEqual(self.api.put(clip, json=edited).status_code, 200)
        self.assertEqual(self.api.put(clip, json=edited).status_code, 400)
        settings = self.path.read_text(encoding="utf-8").replace(
            '[models.rewrite]\nbase_url = ""\nmodel = ""',
            '[models.rewrite]\nbase_url = "https://example.invalid"\nmodel = "test"')
        self.path.write_text(settings, encoding="utf-8")
        from videoreplicator.mv import RewrittenShot
        with patch("videoreplicator.mv.ModelClient.chat_result",
                   return_value=RewrittenShot(number=1, duration_seconds=3, prompt="### 1\n0–3s: ### 1\n时长3秒，tilt <Picture 1>")) as model:
            draft = self.api.post(clip + "/rewrite", json={"expected": 1, "images": edited["images"],
                                                          "prompt": "Edited in dialog <Picture 1>", "requirements": "steady camera"})
        self.assertEqual(draft.status_code, 200, draft.text)
        self.assertEqual(draft.json()["prompt"], "0–3s: tilt <Picture 1>")
        self.assertEqual(model.call_args.args[1][-1]["image_url"]["url"], edited["images"]["1"]["data"])
        brief = json.loads(model.call_args.args[1][0]["text"])
        self.assertEqual(brief["current_prompt"], "Edited in dialog <Picture 1>")
        self.assertEqual(brief["rewrite_requirements"], "steady camera")
        self.assertEqual(brief["number"], 1)
        self.assertEqual([item["duration"] for item in brief["planned_shots"]], [3, 3])
        for number, duration, prompt in [(2, 3, "close <Picture 1>"), (1, 4, "close <Picture 1>"),
                                         (1, 3, "At 4 seconds: close <Picture 1>")]:
            with patch("videoreplicator.mv.ModelClient.chat_result",
                       return_value=RewrittenShot(number=number, duration_seconds=duration, prompt=prompt)):
                self.assertEqual(self.api.post(clip + "/rewrite", json={"expected": 1}).status_code, 400)
        job = self.api.post(clip + "/videos", json={}).json()
        restore = {"expected": 1, "prompt": clips[0]["prompt"], "images": {"1": None}}
        self.assertEqual(self.api.put(clip, json=restore).status_code, 200)
        payload = json.loads(build_mv_request(self.store, job["request"], self.service.config.app))
        self.assertEqual(payload["content"][0]["text"], edited["prompt"])
        self.assertEqual(payload["content"][1]["image_url"]["url"], edited["images"]["1"]["data"])
        self.assertEqual(job["request"]["clip_inputs"]["revision"], 2)
        with self.store.connect() as con:
            con.execute("UPDATE jobs SET status='succeeded' WHERE id=?", (job["id"],))
        selection = clip + "/adopt/" + job["id"]
        self.assertEqual(self.api.post(selection).json()["selected_video"], job["id"])
        self.assertEqual(self.api.delete(selection + "-stale").status_code, 400)
        self.assertEqual(self.api.delete(selection).json(), {"selected_video": None})
        self.assertNotIn("selected_video", self.api.get(owner).json()["snapshot"]["clips"][0])
        rerun = self.api.post(clip + "/videos", json={"source_job_id": job["id"], "resolution": "1080p"})
        self.assertEqual(rerun.status_code, 202, rerun.text)
        request = rerun.json()["request"]
        self.assertEqual(request["clip_inputs"], job["request"]["clip_inputs"])
        self.assertEqual(self.store.job(job["id"])["request"], job["request"])
        generated = json.loads(build_mv_request(self.store, request, self.service.config.app))
        self.assertEqual(generated, {**payload, "resolution": "1080p"})
        self.assertEqual(self.api.get(owner).json()["snapshot"]["clips"][0]["revisions"][-1], restore["prompt"])
        self.assertNotIn("duration", payload)
        self.assertEqual(self.api.put(clip, json={**restore, "expected": 2, "duration": 4}).status_code, 422)
        self.assertEqual(self.api.put(clip, json={**restore, "expected": 2, "prompt":"4-second shot <Picture 1>"}).status_code, 400)
        with patch("videoreplicator.mv.ModelClient.chat_result",
                   return_value=RewrittenShot(number=1, duration_seconds=3, prompt="4-second shot <Picture 1>")):
            invalid = self.api.post(clip + "/rewrite", json={"expected": 2})
        self.assertEqual(invalid.status_code, 400)
        current = self.api.get(owner).json()["snapshot"]["clips"]
        self.assertEqual([(c["start"], c["end"]) for c in current], [(0, 3), (3, 6)])
        self.assertFalse(self.requests)

    def test_delete_mv_version_and_confirm_last_record(self):
        body = {"duration": 1, "max_shot": 1, "instruction": "", "pcm": "AAAA",
                "images": ["data:image/png;base64,AAAA"]}
        clips = [{"start": 0, "end": 1, "prompt": "test", "picture": 1}]
        self.enterContext(patch("videoreplicator.web.generate_mv_prompt", return_value=clips))
        first = self.api.post("/api/mv/storyboard", json=body).json()
        owner = "/api/mv/records/" + first["record_id"]
        versions = owner + "/versions"
        second = self.api.post(versions, json={**body, "images": ["data:image/png;base64,AQID"]}).json()
        kept = self.api.post(versions + "/1/clips/0/videos", json={}).json()
        removed = self.api.post(versions + "/2/clips/0/videos", json={}).json()
        self.assertEqual(self.api.delete(versions + "/2").status_code, 400)
        self.assertEqual(self.api.get(owner).json()["number"], 2)
        self.store.update_job(removed["id"], status="failed")
        folder = self.store.root / "jobs" / removed["id"]
        folder.mkdir(parents=True, exist_ok=True)
        self.assertEqual(self.api.delete(versions + "/2").json()["next_version"], 1)
        self.assertFalse(folder.exists())
        self.assertEqual(self.api.get(second["images"][0]["url"]).status_code, 404)
        self.assertEqual(self.api.get(first["song"]["url"]).status_code, 200)
        self.assertEqual(self.api.get(first["images"][0]["url"]).status_code, 200)
        self.assertEqual(self.api.get(versions + "/1/videos").json()[0]["id"], kept["id"])
        self.assertEqual(self.api.get(versions + "/2/videos").json(), [])
        self.assertEqual(self.api.post(versions, json=body).json()["number"], 3)
        self.assertEqual(self.api.delete(versions + "/2?delete_if_last=true").status_code, 404)
        self.assertEqual(self.api.delete(versions + "/3?delete_if_last=true").json()["next_version"], 1)
        self.store.update_job(kept["id"], status="failed")
        self.assertEqual(self.api.delete(versions + "/1").status_code, 400)
        self.assertEqual(self.api.get(owner).json()["number"], 1)
        self.assertIsNone(self.api.delete(versions + "/1?delete_if_last=true").json()["next_version"])
        self.assertEqual(self.api.get(owner).status_code, 404)
        self.assertEqual(self.api.get(first["song"]["url"]).status_code, 404)

    def test_socket_disconnect_then_download_same_job(self):
        movie = self.store.root / "source.mp4"
        subprocess.run(["ffmpeg", "-v", "error", "-f", "lavfi", "-i", "color=blue:s=64x64:d=1",
                        "-c:v", "libx264", str(movie)], check=True)
        video = movie.read_bytes()
        calls = []
        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def do_POST(self):
                calls.append(self.path)
                self.rfile.read(int(self.headers["Content-Length"]))
                self.send_response(202)
                self.end_headers()
                self.wfile.write(b'{"job_id":"same-id"}')

            def do_GET(self):
                calls.append(self.path)
                attempt = calls.count(self.path)
                if self.path.endswith("/result"):
                    self.send_response(200)
                    self.send_header("Content-Length", str(len(video)))
                    self.end_headers()
                    self.wfile.write(video[:100] if attempt == 1 else video)
                elif attempt == 1:
                    return  # Close the socket before the status line.
                elif attempt == 2:
                    self.send_error(503)
                else:
                    self.send_response(200)
                    self.end_headers()
                    self.wfile.write(b'{"status":"succeeded"}')

        with HTTPServer(("127.0.0.1", 0), Handler) as server:
            address = f"http://127.0.0.1:{server.server_port}"
            config = self.path.read_text(encoding="utf-8")
            self.path.write_text(config.replace(self.service.config.model("video")["base_url"], address), encoding="utf-8")
            thread = threading.Thread(target=server.serve_forever, daemon=True)
            thread.start()
            try:
                with patch("videoreplicator.video_generation.httpx.Client",
                           side_effect=lambda **kw: HTTP_CLIENT(trust_env=False, **kw)):
                    job = self.api.post(self.route).json()
                    self.service.tick()
                    for delay in (5, 10, 20):
                        self.poll_now(job)
                        current = self.store.job(job["id"])
                        self.assertEqual(current["status"], "running")
                        self.assertEqual(current["request"]["retry_delay"], delay)
                        self.assertEqual(current["request"]["remote_id"], "same-id")
                        self.assertIsNone(self.store.next_job())
                    folder = self.store.root / "jobs" / job["id"]
                    self.assertFalse((folder / "result.part").exists())
                    self.assertFalse((folder / "result.mp4").exists())
                    self.service = create_app(self.path, start_worker=False).state.service
                    self.poll_now(job)
            finally:
                server.shutdown()
                thread.join()
        self.assertEqual(self.api.get("/api/jobs/" + job["id"] + "/video").content, video)
        status = "/v1/jobs/same-id"
        self.assertEqual(calls, ["/v1/pika/ref2va-firstlast/jobs", status, status, status,
                                 status + "/result", status, status + "/result"])

    def test_text_only_optional_key_and_report_remote_failure(self):
        board = self.store.save("storyboard", {"result": {"clips": [self.clip]}}, self.story["id"])
        self.transport = lambda r: httpx.Response(202, json={"job_id": "remote-2"}) if r.method == "POST" else (
            httpx.Response(200, json={"status": "failed", "error": "workflow failed"}))
        with patch.dict(os.environ, VIDEOREPLICATOR_VIDEO_KEY="optional-key"):
            job = self.service.enqueue_video(board["id"], 0)
            self.service.tick()
            self.poll_now(job)
        self.assertEqual(len(json.loads(self.requests[0].content)["content"]), 1)
        self.assertTrue(all(r.headers["X-API-Key"] == "optional-key" for r in self.requests))
        self.assertEqual(self.store.job(job["id"])["error"], "workflow failed")
        self.assertTrue(self.store.job(job["id"])["request"]["remote_failed"])

    def test_lost_submission_response_is_not_retried(self):
        def disconnect(request):
            raise httpx.ReadError("connection reset", request=request)
        self.transport = disconnect
        job = self.api.post(self.route).json()
        self.service.tick()
        self.poll_now(job)
        self.assertEqual(self.store.job(job["id"])["status"], "failed")
        self.assertEqual([r.method for r in self.requests], ["POST"])
        call, = self.store.calls(job["id"], status="failed")["items"]
        self.assertEqual(call["tag"], "submit")
        self.assertIn("未确认", call["error"])

    def mv_video_route(self):
        body = {"duration": 4, "max_shot": 15, "instruction": "", "pcm": "AAAA",
                "images": ["data:image/png;base64," + base64.b64encode(self.png.read_bytes()).decode()]}
        clips = [{"start": 0, "end": 4, "prompt": "Pan <Picture 1>", "picture": 1}]
        with patch("videoreplicator.web.generate_mv_prompt", return_value=clips):
            board = self.api.post("/api/mv/storyboard", json=body).json()
        return "/api/mv/records/" + board["record_id"] + "/versions/1/clips/0/videos"

    def test_mv_cancel(self):
        route = self.mv_video_route()
        job = self.api.post(route, json={}).json()
        self.assertEqual(self.api.post("/api/jobs/" + job["id"] + "/cancel").json()["status"], "cancelled")

        self.service.tick()
        self.assertEqual(self.requests, [])
        for cancelled in (True, False):
            job = self.api.post(route, json={}).json()
            self.store.update_job(job["id"], request=dict(job["request"], remote_id="existing"), status="running")
            cancel = "/api/jobs/" + job["id"] + "/cancel"
            self.assertEqual(self.api.post(cancel).status_code, 202)
            self.assertEqual(self.api.post(cancel).status_code, 202)
            responses = [httpx.Response(200, json={"job_id":"existing", "cancel_requested":cancelled}),
                         httpx.Response(200, json={"status":"failed","error_code":"job_cancelled"} if cancelled
                                        else {"status":"succeeded"}), httpx.Response(200, content=b"video")]
            self.transport = lambda r: responses.pop(0)
            self.requests.clear()
            self.poll_now(job)
            with patch("videoreplicator.video_generation.media.probe"):
                self.poll_now(job)
            self.assertEqual(self.store.job(job["id"])["status"], "cancelled" if cancelled else "succeeded")
            self.assertEqual([r.url.path for r in self.requests if r.method == "POST"], ["/v1/jobs/existing/cancel"])
            self.assertEqual(self.api.post(cancel).status_code, 400)

    def test_mv_upscale_stays_with_source_and_sequence_preference(self):
        route = self.mv_video_route()
        version = route.split("/clips/")[0]
        source = self.api.post(route, json={}).json()["id"]
        folder = self.store.root / "jobs" / source
        folder.mkdir(parents=True, exist_ok=True)
        file = folder / "result.mp4"
        subprocess.run(["ffmpeg", "-v", "error", "-f", "lavfi", "-i", "color=s=320x180:d=0.2",
                        "-c:v", "libx264", str(file)], check=True)
        self.store.update_job(source, status="succeeded")
        take = route + "/" + source
        endpoint = take + "/upscale"
        self.assertEqual(self.api.get(endpoint).json(), {"width":320, "height":180, "scale":6,
                         "target_width":1920, "target_height":1080})
        self.assertEqual(self.api.get(endpoint.replace("/clips/0/", "/clips/1/")).status_code, 404)
        job = self.api.post(endpoint).json()
        self.assertEqual(self.api.post(endpoint).json()["id"], job["id"])
        self.assertEqual(self.api.delete(take).status_code, 400)
        self.assertEqual(self.api.put(take + "/sequence-quality/" + job["id"]).status_code, 400)
        def remote(request):
            if request.method == "POST":
                self.assertTrue(request.url.path.endswith("/v1/recavsr/upscale/jobs"))
                self.assertIn(b'name="source_video"', request.content)
                self.assertIn(file.read_bytes(), request.content)
                return httpx.Response(202, json={"job_id":"upscale-remote"})
            if request.url.path.endswith("/result"):
                return httpx.Response(200, content=file.read_bytes())
            return httpx.Response(200, json={"status":"succeeded"})
        self.transport = remote
        self.poll_now(job)
        self.poll_now(job)
        saved, = self.api.get(version + "/videos").json()
        self.assertEqual((saved["id"], saved["upscale"]["status"]), (source, "succeeded"))
        self.assertEqual(self.api.post(endpoint).json()["id"], job["id"])
        self.assertEqual(self.api.put(take + "/sequence-quality/" + job["id"]).status_code, 200)
        self.assertEqual(self.store.job(source)["request"]["sequence_video"], job["id"])
        self.assertIn("V1-upscale-1080p", self.api.get("/api/jobs/" + job["id"] + "/video").headers["Content-Disposition"])
        sources = self.api.get(version.split("/versions/")[0] + "/frame-sources").json()
        self.assertEqual([row["id"] for row in sources], [source])
        self.assertEqual(self.api.put(take + "/sequence-quality/" + source).status_code, 200)
        self.assertNotIn("sequence_video", self.store.job(source)["request"])
        for bad in ("0.4", "8.1", "nan"):
            self.assertEqual(self.api.post(endpoint, params={"scale":bad}).status_code, 422)
        self.assertEqual(self.api.post(endpoint, params={"scale":1.25}).status_code, 400)  # 400 x 225
        second = self.api.post(endpoint, params={"scale":2.5}).json()
        self.assertEqual((second["request"]["target_width"], second["request"]["target_height"]), (800, 450))
        self.assertNotEqual(second["id"], job["id"])
        self.assertEqual(self.api.post(endpoint, params={"scale":2.5}).json()["id"], second["id"])
        variants = self.api.get(version + "/videos").json()[0]["upscales"]
        self.assertEqual([item["id"] for item in variants], [second["id"], job["id"]])
        self.poll_now(second)
        self.assertIn(b'\r\n\r\n2.5\r\n', self.requests[-1].content)
        self.poll_now(second)
        self.assertEqual(self.api.delete(take).status_code, 200)
        self.assertFalse((self.store.root / "jobs" / job["id"]).exists())
        self.assertEqual(self.api.get(version + "/videos").json(), [])

    def test_mv_resume_old_job_and_keep_polling_through_transient_errors(self):
        route = self.mv_video_route()
        job = self.api.post(route, json={}).json()
        request = dict(job["request"], remote_id="old-h3-id")
        self.store.update_job(job["id"], request=request, status="failed", progress="处理失败", error="SSL EOF")
        route = "/api/jobs/" + job["id"] + "/resume-query"
        self.assertEqual(self.store.job(job["id"])["progress"], "状态查询中断")
        self.assertIsNone(self.store.next_job())
        self.assertEqual(self.api.post(route).json()["id"], job["id"])
        self.assertEqual(self.api.post(route).status_code, 400)

        def timeout(request):
            raise httpx.ReadTimeout("timed out", request=request)
        self.transport = timeout
        self.service.tick()
        self.assertEqual(self.store.job(job["id"])["request"]["retry_delay"], 5)
        self.transport = lambda r: httpx.Response(200, json={"status": "queued", "stage": "queued", "queue_ahead": 0})
        self.poll_now(job)
        self.assertEqual(self.store.job(job["id"])["request"]["remote_metadata"]["queue_ahead"], 0)
        self.transport = lambda r: httpx.Response(200, json={"status": "running", "stage": "sampling",
                                                             "current_step": 12, "total_steps": 20, "progress_percent": 60})
        self.poll_now(job)
        metadata = self.store.job(job["id"])["request"]["remote_metadata"]
        self.assertIsNone(metadata["queue_ahead"])
        self.assertEqual([metadata[k] for k in ("stage","current_step","total_steps","progress_percent")],
                         ["sampling",12,20,60])
        self.assertNotIn("retry_delay", self.store.job(job["id"])["request"])
        self.transport = lambda r: httpx.Response(503)
        for delay in (5, 10, 20, 40, 60, 60):
            self.poll_now(job)
            current = self.store.job(job["id"])
            self.assertEqual(current["status"], "running")
            self.assertEqual(current["request"]["retry_delay"], delay)
            self.assertIsNone(self.store.next_job())
        self.transport = lambda r: (httpx.Response(200, content=b"test video") if r.url.path.endswith("/result")
                                    else httpx.Response(200, json={"status": "succeeded"}))
        with patch("videoreplicator.video_generation.media.probe"):
            self.poll_now(job)
        self.assertEqual(self.store.job(job["id"])["status"], "succeeded")
        self.assertEqual(self.api.post(route).status_code, 400)
        self.assertEqual([(r.method, r.url.path) for r in self.requests],
                         [("GET", "/v1/jobs/old-h3-id")] * 10 + [("GET", "/v1/jobs/old-h3-id/result")])

    def test_exhausted_retries_can_continue_with_same_remote_id(self):
        self.transport = lambda r: (httpx.Response(202, json={"job_id": "remote-3"}) if r.method == "POST"
                                    else httpx.Response(504))
        job = self.api.post(self.route).json()
        self.service.tick()
        for delay in (5, 10, 20, 40, 60):
            self.poll_now(job)
            self.assertEqual(self.store.job(job["id"])["request"]["retry_delay"], delay)
        self.poll_now(job)
        self.assertEqual(self.store.job(job["id"])["status"], "failed")
        retry = self.api.post("/api/jobs/" + job["id"] + "/retry").json()
        self.service.tick()
        self.assertEqual(self.store.job(retry["id"])["request"]["retry_delay"], 5)
        self.assertTrue(all(r.url.path == "/v1/jobs/remote-3" for r in self.requests[1:]))
        self.assertEqual(sum(r.method == "POST" for r in self.requests), 1)
