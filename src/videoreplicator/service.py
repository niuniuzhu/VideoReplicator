import json
import logging
import math
from pathlib import Path
import shutil
import sqlite3
import threading
import time
from urllib.parse import unquote, urlsplit

from .assets import generate_asset_image, plan_scene_views
from .config import AppConfig, current as current_config
from . import media
from .mv2 import SAVED_DIRECTIONS, generate_direction_batch, run_operation
from .mv_batch import advance_batches
from .models import ModelClient
from .schema import Analysis, FullScript, Story, Storyboard, VisualResult, h3_prompt, validate_timeline
from .partition import compile_script, default_duration
from .storage import Store, decode_job, identifier, image_key, process_lock, read_json, write_json
from .transcripts import transcript_rows, timing_note
from .video_generation import advance_video


def _deletion_targets(kind, target_id, records, jobs):
    """Find dependent records/jobs without moving files or mutating the database."""
    if kind in ("video", "story", "asset", "scene_group"):
        if not any(r["id"] == target_id and r["kind"] == kind for r in records):
            raise KeyError("记录不存在")
        record_ids = {target_id}
        job_ids = {j["id"] for j in jobs if j["request"].get("video_id") == target_id}
        if kind == "scene_group":
            group = next(r for r in records if r["id"] == target_id)
            shared = {im for r in records if r["kind"] == kind and r["id"] != target_id for im in r["images"]}
            record_ids.update(im for im in group["images"] if im and im not in shared)
            job_ids.update(j["id"] for j in jobs if j["request"].get("group_id") == target_id
                           and j["result_id"] not in shared)
    else:
        expected_kind = "rewrite" if kind == "storyboard" else "analyze"
        if not any(j["id"] == target_id and j["kind"] == expected_kind for j in jobs):
            raise KeyError("目标任务不存在")
        job_ids = {target_id}
        record_ids = {r["id"] for r in records if r.get("job_id") == target_id}
    while True:
        old_size = len(record_ids) + len(job_ids)
        record_ids.update(r["id"] for r in records if r.get("parent_id") in record_ids or r.get("job_id") in job_ids)
        job_ids.update(j["id"] for j in jobs if j.get("result_id") in record_ids or any(
            j["request"].get(key) in record_ids for key in ("analysis_id", "story_id", "storyboard_id")))
        if old_size == len(record_ids) + len(job_ids):
            break
    if any(j["status"] in ("queued", "running") for j in jobs if j["id"] in job_ids):
        raise ValueError("此记录包含等待或执行中的任务，暂不能删除")
    return record_ids, job_ids


def _unlink_asset_selection(con, kind, target_id, record_ids, records, jobs):
    if kind == "asset":
        if any(r["kind"] == "scene_group" and target_id in r["images"] for r in records):
            raise ValueError("此图属于场景候选组，请删除整组")
        if any(r["kind"] == "storyboard" and target_id in r.get("selected_images", {}).values() for r in records):
            raise ValueError("已有分镜版本引用了这张图，无法删除")
        if any(j["status"] in ("queued", "running") and target_id in j["request"].get("selected_images", {}).values() for j in jobs):
            raise ValueError("生成任务正在使用这张图，请等待任务结束")
        image = next(r for r in records if r["id"] == target_id)
        key = f'$.selected_images."{image_key(image["asset_index"], image.get("view_index", 0))}"'
        parent_id = image["parent_id"]
    elif kind == "scene_group":
        group = next(r for r in records if r["id"] == target_id)
        if any(r["kind"] == "storyboard" and (target_id in r.get("selected_scene_groups", {}).values()
               or record_ids.intersection(r.get("selected_images", {}).values())) for r in records):
            raise ValueError("已有分镜版本引用了此组图片，无法删除")
        if any(j["status"] in ("queued", "running") and (target_id in j["request"].get("selected_scene_groups", {}).values()
               or record_ids.intersection(j["request"].get("selected_images", {}).values())) for j in jobs):
            raise ValueError("生成任务正在引用此组图片，暂时无法删除")
        key = f'$.selected_scene_groups."{group["asset_index"]}"'
        parent_id = group["parent_id"]
    else:
        return
    con.execute("UPDATE records SET payload=json_remove(payload,?) WHERE id=? AND json_extract(payload,?)=?",
                (key, parent_id, key, target_id))


class Service:
    def __init__(self, config):
        self.config = config
        self.store = Store(config.data)
        self.stopping = threading.Event()
        self.threads = []

    # Each lane is one worker across processes. Model tasks run for minutes; remote videos only need
    # a short submit or poll, so they get their own lane instead of waiting behind a model task.
    # The model lane keeps the original lock name: an older process still excludes its tasks.
    LANES = {"model": "worker.lock", "video": "video-worker.lock"}

    def start(self):
        self.threads = [threading.Thread(target=self.work, args=(lane,), daemon=True, name=f"{lane}-worker")
                        for lane in self.LANES]
        for thread in self.threads:
            thread.start()

    def stop(self):
        self.stopping.set()
        for thread in self.threads:
            thread.join(timeout=2)

    def work(self, lane=None):
        delay = 1
        while not self.stopping.is_set():
            try:
                if lane:
                    self.tick_lane(lane)
                else:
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
        """One step of every lane, in turn (tests and run_until)."""
        for lane in self.LANES:
            self.tick_lane(lane)

    def tick_lane(self, lane):
        with process_lock(self.store.root / self.LANES[lane]) as acquired:
            if not acquired:
                return
            if lane == "video":
                advance_batches(self.store, self.config)
            job = self.store.next_job(lane)
            if not job:
                return
            job_id = job["id"]
            if job["status"] not in ("running", "queued"):
                return
            if job["status"] == "queued" and not self.store.start_queued_job(job_id):
                return
            config = self.config
            try:
                # Model credentials and prompts are loaded for each task, then snapshotted.
                config = current_config(self.config.path)
                if config.data != self.store.root:
                    raise ValueError("data_dir 已更改，请重启服务")
                folder = self.store.root / "jobs" / job_id
                folder.mkdir(parents=True, exist_ok=True)
                if not (folder / "processing-config.json").exists():
                    write_json(folder / "processing-config.json", config.app.model_dump())
                if job["kind"] == "video_generation":
                    advance_video(self.store, job, config, folder)
                    return
                handler = {"mv2_directions": generate_direction_batch,
                           "mv2_operation": lambda *task: run_operation(self.store.catalog, *task), "import": self.import_video, "analyze": self.analyze, "rewrite": self.rewrite,
                           "story": self.generate_story, "asset": self.generate_asset}[job["kind"]]
                record = handler(job["request"], config, folder, job_id)
                if job["kind"] != "asset":  # Asset completion also schedules its dependent view atomically.
                    self.store.update_job(job_id, status="succeeded", progress="已完成", result_id=record["id"])
            except Exception as exc:
                self.store.update_job(job_id, status="failed", error=config.redact(str(exc))[:2500], progress="处理失败")

    def run_until(self, job_id):
        while True:
            job = self.store.job(job_id)
            if job["status"] in ("succeeded", "failed", "interrupted", "cancelled"):
                return job
            self.tick()
            time.sleep(0.1)

    def retry(self, job_id):
        old = self.store.job(job_id)
        if old.get("can_resume_query"):
            return self.store.resume_video_query(job_id)
        if old["kind"] == "analyze":
            return self.store.resume_round(job_id)
        if old["status"] not in ("failed", "interrupted"):
            raise ValueError("只能重试失败或中断任务")
        request = dict(old["request"])
        request.pop("retry_delay", None)
        if not request.get("remote_id") or request.get("remote_failed"):
            request.pop("remote_metadata", None)
        if old["kind"] == "video_generation" and request.get("remote_failed"):
            if "mv_record_id" in request:
                for key in ("remote_id", "remote_failed", "result_seed"):
                    request.pop(key, None)
                return self.store.enqueue("video_generation", request, retry_of=job_id)
            return self.enqueue_video(request["storyboard_id"], request["clip_index"])
        if old["kind"] == "asset" and "quality" not in request:
            snapshot = self.store.root / "jobs" / job_id / "image-config.json"
            if snapshot.exists():
                request["quality"] = read_json(snapshot).get("parameters", {}).get("quality")
        if old["kind"] == "mv2_directions" and (self.store.root / "jobs" / job_id / SAVED_DIRECTIONS).exists():
            request["saved_batch"] = job_id  # The model already answered; the retry only writes the batch.
        if old["kind"] == "rewrite":
            cached = request.get("script_job_id", job_id)
            if (self.store.root / "jobs" / cached / "full-script.json").exists():
                request["script_job_id"] = cached
        return self.store.enqueue(old["kind"], request, retry_of=job_id)

    def enqueue_video(self, board_id, clip_index):
        board = self.store.get(board_id, "storyboard")
        if not 0 <= clip_index < len(board["result"]["clips"]):
            raise ValueError("片段序号无效")
        settings = current_config(self.config.path).model("video")
        return self.store.enqueue("video_generation", {"story_id": board["parent_id"],
            "storyboard_id": board_id, "clip_index": clip_index, "base_url": settings["base_url"].rstrip("/")})

    def enqueue_analysis(self, video_id):
        return self.store.new_round(video_id)

    def enqueue_story(self, analysis_id, instruction="", target_duration=None):
        analysis = self.store.get(analysis_id, "analysis")
        instruction = instruction.strip() or self.config.prompts["story_default"]
        duration = target_duration if target_duration is not None else default_duration(analysis["result"]["duration"])
        if type(duration) is not int or not 0 < duration <= self.config.app.max_duration_seconds:
            raise ValueError("目标时长必须是大于 0 且不超过允许上限的整数秒数")
        return self.store.enqueue("story", {"analysis_id": analysis_id, "instruction": instruction,
                                               "target_duration": duration})

    def enqueue_from_story(self, story_id, asset_index=None, view_index=None, source_group=None, *, quality=None):
        story = self.store.get(story_id, "story")
        request = {"story_id": story_id}
        if asset_index is None:
            if hasattr(self.store,"catalog"):
                for key in story.get("selected_images",{}).values():
                    self.store.asset_path(self.store.get(key,"asset"))
            return self.store.enqueue("rewrite", {**request, "selected_images": story.get("selected_images", {}),
                                                  "selected_scene_groups": story.get("selected_scene_groups", {})})
        if not 0 <= asset_index < len(story["result"]["assets"]):
            raise ValueError("此故事版本没有该资产")
        request["quality"] = self._image_quality(quality)
        request["asset_index"] = asset_index
        if story["result"]["assets"][asset_index]["kind"] == "scene":
            request["generate_set"] = True
            if source_group or view_index is not None:
                if not source_group or view_index is None:
                    raise ValueError("请指定要重做的候选组和视角")
                group = self.store.get(source_group, "scene_group")
                if (group["parent_id"] != story_id or group["asset_index"] != asset_index
                        or not 0 <= view_index < group["view_count"] or view_index > len(group["images"])):
                    raise ValueError("此候选组没有该视角")
                request["view_index"] = view_index
                request["selected_images"] = {image_key(asset_index,v): im for v,im in enumerate(group["images"][:view_index])}
                if view_index == len(group["images"]):
                    request["group_id"] = source_group
        elif view_index is not None or source_group:
            raise ValueError("只有场景支持机位视角")
        return self.store.enqueue("asset", request)

    def _image_quality(self, quality):
        settings = current_config(self.config.path).model("image")
        return quality if quality is not None else settings.get("parameters", {}).get("quality")

    def enqueue_asset_edit(self, asset_id, instruction, source_group=None, region=None, quality=None):
        instruction = instruction.strip()
        if not instruction:
            raise ValueError("请填写图片修改要求")
        if region and (region[0] >= region[2] or region[1] >= region[3]):
            raise ValueError("编辑区域必须有宽度和高度")
        source = self.store.get(asset_id, "asset")
        story = self.store.get(source["parent_id"], "story")
        index, view = source["asset_index"], source.get("view_index", 0)
        request = {"story_id": story["id"], "asset_index": index, "view_index": view,
                   "edit_source": asset_id, "instruction": instruction, "region": region,
                   "quality": self._image_quality(quality), "selected_images": {image_key(index, view): asset_id}}
        if story["result"]["assets"][index]["kind"] == "scene":
            if not source_group:
                raise ValueError("请选择候选图所在的场景组")
            group = self.store.get(source_group, "scene_group")
            if (group["parent_id"] != story["id"] or group["asset_index"] != index
                    or view >= len(group["images"]) or group["images"][view] != asset_id):
                raise ValueError("候选图与场景组不匹配")
            request["selected_scene_groups"] = {str(index): source_group}
            request["selected_images"] = {image_key(index, v): im for v, im in enumerate(group["images"]) if im}
            request["group_view_count"] = group["view_count"]
            request["group_image_count"] = len(group["images"])
        elif source_group:
            raise ValueError("只有场景图片属于候选组")
        return self.store.enqueue("asset", request)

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
            return read_json(snapshot_file)
        roles = ("vision", "asr") if video["has_audio"] else ("vision",)
        models = {r: {k: v for k, v in config.model(r).items() if k != "api_key"} for r in roles}
        # A round sends at most one request per role. Explicit continuation retries failures.
        for settings in models.values():
            settings["retries"] = 0
        snapshot = {"app": config.app.model_dump(), "models": models,
                    "prompts": {key: config.prompts[key] for key in ("vision_request", "vision_frame", "json_schema")}}
        write_json(snapshot_file, snapshot)
        return snapshot

    def _vision_content(self, source, duration, app, mode, folder, cached, prompts):
        content = [{"type": "text", "text": prompts["vision_request"].format(duration=duration)}]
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
                content.extend([{"type": "text", "text": prompts["vision_frame"].format(timestamp=timestamp)},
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
        content = self._vision_content(source, duration, app, mode, folder, vision_file.exists(), snapshot.get("prompts", config.prompts))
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
                result = client.chat_result("vision-full", content, VisualResult,
                                            schema_template=snapshot.get("prompts", config.prompts)["json_schema"])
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
        visual = read_json(vision_file)
        transcript = []
        if video["has_audio"]:
            cached = read_json(asr_file)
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
        filename = settings.get("story_prompt_file")
        settings["system_prompt"] = ((config.path.parent / filename).read_text(encoding="utf-8")
                                     if filename else config.prompts["story"])
        settings["retries"] = 0
        client = ModelClient(config, "rewrite", folder, settings=settings)
        images = []
        if client.settings.get("include_keyframes", True):
            for item in analysis.get("keyframes", []):
                images.extend([{"type": "text", "text": config.prompts["story_frame"].format(timestamp=item["time"])},
                    {"type": "image_url", "image_url": {"url": media.data_uri(self.store.resolve(item["path"]), "image/jpeg", config.app.max_model_file_mb)}}])
        prompt = {"instruction": request["instruction"], "target_total_duration": request["target_duration"],
                  "source_evidence": analysis["result"]}
        self.store.update_job(job_id, progress="改写完整故事并整理公共资产设定")
        try:
            content = [{"type": "text", "text": json.dumps(prompt, ensure_ascii=False)}, *images]
            story = client.chat_result("story", content, Story)
        except Exception as exc:
            client.validation_failed(exc)
            raise
        return self.store.save("story", {"result": story.model_dump(), "instruction": request["instruction"],
            "target_duration": request["target_duration"], "origin_job_id": job_id}, parent_id=analysis["id"])

    def generate_asset(self, request, config, folder, job_id):
        story = self.store.get(request["story_id"], "story")
        index = request["asset_index"]
        asset = story["result"]["assets"][index]
        view = request.get("view_index", 0)
        views = story.get("scene_views", {}).get(str(index), [])
        if asset["kind"] == "scene" and not views and not request.get("edit_source"):
            self.store.update_job(job_id, progress="根据故事规划场景视角")
            views = plan_scene_views(config, folder, asset, story["result"]["narrative"])
            self.store.save_scene_plan(story["id"], index, views)
        progress = f"生成场景视角 {view+1}/{len(views)}" if views else "生成公共资产参考图"
        self.store.update_job(job_id, progress="编辑候选图" if request.get("edit_source") else progress)
        path = generate_asset_image(self.store, request, config, folder, asset, story["result"]["visual_style"], views)
        return self.store.finish_asset(request, job_id, asset["name"], path, len(views))

    def _generate_script(self, analysis, story, selected_images, config, folder, job_id):
        settings = {**config.model("rewrite"), "retries": 0}
        client = ModelClient(config, "rewrite", folder, settings=settings)
        prompt = {"story_id": story["id"], "story": story["result"], "target_total_duration": story["target_duration"],
                  "source_duration": analysis["result"]["duration"],
                  "source_ranges": [[s["start"], s["end"]] for s in analysis["result"]["shots"]]}
        scene_views = {}
        for key in selected_images:
            index, _, view = key.partition(":")
            if story["result"]["assets"][int(index)]["kind"] == "scene":
                labels = story.get("scene_views", {}).get(index, ["主视角"])
                scene_views[key] = labels[int(view or 0)]
        prompt["scene_view_keys"] = scene_views
        write_json(folder / "rewrite-full-input.json", prompt)
        content = [{"type": "text", "text": json.dumps(prompt, ensure_ascii=False)}]
        for key, image_id in selected_images.items():
            image = self.store.get(image_id, "asset")
            uri = media.data_uri(self.store.asset_path(image), "image/png", config.app.max_model_file_mb)
            content.extend([{"type": "text", "text": config.prompts["story_asset"].format(key=key, view=scene_views.get(key, "")).strip()},
                            {"type": "image_url", "image_url": {"url": uri}}])
        self.store.update_job(job_id, progress="一次生成完整分镜")
        try:
            script = client.chat_result("rewrite-full", content, FullScript)
            if script.target_duration != story["target_duration"]:
                raise ValueError("完整分镜时长与请求不一致")
            if any(s.source_end <= s.source_start or s.source_end > analysis["result"]["duration"] for s in script.shots):
                raise ValueError("改写引用超出原视频时间范围")
            if any(i >= len(story["result"]["assets"]) for shot in script.shots for i in shot.asset_indices):
                raise ValueError("镜头引用了当前故事以外的资产")
            for shot in script.shots:
                self.validate_scene_refs(shot, scene_views)
            write_json(folder / "full-script.json", script.model_dump())
        except Exception as exc:
            client.validation_failed(exc)
            raise

    @staticmethod
    def validate_scene_refs(shot, scene_views):
        for key in shot.scene_view_keys:
            if key not in scene_views or int(key.partition(":")[0]) not in shot.asset_indices:
                raise ValueError("镜头引用了未选用或不属于该镜头的场景视角")
        for index in shot.asset_indices:
            choices = [key for key in scene_views if key.partition(":")[0] == str(index)]
            if choices and not set(choices).intersection(shot.scene_view_keys):
                if len(choices) == 1:
                    shot.scene_view_keys.append(choices[0])
                else:
                    raise ValueError("镜头需要指定所用场景视角")

    def rewrite(self, request, config, folder, job_id):
        script_path = folder / "full-script.json"
        cached_job = request.get("script_job_id")
        story = self.store.get(request["story_id"], "story")
        analysis = self.store.get(story["parent_id"], "analysis")
        if cached_job and not script_path.exists():
            cached = self.store.root / "jobs" / cached_job / "full-script.json"
            write_json(script_path, read_json(cached))
        if not script_path.exists():
            self._generate_script(analysis, story, request.get("selected_images", {}), config, folder, job_id)
        script = FullScript.model_validate(read_json(script_path)).model_dump()
        self.store.update_job(job_id, progress="按完整镜头计算最优片段分组")
        clips, warnings = compile_script(script, config.app.clip_seconds)
        result = Storyboard(title=script["title"], summary=script["summary"], continuity=script["visual_context"],
                            target_duration=script["target_duration"], clips=clips)
        return self.store.save("storyboard", {"result": result.model_dump(), "full_script": script,
            "partition": {"algorithm": "whole-shot-dp-v1", "limit": config.app.clip_seconds, "warnings": warnings},
            "selected_images": request.get("selected_images", {}), "selected_scene_groups": request.get("selected_scene_groups", {}),
            "job_id": job_id}, parent_id=story["id"])

    def edit(self, record_id, result):
        old = self.store.get(record_id)
        if old["kind"] not in ("analysis", "storyboard"):
            raise ValueError("只能编辑分析或分镜结果")
        model = Analysis if old["kind"] == "analysis" else Storyboard
        parsed = model.model_validate(result)
        if old["kind"] == "analysis":
            duration = self.store.get(old["parent_id"], "video")["duration"]
            if abs(parsed.duration - duration) > 0.15:
                raise ValueError("分析时长必须与原视频一致")
        else:
            story = self.store.get(old["parent_id"], "story")
            if any(i >= len(story["result"]["assets"]) for c in parsed.clips for shot in c.shots for i in shot.asset_indices):
                raise ValueError("镜头引用了当前故事以外的资产")
            scene_keys = [key for key in old.get("selected_images", {})
                          if story["result"]["assets"][int(key.partition(":")[0])]["kind"] == "scene"]
            for clip in parsed.clips:
                for shot in clip.shots:
                    self.validate_scene_refs(shot, scene_keys)
            duration = self.store.get(story["parent_id"], "analysis")["result"]["duration"]
            if any(s.source_end > duration + 0.15 for c in parsed.clips for s in c.shots):
                raise ValueError("来源时间超出原视频范围")
        payload = {k: v for k, v in old.items() if k not in ("id", "kind", "parent_id", "created_at")}
        if old["kind"] == "storyboard":
            payload.pop("full_script", None)
            payload.pop("partition", None)
        return self.store.save(old["kind"], {**payload, "result": parsed.model_dump(), "revision_of": old["id"]}, old["parent_id"])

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
        with process_lock(self.store.root / self.LANES["model"]) as acquired:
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
                    response = read_json(path)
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
        if kind not in ("video", "round", "story", "storyboard", "asset", "scene_group"):
            raise ValueError("删除类型无效")
        moved = []
        trash = self.store.root / ".trash" / identifier("delete")
        # No worker lock: inside one write transaction the target is refused while any of its jobs is
        # queued or running, and a queued job deleted here is never started (start_queued_job finds
        # no row). Other lanes' work on unrelated records goes on.
        with self.store.connect() as con:
            con.execute("BEGIN IMMEDIATE")
            records = [json.loads(r[0]) for r in con.execute("SELECT payload FROM records")]
            jobs = [decode_job(r) for r in con.execute("SELECT * FROM jobs")]
            record_ids, job_ids = _deletion_targets(kind, target_id, records, jobs)
            _unlink_asset_selection(con, kind, target_id, record_ids, records, jobs)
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
        templates = self.config.prompts
        prompts = [h3_prompt(clip, templates) for clip in result["clips"]]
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
