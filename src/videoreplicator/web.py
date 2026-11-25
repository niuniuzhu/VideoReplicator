from contextlib import asynccontextmanager
import hashlib
import json
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import Lock
from typing import Annotated, Literal
from urllib.parse import unquote, urlsplit

from fastapi import Depends, FastAPI, Header, Query, Request
from fastapi.openapi.docs import get_redoc_html, get_swagger_ui_html, get_swagger_ui_oauth2_redirect_html
from fastapi.responses import FileResponse, HTMLResponse, JSONResponse, Response
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field, ValidationError
from starlette.middleware.trustedhost import TrustedHostMiddleware
from starlette.background import BackgroundTask

from .config import Config
from . import mv_records as mv_records_store
from . import mv_batch
from .mv import MVDirection, MVDirectionInput, MVInput, generate_mv_direction, generate_mv_prompt, rewrite_one_clip
from .mv_clip import MVOutputOptions
from .music_listening import analyze_song
from .schema import h3_prompt
from .service import Service
from .storage import identifier, process_lock, read_json
from . import media


class URLInput(BaseModel):
    url: str = Field(min_length=1, max_length=8000)


class AnalysisInput(BaseModel):
    video_id: str


class UploadedFrame(BaseModel):
    name: str = Field(max_length=255)
    data: str = Field(max_length=32 * 1024**2)


class ClipFrame(BaseModel):
    job_id: str
    edge: Literal["first_frame", "last_frame"]


class SavedFrame(BaseModel):
    media_digest: str = Field(pattern=r"^[0-9a-f]{64}$")


class BoardImageReplacement(UploadedFrame):
    expected_url: str = Field(min_length=1, max_length=512)


class MVVideoOptions(MVOutputOptions):
    excluded_images: list[int] | None = Field(default=None, max_length=9)
    ending_seconds: float | None = Field(default=None, ge=0, le=30, allow_inf_nan=False)
    source_job_id: str | None = None
    use_current_clip_inputs: bool = False
    prompt: str | None = Field(default=None, min_length=1, max_length=20000)
    images: dict[int, UploadedFrame] = Field(default_factory=dict, max_length=9)
    random_seed: bool = False
    edit_number: int | None = Field(default=None, ge=0)
    continue_motion: bool = False
    seed: str | None = Field(default=None, pattern=r"^\d{1,20}$")
    first_frame: ClipFrame | UploadedFrame | None = None
    last_frame: ClipFrame | UploadedFrame | None = None


class ClipInputs(BaseModel, extra="forbid"):
    excluded_images: list[int] | None = Field(default=None, max_length=9)
    prompt: str | None = Field(default=None, max_length=20000)
    expected: int = Field(ge=0)
    images: dict[int, UploadedFrame | None] = Field(default_factory=dict, max_length=9)
    image_count: int | None = Field(default=None, ge=1, le=9)


class ClipRewrite(ClipInputs):
    ending_seconds: float = Field(default=0, ge=0, le=30, allow_inf_nan=False)
    requirements: str = Field(default="", max_length=4000)
    first_frame: UploadedFrame | ClipFrame | SavedFrame | None = None
    last_frame: UploadedFrame | ClipFrame | SavedFrame | None = None


class ClipEdit(ClipInputs):
    prompt: str = Field(min_length=1, max_length=20000)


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
        if trace := getattr(request.state, "call_trace", None):
            response.headers["X-Call-Trace"] = trace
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

    def submission_lock(kind, content):
        directory = service.store.root / "submission-locks"
        directory.mkdir(exist_ok=True)
        return process_lock(directory / (kind + "-" + hashlib.sha256(content).hexdigest() + ".lock"))

    @app.post("/api/mv/storyboard", tags=["MV 制作"])
    def mv_storyboard(body: MVInput, request: Request):
        with submission_lock("mv", body.model_dump_json().encode()) as acquired:
            if not acquired:
                raise ValueError("相同素材和设置的 MV 分镜正在生成")
            return generate_version(None, body, request)

    @app.post("/api/mv/direction", tags=["MV 制作"])
    def mv_direction(body: MVDirectionInput, request: Request) -> MVDirection:
        current = Config(config.path)
        owner = body.record_id or identifier("mv")
        music = {}
        if body.record_id:
            board = mv_records_store.get_record(service.store, owner, body.version)["snapshot"]
            if body.listening_version is not None:
                report = None
                if body.listening_version:
                    digest = board["song"]["url"].split("/")[-1]
                    report = mv_records_store.saved_analysis(service.store.root, digest, body.listening_version)
                music = {"duration_seconds": board["duration"],
                         "music_listening": (report or {}).get("text", "")[:12000],
                         "lyrics": "\n".join(row["text"] for row in (board.get("lyric_ranges") or []))[:6000]}
        with submission_lock("mv-direction", body.model_dump_json().encode()) as acquired:
            if not acquired:
                raise ValueError("相同素材的提示词正在生成，请稍候。")
            return run_operation(owner, None, request,
                                 lambda folder: generate_mv_direction(current, body, music, call_folder=folder))

    def generate_version(record_id, body, request):
        current = Config(config.path)
        owner = record_id or identifier("mv")
        def generate(folder):
            clips = generate_mv_prompt(current, body, call_folder=folder)
            return mv_records_store.save_version(service.store, owner, body, clips, current.app.max_upload_mb,
                                                 create=record_id is None, trace=folder.name if record_id else None)
        return run_operation(owner, "version" if record_id else None, request, generate)

    def run_operation(owner, scope, request, execute):
        store = service.store
        trace = request.state.call_trace = identifier("mvtrace")
        folder = store.root / "mv-calls" / owner / trace
        folder.mkdir(parents=True)
        with process_lock(folder / "active.lock") as acquired:
            if not acquired:
                raise ValueError("无法锁定本次 MV 调用记录")
            if scope is None:
                return execute(folder)
            conflict = mv_records_store.claim_operation(store, owner, scope, trace, request.headers.get("X-MV-Previous"))
            if conflict is not None:
                request.state.call_trace = conflict
                return JSONResponse({"detail": "已有同类任务，请查看最新任务状态。",
                                     "task_id": conflict}, status_code=409)
            try:
                result = execute(folder)
                if scope == "version":
                    return result  # save_version commits the status alongside the new version.
                summary = {"prompt": result["prompt"]} if scope.startswith("rewrite/") else {"version": result["version"]}
                mv_records_store.finish_operation(store, trace, summary)
                return result
            except Exception as exc:
                mv_records_store.fail_operation(store, trace, config.redact(str(exc))[:1000])
                raise

    @app.get("/api/mv/records/{record_id}/operations", tags=["MV 制作"])
    def mv_operations(record_id: str):
        return mv_records_store.operations(service.store, record_id)

    @app.get("/api/mv/records", tags=["MV 制作"])
    def mv_records():
        return mv_records_store.list_records(service.store)

    @app.get("/api/mv/records/{record_id}", tags=["MV 制作"])
    def mv_record(record_id: str, version: int | None = Query(default=None, ge=1)):
        return {**mv_records_store.get_record(service.store, record_id, version),
                "operations": mv_records_store.operations(service.store, record_id)}

    @app.post("/api/mv/records/{record_id}/versions", tags=["MV 制作"])
    def new_mv_version(record_id: str, body: MVInput, request: Request):
        mv_records_store.require_record(service.store, record_id)
        return generate_version(record_id, body, request)

    @app.delete("/api/mv/records/{record_id}/versions/{version}", tags=["MV 制作"])
    def delete_mv_version(record_id: str, version: int, delete_if_last: bool = False):
        return mv_records_store.delete_record(service.store, record_id, version=version, delete_if_last=delete_if_last)

    @app.post("/api/mv/records/{record_id}/versions/{version}/clips/{clip_index}/videos", status_code=202, tags=["MV 制作"])
    def generate_mv_video(record_id: str, version: int, clip_index: int, body: MVVideoOptions):
        current = Config(config.path)
        settings = current.model("video")
        request = {"mv_record_id": record_id, "version": version, "clip_index": clip_index,
                   "base_url": settings["base_url"].rstrip("/"), "resolution": body.resolution,
                   "model": body.model, "ratio": body.ratio, "deflicker": body.deflicker}
        if body.source_job_id:
            source = service.store.job(body.source_job_id)
            previous = source["request"]
            if (source["kind"] != "video_generation" or source["status"] != "succeeded" or previous.get("upscale_of")
                    or any(previous.get(k) != request[k] for k in ("mv_record_id", "version", "clip_index"))):
                raise ValueError("参数来源与当前分镜不匹配")
            if previous.get("clip_inputs") and not body.use_current_clip_inputs:
                request["clip_inputs"] = previous["clip_inputs"]
            request["source_job_id"] = body.source_job_id
            if previous.get("ending_seconds"):
                request["ending_seconds"] = previous["ending_seconds"]
        if body.ending_seconds is not None:
            request["ending_seconds"] = body.ending_seconds
        if body.excluded_images is not None:
            request["excluded_images"] = body.excluded_images
        if body.prompt is not None:
            request["prompt_override"] = body.prompt
        if body.random_seed:
            request["seed"] = None
        if body.edit_number is not None:
            request["edit_number"] = body.edit_number
        images = []
        for slot, image in sorted(body.images.items()):
            mime, data = mv_records_store.uploaded_frame(image.data)
            images.append((slot, image.name, mime, data, {}))
        if body.seed is not None:
            if int(body.seed) >= 2**64:
                raise ValueError("种子超过无符号 64 位整数范围")
            request["seed"] = body.seed
        if body.continue_motion and not (isinstance(body.first_frame, ClipFrame) and body.first_frame.edge == "last_frame"):
            raise ValueError("延续运镜需要使用来源成片的尾帧作为首帧")
        for role in ("first_frame", "last_frame"):
            frame = getattr(body, role)
            saved = previous.get(role) if body.source_job_id else None
            if isinstance(frame, ClipFrame) and saved and all(saved.get(k) == v for k, v in frame.model_dump().items()) and (
                    role != "first_frame" or not body.continue_motion or previous.get("video_url")):
                request[role] = saved
                if role == "first_frame" and body.continue_motion:
                    request["video_url"] = previous["video_url"]
                continue
            if isinstance(frame, ClipFrame):
                job, data = mv_records_store.extract_frame(service.store, current.app, record_id, frame.job_id, frame.edge)
                edge = "首帧" if frame.edge == "first_frame" else "尾帧"
                name = f"V{job['request']['version']} · 分镜 {job['request']['clip_index'] + 1} · {edge}"
                images.append((role, name, "image/png", data, frame.model_dump()))
                if role == "first_frame" and body.continue_motion:
                    path = service.store.resolve(f"jobs/{job['id']}/result.mp4")
                    motion = media.motion_tail(path, current.app)
                    images.append(("video_url", name + " · 运镜参考", "video/mp4", motion, {"job_id":job["id"]}))
            elif frame:
                mime, data = mv_records_store.uploaded_frame(frame.data)
                images.append((role, frame.name, mime, data, {}))
        return service.store.enqueue("video_generation", request, frame_images=images)

    clip_path = "/api/mv/records/{record_id}/versions/{version}/clips/{clip_index}"
    take_path = clip_path + "/videos/{job_id}"
    batch_path = "/api/mv/records/{record_id}/versions/{version}/batch"

    @app.get(batch_path, tags=["MV 制作"])
    def get_batch(record_id: str, version: int):
        return mv_batch.view(service.store, record_id, version)

    @app.post(batch_path, tags=["MV 制作"])
    def start_batch(record_id: str, version: int, body: mv_batch.BatchPlan):
        mv_batch.start(service.store, record_id, version, body)
        return mv_batch.view(service.store, record_id, version)

    @app.post(batch_path + "/{run_id}/resume", tags=["MV 制作"])
    def resume_batch(record_id: str, version: int, run_id: str):
        mv_batch.resume(service.store, record_id, version, run_id)
        return mv_batch.view(service.store, record_id, version)

    @app.put("/api/mv/records/{record_id}/versions/{version}/images/{slot}", tags=["MV 制作"])
    def replace_mv_board_image(record_id: str, version: int, slot: int, body: BoardImageReplacement):
        return mv_records_store.replace_board_image(service.store, record_id, version, slot, body,
                                                    Config(config.path).app.max_model_file_mb)

    @app.get(take_path + "/upscale", tags=["MV 制作"])
    def preview_mv_upscale(record_id: str, version: int, clip_index: int, job_id: str,
                           scale: float | None = Query(default=None, ge=0.5, le=8)):
        return mv_records_store.upscale_spec(service.store, config.app, record_id, version, clip_index, job_id, scale)

    @app.post(take_path + "/upscale", status_code=202, tags=["MV 制作"])
    def upscale_mv_take(record_id: str, version: int, clip_index: int, job_id: str,
                        scale: float | None = Query(default=None, ge=0.5, le=8)):
        current = Config(config.path)
        spec = mv_records_store.upscale_spec(service.store, current.app, record_id, version, clip_index, job_id, scale)
        return service.store.enqueue("video_generation", {"mv_record_id": record_id, "version": version,
            "clip_index": clip_index, "upscale_of": job_id, "base_url": current.model("video")["base_url"].rstrip("/"), **spec})

    @app.put(take_path + "/sequence-quality/{video_id}", tags=["MV 制作"])
    def set_mv_sequence_quality(record_id: str, version: int, clip_index: int, job_id: str, video_id: str):
        return mv_records_store.set_sequence_video(service.store, record_id, version, clip_index, job_id, video_id)

    @app.put(clip_path, tags=["MV 制作"])
    def edit_mv_clip(record_id: str, version: int, clip_index: int, body: ClipEdit):
        return mv_records_store.edit_clip(service.store, record_id, version, clip_index, body,
                                          Config(config.path).app.max_model_file_mb)

    @app.post(clip_path + "/adopt/{job_id}", tags=["MV 制作"])
    def adopt_mv_video(record_id: str, version: int, clip_index: int, job_id: str, request: Request):
        return mv_records_store.adopt_video(service.store, record_id, version, clip_index, job_id,
                                            expected=request.headers.get("X-Previous-Video"))

    @app.delete(clip_path + "/adopt/{job_id}", tags=["MV 制作"])
    def clear_mv_video_selection(record_id: str, version: int, clip_index: int, job_id: str):
        return mv_records_store.adopt_video(service.store, record_id, version, clip_index, job_id, clear=True)

    @app.post(clip_path + "/rewrite", tags=["MV 制作"])
    def rewrite_mv_clip(record_id: str, version: int, clip_index: int, body: ClipRewrite, request: Request):
        board = mv_records_store.get_record(service.store, record_id, version)["snapshot"]
        def rewrite(folder):
            prompt = rewrite_one_clip(Config(config.path), service.store, record_id, board, clip_index,
                                      body, folder)
            return {"prompt": prompt}
        return run_operation(record_id, f"rewrite/{version}/{clip_index}", request, rewrite)

    @app.post("/api/mv/records/{record_id}/versions/{version}/listening", tags=["MV 制作"])
    def regenerate_listening(record_id: str, version: int, request: Request):
        board = mv_records_store.get_record(service.store, record_id, version)["snapshot"]
        digest = board["song"]["url"].split("/")[-1]
        _, audio = mv_records_store.get_media(service.store, record_id, digest)
        def analyze(folder):
            report = analyze_song(Config(config.path), audio, board["duration"], folder, regenerate=True)
            if not report:
                raise ValueError("请先配置听感分析模型 Gemini")
            return report
        return run_operation(record_id, f"listening/{version}", request, analyze)

    @app.get("/api/mv/records/{record_id}/versions/{version}/listening/{number}", tags=["MV 制作"])
    def view_listening(record_id: str, version: int, number: int):
        board = mv_records_store.get_record(service.store, record_id, version)["snapshot"]
        if number not in board["listening_versions"]:
            raise KeyError("听感版本不存在")
        return mv_records_store.saved_analysis(service.store.root, board["song"]["url"].split("/")[-1], number)

    @app.get("/api/mv/records/{record_id}/frame-sources", tags=["MV 制作"])
    def frame_sources(record_id: str):
        return mv_records_store.frame_sources(service.store, record_id)

    @app.get("/api/mv/records/{record_id}/frame-sources/{job_id}/{edge}", tags=["MV 制作"])
    def preview_frame(record_id: str, job_id: str, edge: Literal["first_frame", "last_frame"], thumbnail: bool = False):
        _, data = mv_records_store.extract_frame(service.store, config.app, record_id, job_id, edge, thumbnail=thumbnail)
        if thumbnail:
            return Response(data, media_type="image/jpeg", headers={"Cache-Control": "private, max-age=86400"})
        return Response(data, media_type="image/png", headers={"Cache-Control": "no-store"})

    @app.get("/api/mv/records/{record_id}/versions/{version}/videos", tags=["MV 制作"])
    def mv_videos(record_id: str, version: int):
        return mv_records_store.video_jobs(service.store, record_id, version)

    @app.delete("/api/mv/records/{record_id}/versions/{version}/clips/{clip_index}/videos/{job_id}", tags=["MV 制作"])
    def delete_mv_video(record_id: str, version: int, clip_index: int, job_id: str):
        return mv_records_store.delete_clip_video(service.store, record_id, version, clip_index, job_id)

    @app.patch("/api/mv/records/{record_id}", tags=["MV 制作"])
    def rename_mv_record(record_id: str, body: MVName, request: Request):
        previous = request.headers.get("X-Previous-Name")
        return mv_records_store.rename_record(service.store, record_id, body.name,
                                              expected=unquote(previous) if previous is not None else None)

    @app.delete("/api/mv/records/{record_id}", tags=["MV 制作"])
    def delete_mv_record(record_id: str):
        return mv_records_store.delete_record(service.store, record_id)

    @app.get("/api/mv/records/{record_id}/media/{digest}", tags=["MV 制作"])
    def mv_media(record_id: str, digest: str):
        mime, content = mv_records_store.get_media(service.store, record_id, digest)
        return Response(content, media_type=mime)

    @app.get("/api/status", tags=["工作空间"])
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

    @app.get("/api/records", tags=["工作空间"])
    def records(kind: str | None = None, parent_id: str | None = None):
        return service.store.list(kind, parent_id)

    @app.get("/api/videos", tags=["视频库"])
    def videos(page: int = Query(1, ge=1), page_size: int = Query(12, ge=1, le=48)):
        return service.store.video_page(page, page_size)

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
              round_id: str | None = None, mv_record_id: str | None = None, fold_polls: bool = False,
              status: Literal["running", "failed", "succeeded", "interrupted"] | None = None):
        if sum(bool(scope) for scope in (job_id, round_id, mv_record_id)) > 1:
            raise ValueError("一次只能筛选一个任务、轮次或 MV 记录")
        return service.store.calls(job_id, page, page_size, round_id=round_id, mv_record_id=mv_record_id, status=status, fold_polls=fold_polls)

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
                media.frame(service.store.resolve(video["preview"]), temporary, config.app, min(video["duration"] / 2, 1))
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
        limit = Config(config.path).app.max_upload_mb * 1024 * 1024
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
        return FileResponse(service.store.resolve(asset["path"]), media_type="image/png")

    @app.post("/api/records/{record_id}/revisions", status_code=201, tags=["故事与资产"])
    async def edit(record_id: str, request: Request):
        return service.edit(record_id, await request.json())

    @app.get("/api/jobs", tags=["任务"])
    def jobs():
        return service.store.jobs()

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

    def generated_video(job_id):
        job = service.store.job(job_id)
        path = service.store.resolve(f"jobs/{job_id}/result.mp4")
        if job["kind"] != "video_generation" or job["status"] != "succeeded" or not path.is_file():
            raise KeyError("此任务尚无可下载的视频")
        return job["request"], path

    def sequence_clips(job_ids):
        if len(job_ids) < 2:
            raise ValueError("请选择至少两个连续片段")
        clips = [generated_video(job_id) for job_id in job_ids]
        first = clips[0][0]
        for offset, (request, _) in enumerate(clips):
            if (any(request.get(k) != first.get(k) for k in ("storyboard_id", "mv_record_id", "version"))
                    or request["clip_index"] != first["clip_index"] + offset):
                raise ValueError("只能导出同一分镜版本的连续片段")
        return [path for _, path in clips]

    junction_lock = Lock()
    cached_junction = None

    @app.post("/api/videos/junction-preview", tags=["视频库"])
    def preview_junction(job_ids: tuple[str, str]):
        nonlocal cached_junction
        paths = sequence_clips(job_ids)
        with junction_lock:
            if cached_junction is None or cached_junction[0] != job_ids:
                with TemporaryDirectory(dir=service.store.root) as folder:
                    data, gap = media.junction_preview(paths, Path(folder), config.app)
                cached_junction = (job_ids, data, gap)
            _, data, gap = cached_junction
        return Response(data, media_type="video/mp4", headers={"X-Junction-Gap-Ms": f"{gap:.3f}", "Cache-Control": "no-store"})

    @app.post("/api/videos/export-sequence", tags=["视频库"])
    def export_sequence(job_ids: list[str]):
        paths = sequence_clips(job_ids)
        temp = TemporaryDirectory(dir=service.store.root)
        try:
            with submission_lock("export", json.dumps(job_ids).encode()) as acquired:
                if not acquired:
                    raise ValueError("这些片段正在合并导出")
                path = media.join_clips(paths, Path(temp.name), config.app)
            return FileResponse(path, media_type="video/mp4", filename="sequence.mp4",
                                background=BackgroundTask(temp.cleanup))
        except Exception:
            temp.cleanup()
            raise

    @app.get("/api/jobs/{job_id}/video", tags=["任务"])
    def download_generated_video(job_id: str, preview: bool = False):
        request, path = generated_video(job_id)
        clip = request["clip_index"] + 1
        filename = f"clip-{clip}-{job_id}.mp4"
        if request.get("mv_record_id") and not preview:
            jobs = mv_records_store.video_jobs(service.store, request["mv_record_id"], request["version"])
            takes = [job for job in reversed(jobs) if job["request"]["clip_index"] == clip-1 and job["status"] == "succeeded"]
            source = request.get("upscale_of", job_id)
            take = next(i for i, job in enumerate(takes, 1) if job["id"] == source)
            quality = (f"upscale-{min(request['target_width'], request['target_height'])}p" if request.get("upscale_of")
                       else "original-" + request.get("resolution", "source"))
            filename = f"board-{request['version']}-clip-{clip}-V{take}-{quality}.mp4"
        return FileResponse(path, media_type="video/mp4", filename=filename,
                            content_disposition_type="inline" if preview else "attachment")

    static = Path(__file__).parent / "static"
    app.mount("/static", StaticFiles(directory=static), name="static")

    @app.get("/", include_in_schema=False)
    @app.get("/mv-workspace", include_in_schema=False)
    def index():
        return FileResponse(static / "index.html")

    return app
