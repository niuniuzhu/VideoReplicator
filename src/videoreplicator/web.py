from contextlib import asynccontextmanager
import json
import shutil
from pathlib import Path
from typing import Annotated, Literal
from urllib.parse import unquote, urlsplit

from fastapi import Depends, FastAPI, Header, Query, Request
from fastapi.openapi.docs import get_redoc_html, get_swagger_ui_html, get_swagger_ui_oauth2_redirect_html
from fastapi.responses import FileResponse, HTMLResponse, JSONResponse, Response
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field, ValidationError
from starlette.middleware.trustedhost import TrustedHostMiddleware

from .config import Config
from .mv import MVInput, generate_mv_prompt, save_version
from .schema import h3_prompt
from .service import Service
from .storage import decode_job, identifier, read_json
from . import media


class URLInput(BaseModel):
    url: str = Field(min_length=1, max_length=8000)


class AnalysisInput(BaseModel):
    video_id: str


class MVVideoOptions(BaseModel):
    resolution: Literal["480p", "720p", "1080p"] = "720p"
    ratio: Literal["adaptive", "16:9", "4:3", "1:1", "3:4", "9:16", "21:9"] = "adaptive"


class MVName(BaseModel):
    name: str = Field(min_length=1, max_length=255)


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


def create_app(config_path="config.toml", start_worker=True):
    config = Config(config_path)
    service = Service(config)

    @asynccontextmanager
    async def lifespan(app):
        if start_worker:
            service.start()
        yield
        service.stop()

    def documented_header(x_videoreplicator: str = Header(default="1")):
        """Expose the local write-request header in the generated API documentation."""

    app = FastAPI(title="VideoReplicator", lifespan=lifespan, dependencies=[Depends(documented_header)],
                  docs_url=None, redoc_url=None)
    app.state.service = service
    app.add_middleware(TrustedHostMiddleware, allowed_hosts=["localhost", "127.0.0.1", "[::1]", "testserver"])

    @app.api_route("/docs", methods=["GET", "HEAD"], name="swagger_ui_html", include_in_schema=False)
    @app.api_route("/redoc", methods=["GET", "HEAD"], name="redoc_html", include_in_schema=False)
    def api_documentation(request: Request):
        root = request.scope.get("root_path", "").rstrip("/")
        schema_url = root + app.openapi_url
        if request.url.path.endswith("/redoc"):
            page = get_redoc_html(openapi_url=schema_url, title=f"{app.title} - ReDoc")
        else:
            page = get_swagger_ui_html(openapi_url=schema_url, title=f"{app.title} - Swagger UI",
                                       oauth2_redirect_url=root + app.swagger_ui_oauth2_redirect_url)
        stylesheet = b'<link rel="stylesheet" href="static/docs.css">'
        return HTMLResponse(page.body.replace(b"</head>", stylesheet + b"</head>", 1))

    @app.api_route(app.swagger_ui_oauth2_redirect_url, methods=["GET", "HEAD"], include_in_schema=False)
    def swagger_ui_redirect():
        return get_swagger_ui_oauth2_redirect_html()

    @app.middleware("http")
    async def local_only(request, call_next):
        origin = request.headers.get("origin")
        if origin and urlsplit(origin).netloc != request.headers.get("host"):
            return JSONResponse({"detail": "只允许本地同源请求"}, status_code=403)
        if request.method not in ("GET", "HEAD", "OPTIONS") and request.headers.get("x-videoreplicator") != "1":
            return JSONResponse({"detail": "缺少 X-VideoReplicator 请求头"}, status_code=403)
        response = await call_next(request)
        if request.url.path == "/" or request.url.path.startswith("/static/"):
            response.headers["Cache-Control"] = "no-cache"
        response.headers["X-Content-Type-Options"] = "nosniff"
        response.headers["Referrer-Policy"] = "no-referrer"
        if request.url.path in ("/docs", "/redoc"):
            response.headers["Content-Security-Policy"] = "default-src 'self'; script-src 'self' 'unsafe-inline' https://cdn.jsdelivr.net; style-src 'self' 'unsafe-inline' https://cdn.jsdelivr.net; img-src 'self' data: https://fastapi.tiangolo.com; font-src 'self' https://fonts.gstatic.com; frame-ancestors 'none'"
        else:
            response.headers["Content-Security-Policy"] = "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; media-src 'self' blob:; frame-ancestors 'none'"
        return response

    @app.exception_handler(KeyError)
    async def missing(request, exc):
        return JSONResponse({"detail": str(exc)}, status_code=404)

    @app.exception_handler(ValueError)
    async def invalid(request, exc):
        return JSONResponse({"detail": config.redact(str(exc))}, status_code=400)

    @app.exception_handler(ValidationError)
    async def validation(request, exc):
        return JSONResponse({"detail": str(exc)}, status_code=422)

    @app.post("/api/mv/storyboard")
    def mv_storyboard(body: MVInput):
        return generate_version(None, body)

    def generate_version(record_id, body):
        current = Config(config.path)
        clips = generate_mv_prompt(current, body)
        return save_version(service.store, record_id, body, clips, current.app.max_upload_mb)

    @app.get("/api/mv/records")
    def mv_records():
        with service.store.connect() as con:
            return [dict(row) for row in con.execute("""
                SELECT r.*, COUNT(v.number) AS versions, MAX(v.created_at) AS updated_at
                FROM mv_records r JOIN mv_versions v ON v.record_id=r.id
                GROUP BY r.id ORDER BY updated_at DESC, r.id DESC""")]

    @app.get("/api/mv/records/{record_id}")
    def mv_record(record_id: str, version: int | None = Query(default=None, ge=1)):
        with service.store.connect() as con:
            con.execute("BEGIN")
            record = con.execute("SELECT * FROM mv_records WHERE id=?", (record_id,)).fetchone()
            if not record:
                raise KeyError("找不到 MV 制作记录")
            versions = [dict(row) for row in con.execute(
                "SELECT number, created_at FROM mv_versions WHERE record_id=? ORDER BY number DESC", (record_id,))]
            number = version or versions[0]["number"]
            selected = con.execute("SELECT snapshot FROM mv_versions WHERE record_id=? AND number=?",
                                   (record_id, number)).fetchone()
            if not selected:
                raise KeyError("找不到该分镜版本")
            return {**dict(record), "versions": versions, "number": number, "snapshot": json.loads(selected[0])}

    @app.post("/api/mv/records/{record_id}/versions")
    def new_mv_version(record_id: str, body: MVInput):
        with service.store.connect() as con:
            if not con.execute("SELECT 1 FROM mv_records WHERE id=?", (record_id,)).fetchone():
                raise KeyError("找不到 MV 制作记录")
        return generate_version(record_id, body)

    @app.post("/api/mv/records/{record_id}/versions/{version}/clips/{clip_index}/videos", status_code=202)
    def generate_mv_video(record_id: str, version: int, clip_index: int, body: MVVideoOptions):
        settings = Config(config.path).model("video")
        return service.store.enqueue("video_generation", {"mv_record_id": record_id, "version": version,
            "clip_index": clip_index, "base_url": settings["base_url"].rstrip("/"), **body.model_dump()})

    @app.get("/api/mv/records/{record_id}/versions/{version}/videos")
    def mv_videos(record_id: str, version: int):
        with service.store.connect() as con:
            rows = con.execute("""SELECT * FROM jobs WHERE kind='video_generation'
                AND json_extract(request,'$.mv_record_id')=? AND json_extract(request,'$.version')=?
                ORDER BY created_at DESC, rowid DESC""", (record_id, version))
            return [decode_job(row) for row in rows]

    @app.patch("/api/mv/records/{record_id}")
    def rename_mv_record(record_id: str, body: MVName):
        name = body.name.strip()
        if not name:
            raise ValueError("请填写记录名称")
        with service.store.connect() as con:
            if not con.execute("UPDATE mv_records SET name=? WHERE id=?", (name, record_id)).rowcount:
                raise KeyError("找不到 MV 制作记录")
        return {"name": name}

    @app.delete("/api/mv/records/{record_id}")
    def delete_mv_record(record_id: str):
        with service.store.connect() as con:
            con.execute("BEGIN IMMEDIATE")
            jobs = con.execute("SELECT id,status FROM jobs WHERE json_extract(request,'$.mv_record_id')=?",
                               (record_id,)).fetchall()
            if any(job["status"] in ("queued", "running") for job in jobs):
                raise ValueError("请等待该记录的视频任务完成后再删除")
            con.executemany("DELETE FROM jobs WHERE id=?", [(job["id"],) for job in jobs])
            if not con.execute("DELETE FROM mv_records WHERE id=?", (record_id,)).rowcount:
                raise KeyError("找不到 MV 制作记录")
        for job in jobs:
            folder = service.store.resolve("jobs/" + job["id"])
            if folder.is_dir():
                shutil.rmtree(folder)
        return {"deleted": True}

    @app.get("/api/mv/records/{record_id}/media/{digest}")
    def mv_media(record_id: str, digest: str):
        with service.store.connect() as con:
            row = con.execute("SELECT mime, content FROM mv_media WHERE record_id=? AND digest=?",
                              (record_id, digest)).fetchone()
            if not row:
                raise KeyError("找不到此版本的素材")
            return Response(row["content"], media_type=row["mime"])

    @app.get("/api/status")
    def status():
        current = Config(config.path)
        models = {}
        for role in ("vision", "asr", "rewrite"):
            try:
                item = current.model(role)
                models[role] = {"model": item["model"], "configured": True}
            except (ValueError, OSError) as exc:
                models[role] = {"model": current.models.get(role, {}).get("model", ""), "configured": False,
                                "error": current.redact(str(exc))}
        return {"models": models, "limits": current.app.model_dump(exclude={"data_dir", "ffmpeg", "ffprobe"})}

    @app.get("/api/records")
    def records(kind: str | None = None, parent_id: str | None = None):
        return service.store.list(kind, parent_id)

    @app.get("/api/videos")
    def videos(page: int = Query(1, ge=1), page_size: int = Query(12, ge=1, le=48)):
        return service.store.video_page(page, page_size)

    @app.get("/api/videos/{video_id}/rounds")
    def rounds(video_id: str):
        return service.store.rounds(video_id)

    @app.get("/api/rounds/{job_id}")
    def round_detail(job_id: str):
        return service.round_detail(job_id)

    @app.post("/api/rounds/{job_id}/continue", status_code=202)
    def continue_round(job_id: str):
        return service.store.resume_round(job_id)

    @app.delete("/api/rounds/{job_id}")
    def delete_round(job_id: str):
        return service.delete("round", job_id)

    @app.delete("/api/videos/{video_id}")
    def delete_video(video_id: str):
        return service.delete("video", video_id)

    @app.get("/api/calls")
    def calls(job_id: str | None = None, page: int = Query(1, ge=1), page_size: int = Query(20, ge=1, le=100)):
        return service.store.calls(job_id, page, page_size)

    @app.get("/api/rounds/{job_id}/calls")
    def round_calls(job_id: str, page: int = Query(1, ge=1), page_size: int = Query(20, ge=1, le=100)):
        return service.store.calls(page=page, page_size=page_size, round_id=job_id)

    @app.get("/api/jobs/{job_id}/calls/{call_id}")
    def call_detail(job_id: str, call_id: str):
        service.store.job(job_id)
        if not call_id.startswith("call_") or not call_id[5:].isalnum():
            raise ValueError("调用 ID 无效")
        path = service.store.resolve(f"jobs/{job_id}/calls/{call_id}.json")
        if not path.is_file():
            raise KeyError("调用记录不存在")
        return read_json(path)

    @app.get("/api/videos/{video_id}/cover")
    def cover(video_id: str):
        video = service.store.get(video_id, "video")
        path = service.store.resolve(f"videos/{video_id}/cover.jpg")
        if not path.exists():
            temporary = path.with_name(identifier("cover") + ".jpg")
            media.frame(service.store.resolve(video["preview"]), temporary, config.app, min(video["duration"] / 2, 1))
            temporary.replace(path)
        return FileResponse(path, media_type="image/jpeg")

    @app.get("/api/records/{record_id}")
    def record(record_id: str):
        result = service.store.get(record_id)
        if result["kind"] == "storyboard":
            templates = config.prompts
            result["h3_prompts"] = [h3_prompt(c, templates) for c in result["result"]["clips"]]
        return result

    @app.post("/api/videos/url", status_code=202)
    def import_url(body: URLInput):
        parsed = urlsplit(body.url)
        if parsed.scheme not in ("http", "https") or not parsed.netloc or parsed.username:
            raise ValueError("只支持 HTTP(S) 视频直链")
        return service.store.enqueue("import", {"url": body.url})

    @app.post("/api/videos/upload", status_code=202)
    async def upload(request: Request):
        # Raw streamed upload bounds memory/disk before multipart parsing could spool a large file.
        folder = service.store.root / "uploads"
        folder.mkdir(exist_ok=True)
        path = folder / (identifier("upload") + ".bin")
        size = 0
        limit = Config(config.path).app.max_upload_mb * 1024 * 1024
        name = unquote(request.headers.get("x-filename", "video.mp4"))[:255]
        try:
            with path.open("wb") as f:
                async for block in request.stream():
                    size += len(block)
                    if size > limit:
                        raise ValueError("视频超过大小上限")
                    f.write(block)
            if not size:
                raise ValueError("上传文件为空")
            return service.store.enqueue("import", {"staged": service.store.relative(path), "name": name})
        except BaseException:
            path.unlink(missing_ok=True)
            raise

    @app.get("/api/videos/{video_id}/preview")
    def preview(video_id: str):
        video = service.store.get(video_id, "video")
        return FileResponse(service.store.resolve(video["preview"]), media_type="video/mp4")

    @app.get("/api/analyses/{analysis_id}/frames/{index}")
    def keyframe(analysis_id: str, index: int):
        frames = service.store.get(analysis_id, "analysis").get("keyframes", [])
        if not 0 <= index < len(frames):
            raise KeyError("关键帧不存在")
        return FileResponse(service.store.resolve(frames[index]["path"]), media_type="image/jpeg")

    @app.post("/api/analyses", status_code=202)
    def analyze(body: AnalysisInput):
        return service.enqueue_analysis(body.video_id)

    @app.post("/api/stories", status_code=202)
    def create_story(body: RewriteInput):
        return service.enqueue_story(body.analysis_id, body.instruction, body.target_duration)

    @app.get("/api/analyses/{analysis_id}/stories")
    def story_history(analysis_id: str):
        return {"stories": service.store.list("story", analysis_id), "jobs": service.store.child_jobs(analysis_id, "story")}

    @app.delete("/api/stories/{story_id}")
    def delete_story(story_id: str):
        return service.delete("story", story_id)

    @app.post("/api/stories/{story_id}/assets/{index}/select/{image_id}")
    def select_image(story_id: str, index: int, image_id: str):
        return service.store.select_image(story_id, index, image_id)

    @app.delete("/api/stories/{story_id}/assets/{index}/select/{image_id}")
    def deselect_image(story_id: str, index: int, image_id: str):
        return service.store.deselect_image(story_id, index, image_id)

    @app.post("/api/stories/{story_id}/assets/{index}/groups/{group_id}/select")
    def select_group(story_id: str, index: int, group_id: str):
        return service.store.select_scene_group(story_id, index, group_id)

    @app.delete("/api/stories/{story_id}/assets/{index}/groups/{group_id}/select")
    def deselect_group(story_id: str, index: int, group_id: str):
        return service.store.select_scene_group(story_id, index, group_id, deselect=True)

    @app.delete("/api/scene-groups/{group_id}")
    def delete_group(group_id: str):
        return service.delete("scene_group", group_id)

    @app.get("/api/stories/{story_id}/workspace")
    def story_workspace(story_id: str):
        story = service.store.get(story_id, "story")
        try:
            Config(config.path).model("image")
            image_configured = True
        except (OSError, ValueError):
            image_configured = False
        return {"selected_images": story.get("selected_images", {}), "scene_views": story.get("scene_views", {}), "image_configured": image_configured,
                "scene_groups": service.store.list("scene_group", story_id), "selected_scene_groups": story.get("selected_scene_groups", {}),
                "images": service.store.list("asset", story_id), "asset_jobs": service.store.child_jobs(story_id, "asset"),
                "board_jobs": service.store.child_jobs(story_id, "rewrite"),
                "video_jobs": service.store.child_jobs(story_id, "video_generation"),
                "boards": service.store.board_versions(story_id)}

    @app.post("/api/stories/{story_id}/storyboards", status_code=202)
    def storyboard_from_story(story_id: str):
        return service.enqueue_from_story(story_id)

    @app.post("/api/stories/{story_id}/assets/{index}", status_code=202)
    def asset_from_story(story_id: str, index: int, view: int | None = Query(None, ge=0, le=2),
                         source_group: str | None = None, quality: Literal["low", "medium", "high"] | None = None):
        return service.enqueue_from_story(story_id, index, view, source_group, quality=quality)

    @app.delete("/api/assets/{asset_id}")
    def delete_asset(asset_id: str):
        return service.delete("asset", asset_id)

    @app.post("/api/assets/{asset_id}/edits", status_code=202)
    def edit_asset(asset_id: str, body: AssetEditInput):
        return service.enqueue_asset_edit(asset_id, **body.model_dump())

    @app.get("/api/assets/{asset_id}/image")
    def asset_image(asset_id: str):
        asset = service.store.get(asset_id, "asset")
        return FileResponse(service.store.resolve(asset["path"]), media_type="image/png")

    @app.post("/api/records/{record_id}/revisions", status_code=201)
    async def edit(record_id: str, request: Request):
        return service.edit(record_id, await request.json())

    @app.get("/api/jobs")
    def jobs():
        return service.store.jobs()

    @app.get("/api/jobs/{job_id}")
    def job(job_id: str):
        return service.store.job(job_id)

    @app.post("/api/jobs/{job_id}/retry", status_code=202)
    def retry(job_id: str):
        return service.retry(job_id)

    @app.get("/api/jobs/{job_id}/artifacts")
    def artifacts(job_id: str):
        service.store.job(job_id)
        folder = service.store.root / "jobs" / job_id
        return [p.name for p in folder.glob("*.json")]

    @app.get("/api/jobs/{job_id}/artifacts/{filename}")
    def artifact(job_id: str, filename: str):
        service.store.job(job_id)
        if Path(filename).name != filename or not filename.endswith(".json"):
            raise ValueError("无效文件名")
        path = service.store.resolve(f"jobs/{job_id}/{filename}")
        if not path.is_file():
            raise KeyError("文件不存在")
        return FileResponse(path, media_type="application/json", filename=filename)

    @app.get("/api/storyboards/{record_id}/export")
    def export(record_id: str, format: str = "markdown"):
        text = service.export(record_id, format)
        extension = {"markdown": "md", "json": "json", "txt": "txt"}[format]
        return Response(text, media_type="application/json" if format == "json" else "text/plain",
                        headers={"Content-Disposition": f'attachment; filename="{record_id}.{extension}"'})

    @app.post("/api/storyboards/{board_id}/clips/{clip_index}/videos", status_code=202)
    def generate_clip_video(board_id: str, clip_index: int):
        return service.enqueue_video(board_id, clip_index)

    @app.get("/api/jobs/{job_id}/video")
    def download_generated_video(job_id: str, preview: bool = False):
        job = service.store.job(job_id)
        path = service.store.resolve(f"jobs/{job_id}/result.mp4")
        if job["kind"] != "video_generation" or job["status"] != "succeeded" or not path.is_file():
            raise KeyError("此任务尚无可下载的视频")
        clip = job["request"]["clip_index"] + 1
        return FileResponse(path, media_type="video/mp4", filename=f"clip-{clip}-{job_id}.mp4",
                            content_disposition_type="inline" if preview else "attachment")

    static = Path(__file__).parent / "static"
    app.mount("/static", StaticFiles(directory=static), name="static")

    @app.get("/", include_in_schema=False)
    def index():
        return FileResponse(static / "index.html")

    return app
