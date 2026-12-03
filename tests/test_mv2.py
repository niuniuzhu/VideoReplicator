"""Regression coverage for project-scoped v2 listening reports."""
import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from fastapi.testclient import TestClient

from videoreplicator.config import initialize
from videoreplicator.mv import ClassicBoard, ContinuityReview, MVInput, ScriptCutPlan, StoryCutPlan, WrittenBoard, format_classic_prompt, generate_from_brief
from videoreplicator.mv2_dependencies import Dependency, PLAN_RULE, validate_edges, dependency_assets
from videoreplicator.mv2 import PlannedScript, PlannedReference, board_sections
from videoreplicator.storage import read_json, write_json
from videoreplicator.web import create_app


class ProjectListeningTest(unittest.TestCase):
    def test_direction_job_uses_snapshot_and_appends_to_latest_project(self):
        from threading import Event, Thread
        with tempfile.TemporaryDirectory() as tmp:
            app = create_app(initialize(Path(tmp) / "config.toml"), start_worker=False)
            client = TestClient(app, headers={"X-VideoReplicator": "1"})
            project = client.post("/api/mv2/projects", json={"name": "原名称"}).json()
            route = "/api/mv2/projects/" + project["id"]
            path = Path(tmp) / "data" / "mv2" / project["id"] / "project.json"
            saved = read_json(path)
            saved.update(song={"duration": 12}, listening="钢琴", lyrics="向前走")
            write_json(path, saved)
            payload = {"instruction": "远景", "count": 2}
            self.assertEqual(client.post(route + "/directions", json={"count": 7}).status_code, 422)
            queued = client.post(route + "/directions", json=payload)
            self.assertEqual(queued.json()["count"], 2)
            self.assertEqual(queued.status_code, 202)
            self.assertEqual(client.post(route + "/directions", json=payload).json()["id"], queued.json()["id"])
            started, release = Event(), Event()

            def generate(tag, content, schema):
                started.set()
                self.assertTrue(release.wait(5))
                brief = json.loads(content[0]["text"])
                self.assertEqual((brief["lyrics"], brief["instruction"]), ("向前走", "远景"))
                self.assertEqual((brief["count"], len(set(brief["creative_angles"]))), (2, 2))
                return schema(song_interpretation="前行", directions=[
                    dict(title=str(i), concept="离开", visual_style="远景", lyric_anchor="出发", music_cue="鼓声") for i in range(3)])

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
            self.assertEqual(len(final["direction_batches"]), 1)

    def test_previous_concepts_skip_deleted_and_keep_recent(self):
        from videoreplicator.mv2 import PREVIOUS_CONCEPT_LIMIT, previous_concepts
        directions = [{"concept": f"旧{i}"} for i in range(20)] + [{"concept": "已删", "deleted": True}]
        p = {"direction_batches": [{"directions": directions}],
             "scripts": [{"text": "剧本", "document": {"director": {"concept": "采用"}}}, {"draft": True, "text": ""}]}
        concepts = previous_concepts(p)
        self.assertEqual(len(concepts), PREVIOUS_CONCEPT_LIMIT)
        self.assertNotIn("已删", concepts)
        self.assertEqual(concepts[-1], "采用")
        self.assertEqual(concepts[0], f"旧{20 - PREVIOUS_CONCEPT_LIMIT + 1}")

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
                         scripts=[{"text": "一", "direction_id": first}, {"text": "二", "source": 1}],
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
                         direction_batches=[{"instruction": "", "directions": [{"id": first, "title": "甲"}]}],
                         scripts=[{"text": "一", "direction_id": first}, {"text": "二", "source": 1}],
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
            self.assertEqual((Path(tmp) / "data" / "mv2" / copy["id"] / "audio.pcm").read_bytes(), b"pcm")
            script = client.post(route + "/copy", json={"name": "带剧本", "upto": "script"}).json()
            copy = client.get("/api/mv2/projects/" + script["id"]).json()
            # The revision becomes the copy's first script, keeping the direction it inherited.
            self.assertEqual([(s["text"], s["source"], s["direction_id"]) for s in copy["scripts"]], [("二", None, first)])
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
            doc = {"director": {"title": "甲", "concept": "走", "visual_style": "冷"},
                   "sections": [{"title": "起", "narrative": "出门"}, {"title": "落", "narrative": "回家"}],
                   "references": [{"category": "角色", "name": "男人", "description": "短发"}]}
            saved = read_json(folder / "project.json")
            saved.update(song={"name": "歌.mp3", "file": "song.mp3", "duration": 10}, listening="渐强", lyrics="再试一次",
                         direction_batches=[{"instruction": "", "directions": [{"id": first, "title": "甲"}, {"id": second, "title": "乙"}]}],
                         scripts=[{"text": "一", "document": doc, "direction_id": first}, {"text": "二", "direction_id": second}],
                         slots=[{"name": "男人", "script": 1, "asset": None, "slot_id": "s1"}])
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
            cleared = client.post(route + "/boards/1/script-changes/clear", params={"expected": body["updated"]}).json()
            self.assertNotIn("script_changes", cleared["boards"][0])
            # Copying with the shot list keeps its images tied to the copy's own slots.
            copy = client.post(route + "/copy", json={"name": "带镜头", "upto": "board"}).json()
            copied = client.get("/api/mv2/projects/" + copy["id"]).json()
            self.assertEqual(copied["boards"][0]["refs"][0]["slot_id"], copied["slots"][0]["slot_id"])
            self.assertEqual(copied["current"], {"direction": first, "script": 1, "board": 1})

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

    def test_draft_can_only_finish_from_its_own_batch(self):
        with tempfile.TemporaryDirectory() as tmp:
            app = create_app(initialize(Path(tmp) / "config.toml"), start_worker=False)
            client = TestClient(app, headers={"X-VideoReplicator": "1"})
            project = client.post("/api/mv2/projects", json={"name": "草稿归属"}).json()
            route = "/api/mv2/projects/" + project["id"]
            path = Path(tmp) / "data" / "mv2" / project["id"] / "project.json"
            saved = read_json(path)
            saved.update(listening="逐渐变强", lyrics="再试一次", song={"duration": 10})
            write_json(path, saved)
            for instruction in ["舞台", "街头"]:
                response = client.post(route + "/script-drafts", params={"expected": saved["updated"]},
                                       json={"instruction": instruction})
                self.assertEqual(response.status_code, 200, response.text)
                saved = response.json()
            choice = "0" * 32
            saved = read_json(path)
            saved["direction_batches"] = [{"version": 1, "instruction": "舞台", "directions": [{"id": choice}]}]
            write_json(path, saved)
            with patch("videoreplicator.mv2.ModelClient") as model, patch("videoreplicator.config.Config.model", return_value={}):
                payload = {"direction_id": choice}
                self.assertEqual(client.post(route + "/scripts?version=2", json=payload).status_code, 400)
                model.assert_not_called()
                model.return_value.chat_result.return_value = PlannedScript(
                    director={"title": "上台", "concept": "再试一次", "visual_style": "自然光"},
                    sections=[{"narrative": "她走进光里"}], references=[{"dependencies": [], "subject_type": "场景",
                    "shape": "横向", "name": "舞台", "description": "空舞台"}])
                result = client.post(route + "/scripts?version=1", json=payload)
                self.assertEqual(result.status_code, 200, result.text)
                first, second = result.json()["scripts"]
                self.assertEqual(first["direction_id"], choice)
                self.assertTrue(second["draft"])
                self.assertEqual(client.post(route + "/scripts?version=1", json=payload).status_code, 400)

    def test_reference_dependencies(self):
        first = Dependency(sources=[1], use="人物外观")
        with self.assertRaisesRegex(ValueError, "循环"):
            validate_edges([[Dependency(sources=[2], use="造型")], [first]])
        with self.assertRaisesRegex(ValueError, "不存在"):
            validate_edges([[Dependency(sources=[3], use="人物")], []])
        refs = [{"name":"青年"}, {"name":"中年"}, {"name":"同框", "dependencies":[{"use":"人物", "sources":[1, 2]}]}]
        script = {"document":{"references":refs}}
        target = {"name":"同框", "reference":3}
        slots = [target, {"name":"中年", "reference":2, "asset":{"id":"B"}}]
        with self.assertRaisesRegex(ValueError, "确认"):
            dependency_assets(script, slots, target)
        script["dependency_choices"] = {"3.0":1}
        with self.assertRaisesRegex(ValueError, "先生成"):
            dependency_assets(script, slots, target)
        script["dependency_choices"]["3.0"] = 2
        self.assertEqual(dependency_assets(script, slots, target)[0]["asset_id"], "B")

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
            with patch.object(config, "model", return_value={"api_key": "fixture"}), patch(
                "videoreplicator.mv2.request_analysis", return_value={"text": report}
            ) as analysis, patch("videoreplicator.mv2.song_lyrics", side_effect=[ValueError("暂不可用"), (["月光"], lines)]) as asr:
                self.assertEqual(client.post(route + "/listen").status_code, 400)
                self.assertEqual(client.get(route).json()["listening"], report)
                self.assertEqual(client.post(route + "/scripts", json={}).status_code, 400)
                for _ in range(2):
                    self.assertEqual(client.post(route + "/listen").json()["lyric_ranges"], lines)
                analysis.assert_called_once()
                self.assertEqual(asr.call_count, 2)

            revision = client.get(route).json()["updated"]
            endpoint = route + "/lyrics"
            response = client.put(endpoint, params={"expected": revision}, json=["夜光"])
            self.assertEqual(response.status_code, 200, response.text)
            lines = [dict(lines[0], text="夜光")]
            self.assertEqual(response.json()["lyric_ranges"], lines)
            self.assertEqual(client.put(endpoint, params={"expected": revision}, json=["旧稿"]).status_code, 400)
            client.post(route + "/scripts", json={"text": "演唱"})
            with patch.object(config, "model", return_value={}), patch(
                "videoreplicator.mv2.song_lyrics", side_effect=AssertionError("剧本不得重复识别歌词")
            ), patch("videoreplicator.mv2.ModelClient") as model:
                document = PlannedScript(
                    director={"title": "月", "concept": "寻月", "visual_style": "水墨"},
                    sections=[{"title": "入夜", "narrative": "月亮升起"}],
                    references=[{"dependencies": [], "subject_type": "场景", "shape": "横向", "name": "庭院", "description": "水墨庭院"}])
                model.return_value.chat_result.return_value = document
                response = client.post(route + "/scripts", json={"instruction": "叙事"})
                self.assertEqual(response.status_code, 200, response.text)
                self.assertEqual(model.call_args.kwargs["settings"]["system_prompt"],
                                 "\n\n".join((config.prompts["mv-script"], config.prompts["mv-ref-description"], PLAN_RULE)))
                reference = response.json()["scripts"][-1]["document"]["references"][0]
                self.assertEqual(reference, document.references[0].resolve(config.prompts).model_dump())
                args = model.return_value.chat_result.call_args.args
                self.assertEqual(json.loads(args[1][0]["text"]), {
                    "lyrics": "夜光", "lyric_ranges": lines, "music_listening": report,
                    "duration_seconds": 1, "instruction": "叙事"})
                self.assertEqual(response.json()["scripts"][0]["text"], "演唱")
            # A planned slot keeps its format, even when the user edits the prompt.
            from PIL import Image
            import base64
            import io
            generated = read_json(saved)
            hero = PlannedReference(dependencies=[], name="女主", description="灰发", subject_type="人物", shape="纵向")
            ref = hero.resolve(config.prompts)
            generated["scripts"][-1]["document"]["references"].append(ref.model_dump())
            write_json(saved, generated)
            created = client.post(route + "/slots", json={"name": ref.name, "description": ref.description, "script": 2}).json()
            self.assertEqual(created["slots"][0]["aspect_ratio"], "16:9")
            buffer = io.BytesIO()
            Image.new("RGBA", (16, 9), (0, 12, 0, 0)).save(buffer, "PNG")
            with patch("videoreplicator.mv2.ModelClient") as model:
                model.return_value.request.return_value = {"data": [{"b64_json": base64.b64encode(buffer.getvalue()).decode()}]}
                updated = client.post(route + "/slots/1", json={"script": 2, "instruction": "编辑后的原文"}).json()
                request = model.return_value.request.call_args.kwargs["json"]
                self.assertEqual((request["size"], request["prompt"]), ("1536x864", "编辑后的原文"))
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
                                 [dict(picture=1, slot="主角", selected_asset="女主", subject_type=None)])
                self.assertEqual(generate.call_args.args[1].strategy, "planned")
                board = response.json()["boards"][0]
                self.assertEqual(board["max_shot"], 15)
                self.assertEqual(board["sections"][0]["narrative"], "演唱")
                shot_url = route + "/boards/1/shots/1"
                with patch("videoreplicator.mv2.rewrite_clip_content", return_value="<Picture 1> 演唱特写") as rewrite:
                    draft = client.post(shot_url + "/rewrite", json={"prompt": sample["prompt"], "requirements": "特写"})
                    self.assertEqual(draft.status_code, 200, draft.text)
                    brief = json.loads(rewrite.call_args.args[-2][0]["text"])
                    self.assertEqual(brief["source_sections"], board["sections"])
                    self.assertEqual(client.get(route).json()["boards"][0], board)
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
            p["scripts"] = [{"text":"第一版"}]
            p["slots"] = [dict(name=str(i), description="", asset=None, script=None) for i in range(9)]
            write_json(saved, p)
            client.post(route + "/scripts", json={"text":"第二版"}) if p["listening"] else None
            p["listening"] = "已有听感"
            write_json(saved, p)
            self.assertEqual(client.post(route + "/scripts", json={"text":"第二版"}).status_code, 200)
            for n in range(9):
                result = client.post(route + "/slots?version=2", json={"name": "新"+str(n)})
                self.assertEqual(result.status_code, 200)
            self.assertEqual(client.post(route + "/slots?version=2", json={"name":"多余"}).status_code, 400)
            project = result.json()
            moved = client.post(route + "/slots/7/move/2", params={"version":2,"expected":project["updated"]}).json()
            self.assertEqual([s["name"] for s in moved["slots"] if s["script"]==1], list(map(str,range(9))))
            self.assertEqual([s["name"] for s in moved["slots"] if s["script"]==2][1], "新6")

    def test_reference_format_by_subject_and_shape(self):
        from videoreplicator.config import PromptFiles
        cases = [
            ("人物", "纵向", "人物五视图", "16:9"), ("人形虚构角色", "紧凑", "人物五视图", "16:9"),
            ("多人组合", "横向", "群像站位图", "16:9"), ("完整场景", "纵向", "人物与环境全景图", "9:16"),
            ("动物", "紧凑", "生物多视图", "16:9"), ("非人形虚构角色", "纵向", "生物多视图", "16:9"),
            ("场景", "纵向", "完整环境图", "9:16"), ("场景", "紧凑", "完整环境图", "16:9"),
            ("道具", "紧凑", "单件白底图", "1:1"), ("道具", "横向", "单件白底图", "16:9"),
            ("道具", "纵向", "单件白底图", "9:16")]
        for subject, shape, layout, ratio in cases:
            with self.subTest(subject=subject, shape=shape):
                ref = PlannedReference(dependencies=[], subject_type=subject, shape=shape, name="主体", description="外观")
                resolved = ref.resolve(PromptFiles())
                self.assertEqual((resolved.layout, resolved.aspect_ratio), (layout, ratio))
                self.assertIn(ratio, resolved.description)

    def test_legacy_band_and_populated_stage_get_distinct_templates(self):
        import base64
        import io
        from PIL import Image

        with tempfile.TemporaryDirectory() as tmp:
            app = create_app(initialize(Path(tmp) / "config.toml"), start_worker=False)
            client = TestClient(app, headers={"X-VideoReplicator": "1"})
            p = client.post("/api/mv2/projects", json={"name": "舞台"}).json()
            config = app.state.service.config
            prompts = config.prompts
            route = "/api/mv2/projects/" + p["id"]
            members = "鼓手、贝斯手、电吉他手各一名。左侧贝斯、右侧吉他、中央偏后鼓组。"
            band = dict(name="内心舞台｜三人伴奏乐队", category="角色", subject_type="人物", layout="人物五视图",
                        aspect_ratio="16:9", description=members+"仅在29秒后的精神舞台出现。\n\n"+prompts["mv-ref-human"].format(ratio="16:9"))
            stage = dict(name="精神舞台", category="场景", subject_type="场景", layout="完整环境图", aspect_ratio="16:9",
                         description="主角与麦克风居前，三名乐手居后。\n\n"+prompts["mv-ref-environment"].format(ratio="16:9"))
            p["scripts"] = [{"text": "", "document": {"references": [band, stage]}}]
            p["slots"] = [{**band, "script": 1, "asset": None}]
            write_json(config.data / "mv2" / p["id"] / "project.json", p)
            shown = client.get(route).json()
            group, scene = shown["scripts"][0]["document"]["references"]
            self.assertEqual(group["layout"], "群像站位图")
            self.assertEqual(group["description"], shown["slots"][0]["description"])
            self.assertEqual(scene["layout"], "人物与环境全景图")
            self.assertNotIn("无人出镜", scene["description"])
            buf = io.BytesIO()
            Image.new("RGB", (16, 9)).save(buf, format="PNG")
            with patch.object(config, "model", return_value={}), patch("videoreplicator.mv2.ModelClient") as model:
                model.return_value.settings = {"model": "fixture"}
                model.return_value.chat_result.return_value.description = members
                model.return_value.request.return_value = {"data": [{"b64_json": base64.b64encode(buf.getvalue()).decode()}]}
                from videoreplicator.mv2_dependencies import DependencyPlan
                with patch("videoreplicator.mv2_dependencies.ModelClient") as planner:
                    planner.return_value.chat_result.return_value = DependencyPlan(references=[
                        {"number":1, "dependencies":[]}, {"number":2, "dependencies":[{"sources":[1], "use":"乐队造型"}]}])
                    result = client.post(route + "/slots/1", json={"script": 1, "instruction": band["description"]})
                self.assertEqual(result.status_code, 200, result.text)
                sent = model.return_value.request.call_args.kwargs["json"]["prompt"]
                self.assertEqual(sent, members + "\n\n" + prompts["mv-ref-ensemble"].format(ratio="16:9"))
                self.assertNotIn("29秒", sent)
                self.assertEqual(result.json()["slots"][0]["description"], group["description"])
                self.assertIn(members, sent)
                self.assertNotIn("五视图", sent)
                aid = result.json()["slots"][0]["asset"]["id"]
                self.assertEqual(client.get(f"/api/mv2/assets/{aid}/prompt").json()["prompt"], sent)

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
