"""Regression coverage for project-scoped v2 listening reports."""
import json
from types import SimpleNamespace
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import httpx
from fastapi.testclient import TestClient as BaseClient

from videoreplicator.config import initialize
from videoreplicator.mv import ClassicBoard, ContinuityReview, MVInput, ScriptCutPlan, StoryCutPlan, WrittenBoard, format_classic_prompt, generate_from_brief
from videoreplicator.mv2 import board_sections
from mv2_fixture import bible, direction, format_answers, plan, script, song_structure
from videoreplicator.storage import read_json, write_json
from videoreplicator.web import create_app


class TestClient(BaseClient):
    """Runs a queued model operation (歌曲分析, 写剧本, 切分镜, 生成参考图) through the worker inside the
    call, then answers as the route did before it was queued: 200 with the project or 400 with the error."""

    def request(self, method, url, *args, **kwargs):
        response = super().request(method, url, *args, **kwargs)
        if response.status_code != 202 or "operation" not in response.json():
            return response
        job = response.json()
        status = str(url).split("/slots/")[0].split("/listen")[0].split("/scripts")[0].split("/boards")[0]
        for _ in range(50):
            self.app.state.service.tick()
            job = super().request("GET", status + "/operations/" + job["operation"]).json()
            if job["status"] == "succeeded":
                return httpx.Response(200, json=job["project"], request=response.request)
            if job["status"] not in ("queued", "running"):
                return httpx.Response(400, json={"detail": job["error"]}, request=response.request)
        raise AssertionError("operation did not finish")


class ProjectListeningTest(unittest.TestCase):
    def test_model_operations_are_queued_one_per_project(self):
        with tempfile.TemporaryDirectory() as tmp:
            app = create_app(initialize(Path(tmp) / "config.toml"), start_worker=False)
            client = BaseClient(app, headers={"X-VideoReplicator": "1"})
            route = "/api/mv2/projects/" + client.post("/api/mv2/projects", json={"name": "排队"}).json()["id"]
            queued = client.post(route + "/listen")
            self.assertEqual((queued.status_code, queued.json()["status"]), (202, "queued"))
            again = client.post(route + "/listen")
            self.assertEqual(again.status_code, 400)
            self.assertIn("排队或进行中", again.json()["detail"])
            self.assertEqual(client.get(route + "/running").json()["running"]["label"], "分析歌曲（通常 1–3 分钟） · 排队中")
            app.state.service.tick()
            done = client.get(route + "/operations/" + queued.json()["operation"]).json()
            self.assertEqual((done["status"], done["error"]), ("failed", "请先上传音频"))
            self.assertIsNone(client.get(route + "/running").json()["running"])
            self.assertEqual(client.get("/api/mv2/projects/" + "0" * 32 + "/operations/" + queued.json()["operation"]).status_code, 404)

    def test_direction_job_uses_snapshot_and_appends_to_latest_project(self):
        from threading import Event, Thread
        with tempfile.TemporaryDirectory() as tmp:
            app = create_app(initialize(Path(tmp) / "config.toml"), start_worker=False)
            client = TestClient(app, headers={"X-VideoReplicator": "1"})
            project = client.post("/api/mv2/projects", json={"name": "原名称"}).json()
            route = "/api/mv2/projects/" + project["id"]
            path = Path(tmp) / "data" / "mv2" / project["id"] / "project.json"
            saved = read_json(path)
            saved.update(song={"duration": 12}, listening="钢琴", lyrics="向前走", song_structure=song_structure(12), direction_batches=[{"instruction": "", "directions": [
                {"id": "a", "concept": "旧", "format": "performance"}, {"id": "b", "concept": "叙事旧", "format": "narrative"},
                {"id": "c", "concept": "演唱旧", "format": "performance"}]}])
            write_json(path, saved)
            payload = {"instruction": "远景", "count": 2}
            self.assertEqual(client.post(route + "/directions", json={"count": 7}).status_code, 422)
            queued = client.post(route + "/directions", json=payload)
            self.assertEqual(queued.json()["count"], 2)
            self.assertEqual(queued.status_code, 202)
            self.assertEqual(client.post(route + "/directions", json=payload).json()["id"], queued.json()["id"])
            started, release = Event(), Event()

            from videoreplicator.mv2_formats import format_of
            performance = format_of(app.state.service.config.prompts, "performance")

            def generate(tag, content, schema):
                brief = json.loads(content[0]["text"])
                if tag == "mv2-format":
                    # Left open, the director first recommends a format from the song.
                    self.assertIn("performance", [f["key"] for f in brief["formats"]])
                    return schema(format="performance", reason="以人声为核心")
                started.set()
                self.assertTrue(release.wait(5))
                self.assertEqual((brief["lyrics"], brief["instruction"], brief["format"]), ("向前走", "远景", "个人演唱"))
                self.assertEqual((brief["count"], len(set(brief["creative_angles"]))), (2, 2))
                self.assertTrue(set(brief["creative_angles"]) <= set(performance.angles))
                self.assertEqual(brief["previous_concepts"], ["旧", "演唱旧"])
                self.assertEqual(brief["song_structure"], song_structure(12))
                timeline = [dict(time_range="0:00-0:06", part="主歌", plan="近景"), dict(time_range="0:06-0:12", part="副歌", plan="拉远")]
                self.assertNotIn("styling", schema.model_json_schema()["$defs"]["Direction_performance"]["properties"])
                return schema(directions=[
                    dict(title=str(i), concept="离开", look="真人实拍，夜色", lyric_anchor="出发", music_cue="鼓声", timeline=timeline,
                         **{f.key: f.label for f in performance.idea_facets}) for i in range(3)])

            with patch("videoreplicator.mv2.ModelClient") as model, patch("videoreplicator.config.Config.model", return_value={}):
                model.return_value.chat_result.side_effect = generate
                worker = Thread(target=app.state.service.tick)
                worker.start()
                try:
                    self.assertTrue(started.wait(5))
                    edit = client.post(route + "/name", params={"expected": saved["updated"]}, json={"name": "改名"})
                    self.assertEqual(edit.status_code, 200)
                finally:
                    release.set()
                    worker.join(5)
            state = client.get(route + "/direction-task").json()
            self.assertEqual(state["status"], "succeeded", state)
            # The model returned one more than asked; only the requested number is kept.
            self.assertEqual(len(state["batch"]["directions"]), 2)
            final = read_json(path)
            self.assertEqual(final["name"], "改名")
            self.assertEqual(final["updated"], edit.json()["updated"])
            self.assertEqual(len(final["direction_batches"]), 2)
            run = final["direction_batches"][-1]
            self.assertEqual((run["format"], run["recommendation"]), ("performance", {"format": "performance", "reason": "以人声为核心"}))
            # Every batch shares the project's reading of the song; scripts written from it carry that reading.
            self.assertEqual(run["song_interpretation"], "离开又回来")
            first = run["directions"][0]
            self.assertEqual(first["format"], "performance")
            self.assertEqual([f["label"] for f in first["facets"]], [f.label for f in performance.idea_facets])
            self.assertEqual(first["look"], "真人实拍，夜色")
            # The system prompt is assembled from the sections of mv2-directions.txt and the format's rules.
            system = model.call_args.kwargs["settings"]["system_prompt"]
            self.assertIn("【类型：个人演唱】", system)
            self.assertIn("previous_concepts", system)
            self.assertEqual(first["timeline"][1]["part"], "副歌")
            self.assertNotIn("setups", first)

    def test_direction_batch_kept_when_project_stays_busy_and_retry_only_writes_it(self):
        from uuid import UUID
        from videoreplicator.mv2_formats import format_of
        from videoreplicator.mv2_projects import Projects
        with tempfile.TemporaryDirectory() as tmp:
            app = create_app(initialize(Path(tmp) / "config.toml"), start_worker=False)
            client = TestClient(app, headers={"X-VideoReplicator": "1"})
            service = app.state.service
            project = client.post("/api/mv2/projects", json={"name": "忙"}).json()
            route = "/api/mv2/projects/" + project["id"]
            path = Path(tmp) / "data" / "mv2" / project["id"] / "project.json"
            write_json(path, {**read_json(path), "song": {"duration": 12}, "listening": "钢琴", "lyrics": "向前走",
                              "song_structure": song_structure(12)})
            job = client.post(route + "/directions", json={"count": 1, "format": "performance"}).json()
            performance = format_of(service.config.prompts, "performance")
            timeline = [dict(time_range="0:00-0:06", part="主歌", plan="近景"), dict(time_range="0:06-0:12", part="副歌", plan="拉远")]
            answer = lambda tag, content, schema: schema(directions=[dict(
                title="一", concept="离开", look="实拍", lyric_anchor="出发", music_cue="鼓", timeline=timeline,
                **{f.key: f.label for f in performance.idea_facets})])
            projects = Projects(service.config)
            with patch("videoreplicator.mv2.ModelClient") as model, patch("videoreplicator.config.Config.model", return_value={}), \
                    patch("videoreplicator.mv2.DIRECTION_WRITE_WAIT_SECONDS", 0):
                model.return_value.chat_result.side_effect = answer
                with projects.locked(UUID(project["id"]), "写剧本"):
                    failed = service.run_until(job["id"])
                self.assertEqual(failed["status"], "failed")
                self.assertIn("重试会直接写入", failed["error"])
                self.assertNotIn("direction_batches", read_json(path))
                retry = service.retry(job["id"])
                self.assertEqual(retry["request"]["saved_batch"], job["id"])
                self.assertEqual(service.run_until(retry["id"])["status"], "succeeded")
                self.assertEqual(model.return_value.chat_result.call_count, 1)
            batches = read_json(path)["direction_batches"]
            self.assertEqual([(b["job_id"], b["directions"][0]["title"]) for b in batches], [(retry["id"], "一")])

    def test_previous_concepts_skip_deleted_and_keep_recent(self):
        from videoreplicator.mv2 import PREVIOUS_CONCEPT_LIMIT, previous_concepts
        directions = [{"concept": f"旧{i}", "format": "narrative"} for i in range(20)] +             [{"concept": "已删", "format": "narrative", "deleted": True}]
        p = {"direction_batches": [{"directions": directions}],
             "scripts": [{"text": "剧本", "adopted_direction": {"format": "narrative"}, "document": {"concept": "采用"}},
                         {"draft": True, "text": ""}]}
        concepts = [concept for _format, concept in previous_concepts(p, "narrative")]
        self.assertEqual(len(concepts), PREVIOUS_CONCEPT_LIMIT)
        self.assertNotIn("已删", concepts)
        self.assertEqual(concepts[-1], "采用")
        self.assertEqual(concepts[0], f"旧{20 - PREVIOUS_CONCEPT_LIMIT + 1}")
        # Without a format (the director picks it later) nothing is cut yet.
        self.assertEqual(len(previous_concepts(p)), 21)

    def test_other_formats_do_not_crowd_out_a_formats_old_concepts(self):
        from videoreplicator.mv2 import PREVIOUS_CONCEPT_LIMIT, previous_concepts, recent_concepts
        older = [{"concept": f"演唱{i}", "format": "performance"} for i in range(3)]
        newer = [{"concept": f"叙事{i}", "format": "narrative"} for i in range(PREVIOUS_CONCEPT_LIMIT + 3)]
        p = {"direction_batches": [{"directions": older}, {"directions": newer}], "scripts": []}
        self.assertEqual([c for _f, c in previous_concepts(p, "performance")], ["演唱0", "演唱1", "演唱2"])
        # Left to the director, the cut happens once the format is known.
        pairs = previous_concepts(p)
        self.assertEqual(recent_concepts(pairs, "performance"), ["演唱0", "演唱1", "演唱2"])
        self.assertEqual(len(recent_concepts(pairs, "narrative")), PREVIOUS_CONCEPT_LIMIT)

    def test_script_format_follows_the_adopted_direction(self):
        from videoreplicator.mv2 import script_format
        p = {"scripts": [{"text": "一", "adopted_direction": {"format": "concert"}},
                         {"text": "三", "adopted_direction": {"title": "旧方案"}}]}
        from videoreplicator.config import PromptFiles
        self.assertEqual(script_format(PromptFiles(), p, 1).label, "演唱会 / 现场")
        self.assertIsNone(script_format(PromptFiles(), p, 2))

    def test_format_files_define_every_format_and_reject_broken_edits(self):
        from videoreplicator.config import PromptFiles
        from videoreplicator.mv2_formats import FORMAT_KEYS, formats, parse_format
        with tempfile.TemporaryDirectory() as tmp:
            prompts = PromptFiles(Path(tmp))
            loaded = formats(prompts)
            self.assertEqual(list(loaded), list(FORMAT_KEYS))
            self.assertEqual(loaded["group"].label, "组合 / 对唱")
            self.assertTrue(loaded["hybrid"].performance_share and loaded["session"].song_sections)
            # A local copy overrides the packaged file, so edits reach the model without code changes.
            text = PromptFiles()["mv2-format-dance"]
            (Path(tmp) / "mv2-format-dance.txt").write_text(
                text.replace("【字段 space｜空间｜方案】", "# 备注不发给模型\n【字段 props｜道具】\n手里拿什么。\n\n【字段 space｜空间｜方案】"),
                encoding="utf-8")
            dance = formats(prompts)["dance"]
            self.assertEqual([f.label for f in dance.facets][:4], ["舞者编制", "编舞风格", "队形变化", "道具"])
            # An untagged field belongs to the direction; 分镜 fields are settled with the 设定.
            self.assertEqual([f.key for f in dance.idea_facets], ["dancers", "choreography", "props", "space"])
            self.assertEqual([(f.key, f.tag) for f in dance.bible_facets], [("formation", "分镜"), ("camera", "分镜")])
            only_later = text.replace("｜方案】", "｜设定】")
            for broken, message in ((text.replace("【切镜要求】", "【切镜】"), "缺少【切镜要求】"),
                                    (text.replace("【字段 space｜空间｜方案】", "【字段 title｜标题】"), "英文名不能重复"),
                                    (text.replace("｜空间｜方案】", "｜空间｜剧本】"), "只能是方案、设定、分镜"),
                                    (only_later, "至少要有一个标为“方案”的字段"),
                                    ("开头没有标题\n" + text, "标题之下")):
                with self.assertRaisesRegex(ValueError, message):
                    parse_format("dance", broken)

    def test_broken_format_file_only_takes_its_own_format_out(self):
        with tempfile.TemporaryDirectory() as tmp:
            config_path = initialize(Path(tmp) / "config.toml")
            app = create_app(config_path, start_worker=False)
            client = TestClient(app, headers={"X-VideoReplicator": "1"})
            dance = Path(tmp) / "prompts" / "mv2-format-dance.txt"
            dance.write_text(dance.read_text(encoding="utf-8").replace("【切镜要求】", "【切镜】"), encoding="utf-8")
            listed = client.get("/api/mv2/formats").json()
            self.assertNotIn("dance", [f["key"] for f in listed["formats"]])
            self.assertEqual(listed["direction_fields"]["look"], "画面面貌")
            self.assertEqual(len(listed["formats"]), 7)
            self.assertEqual([(x["key"], x["file"]) for x in listed["problems"]], [("dance", "mv2-format-dance.txt")])
            self.assertIn("缺少【切镜要求】", listed["problems"][0]["message"])
            project = client.post("/api/mv2/projects", json={"name": "坏文件"}).json()
            route = "/api/mv2/projects/" + project["id"]
            path = Path(tmp) / "data" / "mv2" / project["id"] / "project.json"
            saved = read_json(path)
            saved.update(song={"duration": 12}, listening="鼓", lyrics="跳", song_structure=song_structure(12))
            write_json(path, saved)
            refused = client.post(route + "/directions", json={"format": "dance"})
            self.assertEqual(refused.status_code, 400)
            self.assertIn("mv2-format-dance.txt", refused.text)
            self.assertEqual(client.post(route + "/directions", json={"format": "concert"}).status_code, 202)
            # The director can only recommend formats that are usable.
            from videoreplicator.mv2 import pick_format
            with patch("videoreplicator.mv2.ModelClient") as model, patch("videoreplicator.config.Config.model", return_value={}):
                pick_format(app.state.service.config, Path(tmp), dict(duration_seconds=1, music_listening="", lyrics="", instruction="",
                                                                      song_structure=song_structure(1)))
                schema = model.return_value.chat_result.call_args.args[2]
                asked = json.loads(model.return_value.chat_result.call_args.args[1][0]["text"])
                rules = model.call_args.kwargs["settings"]["system_prompt"]
            # The pick reads the song analysis, and its prompt is the structured file's sections, without notes.
            self.assertEqual(asked["song_structure"], song_structure(1))
            self.assertIn("判断以它为准", rules)
            self.assertNotIn("# ", rules)
            self.assertEqual(schema.model_json_schema()["properties"]["reason"]["description"], "一两句话：为什么这首歌适合这个类型。")
            self.assertEqual(len(schema.model_json_schema()["properties"]["format"]["enum"]), 7)
            self.assertNotIn("dance", schema.model_json_schema()["properties"]["format"]["enum"])

    def test_project_list_progress_follows_the_current_line(self):
        import sqlite3
        from videoreplicator.mv2 import filmed_shots, list_progress
        db = sqlite3.connect(":memory:")
        db.execute("CREATE TABLE jobs(id TEXT, kind TEXT, status TEXT, request TEXT)")
        p = {"id": "abc", "song": None, "slots": [], "scripts": [], "boards": []}
        self.assertEqual(list_progress(p, filmed_shots(db)), {"done": 0, "label": "待上传歌曲"})
        p.update(song={"duration": 10}, listening="渐强", song_structure=song_structure(10), direction_batches=[{}])
        self.assertEqual(list_progress(p, filmed_shots(db)), {"done": 1, "label": "待选方案"})
        p.update(current={"direction": "d", "script": 1, "board": None},
                 scripts=[{"document": {"references": [{"name": "她"}, {"name": "屋"}]}}],
                 slots=[{"script": 1, "asset": {"id": "x"}}, {"script": 1, "asset": None}])
        self.assertEqual(list_progress(p, filmed_shots(db)), {"done": 3, "label": "参考图 1 / 2"})
        p["slots"][1]["asset"] = {"id": "y"}
        p["boards"] = [{"script": 1, "clips": [{}, {}]}]
        p["current"]["board"] = 1
        video = lambda clip, status="succeeded", **extra: db.execute("INSERT INTO jobs VALUES(?,?,?,?)", (
            "j", "video_generation", status, json.dumps({"mv_record_id": "mv2_abc", "version": 1, "clip_index": clip, **extra})))
        video(0, "failed")
        self.assertEqual(list_progress(p, filmed_shots(db)), {"done": 5, "label": "待拍摄 · 2 镜"})
        video(0)
        video(1, upscale_of="j")
        self.assertEqual(list_progress(p, filmed_shots(db)), {"done": 5, "label": "拍摄中 · 1 / 2 镜有成片"})
        video(1)
        self.assertEqual(list_progress(p, filmed_shots(db)), {"done": 6, "label": "2 镜都有成片 · 可导出"})

    def test_current_line_is_validated_and_follows_new_work(self):
        with tempfile.TemporaryDirectory() as tmp:
            app = create_app(initialize(Path(tmp) / "config.toml"), start_worker=False)
            client = TestClient(app, headers={"X-VideoReplicator": "1"})
            project = client.post("/api/mv2/projects", json={"name": "当前线"}).json()
            route = "/api/mv2/projects/" + project["id"]
            path = Path(tmp) / "data" / "mv2" / project["id"] / "project.json"
            first, second = "1" * 32, "2" * 32
            saved = read_json(path)
            saved.update(song={"duration": 10}, listening="渐强", lyrics="再试一次",
                         direction_batches=[{"instruction": "", "directions": [{"id": first, "title": "甲"}, {"id": second, "title": "乙"}]}],
                         scripts=[{"text": "一", "direction_id": first}, {"text": "二", "direction_id": first}],
                         boards=[{"script": 2, "refs": [], "clips": []}])
            write_json(path, saved)
            line = {"direction": first, "script": 2, "board": 1}
            response = client.put(route + "/current", json=line)
            self.assertEqual(response.status_code, 200, response.text)
            self.assertEqual(response.json()["current"], line)
            # Remembering the line is not an edit: open forms keep their revision.
            self.assertEqual(read_json(path)["updated"], saved["updated"])
            self.assertEqual(client.put(route + "/current", json={"direction": first, "script": 1, "board": 1}).status_code, 400)
            self.assertEqual(client.put(route + "/current", json={"direction": second, "script": 2}).status_code, 400)
            self.assertEqual(client.put(route + "/current", json={"script": 3}).status_code, 400)
            self.assertEqual(client.put(route + "/current", json={"direction": second}).json()["current"],
                             {"direction": second, "script": None, "board": None})
            drafted = client.post(route + "/script-drafts", params={"expected": saved["updated"]},
                                  json={"direction_id": first}).json()
            self.assertEqual(drafted["current"], {"direction": first, "script": 3, "board": None})

    def test_copy_starts_a_project_from_the_song_or_the_current_script(self):
        with tempfile.TemporaryDirectory() as tmp:
            app = create_app(initialize(Path(tmp) / "config.toml"), start_worker=False)
            client = TestClient(app, headers={"X-VideoReplicator": "1"})
            project = client.post("/api/mv2/projects", json={"name": "原项目"}).json()
            route = "/api/mv2/projects/" + project["id"]
            folder = Path(tmp) / "data" / "mv2" / project["id"]
            first = "1" * 32
            saved = read_json(folder / "project.json")
            asset = {"id": "a" * 32, "name": "男人"}
            saved.update(song={"name": "歌.mp3", "file": "song.mp3", "duration": 10}, listening="渐强", lyrics="再试一次",
                         song_structure=song_structure(10),
                         direction_batches=[{"instruction": "", "directions": [{"id": first, "title": "甲"}]}],
                         scripts=[{"text": "一", "direction_id": first}, {"text": "二", "direction_id": first}],
                         slots=[{"name": "男人", "script": 1, "asset": asset}, {"name": "女人", "script": 2, "asset": asset, "slot_id": "s"}],
                         boards=[{"script": 2, "refs": [], "clips": []}], current={"direction": first, "script": 2, "board": 1})
            write_json(folder / "project.json", saved)
            (folder / "song.mp3").write_bytes(b"mp3")
            (folder / "audio.pcm").write_bytes(b"pcm")
            song = client.post(route + "/copy", json={"name": "只要歌", "upto": "song"})
            self.assertEqual(song.status_code, 200, song.text)
            copy = client.get("/api/mv2/projects/" + song.json()["id"]).json()
            self.assertEqual((copy["name"], copy["listening"], copy["scripts"], copy["slots"], copy["boards"]), ("只要歌", "渐强", [], [], []))
            self.assertEqual(copy["direction_batches"], saved["direction_batches"])
            self.assertEqual(copy["song_structure"], saved["song_structure"])
            self.assertEqual((Path(tmp) / "data" / "mv2" / copy["id"] / "audio.pcm").read_bytes(), b"pcm")
            script = client.post(route + "/copy", json={"name": "带剧本", "upto": "script"}).json()
            copy = client.get("/api/mv2/projects/" + script["id"]).json()
            # The current script becomes the copy's first script, keeping its direction.
            self.assertEqual([(s["text"], s["direction_id"]) for s in copy["scripts"]], [("二", first)])
            self.assertEqual([(s["name"], s["script"]) for s in copy["slots"]], [("女人", 1)])
            self.assertNotEqual(copy["slots"][0]["slot_id"], "s")
            self.assertEqual((copy["boards"], copy["current"]), ([], {"direction": first, "script": 1, "board": None}))
            self.assertEqual(read_json(folder / "project.json")["scripts"], saved["scripts"])

    def test_working_copy_edits_images_and_copies(self):
        from image_fixture import png_uri
        from videoreplicator.mv2 import board_sections
        with tempfile.TemporaryDirectory() as tmp:
            app = create_app(initialize(Path(tmp) / "config.toml"), start_worker=False)
            client = TestClient(app, headers={"X-VideoReplicator": "1"})
            project = client.post("/api/mv2/projects", json={"name": "工作稿"}).json()
            route = "/api/mv2/projects/" + project["id"]
            folder = Path(tmp) / "data" / "mv2" / project["id"]
            first, second = "1" * 32, "2" * 32
            chosen, other = direction(first), direction(second, title="乙")
            written = script(chosen)
            doc = written["document"]
            saved = read_json(folder / "project.json")
            saved.update(song={"name": "歌.mp3", "file": "song.mp3", "duration": 10}, listening="渐强", lyrics="再试一次",
                         direction_batches=[{"instruction": "", "directions": [chosen, other]}],
                         scripts=[written, script(other)],
                         slots=[{"name": "男人", "script": 1, "asset": None, "slot_id": "s1", "reference": 1,
                                 "description": doc["references"][0]["description"]}])
            write_json(folder / "project.json", saved)
            (folder / "song.mp3").write_bytes(b"mp3")
            old = client.post(route + "/slots/1?version=1", json={"upload": {"name": "旧", "data": png_uri(10)}}).json()["slots"][0]
            saved = read_json(folder / "project.json")
            sections = board_sections(saved["scripts"][0], 10)
            saved["boards"] = [{"script": 1, "refs": [dict(number=1, **old)], "sections": sections, "strategy": "planned", "max_shot": 15,
                                "clips": [{"start": 0, "end": 5, "picture": 1, "prompt": "<Picture 1> 出门", "section_numbers": [1]},
                                          {"start": 5, "end": 10, "picture": 1, "prompt": "<Picture 1> 回家", "section_numbers": [2]}]}]
            saved["current"] = {"direction": first, "script": 1, "board": 1}
            write_json(folder / "project.json", saved)
            record = client.post(route + "/boards/1/workspace").json()
            before = record["snapshot"]["images"][0]["url"]
            # A new image for the slot reaches the shot list and its workspace.
            new = client.post(route + "/slots/1?version=1", json={"upload": {"name": "新", "data": png_uri(200)}})
            self.assertEqual(new.status_code, 200, new.text)
            asset = new.json()["slots"][0]["asset"]
            self.assertEqual(new.json()["boards"][0]["refs"][0]["asset"]["id"], asset["id"])
            snapshot = client.post(route + "/boards/1/workspace").json()["snapshot"]
            self.assertNotEqual(snapshot["images"][0]["url"], before)
            self.assertEqual(snapshot["image_history"]["1"][0]["url"], before)
            # Editing the script in place notes the changed section on its shot list.
            doc["sections"][1]["narrative"] = "没有回家"
            edited = client.put(route + "/scripts/1", params={"expected": new.json()["updated"]}, json={"document": doc})
            self.assertEqual(edited.status_code, 200, edited.text)
            body = edited.json()
            self.assertEqual((len(body["scripts"]), body["boards"][0]["script_changes"]), (2, [2]))
            self.assertEqual(body["boards"][0]["sections"][1]["narrative"], "没有回家")
            self.assertEqual(body["slots"][0]["asset"]["id"], asset["id"])
            self.assertFalse(body["slots"][0]["stale"])
            # Revising an affected shot records it, so a rewrite that stopped part-way only redoes the rest;
            # an unaffected shot is not recorded, and a further change to its section puts it back.
            for number, prompt in ((2, "<Picture 1> 没有回家"), (1, "<Picture 1> 慢慢出门")):
                saved_shot = client.post(route + f"/boards/1/shots/{number}/edit", params={"expected": body["updated"]},
                                         json={"prompt": prompt})
                self.assertEqual(saved_shot.status_code, 200, saved_shot.text)
                body = saved_shot.json()
            self.assertEqual(body["boards"][0]["script_changes_rewritten"], [2])
            doc["sections"][1]["narrative"] = "还是没有回家"
            changed_again = client.put(route + "/scripts/1", params={"expected": body["updated"]}, json={"document": doc})
            self.assertEqual(changed_again.status_code, 200, changed_again.text)
            body = changed_again.json()
            self.assertEqual((body["boards"][0]["script_changes"], body["boards"][0]["script_changes_rewritten"]), ([2], []))
            # Changing how the man looks marks his picture as drawn from an older 设定.
            doc["bible"]["characters"][0]["hair"] = "灰白卷发"
            restyled = client.put(route + "/scripts/1", params={"expected": body["updated"]}, json={"document": doc})
            self.assertEqual(restyled.status_code, 200, restyled.text)
            body = restyled.json()
            self.assertIn("灰白卷发", body["scripts"][0]["document"]["references"][0]["description"])
            self.assertTrue(body["slots"][0]["stale"])
            self.assertNotIn("stale", read_json(folder / "project.json")["slots"][0])
            renamed = json.loads(json.dumps(doc))
            renamed["bible"]["characters"][0]["name"] = "老人"
            for section in renamed["sections"]:
                section["characters"] = ["老人"]
            refused = client.put(route + "/scripts/1", params={"expected": body["updated"]}, json={"document": renamed})
            self.assertEqual(refused.status_code, 400)
            self.assertIn("名称", refused.text)
            cleared = client.post(route + "/boards/1/script-changes/clear", params={"expected": body["updated"]}).json()
            self.assertNotIn("script_changes", cleared["boards"][0])
            self.assertNotIn("script_changes_rewritten", cleared["boards"][0])
            # Copying with the shot list keeps its images tied to the copy's own slots.
            copy = client.post(route + "/copy", json={"name": "带镜头", "upto": "board"}).json()
            copied = client.get("/api/mv2/projects/" + copy["id"]).json()
            self.assertEqual(copied["boards"][0]["refs"][0]["slot_id"], copied["slots"][0]["slot_id"])
            self.assertEqual(copied["current"], {"direction": first, "script": 1, "board": 1})

    def test_shot_planning_reads_the_bible_and_knows_which_picture_shows_whom(self):
        from videoreplicator.config import PromptFiles
        from videoreplicator.mv2_script import film_brief, picture_subjects
        prompts = PromptFiles()
        doc = script(direction("1" * 32, "dance"), bible=bible(format=format_answers("dance")))["document"]
        refs = [dict(name="男人", reference=1), dict(name="雨伞"), dict(name="海报")]
        self.assertEqual(picture_subjects(doc, refs), ["男人", "雨伞", None])
        film = film_brief(prompts, doc, refs)
        self.assertEqual([(c["name"], c["kind"], c["pictures"]) for c in film["cast"]],
                         [("男人", "人物", [1]), ("街口", "地点", []), ("雨伞", "道具", [2])])
        # The format's own fields steer the cut; the look leaves out the switch it was derived from.
        self.assertEqual(film["format_notes"], {"队形变化": "队形变化的设定", "镜头与剪辑节奏": "镜头与剪辑节奏的设定"})
        # A line-up written in the 设定 (a band, dancers) is something the cut has to follow too.
        group = script(direction("1" * 32, "concert"), bible=bible(format=format_answers("concert")))["document"]
        tags = {f["label"]: f["tag"] for f in group["format_fields"]}
        self.assertEqual(set(film_brief(prompts, group, refs)["format_notes"]), set(tags))
        self.assertIn("设定", tags.values())
        self.assertEqual(list(film["look"])[:2], ["画面类型", "画面媒介"])
        self.assertNotIn("实拍", film["look"])

    def test_first_frame_prompt_holds_the_shots_pictures_and_the_look(self):
        from videoreplicator.config import PromptFiles
        from videoreplicator.mv2_frames import first_frame_request
        doc = script()["document"]
        refs = [dict(name="男人", layout="人物五视图", asset={"id": "a"}), dict(name="街口", layout="完整环境图", asset={"id": "b"}),
                dict(name="海报", asset={"id": "c"})]
        clip = dict(picture=2, plan={"opening": "男人站在街口"},
                    prompt="<Picture 2> 街口，<Picture 1> 撑伞走来\n画内演唱（镜内时间）：0–2 秒由男人演唱。只在指定时段由对应人物同步口型。")
        prompt, inputs = first_frame_request(PromptFiles(), doc, {"refs": refs}, clip, "9:16")
        self.assertEqual([(i["asset_id"], i["name"]) for i in inputs], [("b", "街口"), ("a", "男人")])
        self.assertIn("空间布局", inputs[0]["use"])
        self.assertIn("长相", inputs[1]["use"])
        self.assertIn("本镜开场画面：男人站在街口", prompt)
        self.assertIn("「街口」街口，「男人」撑伞走来", prompt)
        self.assertNotIn("画内演唱", prompt)
        self.assertIn("画面媒介：真人实拍的写实摄影", prompt)
        self.assertIn("9:16 电影画面", prompt)

    def test_first_frame_is_where_a_shots_takes_start(self):
        from image_fixture import png_uri
        with tempfile.TemporaryDirectory() as tmp:
            app = create_app(initialize(Path(tmp) / "config.toml"), start_worker=False)
            client = TestClient(app, headers={"X-VideoReplicator": "1"})
            project = client.post("/api/mv2/projects", json={"name": "首帧"}).json()
            route = "/api/mv2/projects/" + project["id"]
            folder = Path(tmp) / "data" / "mv2" / project["id"]
            chosen = direction()
            written = script(chosen)
            saved = read_json(folder / "project.json")
            saved.update(song={"name": "歌.mp3", "file": "song.mp3", "duration": 10}, listening="渐强", lyrics="再试一次",
                         direction_batches=[{"instruction": "", "directions": [chosen]}], scripts=[written],
                         slots=[dict(name="男人", script=1, asset=None, slot_id="s1", reference=1, layout="人物五视图")])
            write_json(folder / "project.json", saved)
            (folder / "song.mp3").write_bytes(b"mp3")
            slot = client.post(route + "/slots/1?version=1", json={"upload": {"name": "男人", "data": png_uri(10)}}).json()["slots"][0]
            saved = read_json(folder / "project.json")
            saved["boards"] = [{"script": 1, "refs": [dict(number=1, **slot)], "sections": [], "strategy": "planned", "max_shot": 15,
                                "clips": [{"start": 0, "end": 5, "picture": 1, "prompt": "<Picture 1> 出门", "plan": {"opening": "男人在门口"}},
                                          {"start": 5, "end": 10, "picture": 1, "prompt": "<Picture 1> 回家"}]}]
            write_json(folder / "project.json", saved)
            record = client.post(route + "/boards/1/workspace").json()
            frame = png_uri(90).split(",")[1]
            config = app.state.service.config
            with patch("videoreplicator.mv2.ModelClient") as model, patch.object(config, "model", return_value={"model": "fixture"}):
                model.return_value.request.return_value = {"data": [{"b64_json": frame}]}
                made = client.post(route + "/boards/1/shots/1/first-frame", json={"ratio": "9:16"})
                self.assertEqual(made.status_code, 200, made.text)
                sent = model.return_value.request.call_args.kwargs
            # The image model edits from the shot's reference picture and is told what to keep.
            self.assertEqual(sent["data"]["size"], "864x1536")
            self.assertEqual(len(sent["files"]), 1)
            self.assertIn("本镜开场画面：男人在门口", sent["data"]["prompt"])
            self.assertIn("输入图1「男人」：按这张图保持人物的长相", sent["data"]["prompt"])
            board = made.json()["boards"][0]
            opening = board["clips"][0]["opening_frame"]
            self.assertEqual((board["frame_ratio"], opening["prompt"]), ("9:16", sent["data"]["prompt"]))
            self.assertEqual(client.get("/api/mv2/assets/" + opening["asset"]["id"] + "/prompt").json()["prompt"], opening["prompt"])
            snapshot = client.post(route + "/boards/1/workspace").json()["snapshot"]
            planned = snapshot["clips"][0]["first_frame"]
            self.assertTrue(planned["planned"])
            self.assertNotIn("first_frame", snapshot["clips"][1])
            self.assertEqual(client.get(planned["url"]).status_code, 200)
            # A take that names no first frame starts from the planned one.
            videos = f"/api/mv/records/{record['id']}/versions/1/clips/%d/videos"
            with patch("videoreplicator.config.Config.model", return_value={"base_url": "http://fixture.invalid", "model": "h3"}):
                first_take = client.post(videos % 0, json={})
                self.assertEqual(first_take.status_code, 202)
                self.assertEqual(client.post(videos % 1, json={}).status_code, 202)
                jobs = client.get(f"/api/mv/records/{record['id']}/versions/1/videos").json()
                requests = {job["request"]["clip_index"]: job["request"] for job in jobs}
                self.assertEqual(requests[0]["first_frame"]["url"], planned["url"])
                self.assertNotIn("first_frame", requests[1])
                # Passing skip_planned_first_frame opts out for one take without deleting the storyboard opening frame.
                app.state.service.store.update_job(first_take.json()["id"], status="succeeded")
                skipped = client.post(videos % 0, json={"skip_planned_first_frame": True})
                self.assertEqual(skipped.status_code, 202, skipped.text)
                skipped_job = client.get(f"/api/jobs/{skipped.json()['id']}").json()
                self.assertNotIn("first_frame", skipped_job["request"])
                self.assertTrue(skipped_job["request"].get("skip_planned_first_frame"))
                # Without it, the next take starts from the reference pictures alone.
                removed = client.delete(route + "/boards/1/shots/1/first-frame", params={"expected": made.json()["updated"]})
                self.assertEqual(removed.status_code, 200, removed.text)
                self.assertNotIn("opening_frame", removed.json()["boards"][0]["clips"][0])
                self.assertNotIn("first_frame", client.post(route + "/boards/1/workspace").json()["snapshot"]["clips"][0])

    def test_library_deletion_keeps_adopted_snapshot_and_history(self):
        with tempfile.TemporaryDirectory() as tmp:
            app = create_app(initialize(Path(tmp) / "config.toml"), start_worker=False)
            client = TestClient(app, headers={"X-VideoReplicator": "1"})
            project = client.post("/api/mv2/projects", json={"name": "方案库"}).json()
            route = "/api/mv2/projects/" + project["id"]
            path = Path(tmp) / "data" / "mv2" / project["id"] / "project.json"
            saved = read_json(path)
            choice = {"id": "1" * 32, "title": "合影", "concept": "重新进入画面"}
            saved.update(song={"duration": 10}, listening="渐强", lyrics="再试一次",
                         direction_batches=[{"instruction": "", "directions": [choice]}])
            write_json(path, saved)
            adopted = client.post(route + "/script-drafts", params={"expected": saved["updated"]},
                                  json={"direction_id": choice["id"]}).json()
            deleted = client.delete(route + "/directions/" + choice["id"], params={"expected": adopted["updated"]}).json()
            self.assertEqual(deleted["scripts"][0]["adopted_direction"], choice)
            retained = deleted["direction_batches"][0]["directions"][0]
            self.assertTrue(retained["deleted"])
            self.assertEqual(retained["concept"], choice["concept"])
            response = client.post(route + "/script-drafts", params={"expected": deleted["updated"]},
                                   json={"direction_id": choice["id"]})
            self.assertEqual(response.status_code, 400)

    def test_directions_delete_together_across_runs(self):
        with tempfile.TemporaryDirectory() as tmp:
            client = TestClient(create_app(initialize(Path(tmp) / "config.toml"), start_worker=False), headers={"X-VideoReplicator": "1"})
            project = client.post("/api/mv2/projects", json={"name": "批量删除"}).json()
            route = "/api/mv2/projects/" + project["id"]
            path = Path(tmp) / "data" / "mv2" / project["id"] / "project.json"
            saved = read_json(path)
            ids = [str(i) * 32 for i in range(1, 5)]
            saved.update(stage="已有导演方案", direction_batches=[
                {"instruction": "", "directions": [{"id": ids[0]}, {"id": ids[1]}]},
                {"instruction": "", "directions": [{"id": ids[2]}, {"id": ids[3]}]}])
            write_json(path, saved)
            removed = client.post(route + "/directions/delete", params={"expected": saved["updated"]},
                                  json={"ids": [ids[1], ids[2], ids[2]]}).json()
            flags = [bool(d.get("deleted")) for b in removed["direction_batches"] for d in b["directions"]]
            self.assertEqual(flags, [False, True, True, False])
            # One missing id rejects the whole request, so nothing is half deleted.
            failed = client.post(route + "/directions/delete", params={"expected": removed["updated"]},
                                 json={"ids": [ids[0], ids[1]]})
            self.assertEqual(failed.status_code, 400)
            self.assertFalse(read_json(path)["direction_batches"][0]["directions"][0].get("deleted"))
            emptied = client.post(route + "/directions/delete", params={"expected": removed["updated"]},
                                  json={"ids": [ids[0], ids[3]]}).json()
            self.assertEqual(emptied["stage"], "待选导演方案")

    def test_draft_can_only_finish_from_its_own_direction(self):
        with tempfile.TemporaryDirectory() as tmp:
            app = create_app(initialize(Path(tmp) / "config.toml"), start_worker=False)
            client = TestClient(app, headers={"X-VideoReplicator": "1"})
            project = client.post("/api/mv2/projects", json={"name": "草稿归属"}).json()
            route = "/api/mv2/projects/" + project["id"]
            path = Path(tmp) / "data" / "mv2" / project["id"] / "project.json"
            saved = read_json(path)
            choice, other = direction("0" * 32), direction("9" * 32, title="乙")
            saved.update(listening="逐渐变强", lyrics="再试一次", song={"duration": 10}, direction_batches=[
                {"instruction": "舞台", "song_interpretation": "再出发", "directions": [choice]},
                {"instruction": "街头", "directions": [other]}])
            write_json(path, saved)
            self.assertEqual(client.post(route + "/script-drafts", params={"expected": saved["updated"]}, json={}).status_code, 422)
            for chosen in (choice, other):
                response = client.post(route + "/script-drafts", params={"expected": saved["updated"]},
                                       json={"direction_id": chosen["id"]})
                self.assertEqual(response.status_code, 200, response.text)
                saved = response.json()
            self.assertEqual(saved["scripts"][0]["instruction"], "舞台")
            with patch("videoreplicator.mv2_script.ModelClient") as model, patch("videoreplicator.config.Config.model", return_value={}):
                payload = {"direction_id": choice["id"]}
                self.assertEqual(client.post(route + "/scripts?version=2", json=payload).status_code, 400)
                model.assert_not_called()
                model.return_value.chat_result.side_effect = lambda tag, content, schema: schema.model_validate(
                    plan() if tag == "mv2-script" else bible())
                result = client.post(route + "/scripts?version=1", json=payload)
                self.assertEqual(result.status_code, 200, result.text)
                first, second = result.json()["scripts"]
                self.assertEqual((first["direction_id"], first["instruction"], first["song_interpretation"]),
                                 (choice["id"], "舞台", "再出发"))
                self.assertNotIn("draft", first)
                doc = first["document"]
                self.assertEqual((doc["title"], doc["bible"]["look"]["medium"]), ("甲", "真人实拍的写实摄影"))
                self.assertEqual([(r["name"], r["layout"], r["aspect_ratio"]) for r in doc["references"]],
                                 [("男人", "人物五视图", "16:9"), ("街口", "完整环境图", "16:9"), ("雨伞", "单件白底图", "9:16")])
                self.assertIn("【视觉设定】", first["text"])
                # The script call names who appears; the 设定 call sees those names and the script.
                calls = model.return_value.chat_result.call_args_list
                self.assertEqual([c.args[0] for c in calls], ["mv2-script", "mv2-bible"])
                asked = json.loads(calls[0].args[1][0]["text"])
                self.assertEqual((asked["selected_direction"], asked["instruction"]), (choice, "舞台"))
                self.assertNotIn("song_interpretation", asked)
                bible_brief = json.loads(calls[1].args[1][0]["text"])
                self.assertEqual(bible_brief["entities"], {"characters": ["男人"], "locations": ["街口"], "props": ["雨伞"]})
                prompts = [c.kwargs["settings"]["system_prompt"] for c in model.call_args_list]
                self.assertIn("【类型：叙事", prompts[0])
                self.assertIn("出场清单", app.state.service.config.prompts["mv2-script"])
                self.assertIn("美术指导", prompts[1])
                self.assertTrue(second["draft"])
                self.assertEqual(client.post(route + "/scripts?version=1", json=payload).status_code, 400)

    def test_song_format_scripts_tile_the_song_and_are_asked_again_when_broken(self):
        with tempfile.TemporaryDirectory() as tmp:
            app = create_app(initialize(Path(tmp) / "config.toml"), start_worker=False)
            client = TestClient(app, headers={"X-VideoReplicator": "1"})
            project = client.post("/api/mv2/projects", json={"name": "演唱"}).json()
            route = "/api/mv2/projects/" + project["id"]
            path = Path(tmp) / "data" / "mv2" / project["id"] / "project.json"
            choice = direction("1" * 32, "performance", "天台")
            saved = read_json(path)
            saved.update(listening="逐渐变强", lyrics="再试一次", song={"duration": 10},
                         direction_batches=[{"instruction": "", "directions": [choice]}])
            write_json(path, saved)
            sections = lambda *times: plan([dict(title=f"段{n}", time_range=t, narrative="歌手演唱", characters=["歌手"],
                                                 location="天台", props=[], cue="") for n, t in enumerate(times, 1)])
            singer = bible(characters=[dict(bible()["characters"][0], name="歌手")],
                           locations=[dict(bible()["locations"][0], name="天台")], props=[], format=format_answers("performance"))
            good, gap = sections("0:00-0:04", "0:04-0:10"), sections("0:00-0:04", "0:05-0:10")
            with patch("videoreplicator.mv2_script.ModelClient") as model, patch("videoreplicator.config.Config.model", return_value={}):
                chat = model.return_value.chat_result
                for answers, ok in (([gap, good, singer], True), ([gap, gap], False)):
                    draft = client.post(route + "/script-drafts", params={"expected": read_json(path)["updated"]},
                                        json={"direction_id": choice["id"]}).json()
                    version = len(draft["scripts"])
                    replies = iter(answers)
                    chat.reset_mock()
                    chat.side_effect = lambda tag, content, schema: schema.model_validate(next(replies))
                    result = client.post(route + f"/scripts?version={version}", json={"direction_id": choice["id"]})
                    self.assertEqual(result.status_code, 200 if ok else 400, result.text)
                    # The broken answer is sent back with what was wrong.
                    retry = chat.call_args_list[1].args[1]
                    self.assertIn("第 2 段时间不连续", retry[-1]["text"])
                    if ok:
                        times = [s["time_range"] for s in result.json()["scripts"][-1]["document"]["sections"]]
                        self.assertEqual(times, ["0:00-0:04", "0:04-0:10"])
                system = model.call_args_list[0].kwargs["settings"]["system_prompt"]
                self.assertIn("【类型：个人演唱】", system)
                self.assertIn("time_range", system)
                # The format's 设定 and 分镜 fields are written with the 设定, not in the direction.
                self.assertIn("format 里的各项", model.call_args_list[1].kwargs["settings"]["system_prompt"])
            doc = read_json(path)["scripts"][0]["document"]
            self.assertEqual([(f["key"], f["tag"]) for f in doc["format_fields"]],
                             [("camera", "分镜"), ("lighting", "分镜"), ("styling", "设定")])
            self.assertEqual(doc["bible"]["format"]["styling"], "造型的设定")
            self.assertIn("【类型设定】\n\n镜头系统：镜头系统的设定", read_json(path)["scripts"][0]["text"])

    def test_song_analysis_tiles_the_song_and_directions_wait_for_it(self):
        from videoreplicator.mv2_song import analyze_structure
        with tempfile.TemporaryDirectory() as tmp:
            app = create_app(initialize(Path(tmp) / "config.toml"), start_worker=False)
            config = app.state.service.config
            p = dict(song={"duration": 10}, listening="渐强", lyrics="走", lyric_ranges=[])
            gap = dict(song_structure(), sections=[dict(time_range="0:00-0:04", part="主歌", summary="走"),
                                                   dict(time_range="0:05-0:10", part="副歌", summary="回")])
            with patch.object(config, "model", return_value={}), patch("videoreplicator.mv2_song.ModelClient") as model:
                replies = iter([gap, song_structure()])
                model.return_value.chat_result.side_effect = lambda tag, content, schema: schema.model_validate(next(replies))
                self.assertEqual(analyze_structure(config, Path(tmp), p), song_structure())
                self.assertIn("第 2 段时间不连续", model.return_value.chat_result.call_args.args[1][-1]["text"])
                self.assertIn("lyric_ranges", model.call_args.kwargs["settings"]["system_prompt"])
            client = TestClient(app, headers={"X-VideoReplicator": "1"})
            project = client.post("/api/mv2/projects", json={"name": "未分析"}).json()
            path = Path(tmp) / "data" / "mv2" / project["id"] / "project.json"
            write_json(path, dict(read_json(path), **p))
            refused = client.post("/api/mv2/projects/" + project["id"] + "/directions", json={"format": "concert"})
            self.assertEqual(refused.status_code, 400)
            self.assertIn("歌曲分析", refused.text)

    def test_script_names_must_fit_the_reference_slots(self):
        from videoreplicator.mv2_script import script_entities
        self.assertEqual(script_entities(plan()["sections"]), {"characters": ["男人"], "locations": ["街口"], "props": ["雨伞"]})
        with self.assertRaisesRegex(ValueError, "既是人物又是地点"):
            script_entities([dict(characters=["街口"], location="街口", props=[])])
        with self.assertRaisesRegex(ValueError, "最多 9"):
            script_entities([dict(characters=[f"人{i}" for i in range(8)], location="街口", props=["伞"])])

    def test_bible_must_describe_exactly_the_scripts_names(self):
        from videoreplicator.mv2_script import check_bible, script_entities
        entities = script_entities(plan()["sections"])
        check_bible(bible(), entities)
        # A band named in the script may be written up as a group.
        band = dict(name="男人", members="三人", styling="黑衣")
        check_bible(bible(characters=[], groups=[band]), entities)
        for broken, message in ((bible(props=[]), "缺少 雨伞"), (bible(characters=bible()["characters"] * 2), "重复"),
                                (bible(locations=[dict(bible()["locations"][0], name="车站")]), "多出 车站")):
            with self.assertRaisesRegex(ValueError, message):
                check_bible(broken, entities)

    def test_project_rename_persists_and_rejects_stale_changes(self):
        with tempfile.TemporaryDirectory() as tmp:
            app = create_app(initialize(Path(tmp) / "config.toml"), start_worker=False)
            client = TestClient(app, headers={"X-VideoReplicator": "1"})
            projects = "/api/mv2/projects"
            original = client.post(projects, json={"name": "旧名称"}).json()
            project = projects + "/" + original["id"]
            revision = {"expected": original["updated"]}
            rename = project + "/name"
            self.assertEqual(client.post(rename, params=revision, json={"name": " "}).status_code, 400)
            response = client.post(rename, params=revision, json={"name": "  新名称  "})
            self.assertEqual(response.status_code, 200)
            self.assertEqual(client.post(rename, params=revision, json={"name": "旧修改"}).status_code, 400)
            self.assertEqual(client.get(project).json()["name"], "新名称")
            self.assertEqual(client.get(projects).json()[0]["name"], "新名称")

    def test_project_delete_waits_for_jobs_and_removes_workspace(self):
        from videoreplicator.config import Config
        from videoreplicator.storage import Store
        with tempfile.TemporaryDirectory() as tmp:
            config_path = initialize(Path(tmp) / "config.toml")
            app = create_app(config_path, start_worker=False)
            client = TestClient(app, headers={"X-VideoReplicator": "1"})
            projects = "/api/mv2/projects"
            doomed = client.post(projects, json={"name": "删除"}).json()
            kept = client.post(projects, json={"name": "保留"}).json()
            store = Store(Config(config_path).data)
            owner = "mv2_" + doomed["id"]
            with store.connect() as con:
                con.execute("INSERT INTO mv_records(id,name,created_at,last_version) VALUES(?,?,?,1)",
                            (owner, "删除", "2026-12-01"))
            job = store.enqueue("mv_video", {"mv_record_id": owner, "version": 1})
            folder = Path(tmp) / "data" / "mv2" / doomed["id"]
            self.assertTrue(folder.is_dir())
            self.assertEqual(client.delete(projects + "/" + doomed["id"]).status_code, 400)
            self.assertTrue((folder / "project.json").exists())
            store.update_job(job["id"], status="succeeded")
            response = client.delete(projects + "/" + doomed["id"])
            self.assertEqual(response.status_code, 200)
            self.assertTrue(response.json()["deleted"])
            self.assertFalse(folder.exists())
            with store.connect() as con:
                self.assertIsNone(con.execute("SELECT 1 FROM mv_records WHERE id=?", (owner,)).fetchone())
                self.assertIsNone(con.execute("SELECT 1 FROM jobs WHERE id=?", (job["id"],)).fetchone())
            self.assertEqual([p["id"] for p in client.get(projects).json()], [kept["id"]])
            self.assertEqual(client.delete(projects + "/" + doomed["id"]).status_code, 404)
            self.assertEqual(client.delete(projects + "/" + kept["id"]).status_code, 200)

    def test_listening_retries_a_busy_model_then_gives_up(self):
        from videoreplicator.music_listening import request_analysis
        with tempfile.TemporaryDirectory() as tmp:
            config = create_app(initialize(Path(tmp) / "config.toml"), start_worker=False).state.service.config
            settings = dict(base_url="https://example.test", endpoint="models/m:generateContent", model="m",
                            api_key="k", system_prompt="听")
            ok = dict(candidates=[dict(finishReason="STOP", content=dict(parts=[dict(text="吉他与女声")]))])
            reply = lambda status, body=None: SimpleNamespace(status_code=status, json=lambda: body, raise_for_status=lambda: None)
            converted = SimpleNamespace(stdout=b"mp3")
            with patch("videoreplicator.music_listening.subprocess.run", return_value=converted),                     patch("videoreplicator.music_listening.time.sleep") as sleep,                     patch("videoreplicator.music_listening.httpx.Client") as client:
                post = client.return_value.__enter__.return_value.post
                post.side_effect = [reply(503), reply(200, ok)]
                self.assertEqual(request_analysis(config, settings, b"a", 1, None)["text"], "吉他与女声")
                self.assertEqual([c.args[0] for c in sleep.call_args_list], [5])
                post.side_effect = [reply(503), reply(429), reply(503)]
                with self.assertRaisesRegex(ValueError, "HTTP 503.*繁忙"):
                    request_analysis(config, settings, b"a", 1, None)
                self.assertEqual(post.call_count, 5)

    def test_project_listens_once_and_passes_its_report_to_board(self):
        with tempfile.TemporaryDirectory() as tmp:
            app = create_app(initialize(Path(tmp) / "config.toml"), start_worker=False)
            client = TestClient(app, headers={"X-VideoReplicator": "1"})
            project = client.post("/api/mv2/projects", json={"name": "听感来源"}).json()
            route = "/api/mv2/projects/" + project["id"]
            config = app.state.service.config
            folder = config.data / "mv2" / project["id"]
            saved = folder / "project.json"
            song = dict(name="audio.wav", file="song.wav", duration=1)
            report = "项目独有的听感"
            project.update(song=song)
            write_json(saved, project)
            (folder / song["file"]).write_bytes(b"fixture")
            (folder / "audio.pcm").write_bytes(bytes(32000))
            lines = [{"start": 0, "end": 1, "text": "月光"}]
            structure = song_structure(1)
            structure["sections"] = [dict(time_range="0:00-0:01", part="主歌", summary="望月")]
            with patch.object(config, "model", return_value={"api_key": "fixture"}), patch(
                "videoreplicator.mv2.request_analysis", return_value={"text": report}
            ) as analysis, patch("videoreplicator.mv2.song_lyrics", side_effect=[ValueError("暂不可用"), (["月光"], lines)]) as asr, \
                    patch("videoreplicator.mv2_song.ModelClient") as song_model:
                song_model.return_value.chat_result.side_effect = lambda tag, content, schema: schema.model_validate(structure)
                self.assertEqual(client.post(route + "/listen").status_code, 400)
                self.assertEqual(client.get(route).json()["listening"], report)
                song_model.assert_not_called()
                for _ in range(2):
                    listened = client.post(route + "/listen").json()
                    self.assertEqual((listened["lyric_ranges"], listened["song_structure"]), (lines, structure))
                analysis.assert_called_once()
                self.assertEqual(asr.call_count, 2)
                # The analysis reads the listening report and the timed lyrics, once.
                song_model.return_value.chat_result.assert_called_once()
                asked = json.loads(song_model.return_value.chat_result.call_args.args[1][0]["text"])
                self.assertEqual((asked["music_listening"], asked["lyric_ranges"]), (report, lines))
                # 重新分析听感: a failed attempt keeps the old report and the analysis made from it.
                analysis.side_effect = ValueError("模型繁忙")
                failed = client.post(route + "/listen", params={"redo": "true"})
                self.assertEqual(failed.status_code, 400)
                self.assertIn("听感分析失败", failed.text)
                kept = client.get(route).json()
                self.assertEqual((kept["listening"], kept["song_structure"]), (report, structure))
                # A new report replaces it, and the song analysis is redone from the new report; lyrics stay.
                analysis.side_effect, analysis.return_value = None, {"text": "只有吉他和女声"}
                redone = dict(structure, interpretation="重听之后")
                song_model.return_value.chat_result.side_effect = lambda tag, content, schema: schema.model_validate(redone)
                relistened = client.post(route + "/listen", params={"redo": "true"}).json()
                self.assertEqual((relistened["listening"], relistened["song_structure"]), ("只有吉他和女声", redone))
                self.assertEqual(asr.call_count, 2)
                asked = json.loads(song_model.return_value.chat_result.call_args.args[1][0]["text"])
                self.assertEqual(asked["music_listening"], "只有吉他和女声")
                self.assertNotIn("lyrics", asked)
                report = relistened["listening"]

            revision = client.get(route).json()["updated"]
            endpoint = route + "/lyrics"
            response = client.put(endpoint, params={"expected": revision}, json=["夜光"])
            self.assertEqual(response.status_code, 200, response.text)
            lines = [dict(lines[0], text="夜光")]
            self.assertEqual(response.json()["lyric_ranges"], lines)
            # The sections were aligned to the old lyrics, so they are made again.
            self.assertNotIn("song_structure", response.json())
            self.assertEqual(client.put(endpoint, params={"expected": revision}, json=["旧稿"]).status_code, 400)
            chosen = direction()
            stored = read_json(saved)
            stored["direction_batches"] = [{"instruction": "叙事", "song_interpretation": "前行", "directions": [chosen]}]
            stored["song_structure"] = song_structure(1)
            write_json(saved, stored)
            drafted = client.post(route + "/script-drafts", params={"expected": stored["updated"]}, json={"direction_id": chosen["id"]})
            self.assertEqual(drafted.status_code, 200, drafted.text)
            with patch.object(config, "model", return_value={}), patch(
                "videoreplicator.mv2.song_lyrics", side_effect=AssertionError("剧本不得重复识别歌词")
            ), patch("videoreplicator.mv2_script.ModelClient") as model:
                model.return_value.chat_result.side_effect = lambda tag, content, schema: schema.model_validate(
                    plan() if tag == "mv2-script" else bible())
                response = client.post(route + "/scripts?version=1", json={"direction_id": chosen["id"]})
                self.assertEqual(response.status_code, 200, response.text)
                args = model.return_value.chat_result.call_args_list[0].args
                self.assertEqual(json.loads(args[1][0]["text"]), {
                    "lyric_ranges": lines, "music_listening": report, "duration_seconds": 1,
                    "instruction": "叙事", "selected_direction": chosen, "song_structure": song_structure(1)})
                # Which names to list is the script's call, so the format's picture rules go to it, not to the 设定.
                script_rules, bible_rules = (c.kwargs["settings"]["system_prompt"] for c in model.call_args_list[:2])
                self.assertIn("·出场清单】", script_rules)
                self.assertIn("列出维持叙事连续性所需的人物", script_rules)
                self.assertNotIn("列出维持叙事连续性所需的人物", bible_rules)
                # The 设定 settles instruments and who sings what, so it reads the song itself.
                bible_asked = json.loads(model.return_value.chat_result.call_args_list[1].args[1][0]["text"])
                self.assertEqual((bible_asked["music_listening"], bible_asked["lyric_ranges"]), (report, lines))
            # A slot made from a planned reference keeps its picture format, even when the user edits the prompt.
            from PIL import Image
            import base64
            import io
            references = response.json()["scripts"][0]["document"]["references"]
            umbrella = references[2]
            created = client.post(route + "/slots", json={"name": umbrella["name"], "script": 1, "reference": 3}).json()
            self.assertEqual((created["slots"][0]["aspect_ratio"], created["slots"][0]["description"]),
                             ("9:16", umbrella["description"]))
            self.assertEqual(client.post(route + "/slots", json={"name": "别的", "script": 1, "reference": 3}).status_code, 400)
            buffer = io.BytesIO()
            Image.new("RGBA", (16, 9), (0, 12, 0, 0)).save(buffer, "PNG")
            with patch("videoreplicator.mv2.ModelClient") as model:
                model.return_value.request.return_value = {"data": [{"b64_json": base64.b64encode(buffer.getvalue()).decode()}]}
                updated = client.post(route + "/slots/1", json={"script": 1, "instruction": "编辑后的原文"}).json()
                request = model.return_value.request.call_args.kwargs["json"]
                self.assertEqual((request["size"], request["prompt"]), ("864x1536", "编辑后的原文"))
            self.assertEqual(updated["slots"][0]["description"], "编辑后的原文")
            self.assertFalse(updated["slots"][0]["stale"])
            image_id = updated["slots"][0]["asset"]["id"]
            with Image.open(folder.parent / "assets" / image_id) as image:
                self.assertEqual(image.getpixel((0, 0)), (255, 255, 255))
            client.delete(route + "/slots/1", params={"expected": updated["updated"]})
            client.post(route + "/slots?version=1", json={"name": "主角"})
            image = client.post(route + "/slots/1?version=1", json={"asset": image_id})
            self.assertEqual(image.status_code, 200, image.text)
            sample = dict(start=0, end=1, picture=1, section=1, prompt="<Picture 1> 演唱")
            with patch("videoreplicator.mv2.generate_mv_prompt", return_value=[sample]) as generate:
                response = client.post(route + "/boards", json={"script": 1, "slots": [1]})
                self.assertEqual(response.status_code, 200, response.text)
                self.assertEqual(generate.call_args.kwargs["listening_text"], report)
                self.assertEqual(generate.call_args.kwargs["reference_bindings"],
                                 [dict(picture=1, slot="主角", selected_asset="雨伞", subject_type=None)])
                self.assertEqual(generate.call_args.args[1].strategy, "planned")
                film = generate.call_args.kwargs["script_brief"]["film"]
                self.assertEqual((film["title"], film["look"]["画面类型"], film["shooting"]), ("甲", "真人实拍", {"镜头语言": "固定机位为主"}))
                self.assertEqual(film["cast"][0], {"name": "男人", "kind": "人物", "pictures": []})
                self.assertTrue(generate.call_args.kwargs["script_brief"]["rules"].startswith("按剧本保留剧情因果"))
                self.assertIn("script.film", generate.call_args.kwargs["script_brief"]["rules"])
                self.assertEqual(generate.call_args.kwargs["script_brief"]["song_structure"], song_structure(1))
                board = response.json()["boards"][0]
                self.assertEqual(board["max_shot"], 15)
                self.assertEqual(board["sections"][0]["narrative"], "男人出门")
                shot_url = route + "/boards/1/shots/1"
                with patch("videoreplicator.mv2.rewrite_clip_content", return_value="<Picture 1> 演唱特写") as rewrite:
                    draft = client.post(shot_url + "/rewrite", json={"prompt": sample["prompt"], "requirements": "特写"})
                    self.assertEqual(draft.status_code, 200, draft.text)
                    brief = json.loads(rewrite.call_args.args[-2][0]["text"])
                    self.assertEqual(brief["source_sections"], board["sections"][:1])
                    self.assertIn("【类型：叙事", brief["script_rules"])
                    self.assertEqual(client.get(route).json()["boards"][0], board)
                    # Shots are rewritten by the rules of the format the script was written in.
                    stored = read_json(saved)
                    stored["scripts"][0]["adopted_direction"] = dict(chosen, format="dance")
                    write_json(saved, stored)
                    client.post(shot_url + "/rewrite", json={"prompt": sample["prompt"]})
                    self.assertIn("【类型：舞蹈】", json.loads(rewrite.call_args.args[-2][0]["text"])["script_rules"])
                    stored["scripts"][0]["adopted_direction"] = chosen
                    write_json(saved, stored)
                response = client.post(shot_url + "/edit", params={"expected": response.json()["updated"]}, json=draft.json())
                self.assertEqual(response.status_code, 200, response.text)
                board = response.json()["boards"][0]
                self.assertEqual(board["clips"][0]["prompt"], draft.json()["prompt"])
                after = client.delete(route + "/slots/1", params={"expected": response.json()["updated"], "version": 1}).json()
                self.assertEqual(after["slots"], [])
                self.assertEqual(after["boards"][0], board)

            workspace = client.post(route + "/boards/1/workspace").json()
            self.assertEqual(workspace, client.post(route + "/boards/1/workspace").json())
            self.assertEqual(workspace["snapshot"]["clips"], board["clips"])
            self.assertEqual(client.get(workspace["snapshot"]["song"]["url"]).content, b"fixture")
            self.assertEqual(client.get(workspace["snapshot"]["images"][0]["url"]).status_code, 200)
            self.assertEqual(client.get("/api/mv/records").json(), [])
            videos = f"/api/mv/records/{workspace['id']}/versions/1/clips/0/videos"
            with patch("videoreplicator.config.Config.model", return_value={"base_url":"http://fixture.invalid","model":"h3"}):
                queued = client.post(videos, json={})
            self.assertEqual(queued.status_code, 202, queued.text)
            jobs = client.get(videos.replace("/clips/0", "")).json()
            self.assertEqual(jobs[0]["request"]["clip_inputs"]["prompt"], draft.json()["prompt"])

            clip_path = videos.removesuffix("/videos")
            edit = client.put(clip_path, json={"expected": 0, "prompt": "<Picture 1> 转身"})
            self.assertEqual(edit.status_code, 200, edit.text)
            self.assertEqual(client.get(route).json()["boards"][0]["clips"][0]["prompt"], "<Picture 1> 转身")
            replacement = {"update_description": True, "expected": 1,
                           "images": {"1": {"name": "new.png", "data": "data:image/png;base64," +
                                           base64.b64encode(buffer.getvalue()).decode()}}}
            with patch("videoreplicator.web.rewrite_one_clip", side_effect=ValueError("模型失败")):
                self.assertGreaterEqual(client.post(clip_path + "/rewrite", json=replacement).status_code, 400)
            stored = client.post(route + "/boards/1/workspace").json()["snapshot"]["clips"][0]
            self.assertEqual(stored["edit_number"], 1)
            self.assertFalse(stored.get("image_overrides"))
            with patch("videoreplicator.web.rewrite_one_clip", return_value=("窗边近景", "<Picture 1> 面向窗外")):
                changed = client.post(clip_path + "/rewrite", json=replacement)
                self.assertEqual(changed.status_code, 200, changed.text)
                clip = changed.json()["clip"]
                self.assertEqual((clip["plan"]["opening"], clip["revisions"][-1], clip["image_overrides"]["1"]["name"]),
                                 ("窗边近景", "<Picture 1> 面向窗外", "new.png"))
                self.assertGreaterEqual(client.post(clip_path + "/rewrite", json=replacement).status_code, 400)
            self.assertEqual(client.get(videos.replace("/clips/0", "")).json()[0]["request"]["clip_inputs"],
                             jobs[0]["request"]["clip_inputs"])

    def test_script_plan_locks_cuts_and_carries_overlapping_sections_to_writer(self):
        from videoreplicator.config import Config
        with tempfile.TemporaryDirectory() as tmp:
            config = Config(initialize(Path(tmp) / "config.toml"))
            request = MVInput(duration=6, max_shot=5, images=["fixture"], pcm="fixture", instruction="")
            brief = dict(plan_from=0, plan_until=6, script={"rules":"规划专用", "sections": [
                dict(start=0, end=1), dict(start=1, end=3), dict(start=3, end=6)]})
            plan = ScriptCutPlan(required_cut_times=[3], shots=[
                dict(start=a, end=b, picture=1, entry=entry, reason="空间揭示", opening="近景", ending="全景",
                     action="演奏", continuity="持续", singing=[], cues=[]) for a,b,entry in [(0,3,"开场"),(3,6,"新镜硬切")]])
            written = WrittenBoard(shots=[dict(number=n, prompt=f"### {n}\n<Picture 1> 演奏") for n in (1,2)])
            with patch.object(config, "model", return_value={"model":"fixture"}), patch(
                    "videoreplicator.mv.picture_content", return_value=[]), patch("videoreplicator.mv.ModelClient") as model:
                chat = model.return_value.chat_result
                chat.side_effect = [plan, ContinuityReview(repairs=[{"number":2,"opening":"接续全景",
                    "singing":[{"singer":"主唱","start":1.5,"end":3}]}]), written]
                clips = generate_from_brief(config, request, brief, Path(tmp), listening_text="听感")
                self.assertEqual([c["section_numbers"] for c in clips], [[1,2],[3]])
                self.assertEqual([c.args[0] for c in chat.call_args_list], ["mv-cut-plan","mv2-continuity","mv-h3-prompt"])
                writer = json.loads(chat.call_args.args[1][0]["text"])
                self.assertEqual(writer["planned_shots"][1]["opening"], "接续全景")
                self.assertEqual(clips[1]["plan"]["opening"], "接续全景")
                self.assertEqual(clips[1]["start"], 3)
                self.assertIn("1.5–3 秒由主唱演唱", clips[1]["prompt"])
                self.assertEqual(writer["planned_shots"][1]["singing"], clips[1]["plan"]["singing"])
                self.assertNotIn("rules", writer["script"])
                self.assertNotIn("direction", writer)
                self.assertIn("script.film", config.prompts["mv-h3-prompt"])
                self.assertEqual(writer["script"]["sections"], brief["script"]["sections"])
                self.assertEqual(clips[0]["prompt"], "<Picture 1> 演奏\n本镜无画内演唱，人物不随歌词对口型。")
                self.assertEqual(writer["planned_shots"][0]["section_numbers"], [1,2])
                for start, end in [(2, 1), (1, 3.5)]:
                    review = ContinuityReview(repairs=[{"number":2,
                        "singing":[{"singer":"主唱","start":start,"end":end}]}])
                    chat.side_effect = [plan, review]
                    with self.assertRaisesRegex(ValueError, "演唱时间范围"):
                        generate_from_brief(config, request, brief, Path(tmp), listening_text="听感")
                plan.required_cut_times = [2]
                chat.side_effect = [plan]
                with self.assertRaisesRegex(ValueError, "硬切时点"):
                    generate_from_brief(config, request, brief, Path(tmp), listening_text="听感")

    def test_regenerate_one_clip_uses_initial_writer_prompt(self):
        from videoreplicator.config import Config
        from videoreplicator.mv import WrittenShot, rewrite_one_clip
        from videoreplicator.web import ClipRewrite
        with tempfile.TemporaryDirectory() as tmp:
            config = Config(initialize(Path(tmp) / "config.toml"))
            board = {
                "strategy": "planned",
                "script_version": 1,
                "instruction": "旧指令",
                "requirements": "保持自然光",
                "listening": "听感记录",
                "sections": [{"start": 0, "end": 6, "title": "主歌", "narrative": "窗边弹唱"}],
                "song": {"url": "/api/mv/records/mv2_test/media/song"},
                "images": [{"name": "歌手", "url": "/api/mv/records/mv2_test/media/img1"}],
                "clips": [{
                    "start": 0, "end": 6, "picture": 1, "edit_number": 0,
                    "prompt": "<Picture 1> 旧提示词",
                    "plan": {"entry": "开场", "opening": "窗边中景", "ending": "近景", "action": "弹唱",
                             "continuity": "自然光", "cues": [], "singing": [{"singer": "主唱", "start": 1, "end": 5}]},
                }],
            }
            body = ClipRewrite(expected=0, regenerate=True)
            with patch.object(config, "model", return_value={"model": "fixture"}), patch(
                    "videoreplicator.mv.get_media", return_value=("image/png", b"png")), patch(
                    "videoreplicator.mv.model_image_uri", return_value="data:image/png;base64,abc"), patch(
                    "videoreplicator.mv.ModelClient") as model:
                model.return_value.chat_result.return_value = WrittenShot(number=1, prompt="### 1\n<Picture 1> 窗边重新构图弹唱")
                result = rewrite_one_clip(config, None, "mv2_missing", board, 0, body, Path(tmp))
                self.assertEqual(model.call_args.kwargs["settings"]["system_prompt"], config.prompts["mv-h3-prompt"])
                call = model.return_value.chat_result.call_args
                self.assertEqual(call.args[0], "mv-h3-prompt")
                brief = json.loads(call.args[1][0]["text"])
                self.assertEqual(brief["number"], 1)
                self.assertNotIn("current_prompt", brief)
                self.assertEqual(brief["music_listening"], "听感记录")
                self.assertEqual(brief["script"]["sections"], board["sections"])
                self.assertEqual(result, "<Picture 1> 窗边重新构图弹唱\n画内演唱（镜内时间）：1–5 秒由主唱演唱。只在指定时段由对应人物同步口型。")

    def test_vocal_revision_updates_only_the_saved_schedule(self):
        from videoreplicator.mv import SingingInterval
        from videoreplicator.mv_clip import vocal_footer, sync_vocal_revision

        clip = {"start": 20, "end": 24, "plan": {"singing": []}}
        spans = [SingingInterval(start=0.25, end=4, singer="边弹边唱的主唱")]
        sync_vocal_revision(clip, "主唱边走边弹。\n" + vocal_footer(spans))
        self.assertEqual(clip["plan"]["singing"], [s.model_dump() for s in spans])
        with self.assertRaisesRegex(ValueError, "超出"):
            sync_vocal_revision(clip, vocal_footer([SingingInterval(start=0, end=5, singer="主唱")]))
        sync_vocal_revision(clip, vocal_footer([]))
        self.assertEqual(clip["plan"]["singing"], [])
        sync_vocal_revision(clip, "恢复旧稿")
        self.assertNotIn("singing", clip["plan"])

    def test_story_plan_assigns_paragraphs_without_inventing_time_ranges(self):
        from videoreplicator.config import Config
        sections = board_sections({"document": {"sections": [
            {"narrative": "门打开"}, {"narrative": "人走进来"}]}}, 4)
        self.assertEqual([s["number"] for s in sections], [1, 2])
        self.assertNotIn("start", sections[0])
        plan = StoryCutPlan(required_cut_times=[], shots=[dict(start=0, end=4, picture=1,
            entry="开场", reason="跟随人物", opening="门外", ending="门内", action="走入",
            continuity="跟随", singing=[], cues=[], section_numbers=[1, 2])])
        written = WrittenBoard(shots=[dict(number=1, prompt="<Picture 1> 走入")])
        with tempfile.TemporaryDirectory() as tmp:
            config = Config(initialize(Path(tmp) / "config.toml"))
            request = MVInput(duration=4, max_shot=15, instruction="", images=["fixture"], pcm="fixture", listening_version=0)
            brief = dict(plan_from=0, plan_until=4, script={"sections": sections})
            with patch.object(config, "model", return_value={"model":"fixture"}), patch(
                    "videoreplicator.mv.picture_content", return_value=[]), patch("videoreplicator.mv.ModelClient") as model:
                chat = model.return_value.chat_result
                chat.side_effect = [plan, ContinuityReview(repairs=[]), written]
                clips = generate_from_brief(config, request, brief, Path(tmp))
                self.assertIs(chat.call_args_list[0].args[2], StoryCutPlan)
                self.assertEqual(clips[0]["section_numbers"], [1, 2])
                for numbers, error in [([1], "未覆盖"), ([1, 3], "编号无效")]:
                    plan.shots[0].section_numbers = numbers
                    chat.side_effect = [plan]
                    with self.assertRaisesRegex(ValueError, error):
                        generate_from_brief(config, request, brief, Path(tmp))

    def test_direct_shots_follow_script_boundaries(self):
        script = {"document": {"sections": [
            dict(time_range="00:00–00:31.40", title="旧居", narrative="独处"),
            dict(time_range="00:31.40–00:40", title="舞台", narrative="先全景，再切手部")]}}
        sections = board_sections(script, 40)
        request = MVInput(strategy="classic", max_shot=30, duration=40, images=["fixture"], pcm="fixture", instruction="")
        def format_shots(cuts):
            board = ClassicBoard(shots=[dict(start=a, end=b, action="演奏", camera="固定", picture=1)
                                       for a, b in zip(cuts, cuts[1:])])
            return format_classic_prompt(board, request, "<Picture {picture}> {action}", sections)
        self.assertEqual([clip["section"] for clip in format_shots([0, 15, 31.4, 34, 40])], [1, 1, 2, 2])
        with self.assertRaisesRegex(ValueError, "跨越"):
            format_shots([0, 15, 32, 40])
        with self.assertRaisesRegex(ValueError, "覆盖"):
            board_sections(script, 43)

    def test_version_slot_capacity_and_local_numbers(self):
        with tempfile.TemporaryDirectory() as tmp:
            app = create_app(initialize(Path(tmp) / "config.toml"), start_worker=False)
            client = TestClient(app, headers={"X-VideoReplicator": "1"})
            p = client.post("/api/mv2/projects", json={"name":"多版"}).json()
            route = "/api/mv2/projects/" + p["id"]
            saved = app.state.service.config.data / "mv2" / p["id"] / "project.json"
            p["scripts"] = [script(), script()]
            p["slots"] = [dict(name=str(i), description="", asset=None, script=1) for i in range(9)]
            write_json(saved, p)
            for n in range(9):
                result = client.post(route + "/slots?version=2", json={"name": "新"+str(n)})
                self.assertEqual(result.status_code, 200)
            self.assertEqual(client.post(route + "/slots?version=2", json={"name":"多余"}).status_code, 400)
            project = result.json()
            moved = client.post(route + "/slots/7/move/2", params={"version":2,"expected":project["updated"]}).json()
            self.assertEqual([s["name"] for s in moved["slots"] if s["script"]==1], list(map(str,range(9))))
            self.assertEqual([s["name"] for s in moved["slots"] if s["script"]==2][1], "新6")

    def test_reference_pictures_are_derived_from_the_bible(self):
        from videoreplicator.config import PromptFiles
        from videoreplicator.mv2_script import bible_prompt, derive_references, reference_prompt
        prompts = PromptFiles()
        layouts = reference_prompt(prompts)
        person = bible()["characters"][0]
        cases = [
            ("characters", dict(person, kind="人物"), "人物五视图", "16:9", "人物"),
            ("characters", dict(person, kind="人形虚构角色"), "人物五视图", "16:9", "人物"),
            ("characters", dict(person, kind="动物"), "生物多视图", "16:9", "生物"),
            ("characters", dict(person, kind="非人形虚构角色"), "生物多视图", "16:9", "生物"),
            ("groups", dict(name="乐队", members="三人", styling="黑衣"), "群像站位图", "16:9", "群体"),
            ("locations", dict(bible()["locations"][0], shape="纵向"), "完整环境图", "9:16", "地点"),
            ("props", dict(bible()["props"][0], shape="紧凑"), "单件白底图", "1:1", "道具"),
            ("props", dict(bible()["props"][0], shape="横向"), "单件白底图", "16:9", "道具")]
        for photographic in (True, False):
            medium = "实拍" if photographic else "非实拍"
            for key, entity, layout, ratio, subject in cases:
                with self.subTest(key=key, entity=entity.get("kind") or entity.get("shape"), medium=medium):
                    value = bible(photographic, **{k: [] for k in ("characters", "groups", "locations", "props")})
                    value[key] = [entity]
                    [ref] = derive_references(value, bible_prompt(prompts), layouts)
                    self.assertEqual((ref["layout"], ref["aspect_ratio"], ref["name"]), (layout, ratio, entity["name"]))
                    self.assertEqual(ref["entity"], {"list": key, "name": entity["name"]})
                    self.assertIn(layouts.section(f"{subject}·{medium}").replace("{ratio}", ratio), ref["description"])
                    # Every picture carries the film's medium; the kind and shape steer the program and are not sent.
                    self.assertIn("画面媒介：真人实拍的写实摄影", ref["description"])
                    self.assertNotIn("种类：", ref["description"])
                    self.assertNotIn("画幅：", ref["description"])
        man = derive_references(bible(), bible_prompt(prompts), layouts)[0]["description"]
        self.assertTrue(man.startswith("男人\n年龄段：三十岁上下\n"))
        self.assertIn("定妆照", man)

    def test_fields_list_the_editable_script_and_bible(self):
        with tempfile.TemporaryDirectory() as tmp:
            client = TestClient(create_app(initialize(Path(tmp) / "config.toml"), start_worker=False), headers={"X-VideoReplicator": "1"})
            fields = client.get("/api/mv2/fields").json()
            # The browser test serves this copy; it must match what the packaged prompts declare.
            # Regenerate it with scripts/update_fixtures.py after changing 【字段】 in mv2-*.txt.
            self.assertEqual(json.loads((Path(__file__).parent / "fixtures" / "mv2-fields.json").read_text(encoding="utf-8")), fields)
            self.assertEqual(list(fields),["script", "section", "look", "shoot", "character", "group", "location", "prop"])
            self.assertEqual([f["key"] for f in fields["script"]], ["title", "concept"])
            kind = next(f for f in fields["character"] if f["key"] == "kind")
            self.assertEqual(kind["options"], ["人物", "人形虚构角色", "动物", "非人形虚构角色"])
            # A local prompt file may add a field; the model is asked for it and the page can edit it.
            local = Path(tmp) / "prompts" / "mv2-bible.txt"
            local.write_text(local.read_text(encoding="utf-8") + "【字段 prop.smell｜气味】闻起来如何。\n", encoding="utf-8")
            self.assertEqual(client.get("/api/mv2/fields").json()["prop"][-1], {"key": "smell", "label": "气味"})

    def test_image_prompt_follows_asset_across_projects(self):
        import base64
        import io
        from PIL import Image

        buffer = io.BytesIO()
        Image.new("RGB", (2, 2)).save(buffer, "PNG")
        encoded = base64.b64encode(buffer.getvalue()).decode()
        with tempfile.TemporaryDirectory() as tmp:
            app = create_app(initialize(Path(tmp) / "config.toml"), start_worker=False)
            client = TestClient(app, headers={"X-VideoReplicator": "1"})
            def new_slot(name):
                p = client.post("/api/mv2/projects", json={"name": name}).json()
                path = "/api/mv2/projects/" + p["id"] + "/slots"
                client.post(path, json={"name": name})
                return path + "/1"
            slot, other = new_slot("原项目"), new_slot("引用项目")
            with patch("videoreplicator.mv2.ModelClient") as model:
                model.return_value.request.return_value = {"data": [{"b64_json": encoded}]}
                asset = client.post(slot, json={"instruction": "棉纱\n靛蓝补线"}).json()["slots"][0]["asset"]
                expected = model.return_value.request.call_args.kwargs["json"]["prompt"]
                self.assertEqual(expected, "棉纱\n靛蓝补线")
            reused = client.post(other, json={"asset": asset["id"]}).json()["slots"][0]["asset"]
            self.assertEqual(client.get("/api/mv2/assets/" + reused["id"] + "/prompt").json(), {"prompt": expected})
            upload = {"name": "帘", "data": "data:image/png;base64," + encoded}
            uploaded = client.post(slot, json={"upload": upload}).json()["slots"][0]["asset"]
            self.assertEqual(client.get("/api/mv2/assets/" + uploaded["id"] + "/prompt").status_code, 404)

            self.assertEqual(client.post(slot + "/remove/" + asset["id"]).status_code, 400)
            for _ in range(2):
                cleared = client.post(slot + "/remove/" + uploaded["id"]).json()
                self.assertIsNone(cleared["slots"][0]["asset"])
            self.assertEqual(client.get("/api/mv2/assets/" + uploaded["id"]).status_code, 200)
            target = other.split("/slots/")[0]
            created = client.post(target + "/slots", json={"name": "带图", "asset": uploaded["id"]}).json()
            self.assertEqual(created["slots"][-1]["asset"]["id"], uploaded["id"])
            for i in range(3, 8):
                created = client.post(target + "/slots", json={"name": str(i)}).json()
            original = created["slots"]
            params = {"expected": created["updated"]}
            moved = client.post(target + "/slots/7/move/2", params=params).json()
            self.assertEqual(moved["slots"], original[:1] + original[6:] + original[1:6])
            self.assertEqual(client.post(target + "/slots/2/move/7", params=params).status_code, 400)
            back = client.post(target + "/slots/2/move/7", params={"expected": moved["updated"]}).json()
            self.assertEqual(back["slots"], original)
            restored = client.post(slot, json={"asset": uploaded["id"]}).json()
            self.assertEqual(restored["slots"][0]["asset"], uploaded)
            project_url = slot.split("/slots/")[0]
            for i in range(2, 10):
                project = client.post(project_url + "/slots", json={"name": str(i)}).json()
            client.post(project_url + "/slots/2", json={"asset": uploaded["id"]})
            old_revision = project["updated"]
            project = client.get(project_url).json()
            self.assertEqual(client.delete(project_url + "/slots/2", params={"expected": old_revision}).status_code, 400)
            after = client.delete(project_url + "/slots/2", params={"expected": project["updated"]}).json()
            self.assertEqual([s["name"] for s in after["slots"]], ["原项目", *map(str, range(3, 10))])
            self.assertEqual(client.post(project_url + "/slots", json={"name": "新增"}).status_code, 200)
            self.assertEqual(client.get("/api/mv2/assets/" + uploaded["id"]).status_code, 200)

    def test_reference_dependencies_validate_and_order(self):
        from videoreplicator.config import PromptFiles
        from videoreplicator.mv2_script import bible_prompt, check_bible, derive_references, reference_prompt

        prompts = PromptFiles()
        spec, layouts = bible_prompt(prompts), reference_prompt(prompts)
        base_char = dict(bible()["characters"][0], name="女主·便装", refs=[])
        alt_char = dict(bible()["characters"][0], name="女主·演出服", wardrobe="黑色礼服", refs=["女主·便装"])
        band = dict(name="乐队", members="女主与鼓手", styling="统一深色", refs=["女主·便装"])
        lamp = dict(bible()["props"][0], name="台灯")
        room = dict(bible()["locations"][0], name="排练室", refs=["台灯"])
        entities = {"characters": ["女主·演出服", "女主·便装", "乐队"], "locations": ["排练室"], "props": ["台灯"]}
        valid = bible(characters=[alt_char, base_char], groups=[band], locations=[room], props=[lamp])
        check_bible(valid, entities)
        refs = derive_references(valid, spec, layouts)
        names = [r["name"] for r in refs]
        self.assertLess(names.index("女主·便装"), names.index("女主·演出服"))
        self.assertLess(names.index("女主·便装"), names.index("乐队"))
        self.assertLess(names.index("台灯"), names.index("排练室"))
        alt_ref = next(r for r in refs if r["name"] == "女主·演出服")
        self.assertEqual(alt_ref["depends_on"], ["女主·便装"])
        self.assertIn("脸型", alt_ref["dependency_use"])
        self.assertNotIn("参考依赖：", alt_ref["description"])

        bad_loc = bible(characters=[base_char], groups=[], locations=[dict(room, refs=["女主·便装"])], props=[lamp])
        with self.assertRaises(ValueError):
            check_bible(bad_loc, {"characters": ["女主·便装"], "locations": ["排练室"], "props": ["台灯"]})
        cyclic = bible(
            characters=[dict(base_char, refs=["女主·演出服"]), alt_char],
            groups=[], locations=[dict(room, refs=[])], props=[lamp],
        )
        with self.assertRaises(ValueError):
            check_bible(cyclic, {"characters": ["女主·便装", "女主·演出服"], "locations": ["排练室"], "props": ["台灯"]})

    def test_slot_generation_automatically_forwards_dependency_images(self):
        import base64
        import io
        from PIL import Image

        buffer = io.BytesIO()
        Image.new("RGB", (4, 4), (180, 120, 80)).save(buffer, "PNG")
        encoded = base64.b64encode(buffer.getvalue()).decode()
        with tempfile.TemporaryDirectory() as tmp:
            app = create_app(initialize(Path(tmp) / "config.toml"), start_worker=False)
            client = TestClient(app, headers={"X-VideoReplicator": "1"})
            p = client.post("/api/mv2/projects", json={"name": "依赖生图"}).json()
            route = "/api/mv2/projects/" + p["id"]
            saved = app.state.service.config.data / "mv2" / p["id"] / "project.json"
            base_char = dict(bible()["characters"][0], name="女主·便装", refs=[])
            alt_char = dict(bible()["characters"][0], name="女主·演出服", wardrobe="黑色礼服", refs=["女主·便装"])
            doc_plan = plan(sections=[dict(title="起", time_range="", narrative="演出",
                                           characters=["女主·便装", "女主·演出服"], location="街口", props=["雨伞"], cue="")])
            doc_bible = bible(characters=[base_char, alt_char])
            p["scripts"] = [script(plan=doc_plan, bible=doc_bible)]
            write_json(saved, p)

            refs = p["scripts"][0]["document"]["references"]
            base_idx = next(i for i, r in enumerate(refs, 1) if r["name"] == "女主·便装")
            alt_idx = next(i for i, r in enumerate(refs, 1) if r["name"] == "女主·演出服")
            client.post(route + "/slots", json={"name": "女主·便装", "reference": base_idx, "script": 1})
            client.post(route + "/slots", json={"name": "女主·演出服", "reference": alt_idx, "script": 1})

            config = app.state.service.config
            with patch("videoreplicator.mv2.ModelClient") as model, patch.object(config, "model", return_value={"model": "fixture"}):
                model.return_value.request.return_value = {"data": [{"b64_json": encoded}]}
                res1 = client.post(route + "/slots/1", json={"script": 1, "instruction": "主造型提示词"})
                self.assertEqual(res1.status_code, 200, res1.text)
                self.assertIn("json", model.return_value.request.call_args.kwargs)

                res2 = client.post(route + "/slots/2", json={"script": 1, "instruction": "演出服提示词"})
                self.assertEqual(res2.status_code, 200, res2.text)
                kwargs = model.return_value.request.call_args.kwargs
                self.assertIn("files", kwargs)
                self.assertEqual(len(kwargs["files"]), 1)
                self.assertIn("输入图1「女主·便装」：", kwargs["data"]["prompt"])
                # Slot description stays clean without duplicating appended input notes.
                slot2 = res2.json()["slots"][1]
                self.assertEqual(slot2["description"], "演出服提示词")
                self.assertFalse(slot2["deps_stale"])
                # Upstream slot with dependents cannot be deleted or cleared.
                self.assertEqual(client.delete(route + "/slots/1", params={"expected": res2.json()["updated"]}).status_code, 400)
                slot1_aid = res2.json()["slots"][0]["asset"]["id"]
                self.assertEqual(client.post(route + "/slots/1/remove/" + slot1_aid).status_code, 400)
                # Regenerating upstream automatically marks downstream slot as deps_stale until synced.
                res1_new = client.post(route + "/slots/1", json={"script": 1, "instruction": "主造型新版"})
                self.assertEqual(res1_new.status_code, 200, res1_new.text)
                self.assertTrue(res1_new.json()["slots"][1]["deps_stale"])
                res2_sync = client.post(route + "/slots/2", json={"script": 1, "instruction": "演出服同步"})
                self.assertEqual(res2_sync.status_code, 200, res2_sync.text)
                synced = res2_sync.json()["slots"]
                self.assertFalse(synced[1]["deps_stale"])
                # Previous versions are preserved in per-slot history with dep_assets snapshots.
                self.assertEqual(synced[0]["history"][0]["id"], slot1_aid)
                slot2_v1_id = synced[1]["history"][0]["id"]
                self.assertEqual(synced[1]["history"][0]["dep_assets"], {"女主·便装": slot1_aid})
                # Restoring upstream with restore_matched=True also restores the matching downstream version.
                restored = client.post(route + "/slots/1", json={"asset": slot1_aid, "restore_matched": True})
                self.assertEqual(restored.status_code, 200, restored.text)
                after = restored.json()["slots"]
                self.assertEqual(after[0]["asset"]["id"], slot1_aid)
                self.assertEqual(after[1]["asset"]["id"], slot2_v1_id)
                self.assertFalse(after[1]["deps_stale"])

    def test_optional_bible_fields_and_variant_regeneration(self):
        import base64
        import io
        from PIL import Image
        from videoreplicator.config import PromptFiles
        from videoreplicator.mv2 import ReferenceVariant
        from videoreplicator.mv2_script import bible_model, bible_prompt, derive_references, reference_prompt

        prompts = PromptFiles()
        spec, layouts = bible_prompt(prompts), reference_prompt(prompts)
        loose = bible(
            characters=[dict(bible()["characters"][0], face="", hair="")],
            locations=[dict(bible()["locations"][0], landmarks="")],
            props=[dict(bible()["props"][0], details="")],
        )
        validated = bible_model(spec).model_validate(loose).model_dump()
        refs = derive_references(validated, spec, layouts)
        self.assertNotIn("脸部特征：", refs[0]["description"])
        self.assertNotIn("发型：", refs[0]["description"])
        self.assertNotIn("标志物：", refs[1]["description"])
        self.assertNotIn("细节：", refs[2]["description"])

        buffer = io.BytesIO()
        Image.new("RGB", (4, 4), (120, 140, 160)).save(buffer, "PNG")
        encoded = base64.b64encode(buffer.getvalue()).decode()
        with tempfile.TemporaryDirectory() as tmp:
            app = create_app(initialize(Path(tmp) / "config.toml"), start_worker=False)
            client = TestClient(app, headers={"X-VideoReplicator": "1"})
            p = client.post("/api/mv2/projects", json={"name": "变体抽卡"}).json()
            route = "/api/mv2/projects/" + p["id"]
            client.post(route + "/slots", json={"name": "主角"})
            config = app.state.service.config
            with patch("videoreplicator.mv2.ModelClient") as model, patch.object(config, "model", return_value={"model": "fixture"}):
                model.return_value.chat_result.return_value = ReferenceVariant(appearance="主角\n服装与配饰：全新酒红皮夹克")
                model.return_value.request.return_value = {"data": [{"b64_json": encoded}]}
                preview = client.post(route + "/refs/vary-prompt", json={
                    "instruction": "主角\n服装与配饰：灰色夹克\n\n16:9 横版构图要求",
                    "name": "主角",
                    "subject_type": "角色",
                    "layout": "人物五视图",
                })
                self.assertEqual(preview.status_code, 200, preview.text)
                self.assertEqual(preview.json()["instruction"], "主角\n服装与配饰：全新酒红皮夹克\n\n16:9 横版构图要求")
                res = client.post(route + "/slots/1", json={"instruction": "主角\n服装与配饰：灰色夹克\n\n16:9 横版构图要求", "vary": True})
                self.assertEqual(res.status_code, 200, res.text)
                sent_prompt = model.return_value.request.call_args.kwargs["json"]["prompt"]
                self.assertIn("全新酒红皮夹克", sent_prompt)
                self.assertIn("16:9 横版构图要求", sent_prompt)
                # Original slot description stays clean while .prompt.txt records the varied prompt.
                slot1 = res.json()["slots"][0]
                self.assertIn("灰色夹克", slot1["description"])
                self.assertEqual(client.get("/api/mv2/assets/" + slot1["asset"]["id"] + "/prompt").json()["prompt"], sent_prompt)

    def test_aspect_ratio_syncs_between_slot_and_bible(self):
        import base64
        import io
        from PIL import Image

        buffer = io.BytesIO()
        Image.new("RGB", (4, 4), (100, 120, 140)).save(buffer, "PNG")
        encoded = base64.b64encode(buffer.getvalue()).decode()
        with tempfile.TemporaryDirectory() as tmp:
            app = create_app(initialize(Path(tmp) / "config.toml"), start_worker=False)
            client = TestClient(app, headers={"X-VideoReplicator": "1"})
            p = client.post("/api/mv2/projects", json={"name": "画幅同步"}).json()
            route = "/api/mv2/projects/" + p["id"]
            saved = app.state.service.config.data / "mv2" / p["id"] / "project.json"
            s = script()
            s["document"]["bible"]["locations"][0]["shape"] = "纵向"
            from videoreplicator.mv2_script import bible_prompt, derive_references, reference_prompt
            s["document"]["references"] = derive_references(
                s["document"]["bible"], bible_prompt(app.state.service.config.prompts), reference_prompt(app.state.service.config.prompts)
            )
            p["scripts"] = [s]
            write_json(saved, p)
            loc_idx = next(i for i, r in enumerate(s["document"]["references"], 1) if r["entity"]["list"] == "locations")
            added = client.post(route + "/slots?version=1", json={"name": s["document"]["references"][loc_idx - 1]["name"], "reference": loc_idx}).json()
            self.assertEqual(added["slots"][0]["aspect_ratio"], "9:16")

            # 1) Regenerating with aspect_ratio="16:9" updates slot AND syncs bible location.shape to 横向.
            config = app.state.service.config
            with patch("videoreplicator.mv2.ModelClient") as model, patch.object(config, "model", return_value={"model": "fixture"}):
                model.return_value.request.return_value = {"data": [{"b64_json": encoded}]}
                res = client.post(route + "/slots/1?version=1", json={"script": 1, "instruction": "天台\n\n16:9 场景", "aspect_ratio": "16:9"})
                self.assertEqual(res.status_code, 200, res.text)
                updated = res.json()
                self.assertEqual(updated["slots"][0]["aspect_ratio"], "16:9")
                self.assertEqual(updated["scripts"][0]["document"]["bible"]["locations"][0]["shape"], "横向")
                self.assertEqual(updated["scripts"][0]["document"]["references"][loc_idx - 1]["aspect_ratio"], "16:9")

            # 2) Editing bible back to 纵向 syncs slot.aspect_ratio back to 9:16.
            doc = updated["scripts"][0]["document"]
            doc["bible"]["locations"][0]["shape"] = "纵向"
            edited = client.put(route + "/scripts/1", params={"expected": updated["updated"]}, json={"document": doc})
            self.assertEqual(edited.status_code, 200, edited.text)
            self.assertEqual(edited.json()["slots"][0]["aspect_ratio"], "9:16")


class ProjectBusyMessageTest(unittest.TestCase):
    def test_refusal_names_the_running_operation(self):
        from videoreplicator.config import Config
        from videoreplicator.mv2_projects import Projects
        with tempfile.TemporaryDirectory() as tmp:
            config_path = initialize(Path(tmp) / "config.toml")
            client = TestClient(create_app(config_path, start_worker=False), headers={"X-VideoReplicator": "1"})
            project = client.post("/api/mv2/projects", json={"name": "原名称"}).json()
            files = Projects(Config(config_path))
            from uuid import UUID
            route = f"/api/mv2/projects/{project['id']}"
            with files.locked(UUID(project["id"]), "写剧本"):
                refused = client.post(route + "/name", params={"expected": project["updated"]},
                                      json={"name": "新名称"})
                # Every step can show what holds the project; quick saves are not reported.
                running = client.get(route + "/running").json()["running"]
                self.assertEqual(running["label"], "写剧本")
                self.assertEqual(client.get(route).json()["running"]["label"], "写剧本")
            with files.locked(UUID(project["id"])):
                self.assertIsNone(client.get(route + "/running").json()["running"])
            self.assertIsNone(client.get(route + "/running").json()["running"])
            self.assertEqual(refused.status_code, 409)
            self.assertIn("项目正在写剧本", refused.json()["detail"])
            self.assertFalse(files.path(UUID(project["id"])).with_suffix(".busy").exists())
            client.post(f"/api/mv2/projects/{project['id']}/name", params={"expected": project["updated"]},
                        json={"name": "新名称"}).raise_for_status()
