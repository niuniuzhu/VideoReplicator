import base64
from http.server import BaseHTTPRequestHandler, HTTPServer
import json
import io
import wave
from pathlib import Path
import subprocess
import tempfile
import threading
import unittest
from unittest.mock import patch

import httpx
from fastapi.testclient import TestClient

from image_fixture import png_uri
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

    def test_export_board_fills_missing_shots_with_stills_or_black(self):
        jobs = []
        for index in range(2):
            job = self.store.enqueue("video_generation", {"storyboard_id": self.board["id"],
                "story_id": self.story["id"], "clip_index": index * 2})
            folder = self.store.root / "jobs" / job["id"]
            folder.mkdir(parents=True, exist_ok=True)
            subprocess.run(["ffmpeg", "-v", "error", "-f", "lavfi", "-i", "color=red:s=96x54",
                            "-t", "0.6", "-c:v", "libx264", str(folder / "result.mp4")], check=True)
            self.store.update_job(job["id"], status="succeeded")
            jobs.append(job["id"])
        with self.store.connect() as con:
            con.execute("INSERT INTO mv_records(id,name,created_at,last_version) VALUES('mv2_fixture','导出','2026-01-01',1)")
            digest = self.store.save_mv_media(con, "mv2_fixture", "image/png", self.png.read_bytes(), "still.png")
        still = f"/api/mv/records/mv2_fixture/media/{digest}"
        output = self.store.root / "board.mp4"
        for gap in ({"duration": 0.5}, {"duration": 0.5, "image": still}):
            response = self.api.post("/api/videos/export-board", json=[{"job": jobs[0]}, gap, {"job": jobs[1]}])
            self.assertEqual(response.status_code, 200, response.text if response.status_code != 200 else "")
            output.write_bytes(response.content)
            info = json.loads(subprocess.check_output(["ffprobe", "-v", "error", "-show_format", "-show_streams",
                                                       "-of", "json", str(output)]))
            self.assertAlmostEqual(float(info["format"]["duration"]), 1.7, delta=0.2)
            video = next(t for t in info["streams"] if t["codec_type"] == "video")
            self.assertEqual((video["width"], video["height"]), (96, 54))
        # A stretch of the timeline: the tail of one take, a gap, and more than the next take holds
        # (its last frame is held), so the export lasts exactly as long as the stretch.
        stretch = [{"job": jobs[0], "start": 0.2, "duration": 0.4}, {"duration": 0.3}, {"job": jobs[1], "start": 0, "duration": 0.9}]
        response = self.api.post("/api/videos/export-board", json=stretch)
        self.assertEqual(response.status_code, 200, response.text if response.status_code != 200 else "")
        output.write_bytes(response.content)
        info = json.loads(subprocess.check_output(["ffprobe", "-v", "error", "-show_format", "-show_streams",
                                                   "-of", "json", str(output)]))
        self.assertAlmostEqual(float(info["format"]["duration"]), 1.6, delta=0.15)
        self.assertTrue(any(t["codec_type"] == "audio" for t in info["streams"]))
        only_stills = self.api.post("/api/videos/export-board", json=[{"duration": 0.4, "image": still}, {"duration": 0.4}])
        self.assertEqual(only_stills.status_code, 200)
        for bad in ([], [{"duration": 0}], [{"duration": 0.5, "image": "/api/assets/x"}]):
            self.assertEqual(self.api.post("/api/videos/export-board", json=bad).status_code, 400, bad)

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
        self.assertEqual(self.api.post(route, json={"model": "unknown"}).status_code, 422)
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
                options["model"] = "h3"
                options["deflicker"] = True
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
            self.assertEqual(sent["model"], options.get("model", "h3"))
            self.assertNotIn("deflicker", sent)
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
                "images": [png_uri()]}
        clips = [{"start": 0, "end": 3, "prompt": "3-second wide <Picture 1>", "picture": 1},
                 {"start": 3, "end": 6, "prompt": "3-second close <Picture 1>", "picture": 1}]
        with patch("videoreplicator.web.generate_mv_prompt", return_value=clips):
            board = self.api.post("/api/mv/storyboard", json=body).json()
        owner = "/api/mv/records/" + board["record_id"]
        clip = owner + "/versions/1/clips/0"
        edited = {"prompt": "3-second pan <Picture 1>", "expected": 0,
                  "images": {"1": {"name": "new.png", "data": png_uri(1)}}}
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
        frame_png = self.png.read_bytes()
        cut_frame = {"job_id": "job_previous_shot", "edge": "last_frame"}
        saved_frame = {"media_digest": board["images"][0]["url"].rsplit("/", 1)[1]}
        uploaded = edited["images"]["1"]
        choices = (
            ({"first_frame": uploaded}, [("首帧", uploaded["data"])]),
            ({"last_frame": saved_frame}, [("尾帧", body["images"][0])]),
            ({"first_frame": cut_frame, "last_frame": uploaded},
             [("首帧", "data:image/png;base64," + base64.b64encode(frame_png).decode()), ("尾帧", uploaded["data"])]),
        )
        with patch("videoreplicator.mv.extract_frame", return_value=({}, frame_png)) as extract, \
             patch("videoreplicator.mv.ModelClient.chat_result", return_value=RewrittenShot(
                 number=1, duration_seconds=3, prompt="slow pan <Picture 1>")) as writer:
            for frames, expected_frames in choices:
                result = self.api.post(clip + "/rewrite", json={"expected": 1, **frames})
                self.assertEqual(result.status_code, 200, result.text)
                sent = writer.call_args.args[1]
                self.assertEqual(len(sent), 3 + len(expected_frames) * 2)
                self.assertEqual(sent[2]["image_url"]["url"], uploaded["data"])
                for offset, (label, uri) in enumerate(expected_frames):
                    self.assertTrue(sent[3 + offset * 2]["text"].startswith(label))
                    self.assertEqual(sent[4 + offset * 2]["image_url"]["url"], uri)
            extract.assert_called_once()
            self.assertEqual(extract.call_args.args[2:], (board["record_id"], cut_frame["job_id"], "last_frame"))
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
        legacy = dict(job["request"])
        legacy.pop("model")
        self.assertEqual(json.loads(build_mv_request(self.store, legacy, self.service.config.app)), {**payload, "model": "h3"})
        for model in ("pi-H3", "V3"):
            alternate = json.loads(build_mv_request(self.store, {**legacy, "model": model}, self.service.config.app))
            self.assertEqual(alternate, {**payload, "model": model})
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
        rerun = self.api.post(clip + "/videos", json={"source_job_id": job["id"], "model": "V3", "resolution": "1080p"})
        self.assertEqual(rerun.status_code, 202, rerun.text)
        request = rerun.json()["request"]
        self.assertEqual(request["clip_inputs"], job["request"]["clip_inputs"])
        self.assertEqual(self.store.job(job["id"])["request"], job["request"])
        generated = json.loads(build_mv_request(self.store, request, self.service.config.app))
        self.assertEqual(generated, {**payload, "model": "V3", "resolution": "1080p"})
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

    def test_switch_reference_in_saved_prompt_rewrite_and_generation(self):
        body = {"duration": 3, "max_shot": 3, "instruction": "", "pcm": "AAAA",
                "images": [png_uri(), png_uri(1)]}
        clips = [{"start": 0, "end": 3, "prompt": "pan <Picture 1>", "picture": 1}]
        with patch("videoreplicator.web.generate_mv_prompt", return_value=clips):
            board = self.api.post("/api/mv/storyboard", json=body).json()
        route = "/api/mv/records/" + board["record_id"] + "/versions/1/clips/0"
        prompt = "3-second close <Picture 2>"
        saved = self.api.put(route, json={"expected": 0, "prompt": prompt})
        self.assertEqual(saved.status_code, 200, saved.text)
        job = self.api.post(route + "/videos", json={"prompt": prompt}).json()
        self.assertEqual(job["request"]["clip_inputs"]["prompt"], prompt)
        self.store.update_job(job["id"], status="succeeded")
        self.path.write_text(self.path.read_text(encoding="utf-8").replace(
            '[models.rewrite]\nbase_url = ""\nmodel = ""',
            '[models.rewrite]\nbase_url = "https://example.invalid"\nmodel = "test"'), encoding="utf-8")
        from videoreplicator.mv import RewrittenShot
        with patch("videoreplicator.mv.ModelClient.chat_result", return_value=RewrittenShot(
                number=1, duration_seconds=3, prompt=prompt)):
            rewritten = self.api.post(route + "/rewrite", json={"expected": 1, "prompt": prompt})
        self.assertEqual(rewritten.status_code, 200, rewritten.text)
        self.assertIn("<Picture 2>", rewritten.json()["prompt"])
        for method, suffix in ((self.api.put, ""), (self.api.post, "/videos")):
            invalid = method(route + suffix, json={"expected": 1, "prompt": "pan <Picture 3>"})
            self.assertEqual(invalid.status_code, 400)
            self.assertEqual(invalid.json()["detail"], "参考图编号无效：<Picture 3>。当前有 2 张参考图，可用编号为 1–2")
        self.assertFalse(self.requests)

    def test_add_reference_to_take_rewrite_and_clip_defaults(self):
        from videoreplicator.mv import RewrittenShot
        from videoreplicator.video_generation import build_mv_request

        body = {"duration": 3, "max_shot": 3, "instruction": "", "images": [png_uri()],
                "pcm": base64.b64encode(bytes(96000)).decode()}
        clips = [{"start": 0, "end": 3, "prompt": "Pan <Picture 1>", "picture": 1}]
        with patch("videoreplicator.web.generate_mv_prompt", return_value=clips):
            board = self.api.post("/api/mv/storyboard", json=body).raise_for_status().json()
        owner = "/api/mv/records/" + board["record_id"]
        route = owner + "/versions/1/clips/0"
        old = self.api.post(route + "/videos", json={}).raise_for_status().json()
        self.store.update_job(old["id"], status="succeeded")
        data = self.png.read_bytes()
        image = {"name": "补充图.png", "data": "data:image/png;base64," + base64.b64encode(data).decode()}
        prompt = "Pan <Picture 2>"
        for slot in (3, 10):
            self.assertEqual(self.api.post(route + "/videos", json={"images": {slot: image}}).status_code, 400)
        take = self.api.post(route + "/videos", json={"source_job_id": old["id"], "prompt":prompt,
            "images": {2: image}}).raise_for_status().json()
        appended = take["request"]["clip_inputs"]["images"][1]
        self.assertEqual(self.api.get(appended["url"]).content, data)
        payload = json.loads(build_mv_request(self.store, take["request"], self.service.config.app))
        self.assertEqual([item["image_url"]["url"] for item in payload["content"] if item["type"] == "image_url"],
                         [body["images"][0], image["data"]])
        self.store.update_job(take["id"], status="succeeded")
        self.path.write_text(self.path.read_text(encoding="utf-8").replace(
            '[models.rewrite]\nbase_url = ""\nmodel = ""',
            '[models.rewrite]\nbase_url = "https://example.invalid"\nmodel = "test"'), encoding="utf-8")
        edit = {"expected":0, "prompt":prompt, "image_count":2, "images": {2: image}}
        with patch("videoreplicator.mv.ModelClient.chat_result", return_value=RewrittenShot(
                number=1, duration_seconds=3, prompt=prompt)) as writer:
            self.api.post(route + "/rewrite", json=edit).raise_for_status()
        self.assertEqual(sum(item["type"] == "image_url" for item in writer.call_args.args[1]), 2)
        saved = self.api.put(route, json=edit).raise_for_status().json()
        self.assertEqual(saved["image_overrides"]["2"], appended)
        default_take = self.api.post(route + "/videos", json={}).raise_for_status().json()
        self.assertEqual(default_take["request"]["clip_inputs"]["images"][1], appended)
        self.store.update_job(default_take["id"], status="succeeded")
        self.api.put(route, json={"expected":1, "prompt": clips[0]["prompt"], "image_count":1}).raise_for_status()
        self.assertEqual(len(self.api.get(owner).json()["snapshot"]["images"]), 1)
        replay = self.api.post(route + "/videos", json={"source_job_id": take["id"]}).raise_for_status().json()
        self.assertEqual(replay["request"]["clip_inputs"]["images"][1], appended)

    def test_removed_references_are_not_sent_and_numbers_remain_consistent(self):
        from videoreplicator.video_generation import build_mv_request
        images = [png_uri(i) for i in range(3)]
        body = {"duration": 3, "max_shot": 3, "instruction": "", "pcm": base64.b64encode(bytes(96000)).decode(), "images": images}
        prompt = "3-second shot <Picture 1> and <Picture 3>"
        clips = [{"start": 0, "end": 3, "prompt": prompt, "picture": 2}]
        with patch("videoreplicator.web.generate_mv_prompt", return_value=clips):
            board = self.api.post("/api/mv/storyboard", json=body).json()
        version = "/api/mv/records/" + board["record_id"] + "/versions/1"
        route = version + "/clips/0"
        original = self.api.post(route + "/videos", json={}).json()
        self.store.update_job(original["id"], status="succeeded")
        for excluded, text in (([1, 2, 3], prompt), ([4], prompt), ([2], "shot <Picture 2>")):
            response = self.api.post(route + "/videos", json={"excluded_images": excluded, "prompt": text})
            self.assertEqual(response.status_code, 400)
        job = self.api.post(route + "/videos", json={"source_job_id": original["id"], "excluded_images": [2]}).json()
        encoded = json.loads(build_mv_request(self.store, job["request"], self.service.config.app))
        self.assertEqual(encoded["content"][0]["text"], "3-second shot <Picture 1> and <Picture 2>")
        self.assertEqual([item["image_url"]["url"] for item in encoded["content"] if item["type"] == "image_url"], [images[0], images[2]])
        self.assertEqual(job["request"]["clip_inputs"]["prompt"], prompt)
        self.assertNotIn("excluded_images", self.store.job(original["id"])["request"]["clip_inputs"])
        self.store.update_job(job["id"], status="succeeded")
        saved = self.api.put(route, json={"expected": 0, "prompt": prompt, "excluded_images": [2]})
        self.assertEqual(saved.status_code, 200, saved.text)
        self.path.write_text(self.path.read_text(encoding="utf-8").replace(
            '[models.rewrite]\nbase_url = ""\nmodel = ""',
            '[models.rewrite]\nbase_url = "https://example.invalid"\nmodel = "test"'), encoding="utf-8")
        from videoreplicator.mv import RewrittenShot
        with patch("videoreplicator.mv.ModelClient.chat_result", return_value=RewrittenShot(
                number=1, duration_seconds=3, prompt="pan <Picture 3>")) as writer:
            response = self.api.post(route + "/rewrite", json={"expected": 1})
        self.assertEqual(response.status_code, 200, response.text)
        sent = writer.call_args.args[1]
        self.assertEqual([item["image_url"]["url"] for item in sent if item["type"] == "image_url"], [images[0], images[2]])
        self.assertEqual(json.loads(sent[0]["text"])["available_pictures"], [1, 3])
        from videoreplicator.mv_batch import advance_batches
        self.assertEqual(self.api.post(version + "/batch", json={"shots": [{"generate": True}]}).status_code, 200)
        advance_batches(self.store, self.service.config)
        batch = self.api.get(version + "/batch").json()
        default_job = self.store.job(batch["run"]["items"][0]["job"])
        self.assertEqual(default_job["request"]["clip_inputs"]["excluded_images"], [2])
        self.store.update_job(default_job["id"], status="succeeded")
        restored = self.api.post(route + "/videos", json={"source_job_id": job["id"], "excluded_images": []}).json()
        encoded = json.loads(build_mv_request(self.store, restored["request"], self.service.config.app))
        self.assertEqual(len([item for item in encoded["content"] if item["type"] == "image_url"]), 3)
        self.assertFalse(self.requests)

    def test_rewrite_uses_extended_final_shot_timeline(self):
        from videoreplicator.mv import RewrittenShot
        body = {"duration": 20, "max_shot": 30, "instruction": "", "pcm": "AAAA",
                "images": [png_uri()]}
        clips = [{"start": start, "end": end, "prompt": "pan <Picture 1>", "picture": 1}
                 for start, end in [(0, 2), (2, 3.88), (3.88, 20)]]
        with patch("videoreplicator.web.generate_mv_prompt", return_value=clips):
            board = self.api.post("/api/mv/storyboard", json=body).json()
        self.path.write_text(self.path.read_text(encoding="utf-8").replace(
            '[models.rewrite]\nbase_url = ""\nmodel = ""',
            '[models.rewrite]\nbase_url = "https://example.invalid"\nmodel = "test"'), encoding="utf-8")
        route = "/api/mv/records/" + board["record_id"] + "/versions/1/clips/"
        result = RewrittenShot(number=3, duration_seconds="21.12", prompt="第18秒关掉自拍相机")
        with patch("videoreplicator.mv.ModelClient.chat_result", return_value=result) as writer:
            options = {"expected": 0, "ending_seconds": 5, "requirements": result.prompt}
            self.assertEqual(self.api.post(route + "1/rewrite", json=options).status_code, 400)
            writer.assert_not_called()
            response = self.api.post(route + "2/rewrite", json=options)
            self.assertEqual(response.status_code, 200, response.text)
            self.assertEqual(response.json()["prompt"], "0–21.12s: 第18秒关掉自拍相机")
            brief = json.loads(writer.call_args.args[1][0]["text"])
            self.assertEqual(brief["audio_duration_seconds"], 16.12)
            self.assertEqual(brief["duration_seconds"], 21.12)
            self.assertEqual(brief["planned_shots"][2]["duration"], 21.12)

    def test_last_shot_extension_preserves_song_and_source_settings(self):
        from videoreplicator.video_generation import build_mv_request
        pcm = b"\x12\x34" * 64000
        body = {"duration": 4, "max_shot": 2, "instruction": "", "pcm": base64.b64encode(pcm).decode(),
                "images": [png_uri()]}
        clips = [{"start": i*2, "end": (i+1)*2, "prompt": "pan <Picture 1>", "picture": 1} for i in range(2)]
        with patch("videoreplicator.web.generate_mv_prompt", return_value=clips):
            board = self.api.post("/api/mv/storyboard", json=body).json()
        version = "/api/mv/records/" + board["record_id"] + "/versions/1"
        route = version + "/clips/1/videos"
        self.assertEqual(self.api.post(version + "/clips/0/videos", json={"ending_seconds": 1}).status_code, 400)
        self.assertEqual(self.api.post(route, json={"ending_seconds": 28.1}).status_code, 400)
        self.assertEqual(self.api.post(route, json={"ending_seconds": -1}).status_code, 422)
        job = self.api.post(route, json={"ending_seconds": 1.5}).json()
        self.assertEqual((job["request"]["clip_inputs"]["start"], job["request"]["clip_inputs"]["end"]), (2, 4))
        sent = json.loads(build_mv_request(self.store, job["request"], self.service.config.app))
        audio_url = next(item["audio_url"]["url"] for item in sent["content"] if item["type"] == "audio_url")
        with wave.open(io.BytesIO(base64.b64decode(audio_url.split(",")[1]))) as audio:
            self.assertEqual(audio.getnframes() / audio.getframerate(), 3.5)
            self.assertEqual(audio.readframes(32000), pcm[64000:])
            self.assertEqual(audio.readframes(24000), bytes(48000))
        self.assertIn("本次总时长 3.5 秒", sent["content"][0]["text"])
        self.assertIn("镜内第 2 秒结束", sent["content"][0]["text"])
        self.store.update_job(job["id"], status="succeeded")
        replay = self.api.post(route, json={"source_job_id": job["id"]}).json()
        self.assertEqual(replay["request"]["ending_seconds"], 1.5)
        self.store.update_job(replay["id"], status="succeeded")
        reset = self.api.post(route, json={"source_job_id": job["id"], "ending_seconds": 0}).json()
        original = json.loads(build_mv_request(self.store, reset["request"], self.service.config.app))
        self.assertNotIn("片尾延长设置", original["content"][0]["text"])
        self.assertEqual(reset["request"]["ending_seconds"], 0)
        first = self.api.post(version + "/clips/0/videos", json={}).json()
        for take, duration in ((first, 2), (job, 3.5)):
            folder = self.store.root / "jobs" / take["id"]
            folder.mkdir(exist_ok=True, parents=True)
            subprocess.run(["ffmpeg", "-v", "error", "-f", "lavfi", "-i",
                            f"testsrc2=s=64x64:r=20:d={duration}", "-c:v", "libx264", str(folder / "result.mp4")], check=True)
            self.store.update_job(take["id"], status="succeeded")
        exported = self.api.post("/api/videos/export-sequence", json=[first["id"], job["id"]])
        self.assertEqual(exported.status_code, 200)
        output = self.store.root / "ending-export.mp4"
        output.write_bytes(exported.content)
        from videoreplicator import media
        self.assertAlmostEqual(media.probe(output, self.service.config.app)["duration"], 5.5, places=2)

    def test_batch_follows_new_take_and_retries_only_failed_shot(self):
        from videoreplicator.mv_batch import advance_batches
        body = {"duration": 3, "max_shot": 1, "instruction": "", "pcm": "AAAA",
                "images": [png_uri()]}
        clips = [{"start": i, "end": i+1, "prompt": "pan <Picture 1>", "picture": 1} for i in range(3)]
        with patch("videoreplicator.web.generate_mv_prompt", return_value=clips):
            board = self.api.post("/api/mv/storyboard", json=body).json()
        version = "/api/mv/records/" + board["record_id"] + "/versions/1"
        route = version + "/batch"
        take = self.api.post(version + "/clips/0/videos", json={}).json()
        self.store.update_job(take["id"], status="succeeded")
        choices = {"model":"pi-H3","resolution":"1080p","ratio":"9:16","deflicker":False,
                   "shots":[{"generate":False},{"generate":True,"tail":True},{"generate":True,"tail":True,"motion":True,"ending_seconds":2}]}
        invalid = {**choices, "shots":[{"generate":False},{"generate":False},choices["shots"][2]]}
        self.assertEqual(self.api.post(route, json=invalid).status_code, 400)
        self.assertEqual(self.api.post(route, json={**choices, "ratio":"invalid"}).status_code, 422)
        for index, seconds in ((1, 1), (2, 29.1)):
            invalid = json.loads(json.dumps(choices))
            invalid["shots"][index]["ending_seconds"] = seconds
            self.assertEqual(self.api.post(route, json=invalid).status_code, 400)
        started = self.api.post(route, json=choices).json()
        self.assertEqual(started["run"]["items"][0]["job"],take["id"])
        self.assertEqual(self.api.post(route,json=choices).status_code,400)
        def step():
            advance_batches(self.store,self.service.config)
            return self.api.get(route).json()
        with patch("videoreplicator.mv_batch.extract_frame", return_value=({},self.png.read_bytes())), patch("videoreplicator.mv_batch.media.motion_tail",return_value=b"mp4"):
            second = step()["run"]["items"][1]["job"]
            self.assertEqual(self.store.job(second)["request"]["first_frame"]["job_id"], take["id"])
            self.assertIsNone(step()["run"]["items"][2]["job"])
            self.store.update_job(second,status="succeeded")
            step()
            third = step()["run"]["items"][2]["job"]
            self.assertEqual(self.store.job(third)["request"]["ending_seconds"], 2)
            self.assertEqual(self.store.job(third)["request"]["video_url"]["job_id"], second)
            self.store.update_job(third,status="failed",error="test failure")
            self.assertEqual(step()["state"],"failed")
            self.api.post(route+"/"+started["run"]["id"]+"/resume").raise_for_status()
            retried = step()["run"]["items"][2]["job"]
            self.assertNotEqual(retried,third)
            self.assertEqual(self.store.job(retried)["request"]["ending_seconds"], 2)
            for job in (second, third, retried):
                request = self.store.job(job)["request"]
                self.assertEqual(request["model"], "pi-H3")
                self.assertNotIn("deflicker", request)
                self.assertEqual((request["resolution"], request["ratio"]), ("1080p", "9:16"))
            self.store.update_job(retried,status="succeeded")
            step()
            finished = step()
            self.assertEqual(finished["state"],"done")
            self.assertEqual([s["job"] for s in finished["run"]["items"]],[take["id"],second,retried])

        versions = version.rsplit("/", 1)[0]
        with patch("videoreplicator.web.generate_mv_prompt", return_value=clips):
            self.api.post(versions, json=body).raise_for_status()
        selection = [{"generate":False}, {"generate":True}, {"generate":False}]
        run = self.api.post(versions + "/2/batch", json={"shots":selection}).raise_for_status().json()["run"]
        self.assertEqual([item["state"] for item in run["items"]], ["skipped", "waiting", "skipped"])
        self.assertIsNone(run["items"][0]["job"])
        advance_batches(self.store, self.service.config)
        items = self.api.get(versions + "/2/batch").json()["run"]["items"]
        self.assertIsNotNone(items[1]["job"])

    def test_batch_pauses_by_hand_and_skips_a_failed_shot(self):
        from videoreplicator.mv_batch import advance_batches

        body = {"duration": 3, "max_shot": 1, "instruction": "", "pcm": "AAAA", "images": [png_uri()]}
        clips = [{"start": i, "end": i+1, "prompt": "pan <Picture 1>", "picture": 1} for i in range(3)]
        with patch("videoreplicator.web.generate_mv_prompt", return_value=clips):
            board = self.api.post("/api/mv/storyboard", json=body).raise_for_status().json()
        route = f"/api/mv/records/{board['record_id']}/versions/1/batch"
        shots = [{"generate": True}, {"generate": True, "tail": True, "motion": True}, {"generate": True}]
        run = self.api.post(route, json={"shots": shots}).raise_for_status().json()["run"]["id"]
        advance_batches(self.store, self.service.config)
        first = self.api.get(route).json()["run"]["items"][0]["job"]

        # Paused by hand: the submitted shot keeps its job and nothing new is submitted.
        self.assertEqual(self.api.post(f"{route}/{run}/skip").status_code, 400)
        paused = self.api.post(f"{route}/{run}/stop").raise_for_status().json()
        self.assertEqual((paused["state"], paused["run"]["stopped"]), ("failed", True))
        self.assertEqual(self.api.post(f"{route}/{run}/skip").status_code, 400)
        self.store.update_job(first, status="failed", error="test failure")
        advance_batches(self.store, self.service.config)
        self.assertEqual(len(self.store.jobs()), 1)
        resumed = self.api.post(f"{route}/{run}/resume").raise_for_status().json()
        self.assertEqual(resumed["state"], "running")
        self.assertNotIn("stopped", resumed["run"])

        # The resumed queue finds the failed shot; skipping it drops the next shot's tail link.
        advance_batches(self.store, self.service.config)
        self.assertEqual(self.api.get(route).json()["state"], "failed")
        skipped = self.api.post(f"{route}/{run}/skip").raise_for_status().json()
        self.assertEqual(skipped["state"], "running")
        self.assertEqual(skipped["run"]["items"][0]["state"], "skipped")
        self.assertEqual((skipped["run"]["items"][1]["tail"], skipped["run"]["items"][1]["motion"]), (False, False))
        advance_batches(self.store, self.service.config)
        second = self.store.job(self.api.get(route).json()["run"]["items"][1]["job"])
        self.assertNotIn("first_frame", second["request"])
        self.assertEqual(self.api.post(f"{route}/{run}/stop").raise_for_status().json()["state"], "failed")

    def test_batch_recovers_job_committed_before_plan_update(self):
        from videoreplicator.mv_batch import advance_batches

        body = {"duration": 1, "max_shot": 1, "instruction": "", "pcm": "AAAA",
                "images": [png_uri()]}
        clips = [{"start": 0, "end": 1, "prompt": "pan <Picture 1>", "picture": 1}]
        with patch("videoreplicator.web.generate_mv_prompt", return_value=clips):
            board = self.api.post("/api/mv/storyboard", json=body).raise_for_status().json()
        route = f"/api/mv/records/{board['record_id']}/versions/1/batch"
        started = self.api.post(route, json={"shots": [{"generate": True}]}).raise_for_status().json()
        with self.store.connect() as con:
            con.execute("UPDATE mv_batches SET plan=json_remove(plan, '$.model')")
        enqueue = self.store.enqueue

        def stop_after_commit(*args, **kwargs):
            enqueue(*args, **kwargs)
            raise KeyboardInterrupt

        with patch.object(self.store, "enqueue", side_effect=stop_after_commit):
            with self.assertRaises(KeyboardInterrupt):
                advance_batches(self.store, self.service.config)
        self.assertEqual(self.api.get(route).json()["run"]["items"][0]["state"], "waiting")
        committed = self.store.jobs()[0]
        self.assertEqual(committed["request"]["model"], "h3")
        self.assertEqual(committed["request"]["batch_token"], f"{started['run']['id']}/0/1")

        advance_batches(self.store, self.service.config)

        item = self.api.get(route).json()["run"]["items"][0]
        self.assertEqual((item["state"], item["job"]), ("running", committed["id"]))
        self.assertEqual(len(self.store.jobs()), 1)

    def test_batch_waits_for_skipped_shots_active_take(self):
        from videoreplicator.mv_batch import advance_batches

        body = {"duration": 2, "max_shot": 1, "instruction": "", "pcm": "AAAA",
                "images": [png_uri()]}
        clips = [{"start": i, "end": i+1, "prompt": "pan <Picture 1>", "picture": 1} for i in range(2)]
        with patch("videoreplicator.web.generate_mv_prompt", return_value=clips):
            board = self.api.post("/api/mv/storyboard", json=body).json()
        version = "/api/mv/records/" + board["record_id"] + "/versions/1"
        route = version + "/batch"
        single = version + "/clips/0/videos"
        old = self.api.post(single, json={}).raise_for_status().json()["id"]
        self.store.update_job(old, status="succeeded")
        self.api.post(version + "/clips/0/adopt/" + old).raise_for_status()
        active = self.api.post(single, json={}).raise_for_status().json()["id"]
        first = self.api.get(route).json()["shots"][0]
        self.assertEqual((first["existing"], first["active"]), (old, active))
        choices = [{"generate":False}, {"generate":True,"tail":True,"motion":True,"source_job":active}]
        self.assertEqual(self.api.post(route, json={"shots": [choices[0], {**choices[1], "source_job":"missing"}]}).status_code, 400)
        run = self.api.post(route, json={"shots":choices}).raise_for_status().json()["run"]
        self.assertEqual(run["items"][0]["job"], active)

        def step():
            advance_batches(self.store, self.service.config)
            return self.api.get(route).json()["run"]["items"][1]

        with patch("videoreplicator.mv_batch.extract_frame", return_value=({}, self.png.read_bytes())) as frame, \
                patch("videoreplicator.mv_batch.media.motion_tail", return_value=b"mp4"):
            self.assertEqual(step()["state"], "waiting_source")
            self.store.update_job(active, status="running")
            self.assertIsNone(step()["job"])
            self.store.update_job(active, status="failed", error="test failure")
            self.assertEqual(step()["state"], "source_failed")
            frame.assert_not_called()
            self.store.update_job(active, status="succeeded")
            self.api.post(route + "/" + run["id"] + "/resume").raise_for_status()
            request = self.store.job(step()["job"])["request"]
            self.assertEqual(request["first_frame"]["job_id"], active)
            self.assertEqual(request["video_url"]["job_id"], active)

    def test_batch_seed_mode_reuses_per_shot_seed_or_randomizes(self):
        from videoreplicator.mv_batch import advance_batches

        body = {"duration": 2, "max_shot": 1, "instruction": "", "pcm": "AAAA", "images": [png_uri()]}
        clips = [{"start": i, "end": i + 1, "prompt": "pan <Picture 1>", "picture": 1} for i in range(2)]
        with patch("videoreplicator.web.generate_mv_prompt", return_value=clips):
            board = self.api.post("/api/mv/storyboard", json=body).json()
        version = f"/api/mv/records/{board['record_id']}/versions/1"
        route = version + "/batch"
        # Shot 0 has an existing take with result_seed "424242"; shot 1 has no take yet.
        old0 = self.api.post(version + "/clips/0/videos", json={}).raise_for_status().json()["id"]
        with self.store.connect() as con:
            req = json.loads(con.execute("SELECT request FROM jobs WHERE id=?", (old0,)).fetchone()[0])
            req["result_seed"] = "424242"
            con.execute("UPDATE jobs SET status='succeeded', request=? WHERE id=?", (json.dumps(req), old0))
        view = self.api.get(route).raise_for_status().json()
        self.assertEqual((view["shots"][0]["seed"], view["shots"][1]["seed"]), ("424242", None))
        self.assertEqual([shot["seed_source"] for shot in view["shots"]], ["take", "random"])
        with self.store.connect() as con:
            con.execute("UPDATE mv_versions SET snapshot=json_set(snapshot, '$.seed', '88') WHERE record_id=?",
                        (board["record_id"],))
        view = self.api.get(route).raise_for_status().json()
        self.assertEqual([(shot["seed_source"], shot["seed"]) for shot in view["shots"]],
                         [("take", "424242"), ("board", "88")])

        shots = [{"generate": True}, {"generate": True}]
        run = self.api.post(route, json={"shots": shots, "seed_mode": "reuse"}).raise_for_status().json()["run"]
        self.assertEqual(run["seed_mode"], "reuse")
        advance_batches(self.store, self.service.config)
        first_job = self.api.get(route).json()["run"]["items"][0]["job"]
        self.assertEqual(self.store.job(first_job)["request"]["seed"], "424242")
        self.store.update_job(first_job, status="succeeded")
        advance_batches(self.store, self.service.config)
        advance_batches(self.store, self.service.config)
        second_job = self.api.get(route).json()["run"]["items"][1]["job"]
        self.assertEqual(self.store.job(second_job)["request"]["seed"], "88")
        self.store.update_job(second_job, status="succeeded")
        advance_batches(self.store, self.service.config)
        advance_batches(self.store, self.service.config)
        self.assertEqual(self.api.get(route).json()["state"], "done")

        # Switching to random ignores existing seeds.
        run2 = self.api.post(route, json={"previous": run["id"], "shots": [{"generate": True}, {"generate": False}],
                                          "seed_mode": "random"}).raise_for_status().json()["run"]
        self.assertEqual(run2["seed_mode"], "random")
        advance_batches(self.store, self.service.config)
        third_job = self.api.get(route).json()["run"]["items"][0]["job"]
        self.assertIsNone(self.store.job(third_job)["request"]["seed"])

    def test_batch_next_opening_attaches_next_shot_planned_first_frame(self):
        from videoreplicator.mv_batch import advance_batches

        body = {"duration": 2, "max_shot": 1, "instruction": "", "pcm": "AAAA", "images": [png_uri()]}
        clips = [{"start": i, "end": i + 1, "prompt": "pan <Picture 1>", "picture": 1} for i in range(2)]
        with patch("videoreplicator.web.generate_mv_prompt", return_value=clips):
            board = self.api.post("/api/mv/storyboard", json=body).json()
        owner = board["record_id"]
        with self.store.connect() as con:
            digest = self.store.save_mv_media(con, owner, "image/png", self.png.read_bytes(), "shot2-opening.png")
            planned = {"url": f"/api/mv/records/{owner}/media/{digest}", "name": "shot2-opening.png", "planned": True}
            row = con.execute("SELECT snapshot FROM mv_versions WHERE record_id=? AND number=1", (owner,)).fetchone()
            snap = json.loads(row[0])
            snap["clips"][1]["first_frame"] = planned
            con.execute("UPDATE mv_versions SET snapshot=? WHERE record_id=? AND number=1", (json.dumps(snap), owner))
        route = f"/api/mv/records/{owner}/versions/1/batch"
        view = self.api.get(route).raise_for_status().json()
        self.assertIsNone(view["shots"][0]["opening_frame"])
        self.assertEqual(view["shots"][1]["opening_frame"], planned["url"])
        # Last shot has no next shot opening frame, so next_opening must be rejected.
        bad = self.api.post(route, json={"shots": [{"generate": True}, {"generate": True, "next_opening": True}]})
        self.assertEqual(bad.status_code, 400)
        self.api.post(route, json={"shots": [{"generate": True, "next_opening": True}, {"generate": False}]}).raise_for_status()
        advance_batches(self.store, self.service.config)
        item = self.api.get(route).raise_for_status().json()["run"]["items"][0]
        request = self.store.job(item["job"])["request"]
        self.assertEqual(request["last_frame"]["url"], planned["url"])
        self.assertEqual(request["last_frame"]["name"], "镜 02 · 分镜首帧")

    def test_replace_board_image_preserves_takes_custom_slots_and_other_versions(self):
        original = png_uri()
        body = {"duration": 3, "max_shot": 1, "instruction": "", "pcm": "AAAA", "images": [original, original]}
        clips = [{"start": i, "end": i+1, "prompt": "pan <Picture 1>", "picture": 1} for i in range(3)]
        with patch("videoreplicator.web.generate_mv_prompt", return_value=clips):
            board = self.api.post("/api/mv/storyboard", json=body).json()
            owner = "/api/mv/records/" + board["record_id"]
            self.assertEqual(self.api.post(owner + "/versions", json=body).status_code, 200)
        version = owner + "/versions/1"
        original_url = board["images"][0]["url"]
        custom = self.api.put(version + "/clips/2", json={"expected": 0, "prompt": clips[2]["prompt"],
            "images": {"1": {"name": "custom.png", "data": png_uri(1)}}}).json()
        take = self.api.post(version + "/clips/0/videos", json={}).json()
        pending = self.api.post(version + "/clips/1/videos", json={}).json()
        with self.store.connect() as con:
            con.execute("UPDATE jobs SET status='succeeded' WHERE id=?", (take["id"],))
            con.execute("UPDATE jobs SET request=json_remove(request,'$.clip_inputs') WHERE id=?", (pending["id"],))
        self.api.post(version + "/clips/0/adopt/" + take["id"]).raise_for_status()
        upload = {"expected_url": original_url, "name": "new.png",
                  "data": "data:image/png;base64," + base64.b64encode(self.png.read_bytes()).decode()}
        route = version + "/images/1"
        self.assertEqual(self.api.put(route, json={**upload, "expected_url": "stale"}).status_code, 400)
        changed = self.api.put(route, json=upload).json()
        self.assertEqual(self.api.put(route, json=upload).json(), changed)
        self.assertEqual(changed["images"][1], board["images"][1])
        self.assertEqual(changed["clips"][2]["image_overrides"], custom["image_overrides"])
        self.assertEqual(changed["clips"][0]["selected_video"], take["id"])
        self.assertEqual(self.api.get(owner + "?version=2").json()["snapshot"]["images"], board["images"])
        self.assertEqual(self.store.job(pending["id"])["request"]["clip_inputs"]["images"], board["images"])
        self.assertEqual(self.store.job(take["id"])["request"], take["request"])
        self.assertEqual(self.api.get(original_url).content, base64.b64decode(original.split(",")[1]))
        self.assertEqual(self.api.post(version + "/clips/0/videos", json={"edit_number": 0}).status_code, 400)
        current = self.api.post(version + "/clips/0/videos", json={
            "source_job_id": take["id"], "use_current_clip_inputs": True}).json()
        self.assertEqual(current["request"]["clip_inputs"]["images"], changed["images"])
        with self.store.connect() as con:
            con.execute("UPDATE jobs SET status='succeeded' WHERE id=?", (current["id"],))
        replay = self.api.post(version + "/clips/0/videos", json={"source_job_id": take["id"]}).json()
        self.assertEqual(replay["request"]["clip_inputs"], take["request"]["clip_inputs"])
        other = self.api.post(version + "/clips/2/videos", json={}).json()
        self.assertEqual(other["request"]["clip_inputs"]["images"][0], custom["image_overrides"]["1"])

    def test_delete_mv_version_and_confirm_last_record(self):
        body = {"duration": 1, "max_shot": 1, "instruction": "", "pcm": "AAAA",
                "images": [png_uri()]}
        clips = [{"start": 0, "end": 1, "prompt": "test", "picture": 1}]
        self.enterContext(patch("videoreplicator.web.generate_mv_prompt", return_value=clips))
        first = self.api.post("/api/mv/storyboard", json=body).json()
        owner = "/api/mv/records/" + first["record_id"]
        versions = owner + "/versions"
        second = self.api.post(versions, json={**body, "images": [png_uri(1)]}).json()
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
        config = self.path.read_text(encoding="utf-8")
        self.path.write_text(
            config.replace('model = "Pika_Flex_Ref2VA_FirstLast"\napi_key = ""',
                           'model = "Pika_Flex_Ref2VA_FirstLast"\napi_key = "optional-key"', 1),
            encoding="utf-8",
        )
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

    def test_remote_progress_fields_and_summary(self):
        responses = iter([
            httpx.Response(202, json={"job_id": "remote-prog-1"}),
            httpx.Response(200, json={"status": "queued", "stage": "queued", "queue_ahead": 2}),
            httpx.Response(200, json={
                "status": "running", "stage": "preparing",
                "nodes_completed": 3, "nodes_total": 12,
                "current_node": {"id": "7", "class_type": "LoadAudio", "value": 1, "max": 2},
                "progress_percent": 25.0, "elapsed_seconds": 14.2,
            }),
            httpx.Response(200, json={
                "status": "running", "stage": "sampling",
                "current_step": 4, "total_steps": 6,
                "nodes_completed": 8, "nodes_total": 12,
                "current_node": {"id": "15", "class_type": "KSampler", "value": 4, "max": 6},
                "progress_percent": 66.7, "elapsed_seconds": 75.0,
            }),
            httpx.Response(200, json={"status": "succeeded", "total_seconds": 88.5}),
            httpx.Response(200, content=b"test video"),
        ])
        self.transport = lambda r: next(responses)
        job = self.api.post(self.mv_video_route(), json={}).json()
        with patch("videoreplicator.video_generation.mv_song_excerpt", return_value=b"wav"):
            self.service.tick()  # submit
        self.poll_now(job)  # queued
        cur = self.store.job(job["id"])
        self.assertEqual(cur["progress"], "远端排队中 · 前方 2 个任务")
        self.assertEqual(cur["request"]["remote_metadata"]["queue_ahead"], 2)

        self.poll_now(job)  # preparing
        cur = self.store.job(job["id"])
        meta = cur["request"]["remote_metadata"]
        self.assertEqual(cur["progress"], "准备模型与输入 · 3/12 节点 · 25% · 已用 14s")
        self.assertEqual(meta["nodes_completed"], 3)
        self.assertEqual(meta["nodes_total"], 12)
        self.assertEqual(meta["current_node"], {"id": "7", "class_type": "LoadAudio", "value": 1, "max": 2})
        self.assertEqual(meta["elapsed_seconds"], 14.2)

        self.poll_now(job)  # sampling
        cur = self.store.job(job["id"])
        meta = cur["request"]["remote_metadata"]
        self.assertEqual(cur["progress"], "采样中 · 4/6 步 · 67% · 已用 1m15s")
        self.assertEqual(meta["current_node"]["class_type"], "KSampler")

        with patch("videoreplicator.video_generation.media.probe"):
            self.poll_now(job)  # succeeded + download
        cur = self.store.job(job["id"])
        self.assertEqual(cur["status"], "succeeded")
        meta = cur["request"]["remote_metadata"]
        for key in ("stage", "queue_ahead", "current_step", "total_steps", "progress_percent",
                    "processed_blocks", "total_blocks",
                    "current_node", "nodes_completed", "nodes_total", "elapsed_seconds"):
            self.assertNotIn(key, meta)
        self.assertEqual(meta["total_seconds"], 88.5)

    def test_video_service_system_stats_endpoint(self):
        sample = {
            "timestamp": "2026-12-25T02:30:00.120+00:00",
            "cache_ttl_seconds": 1.5,
            "comfyui": {"reachable": True, "latency_ms": 2.4, "error": None,
                        "comfyui_version": "0.3.10", "python_version": "3.11.9",
                        "pytorch_version": "2.5.1+cu124", "os": "posix"},
            "generation": {
                "state": "running",
                "queue": {"running_count": 1, "pending_count": 2, "total_active": 3},
                "current_job": {"is_mine": True, "job_id": "job-1", "workflow": "h3/music-video",
                                "status": "running", "stage": "sampling", "current_step": 3, "total_steps": 6,
                                "progress_percent": 50.0, "processed_blocks": None, "total_blocks": None,
                                "elapsed_seconds": 12.4},
                "my_active_jobs": [],
                "recent_24h": {"window_hours": 24, "succeeded_count": 18, "failed_count": 1,
                               "total_completed": 19, "avg_generation_seconds": 28.4},
            },
            "hardware": {
                "cpu": {"usage_percent": 22.5, "physical_cores": 8, "logical_cores": 16,
                        "load_avg_1m": 1.5, "load_avg_5m": 1.2, "load_avg_15m": 0.9,
                        "temperature_celsius": None},
                "memory": {"used_bytes": 16 * 1024**3, "total_bytes": 64 * 1024**3,
                           "available_bytes": 48 * 1024**3, "usage_percent": 25.0},
                "gpus": [{"index": 0, "name": "NVIDIA RTX 4090", "gpu_utilization_percent": 88.0,
                          "memory_utilization_percent": 61.0,
                          "vram_used_bytes": 18 * 1024**3, "vram_total_bytes": 24 * 1024**3,
                          "vram_free_bytes": 6 * 1024**3, "vram_usage_percent": 75.0,
                          "temperature_celsius": 67.0, "power_draw_watts": 320.0, "power_limit_watts": 450.0}],
                "storage": {"output": {"used_bytes": 20 * 1024**3, "total_bytes": 200 * 1024**3,
                                       "free_bytes": 180 * 1024**3, "usage_percent": 10.0}},
            },
        }
        self.transport = lambda r: httpx.Response(200, json=sample)
        res = self.api.get("/api/status/video-service")
        self.assertEqual(res.status_code, 200)
        body = res.json()
        self.assertTrue(body["configured"])
        self.assertTrue(body["reachable"])
        self.assertEqual(body["stats"]["generation"]["queue"]["pending_count"], 2)
        self.assertEqual(self.requests[-1].url.path, "/v1/system/status")

        self.transport = lambda r: httpx.Response(401)
        body = self.api.get("/api/status/video-service").json()
        self.assertFalse(body["reachable"])
        self.assertEqual(body["http_status"], 401)

        self.transport = lambda r: httpx.Response(404)
        body = self.api.get("/api/status/video-service").json()
        self.assertFalse(body["reachable"])
        self.assertEqual(body["http_status"], 404)

        def fail(request):
            raise httpx.ConnectError("connection refused", request=request)
        self.transport = fail
        body = self.api.get("/api/status/video-service").json()
        self.assertTrue(body["configured"])
        self.assertFalse(body["reachable"])
        self.assertIn("无法连接视频服务", body["error"])
