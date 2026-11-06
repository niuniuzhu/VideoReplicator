import base64
import json
import logging
import math
from pathlib import Path
import shutil
import sqlite3
import threading
import time
from urllib.parse import unquote, urlsplit

from .config import AppConfig, Config
from . import media
from .models import ModelClient
from .schema import Analysis, FullScript, Story, Storyboard, VisualResult, h3_prompt, parse_json, validate_timeline
from .partition import compile_script, default_duration
from .storage import Store, decode_job, identifier, process_lock, write_json
from .transcripts import transcript_rows, timing_note


def _deletion_targets(kind, target_id, records, jobs):
    """Find dependent records/jobs without moving files or mutating the database."""
    if kind in ("video", "story", "asset"):
        if not any(r["id"] == target_id and r["kind"] == kind for r in records):
            raise KeyError("记录不存在")
        record_ids = {target_id}
        job_ids = {j["id"] for j in jobs if j["request"].get("video_id") == target_id}
    else:
        expected_kind = "rewrite" if kind == "storyboard" else "analyze"
        if not any(j["id"] == target_id and j["kind"] == expected_kind for j in jobs):
            raise KeyError("目标任务不存在")
        job_ids = {target_id}
        record_ids = {r["id"] for r in records if r.get("job_id") == target_id}
    while True:
        old_size = len(record_ids) + len(job_ids)
        record_ids.update(r["id"] for r in records if r.get("parent_id") in record_ids or r.get("job_id") in job_ids)
        job_ids.update(j["id"] for j in jobs if j.get("result_id") in record_ids or j["request"].get("analysis_id") in record_ids or j["request"].get("story_id") in record_ids)
        if old_size == len(record_ids) + len(job_ids):
            break
    if any(j["status"] in ("queued", "running") for j in jobs if j["id"] in job_ids):
        raise ValueError("此记录包含等待或执行中的任务，暂不能删除")
    return record_ids, job_ids


class Service:
    def __init__(self, config):
        self.config = config
        self.store = Store(config.data)
        self.stopping = threading.Event()
        self.thread = None

    def start(self):
        self.thread = threading.Thread(target=self.work, daemon=True, name="video-worker")
        self.thread.start()

    def stop(self):
        self.stopping.set()
        if self.thread:
            self.thread.join(timeout=2)

    def work(self):
        delay = 1
        while not self.stopping.is_set():
            try:
                self.tick()
            except sqlite3.Error as exc:
                # Retry queue access, never requeue a task that may have called a model.
                # next_job marks persisted running tasks interrupted on recovery.
                logging.getLogger(__name__).warning("Worker database error: %s", self.config.redact(str(exc)))
                self.stopping.wait(delay)
                delay = min(delay * 2, 30)
                continue
            delay = 1
            self.stopping.wait(0.5)

    def tick(self):
        with process_lock(self.store.root / "worker.lock") as acquired:
            if not acquired:
                return
            job = self.store.next_job()
            if not job:
                return
            job_id = job["id"]
            self.store.update_job(job_id, status="running", progress="开始处理")
            try:
                # Model credentials and prompts are loaded for each task, then snapshotted.
                config = Config(self.config.path)
                if config.data != self.store.root:
                    raise ValueError("data_dir 已更改，请重启服务")
                folder = self.store.root / "jobs" / job_id
                folder.mkdir(parents=True, exist_ok=True)
                if not (folder / "processing-config.json").exists():
                    write_json(folder / "processing-config.json", config.app.model_dump())
                handler = {"import": self.import_video, "analyze": self.analyze, "rewrite": self.rewrite,
                           "story": self.generate_story, "asset": self.generate_asset}[job["kind"]]
                record = handler(job["request"], config, folder, job_id)
                self.store.update_job(job_id, status="succeeded", progress="已完成", result_id=record["id"])
            except Exception as exc:
                self.store.update_job(job_id, status="failed", error=self.config.redact(str(exc))[:2500], progress="处理失败")

    def run_until(self, job_id):
        while True:
            job = self.store.job(job_id)
            if job["status"] in ("succeeded", "failed", "interrupted"):
                return job
            self.tick()
            time.sleep(0.1)

    def retry(self, job_id):
        old = self.store.job(job_id)
        if old["kind"] == "analyze":
            return self.store.resume_round(job_id)
        if old["status"] not in ("failed", "interrupted"):
            raise ValueError("只能重试失败或中断任务")
        request = dict(old["request"])
        if old["kind"] == "rewrite":
            cached = request.get("script_job_id", job_id)
            if (self.store.root / "jobs" / cached / "full-script.json").exists():
                request["script_job_id"] = cached
        return self.store.enqueue(old["kind"], request, retry_of=job_id)

    def enqueue_analysis(self, video_id):
        return self.store.new_round(video_id)

    def enqueue_story(self, analysis_id, instruction="", target_duration=None):
        analysis = self.store.get(analysis_id, "analysis")
        instruction = instruction.strip() or (
            "Follow the original video script as faithfully as the source evidence allows. "
            "Preserve the original plot, characters, setting, shot order, camera movement, "
            "actions, dialogue and visible text. Do not introduce creative changes or invent "
            "missing details. Preserve the "
            "original language of dialogue and visible text. Adapt timing only if the target duration differs."
        )
        duration = target_duration if target_duration is not None else default_duration(analysis["result"]["duration"])
        if type(duration) is not int or not 0 < duration <= self.config.app.max_duration_seconds:
            raise ValueError("目标时长必须是大于 0 且不超过允许上限的整数秒数")
        return self.store.enqueue("story", {"analysis_id": analysis_id, "instruction": instruction,
                                               "target_duration": duration})

    def enqueue_from_story(self, story_id, asset_index=None):
        story = self.store.get(story_id, "story")
        request = {"story_id": story_id}
        if asset_index is None:
            return self.store.enqueue("rewrite", {**request, "selected_images": story.get("selected_images", {})})
        if not 0 <= asset_index < len(story["result"]["assets"]):
            raise ValueError("此故事版本没有该资产")
        Config(self.config.path).model("image")
        return self.store.enqueue("asset", {**request, "asset_index": asset_index})

    def import_video(self, request, config, folder, job_id):
        limit = config.app.max_upload_mb * 1024 * 1024
        self.store.update_job(job_id, progress="保存视频并读取元数据")
        video_id = identifier("video")
        directory = self.store.resolve(f"videos/{video_id}")
        directory.mkdir(parents=True, exist_ok=False)
        temporary = directory / "original.part"
        source = request.get("url") or request.get("path")
        saving = False
        record = None
        try:
            if request.get("staged"):
                source = str(self.store.resolve(request["staged"]))
            if request.get("url"):
                digest = media.download(source, temporary, limit)
                name = unquote(Path(urlsplit(source).path).name) or "video"
            else:
                if not source or not Path(source).is_file():
                    raise ValueError("本地视频文件不存在")
                with Path(source).open("rb") as f:
                    digest = media.copy_stream(f, temporary, limit)
                name = request.get("name") or Path(source).name
            metadata = media.probe(temporary, config.app)
            suffix = Path(name).suffix.lower()
            if suffix not in (".mp4", ".mov", ".webm", ".mkv", ".avi", ".m4v", ".mpeg", ".mpg"):
                suffix = ".bin"
            destination = directory / ("original" + suffix)
            temporary.replace(destination)
            # A compatible local preview is separate from the untouched original.
            preview = directory / "preview.mp4"
            self.store.update_job(job_id, progress="生成浏览器预览")
            media.run(media.ffmpeg_input(destination, config.app) + ["-map", "0:v:0", "-map", "0:a:0?",
                "-vf", "scale=960:-2", "-c:v", "libx264", "-preset", "veryfast", "-crf", "28",
                "-pix_fmt", "yuv420p", "-c:a", "aac", "-movflags", "+faststart", str(preview)], timeout=600)
            media.frame(destination, directory / "cover.jpg", config.app, min(metadata["duration"] / 2, 1))
            # A database failure can leave the commit outcome uncertain. Keep media
            # once saving begins; only pre-save preparation failures are safe to clean.
            saving = True
            record = self.store.save("video", {"name": name, "source": request.get("url") or "local",
                "path": self.store.relative(destination), "preview": self.store.relative(preview),
                "sha256": digest, **metadata}, record_id=video_id)
            return record
        except BaseException:
            if not saving:
                try:
                    if (directory.resolve() != directory or directory.is_symlink()
                            or directory.parent != (self.store.root / "videos").resolve()):
                        raise OSError("Import cleanup target changed")
                    shutil.rmtree(directory)
                except OSError as exc:
                    logging.getLogger(__name__).warning("Import cleanup failed: %s", config.redact(str(exc)))
            raise
        finally:
            temporary.unlink(missing_ok=True)
            # Keep staged uploads for retry only when ingestion failed.
            if request.get("staged") and record is not None:
                self.store.resolve(request["staged"]).unlink(missing_ok=True)

    def _round_snapshot(self, video, config, folder):
        """Continue a round with its original parameters and prompts."""
        snapshot_file = folder / "round-config.json"
        if snapshot_file.exists():
            return json.loads(snapshot_file.read_text(encoding="utf-8"))
        roles = ("vision", "asr") if video["has_audio"] else ("vision",)
        models = {r: {k: v for k, v in config.model(r).items() if k != "api_key"} for r in roles}
        # A round sends at most one request per role. Explicit continuation retries failures.
        for settings in models.values():
            settings["retries"] = 0
        snapshot = {"app": config.app.model_dump(), "models": models}
        write_json(snapshot_file, snapshot)
        return snapshot

    def _vision_content(self, source, duration, app, mode, folder, cached):
        content = [{"type": "text", "text": f"Analyze the complete video, duration {duration:.6f} seconds. Use times 0 to {duration:.6f}; do not invent cuts."}]
        if cached:
            return content
        if mode == "video":
            clip = folder / "vision-full.mp4"
            if not clip.exists():
                media.video_clip(source, clip, app, 0, duration)
            content.append({"type": "video_url", "video_url": {"url": media.data_uri(clip, "video/mp4", app.max_model_file_mb)}})
        elif mode == "frames":
            count = max(1, math.ceil(duration * app.video_fps))
            if count > 120:
                raise ValueError("完整视频抽帧超过 120 张；请降低 video_fps 后新建轮次，或使用视频输入。本轮不自动分段")
            for index in range(count):
                timestamp = duration * (index + 0.5) / count
                path = folder / f"vision-frame-{index:03d}.jpg"
                if not path.exists():
                    media.frame(source, path, app, timestamp)
                content.extend([{"type": "text", "text": f"Time {timestamp:.3f}s"},
                    {"type": "image_url", "image_url": {"url": media.data_uri(path, "image/jpeg", app.max_model_file_mb)}}])
        else:
            raise ValueError("vision.input_mode 必须为 video 或 frames")
        return content

    def _keyframes(self, source, duration, app, folder):
        keyframes = []
        for index in range(app.keyframe_count):
            timestamp = duration * (index + 0.5) / app.keyframe_count
            path = folder / f"keyframe-{index:02d}.jpg"
            if not path.exists():
                media.frame(source, path, app, timestamp)
            keyframes.append({"time": timestamp, "path": self.store.relative(path)})
        return keyframes

    def analyze(self, request, config, folder, job_id):
        video = self.store.get(request["video_id"], "video")
        source = self.store.resolve(video["path"])
        duration = video["duration"]
        snapshot = self._round_snapshot(video, config, folder)
        app = AppConfig.model_validate(snapshot["app"])
        if video["has_audio"] and duration > float(snapshot["models"]["asr"].get("max_duration_seconds", 300)):
            raise ValueError("完整音频超过 ASR 单次时长限制（默认 300 秒）；本轮不自动分段，请使用更短的视频")
        mode = snapshot["models"]["vision"].get("input_mode", "video")
        self.store.update_job(job_id, progress="准备完整视频与音轨")
        vision_file, asr_file = folder / "vision-result.json", folder / "asr-result.json"
        content = self._vision_content(source, duration, app, mode, folder, vision_file.exists())
        audio_path = folder / "audio-full.wav"
        if video["has_audio"] and not asr_file.exists():
            if not audio_path.exists():
                media.audio_clip(source, audio_path, app, 0, duration)
            if audio_path.stat().st_size > app.max_model_file_mb * 1024 * 1024:
                raise ValueError("完整音频超过单次文件大小限制；请使用更短视频或调整接口限制，本轮不自动分段")
        keyframes = self._keyframes(source, duration, app, folder)
        errors = []
        if not vision_file.exists():
            self.store.update_job(job_id, progress="视觉模型分析完整视频")
            client = ModelClient(config, "vision", folder, settings=snapshot["models"]["vision"])
            try:
                result = VisualResult.model_validate(parse_json(client.chat("vision-full", content, VisualResult.model_json_schema())))
                validate_timeline(result.shots, duration)
                write_json(vision_file, result.model_dump())
            except Exception as exc:
                client.validation_failed(exc)
                errors.append(f"视觉分析：{exc}")
        if video["has_audio"] and not asr_file.exists():
            self.store.update_job(job_id, progress="ASR 识别完整音轨")
            client = ModelClient(config, "asr", folder, settings=snapshot["models"]["asr"])
            try:
                text = client.transcribe(audio_path, "asr-full").strip()
                write_json(asr_file, {"text": text, "transcript": transcript_rows(client.last_response, text, duration)})
            except Exception as exc:
                client.validation_failed(exc)
                errors.append(f"语音识别：{exc}")
        if errors:
            raise ValueError("；".join(errors))
        visual = json.loads(vision_file.read_text(encoding="utf-8"))
        transcript = []
        if video["has_audio"]:
            cached = json.loads(asr_file.read_text(encoding="utf-8"))
            transcript = cached.get("transcript") or transcript_rows({}, cached["text"], duration)
        analysis = Analysis(**visual, duration=duration, transcript=transcript,
            audio_status="transcribed" if video["has_audio"] else "no_audio_track",
            timing_note=timing_note(transcript) if video["has_audio"] else "视频不包含音轨。")
        # Recover after a crash between saving the result and updating its job status.
        for old in self.store.list("analysis", video["id"]):
            if old.get("job_id") == job_id and not old.get("revision_of"):
                return old
        return self.store.save("analysis", {"result": analysis.model_dump(), "keyframes": keyframes,
            "job_id": job_id}, parent_id=video["id"])

    def generate_story(self, request, config, folder, job_id):
        analysis = self.store.get(request["analysis_id"], "analysis")
        settings = dict(config.model("rewrite"))
        path = config.path.parent / settings.get("story_prompt_file", "prompts/story.txt")
        if "story_prompt_file" not in settings and not path.exists():
            path = Path(__file__).parent / "defaults/prompts/story.txt"
        settings["system_prompt"] = path.read_text(encoding="utf-8")
        settings["retries"] = 0
        client = ModelClient(config, "rewrite", folder, settings=settings)
        images = []
        if client.settings.get("include_keyframes", True):
            for item in analysis.get("keyframes", []):
                images.extend([{"type": "text", "text": f"Source frame at {item['time']:.3f}s"},
                    {"type": "image_url", "image_url": {"url": media.data_uri(self.store.resolve(item["path"]), "image/jpeg", config.app.max_model_file_mb)}}])
        prompt = {"instruction": request["instruction"], "target_total_duration": request["target_duration"],
                  "source_evidence": analysis["result"]}
        self.store.update_job(job_id, progress="改写完整故事并整理公共资产设定")
        try:
            story = Story.model_validate(parse_json(client.chat("story",
                [{"type": "text", "text": json.dumps(prompt, ensure_ascii=False)}, *images], Story.model_json_schema())))
        except Exception as exc:
            client.validation_failed(exc)
            raise
        return self.store.save("story", {"result": story.model_dump(), "instruction": request["instruction"],
            "target_duration": request["target_duration"], "origin_job_id": job_id}, parent_id=analysis["id"])

    def generate_asset(self, request, config, folder, job_id):
        story = self.store.get(request["story_id"], "story")
        index = request["asset_index"]
        asset = story["result"]["assets"][index]
        self.store.update_job(job_id, progress="生成公共资产参考图")
        client = ModelClient(config, "image", folder)
        parameters = dict(client.settings.get("parameters", {}))
        relative_template = Path("prompts") / f"{asset['kind']}.txt"
        template = config.path.parent / relative_template
        if not template.exists():
            template = Path(__file__).parent / "defaults" / relative_template
        prompt = template.read_text(encoding="utf-8").format(
            name=asset["name"], design=asset["design"], visual_style=story["result"]["visual_style"])
        if asset["kind"] in ("character", "scene"):
            parameters["size"] = "1536x864"
            parameters.pop("aspect_ratio", None)
            parameters.pop("resolution", None)
        try:
            raw = client.request("asset-image", json={**parameters,
                "model": client.settings["model"], "prompt": prompt, "n": 1})
            data = base64.b64decode(raw["data"][0]["b64_json"], validate=True)
            if not data.startswith(b"\x89PNG\r\n\x1a\n"):
                raise ValueError("生图接口需返回 PNG 格式的 b64_json")
            path = folder / "asset.png"
            path.write_bytes(data)
        except Exception as exc:
            client.validation_failed(exc)
            raise
        return self.store.save("asset", {"job_id": job_id, "asset_index": index, "name": asset["name"],
            "path": self.store.relative(path)}, parent_id=story["id"])

    def _generate_script(self, analysis, story, selected_images, config, folder, job_id):
        settings = {**config.model("rewrite"), "retries": 0}
        client = ModelClient(config, "rewrite", folder, settings=settings)
        prompt = {"story_id": story["id"], "story": story["result"], "target_total_duration": story["target_duration"],
                  "source_duration": analysis["result"]["duration"],
                  "source_ranges": [[s["start"], s["end"]] for s in analysis["result"]["shots"]]}
        write_json(folder / "rewrite-full-input.json", prompt)
        content = [{"type": "text", "text": json.dumps(prompt, ensure_ascii=False)}]
        if settings.get("include_keyframes", True):
            for index, image_id in selected_images.items():
                image = self.store.get(image_id, "asset")
                if image["parent_id"] != story["id"] or str(image["asset_index"]) != index:
                    raise ValueError("参考图与故事资产不匹配")
                uri = media.data_uri(self.store.resolve(image["path"]), "image/png", config.app.max_model_file_mb)
                content.extend([{"type": "text", "text": f"Selected story asset {index}"},
                                {"type": "image_url", "image_url": {"url": uri}}])
        self.store.update_job(job_id, progress="一次生成完整英文分镜")
        try:
            script = FullScript.model_validate(parse_json(client.chat("rewrite-full",
                content, FullScript.model_json_schema())))
            if script.target_duration != story["target_duration"]:
                raise ValueError("完整分镜时长与请求不一致")
            if any(s.source_end <= s.source_start or s.source_end > analysis["result"]["duration"] for s in script.shots):
                raise ValueError("改写引用超出原视频时间范围")
            if any(i >= len(story["result"]["assets"]) for shot in script.shots for i in shot.asset_indices):
                raise ValueError("镜头引用了当前故事以外的资产")
            write_json(folder / "full-script.json", script.model_dump())
        except Exception as exc:
            client.validation_failed(exc)
            raise

    def rewrite(self, request, config, folder, job_id):
        script_path = folder / "full-script.json"
        cached_job = request.get("script_job_id")
        story = self.store.get(request["story_id"], "story")
        analysis = self.store.get(story["parent_id"], "analysis")
        if cached_job and not script_path.exists():
            cached = self.store.root / "jobs" / cached_job / "full-script.json"
            write_json(script_path, json.loads(cached.read_text(encoding="utf-8")))
        if not script_path.exists():
            self._generate_script(analysis, story, request.get("selected_images", {}), config, folder, job_id)
        script = FullScript.model_validate(json.loads(script_path.read_text(encoding="utf-8"))).model_dump()
        self.store.update_job(job_id, progress="按完整镜头计算最优片段分组")
        clips, warnings = compile_script(script, config.app.clip_seconds)
        result = Storyboard(title=script["title"], summary=script["summary"], continuity=script["visual_context"],
                            target_duration=script["target_duration"], clips=clips)
        return self.store.save("storyboard", {"result": result.model_dump(), "full_script": script,
            "partition": {"algorithm": "whole-shot-dp-v1", "limit": config.app.clip_seconds, "warnings": warnings},
            "selected_images": request.get("selected_images", {}), "job_id": job_id}, parent_id=story["id"])

    def edit(self, record_id, result):
        old = self.store.get(record_id)
        if old["kind"] not in ("analysis", "storyboard"):
            raise ValueError("只能编辑分析或分镜结果")
        model = Analysis if old["kind"] == "analysis" else Storyboard
        validated = model.model_validate(result).model_dump()
        if old["kind"] == "analysis":
            duration = self.store.get(old["parent_id"], "video")["duration"]
            if abs(validated["duration"] - duration) > 0.15:
                raise ValueError("分析时长必须与原视频一致")
        else:
            story = self.store.get(old["parent_id"], "story")
            if any(i >= len(story["result"]["assets"]) for c in validated["clips"] for shot in c["shots"] for i in shot["asset_indices"]):
                raise ValueError("镜头引用了当前故事以外的资产")
            duration = self.store.get(story["parent_id"], "analysis")["result"]["duration"]
            if any(s["source_end"] > duration + 0.15 for c in validated["clips"] for s in c["shots"]):
                raise ValueError("来源时间超出原视频范围")
        payload = {k: v for k, v in old.items() if k not in ("id", "kind", "parent_id", "created_at")}
        if old["kind"] == "storyboard":
            payload.pop("full_script", None)
            payload.pop("partition", None)
        return self.store.save(old["kind"], {**payload, "result": validated, "revision_of": old["id"]}, old["parent_id"])

    def round_detail(self, job_id):
        job = self.store.job(job_id)
        if job["kind"] != "analyze":
            raise ValueError("不是分析轮次")
        folder = self.store.root / "jobs" / job_id
        job["completed_roles"] = [r for r in ("vision", "asr") if (folder / f"{r}-result.json").exists()]
        job["analysis"] = self.store.get(job["result_id"]) if job["result_id"] else None
        return job

    def backfill_transcript_times(self):
        """Recover existing complete ASR timing locally, preserving text and saved prompts."""
        updated = []
        with process_lock(self.store.root / "worker.lock") as acquired:
            if not acquired:
                raise ValueError("请等待当前任务结束再补录对白时间")
            for record in self.store.list("analysis"):
                if record.get("revision_of") or not record.get("job_id"):
                    continue
                old = record["result"]["transcript"]
                if len(old) != 1 or old[0].get("timing") != "whole_audio":
                    continue
                folder = self.store.root / "jobs" / record["job_id"]
                files = sorted(folder.glob("asr-full-attempt-*.json"), key=lambda p: int(p.stem.rsplit('-', 1)[1]), reverse=True)
                for path in files:
                    response = json.loads(path.read_text(encoding="utf-8"))
                    if response.get("status_code") != 200:
                        continue
                    rows = transcript_rows(response.get("body", {}), old[0]["text"], record["result"]["duration"])
                    if rows[0]["timing"] != "asr_sentence":
                        continue
                    write_json(folder / f"{record['id']}-before-timestamps.json", record)
                    record["result"]["transcript"] = rows
                    record["result"]["timing_note"] = timing_note(rows)
                    Analysis.model_validate(record["result"])
                    with self.store.connect() as con:
                        con.execute("UPDATE records SET payload=? WHERE id=?", (json.dumps(record, ensure_ascii=False), record["id"]))
                    updated.append(record["id"])
                    break
        return updated

    def delete(self, kind, target_id):
        if kind not in ("video", "round", "story", "storyboard", "asset"):
            raise ValueError("删除类型无效")
        moved = []
        trash = self.store.root / ".trash" / identifier("delete")
        with process_lock(self.store.root / "worker.lock") as acquired:
            if not acquired:
                raise ValueError("后台正在处理任务，请等待任务结束后删除")
            with self.store.connect() as con:
                con.execute("BEGIN IMMEDIATE")
                records = [json.loads(r[0]) for r in con.execute("SELECT payload FROM records")]
                jobs = [decode_job(r) for r in con.execute("SELECT * FROM jobs")]
                record_ids, job_ids = _deletion_targets(kind, target_id, records, jobs)
                if kind == "asset":
                    if any(r["kind"] == "storyboard" and target_id in r.get("selected_images", {}).values() for r in records):
                        raise ValueError("已有分镜版本引用了这张图，无法删除")
                    if any(j["status"] in ("queued", "running") and target_id in j["request"].get("selected_images", {}).values() for j in jobs):
                        raise ValueError("分镜任务正在使用这张图，请等待任务结束")
                    image = next(r for r in records if r["id"] == target_id)
                    key = f'$.selected_images."{image["asset_index"]}"'
                    con.execute("""UPDATE records SET payload=json_remove(payload, ?)
                                   WHERE id=? AND json_extract(payload, ?)=?""",
                                (key, image["parent_id"], key, target_id))
                folders = [self.store.resolve(f"jobs/{job_id}") for job_id in job_ids]
                if kind == "video":
                    folders.append(self.store.resolve(f"videos/{target_id}"))
                # Validate every resolved target before any recursive move/delete.
                allowed = [(self.store.root / "jobs").resolve(), (self.store.root / "videos").resolve()]
                if any(p.parent not in allowed for p in folders):
                    raise ValueError("删除路径不属于应用管理的任务或视频目录")
                try:
                    for index, path in enumerate(folders):
                        if path.exists():
                            trash.mkdir(parents=True, exist_ok=True)
                            destination = trash / str(index)
                            path.rename(destination)
                            moved.append((path, destination))
                    if record_ids:
                        con.execute("DELETE FROM records WHERE id IN (" + ",".join("?" for _ in record_ids) + ")", tuple(record_ids))
                    if job_ids:
                        con.execute("DELETE FROM jobs WHERE id IN (" + ",".join("?" for _ in job_ids) + ")", tuple(job_ids))
                    con.commit()
                except BaseException:
                    con.rollback()
                    for original, destination in reversed(moved):
                        destination.rename(original)
                    raise
        cleanup_pending = False
        if trash.exists():
            if trash.resolve().parent != (self.store.root / ".trash").resolve():
                raise ValueError("清理目录无效")
            try:
                shutil.rmtree(trash)
            except OSError:
                cleanup_pending = True
        return {"deleted_records": len(record_ids), "deleted_jobs": len(job_ids), "cleanup_pending": cleanup_pending}

    def export(self, record_id, format):
        record = self.store.get(record_id, "storyboard")
        result = record["result"]
        prompts = [h3_prompt(clip) for clip in result["clips"]]
        if format == "json":
            return json.dumps({**record, "h3_prompts": prompts}, ensure_ascii=False, indent=2)
        if format == "txt":
            return "\n\n".join(f"=== Clip {i + 1} / {clip['duration']:g}s ===\n{prompt}"
                                  for i, (clip, prompt) in enumerate(zip(result["clips"], prompts)))
        if format != "markdown":
            raise ValueError("导出格式必须为 json、markdown 或 txt")
        text = f"# {result['title']}\n\n{result['summary']}\n\n{result['audio_note']}\n"
        for i, (clip, prompt) in enumerate(zip(result["clips"], prompts), 1):
            text += f"\n## Clip {i} · {clip['duration']:g}s\n\n{prompt}\n"
        return text
