"""HTTP endpoints for the video library, analysis rounds, stories and queued jobs."""
import hashlib
from pathlib import Path
from typing import Annotated, Literal
from urllib.parse import unquote

from fastapi import Query, Request
from fastapi.responses import FileResponse, Response
from pydantic import BaseModel, Field

from . import media
from .config import current as current_config
from .schema import h3_prompt
from .storage import identifier, read_json
from .video_generation import fetch_system_stats


class URLInput(BaseModel):
    url: str = Field(min_length=1, max_length=8000)


class AnalysisInput(BaseModel):
    video_id: str


Coordinate = Annotated[float, Field(ge=0, le=1, allow_inf_nan=False)]


class AssetEditInput(BaseModel):
    instruction: str = Field(min_length=1, max_length=4000)
    region: tuple[Coordinate, Coordinate, Coordinate, Coordinate] | None = None
    source_group: str | None = None
    quality: Literal["low", "medium", "high"] | None = None


class RewriteInput(BaseModel):
    analysis_id: str
    instruction: str = Field(default="", max_length=20000)
    target_duration: int | None = Field(default=None, gt=0, strict=True)


def register(app, config, service):
    @app.get("/api/status", tags=["工作空间"])
    def status():
        current = current_config(config.path)
        models = {}
        for role in ("vision", "asr", "rewrite", "image", "video", "gemini"):
            raw = current.models.get(role, {})
            try:
                item = current.model(role)
                models[role] = {
                    "model": item["model"],
                    "configured": True,
                    "has_key": bool(item.get("api_key")),
                }
            except (ValueError, OSError) as exc:
                models[role] = {
                    "model": raw.get("model", ""),
                    "configured": False,
                    "has_key": False,
                    "error": current.redact(str(exc)),
                }
        return {
            "models": models,
            "config_file": str(current.path.name),
            "limits": current.app.model_dump(exclude={"data_dir", "ffmpeg", "ffprobe"}),
        }

    @app.get("/api/status/video-service", tags=["工作空间"], summary="查询视频服务系统与硬件状态")
    def video_service_status():
        current = current_config(config.path)
        return fetch_system_stats(current)

    @app.get("/api/records", tags=["工作空间"])
    def records(kind: str | None = None, parent_id: str | None = None):
        return service.store.list(kind, parent_id)

    @app.get("/api/videos", tags=["视频库"])
    def videos(page: int = Query(1, ge=1), page_size: int = Query(12, ge=1, le=48),
               q: str = "", status: Literal["not_started","queued","running","failed","interrupted","succeeded","cancelled"] | None = None):
        return service.store.video_page(page, page_size, q=q.strip(), status=status)

    @app.get("/api/videos/{video_id}/rounds", tags=["视频分析"])
    def rounds(video_id: str):
        return service.store.rounds(video_id)

    @app.get("/api/rounds/{job_id}", tags=["视频分析"])
    def round_detail(job_id: str):
        return service.round_detail(job_id)

    @app.post("/api/rounds/{job_id}/continue", status_code=202, tags=["视频分析"])
    def continue_round(job_id: str):
        return service.store.resume_round(job_id)

    @app.delete("/api/rounds/{job_id}", tags=["视频分析"])
    def delete_round(job_id: str):
        return service.delete("round", job_id)

    @app.delete("/api/videos/{video_id}", tags=["视频库"])
    def delete_video(video_id: str):
        return service.delete("video", video_id)

    @app.get("/api/calls", tags=["调用记录"])
    def calls(job_id: str | None = None, page: int = Query(1, ge=1), page_size: int = Query(20, ge=1, le=100),
              round_id: str | None = None, mv_record_id: str | None = None, fold_polls: bool = False, q: str = "",
              status: Literal["running", "failed", "succeeded", "interrupted"] | None = None):
        if sum(bool(scope) for scope in (job_id, round_id, mv_record_id)) > 1:
            raise ValueError("一次只能筛选一个任务、轮次或 MV 记录")
        return service.store.calls(job_id, page, page_size, round_id=round_id, mv_record_id=mv_record_id, status=status, fold_polls=fold_polls, q=q)

    @app.get("/api/rounds/{job_id}/calls", tags=["调用记录"])
    def round_calls(job_id: str, page: int = Query(1, ge=1), page_size: int = Query(20, ge=1, le=100)):
        return service.store.calls(page=page, page_size=page_size, round_id=job_id)

    @app.get("/api/jobs/{job_id}/calls/{call_id}", tags=["调用记录"], summary="查看模型调用详情")
    def call_detail(job_id: str, call_id: str):
        folder = service.store.call_folder(job_id)
        if not call_id.startswith("call_") or not call_id[5:].isalnum():
            raise ValueError("调用 ID 无效")
        path = folder / "calls" / (call_id + ".json")
        if not path.is_file():
            raise KeyError("调用记录不存在")
        return service.store.call_state(folder, read_json(path))

    @app.get("/api/videos/{video_id}/cover", tags=["视频库"])
    def cover(video_id: str):
        video = service.store.get(video_id, "video")
        path = service.store.resolve(f"videos/{video_id}/cover.jpg")
        if not path.exists():
            temporary = path.with_name(identifier("cover") + ".jpg")
            try:
                media.frame(service.store.resolve(video["preview"]), temporary, current_config(config.path).app, min(video["duration"] / 2, 1))
                temporary.replace(path)
            finally:
                temporary.unlink(missing_ok=True)
        return FileResponse(path, media_type="image/jpeg")

    @app.get("/api/records/{record_id}", tags=["工作空间"])
    def record(record_id: str):
        result = service.store.get(record_id)
        if result["kind"] == "storyboard":
            templates = config.prompts
            result["h3_prompts"] = [h3_prompt(c, templates) for c in result["result"]["clips"]]
        return result

    @app.post("/api/videos/url", status_code=202, tags=["视频库"])
    def import_url(body: URLInput):
        if not media.is_video_url(body.url):
            raise ValueError("只支持 HTTP(S) 视频直链")
        return service.store.enqueue("import", {"url": body.url})

    @app.post("/api/videos/upload", status_code=202, tags=["视频库"])
    async def upload(request: Request):
        # Raw streamed upload bounds memory/disk before multipart parsing could spool a large file.
        folder = service.store.root / "uploads"
        folder.mkdir(exist_ok=True)
        path = folder / (identifier("upload") + ".bin")
        size = 0
        digest = hashlib.sha256()
        limit = current_config(config.path).app.max_upload_mb * 1024 * 1024
        name = unquote(request.headers.get("x-filename", "video.mp4"))[:255]
        try:
            with path.open("wb") as f:
                async for block in request.stream():
                    size += len(block)
                    if size > limit:
                        raise ValueError("视频超过大小上限")
                    digest.update(block)
                    f.write(block)
            if not size:
                raise ValueError("上传文件为空")
            return service.store.enqueue("import", {"staged": service.store.relative(path), "name": name, "digest": digest.hexdigest()})
        except BaseException:
            path.unlink(missing_ok=True)
            raise

    @app.get("/api/videos/{video_id}/preview", tags=["视频库"])
    def preview(video_id: str):
        video = service.store.get(video_id, "video")
        return FileResponse(service.store.resolve(video["preview"]), media_type="video/mp4")

    @app.get("/api/analyses/{analysis_id}/frames/{index}", tags=["视频分析"])
    def keyframe(analysis_id: str, index: int):
        frames = service.store.get(analysis_id, "analysis").get("keyframes", [])
        if not 0 <= index < len(frames):
            raise KeyError("关键帧不存在")
        return FileResponse(service.store.resolve(frames[index]["path"]), media_type="image/jpeg")

    @app.post("/api/analyses", status_code=202, tags=["视频分析"])
    def analyze(body: AnalysisInput):
        return service.enqueue_analysis(body.video_id)

    @app.post("/api/stories", status_code=202, tags=["故事与资产"])
    def create_story(body: RewriteInput):
        return service.enqueue_story(body.analysis_id, body.instruction, body.target_duration)

    @app.get("/api/analyses/{analysis_id}/stories", tags=["故事与资产"])
    def story_history(analysis_id: str):
        return {"stories": service.store.list("story", analysis_id), "jobs": service.store.child_jobs(analysis_id, "story")}

    @app.delete("/api/stories/{story_id}", tags=["故事与资产"])
    def delete_story(story_id: str):
        return service.delete("story", story_id)

    @app.post("/api/stories/{story_id}/assets/{index}/select/{image_id}", tags=["故事与资产"])
    def select_image(story_id: str, index: int, image_id: str):
        return service.store.select_image(story_id, index, image_id)

    @app.delete("/api/stories/{story_id}/assets/{index}/select/{image_id}", tags=["故事与资产"])
    def deselect_image(story_id: str, index: int, image_id: str):
        return service.store.deselect_image(story_id, index, image_id)

    @app.post("/api/stories/{story_id}/assets/{index}/groups/{group_id}/select", tags=["故事与资产"])
    def select_group(story_id: str, index: int, group_id: str):
        return service.store.select_scene_group(story_id, index, group_id)

    @app.delete("/api/stories/{story_id}/assets/{index}/groups/{group_id}/select", tags=["故事与资产"])
    def deselect_group(story_id: str, index: int, group_id: str):
        return service.store.select_scene_group(story_id, index, group_id, deselect=True)

    @app.delete("/api/scene-groups/{group_id}", tags=["故事与资产"])
    def delete_group(group_id: str):
        return service.delete("scene_group", group_id)

    @app.get("/api/stories/{story_id}/workspace", tags=["故事与资产"])
    def story_workspace(story_id: str):
        story = service.store.get(story_id, "story")
        try:
            current_config(config.path).model("image")
            image_configured = True
        except (OSError, ValueError):
            image_configured = False
        return {"selected_images": story.get("selected_images", {}), "scene_views": story.get("scene_views", {}), "image_configured": image_configured,
                "scene_groups": service.store.list("scene_group", story_id), "selected_scene_groups": story.get("selected_scene_groups", {}),
                "images": service.store.list("asset", story_id), "asset_jobs": service.store.child_jobs(story_id, "asset"),
                "board_jobs": service.store.child_jobs(story_id, "rewrite"),
                "video_jobs": service.store.child_jobs(story_id, "video_generation"),
                "boards": service.store.board_versions(story_id)}

    @app.post("/api/stories/{story_id}/storyboards", status_code=202, tags=["故事与资产"])
    def storyboard_from_story(story_id: str):
        return service.enqueue_from_story(story_id)

    @app.post("/api/stories/{story_id}/assets/{index}", status_code=202, tags=["故事与资产"])
    def asset_from_story(story_id: str, index: int, view: int | None = Query(None, ge=0, le=2),
                         source_group: str | None = None, quality: Literal["low", "medium", "high"] | None = None):
        return service.enqueue_from_story(story_id, index, view, source_group, quality=quality)

    @app.delete("/api/assets/{asset_id}", tags=["故事与资产"])
    def delete_asset(asset_id: str):
        return service.delete("asset", asset_id)

    @app.post("/api/assets/{asset_id}/edits", status_code=202, tags=["故事与资产"])
    def edit_asset(asset_id: str, body: AssetEditInput):
        return service.enqueue_asset_edit(asset_id, **body.model_dump())

    @app.get("/api/assets/{asset_id}/image", tags=["故事与资产"])
    def asset_image(asset_id: str):
        asset = service.store.get(asset_id, "asset")
        return FileResponse(service.store.asset_path(asset), media_type="image/png",headers={"Cache-Control":"no-store"})

    @app.post("/api/records/{record_id}/revisions", status_code=201, tags=["故事与资产"])
    async def edit(record_id: str, request: Request):
        return service.edit(record_id, await request.json())

    @app.get("/api/jobs", tags=["任务"])
    def jobs():
        return service.store.jobs()

    @app.get("/api/jobs/activity", tags=["任务"], summary="进行中与未解决的失败任务")
    def job_activity():
        return service.store.job_activity()

    @app.get("/api/jobs/{job_id}", tags=["任务"])
    def job(job_id: str):
        return service.store.job(job_id)

    @app.post("/api/jobs/{job_id}/retry", status_code=202, tags=["任务"])
    def retry(job_id: str):
        return service.retry(job_id)

    @app.post("/api/jobs/{job_id}/resume-query", status_code=202, tags=["任务"])
    def resume_video_query(job_id: str):
        return service.store.resume_video_query(job_id)

    @app.post("/api/jobs/{job_id}/cancel", status_code=202, tags=["任务"], summary="取消视频生成任务")
    def cancel_video(job_id: str):
        return service.store.request_video_cancel(job_id)

    @app.get("/api/jobs/{job_id}/artifacts", tags=["任务"])
    def artifacts(job_id: str):
        service.store.job(job_id)
        folder = service.store.root / "jobs" / job_id
        return [p.name for p in folder.glob("*.json")]

    @app.get("/api/jobs/{job_id}/artifacts/{filename}", tags=["任务"])
    def artifact(job_id: str, filename: str):
        service.store.job(job_id)
        if Path(filename).name != filename or not filename.endswith(".json"):
            raise ValueError("无效文件名")
        path = service.store.resolve(f"jobs/{job_id}/{filename}")
        if not path.is_file():
            raise KeyError("文件不存在")
        return FileResponse(path, media_type="application/json", filename=filename)

    @app.get("/api/storyboards/{record_id}/export", tags=["故事与资产"])
    def export(record_id: str, format: str = "markdown"):
        text = service.export(record_id, format)
        extension = {"markdown": "md", "json": "json", "txt": "txt"}[format]
        return Response(text, media_type="application/json" if format == "json" else "text/plain",
                        headers={"Content-Disposition": f'attachment; filename="{record_id}.{extension}"'})

    @app.post("/api/storyboards/{board_id}/clips/{clip_index}/videos", status_code=202, tags=["故事与资产"])
    def generate_clip_video(board_id: str, clip_index: int):
        return service.enqueue_video(board_id, clip_index)
