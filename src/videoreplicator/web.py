from concurrent.futures import ThreadPoolExecutor
from contextlib import asynccontextmanager
import hashlib
import json
import os
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import Lock
from typing import Literal
from urllib.parse import unquote, urlsplit

from fastapi import Depends, FastAPI, Header, Query, Request
from fastapi.exceptions import RequestValidationError
from fastapi.openapi.docs import get_redoc_html, get_swagger_ui_html, get_swagger_ui_oauth2_redirect_html
from fastapi.responses import FileResponse, HTMLResponse, JSONResponse, Response
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field, ValidationError
from starlette.middleware.trustedhost import TrustedHostMiddleware
from starlette.background import BackgroundTask

from .config import Config, current as current_config, remember
from . import mv_records as mv_records_store
from . import mv_batch
# Tests patch videoreplicator.web.generate_mv_prompt and rewrite_one_clip: keep them imported here.
from .mv import MVDirection, MVDirectionInput, MVInput, generate_mv_direction, generate_mv_prompt, rewrite_one_clip
from .mv_clip import MVOutputOptions
from .music_listening import analyze_song
from .service import Service
from .storage import identifier, process_lock
from .mv2_projects import ProjectBusy
from . import media
from .web_library import register as register_library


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
    expected_shots: list[int] | None = None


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
    skip_planned_first_frame: bool = False


class ClipInputs(BaseModel, extra="forbid"):
    excluded_images: list[int] | None = Field(default=None, max_length=9)
    prompt: str | None = Field(default=None, max_length=20000)
    expected: int = Field(ge=0)
    images: dict[int, UploadedFrame | None] = Field(default_factory=dict, max_length=9)
    image_count: int | None = Field(default=None, ge=1, le=9)


class ClipRewrite(ClipInputs):
    regenerate: bool = False
    update_description: bool = False
    ending_seconds: float = Field(default=0, ge=0, le=30, allow_inf_nan=False)
    requirements: str = Field(default="", max_length=4000)
    first_frame: UploadedFrame | ClipFrame | SavedFrame | None = None
    last_frame: UploadedFrame | ClipFrame | SavedFrame | None = None


class ClipEdit(ClipInputs):
    prompt: str = Field(min_length=1, max_length=20000)


class BoardExportItem(BaseModel, extra="forbid"):
    job: str | None = Field(None, max_length=64)
    image: str | None = Field(None, max_length=512)
    # With a job, a duration keeps only start..start+duration of its take (a range export).
    duration: float = Field(0, ge=0, le=600)
    start: float = Field(0, ge=0, le=600)


class MVName(BaseModel):
    name: str = Field(min_length=1, max_length=255)


def video_job_request(store, current, record_id, version, clip_index, body):
    """The queued request and frame images for one shot's video, reusing a source take's inputs when asked."""
    settings = current.model("video")
    request = {"mv_record_id": record_id, "version": version, "clip_index": clip_index,
               "base_url": settings["base_url"].rstrip("/"), "resolution": body.resolution,
               "model": body.model, "ratio": body.ratio}
    if body.source_job_id:
        source = store.job(body.source_job_id)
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
    if body.skip_planned_first_frame:
        request["skip_planned_first_frame"] = True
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
            job, data = mv_records_store.extract_frame(store, current.app, record_id, frame.job_id, frame.edge)
            edge = "首帧" if frame.edge == "first_frame" else "尾帧"
            name = f"镜 {job['request']['clip_index'] + 1:02d} · {edge}"
            images.append((role, name, "image/png", data, frame.model_dump()))
            if role == "first_frame" and body.continue_motion:
                path = store.resolve(f"jobs/{job['id']}/result.mp4")
                motion = media.motion_tail(path, current.app)
                images.append(("video_url", name + " · 运镜参考", "video/mp4", motion, {"job_id":job["id"]}))
        elif frame:
            mime, data = mv_records_store.uploaded_frame(frame.data)
            images.append((role, frame.name, mime, data, {}))
    return request, images


def register_mv_routes(app, config, service, submission_lock):
    def validate_pictures(body):
        from .catalog import inspect_image
        if body.image_asset_ids and len(body.image_asset_ids)!=len(body.images):
            raise ValueError("参考图与资产编号不匹配")
        with service.store.connect() as db:
            for index,uri in enumerate(body.images):
                if len(uri)>current_config(config.path).app.max_model_file_mb*1024**2*4/3+100:
                    raise ValueError("图片超过大小限制")
                mime,data=mv_records_store.uploaded_frame(uri)
                inspect_image(data,mime)
                aid=body.image_asset_ids[index] if body.image_asset_ids else None
                if aid:
                    _,original=service.store.catalog.bytes(db,aid)
                    if original!=data: raise ValueError("参考图内容与选用的资产不一致")

    @app.post("/api/mv/storyboard", tags=["MV 制作"])
    def mv_storyboard(body: MVInput, request: Request):
        with submission_lock("mv", body.model_dump_json().encode()) as acquired:
            if not acquired:
                raise ValueError("相同素材和设置的 MV 分镜正在生成")
            return generate_version(None, body, request)

    @app.post("/api/mv/direction", tags=["MV 制作"])
    def mv_direction(body: MVDirectionInput, request: Request) -> MVDirection:
        validate_pictures(body)
        current = current_config(config.path)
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
        validate_pictures(body)
        current = current_config(config.path)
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
                mv_records_store.fail_operation(store, trace, redact(config, str(exc))[:1000])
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
        request, images = video_job_request(service.store, current_config(config.path), record_id, version, clip_index, body)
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

    @app.post(batch_path + "/{run_id}/stop", tags=["MV 制作"])
    def stop_batch(record_id: str, version: int, run_id: str):
        mv_batch.stop(service.store, record_id, version, run_id)
        return mv_batch.view(service.store, record_id, version)

    @app.post(batch_path + "/{run_id}/skip", tags=["MV 制作"])
    def skip_batch(record_id: str, version: int, run_id: str):
        mv_batch.skip(service.store, record_id, version, run_id)
        return mv_batch.view(service.store, record_id, version)

    @app.put("/api/mv/records/{record_id}/versions/{version}/images/{slot}", tags=["MV 制作"])
    def replace_mv_board_image(record_id: str, version: int, slot: int, body: BoardImageReplacement):
        return mv_records_store.replace_board_image(service.store, record_id, version, slot, body,
                                                    current_config(config.path).app.max_model_file_mb)

    @app.get(take_path + "/upscale", tags=["MV 制作"])
    def preview_mv_upscale(record_id: str, version: int, clip_index: int, job_id: str,
                           scale: float | None = Query(default=None, ge=0.5, le=8)):
        return mv_records_store.upscale_spec(service.store, current_config(config.path).app, record_id, version, clip_index, job_id, scale)

    @app.post(take_path + "/upscale", status_code=202, tags=["MV 制作"])
    def upscale_mv_take(record_id: str, version: int, clip_index: int, job_id: str,
                        scale: float | None = Query(default=None, ge=0.5, le=8)):
        current = current_config(config.path)
        spec = mv_records_store.upscale_spec(service.store, current.app, record_id, version, clip_index, job_id, scale)
        return service.store.enqueue("video_generation", {"mv_record_id": record_id, "version": version,
            "clip_index": clip_index, "upscale_of": job_id, "base_url": current.model("video")["base_url"].rstrip("/"), **spec})

    @app.put(take_path + "/sequence-quality/{video_id}", tags=["MV 制作"])
    def set_mv_sequence_quality(record_id: str, version: int, clip_index: int, job_id: str, video_id: str):
        return mv_records_store.set_sequence_video(service.store, record_id, version, clip_index, job_id, video_id)

    @app.put(clip_path, tags=["MV 制作"])
    def edit_mv_clip(record_id: str, version: int, clip_index: int, body: ClipEdit):
        return mv_records_store.edit_clip(service.store, record_id, version, clip_index, body,
                                          current_config(config.path).app.max_model_file_mb)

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
            prompt = rewrite_one_clip(current_config(config.path), service.store, record_id, board, clip_index,
                                      body, folder)
            if body.update_description:
                opening, text = prompt
                edit = ClipEdit(expected=body.expected, prompt=text, images=body.images,
                                excluded_images=body.excluded_images)
                clip = mv_records_store.edit_clip(service.store, record_id, version, clip_index, edit,
                                                  current_config(config.path).app.max_model_file_mb, opening=opening)
                return {"clip": clip, "prompt": text}
            return {"prompt": prompt}
        return run_operation(record_id, f"rewrite/{version}/{clip_index}", request, rewrite)

    @app.post("/api/mv/records/{record_id}/versions/{version}/listening", tags=["MV 制作"])
    def regenerate_listening(record_id: str, version: int, request: Request):
        board = mv_records_store.get_record(service.store, record_id, version)["snapshot"]
        digest = board["song"]["url"].split("/")[-1]
        _, audio = mv_records_store.get_media(service.store, record_id, digest)
        def analyze(folder):
            report = analyze_song(current_config(config.path), audio, board["duration"], folder, regenerate=True)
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
        _, data = mv_records_store.extract_frame(service.store, current_config(config.path).app, record_id, job_id, edge, thumbnail=thumbnail)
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
    def mv_media(record_id: str, digest: str, request: Request):
        """A media URL names its content, so the browser keeps it and only asks whether it still exists.
        Songs are served with Range, so seeking does not download the whole track again."""
        mime, path, _ = mv_records_store.media_source(service.store, record_id, digest, load=False)
        headers = {"Cache-Control": "private, no-cache", "ETag": f'"{digest}"'}
        if request.headers.get("if-none-match") == headers["ETag"]:
            return Response(status_code=304, headers=headers)
        if path:
            return FileResponse(path, media_type=mime, headers=headers)
        _, _, content = mv_records_store.media_source(service.store, record_id, digest)
        return byte_range(content, mime, headers, request.headers.get("range"))


def byte_range(content, mime, headers, header):
    """One "bytes=a-b" range of in-memory content (songs stored before media/ files); else all of it."""
    headers = {**headers, "Accept-Ranges": "bytes"}
    size = len(content)
    unit, _, spec = (header or "").partition("=")
    if unit.strip() != "bytes" or "," in spec or "-" not in spec:
        return Response(content, media_type=mime, headers=headers)
    first, _, last = (part.strip() for part in spec.partition("-"))
    try:
        if first:
            start, end = int(first), min(int(last) if last else size - 1, size - 1)
        else:
            start, end = max(size - int(last), 0), size - 1
    except ValueError:
        return Response(content, media_type=mime, headers=headers)
    if start > end or start >= size:
        return Response(status_code=416, headers={**headers, "Content-Range": f"bytes */{size}"})
    return Response(content[start:end + 1], status_code=206, media_type=mime,
                    headers={**headers, "Content-Range": f"bytes {start}-{end}/{size}"})


def register_docs(app):
    """Swagger UI and ReDoc pages styled to match the app."""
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


def redact(config, text):
    """Hide the keys of the configuration as it reads now and as it was loaded: a key edited into
    config.toml while the service runs is hidden too."""
    try:
        text = current_config(config.path).redact(text)
    except (OSError, ValueError):
        pass  # A config file being edited may not parse; the loaded keys are still hidden.
    return config.redact(text)


def protect(app, config):
    """Only same-origin local requests may write; errors become JSON with secrets redacted."""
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
        if request.url.path in ("/", "/mv-workspace") or request.url.path.startswith("/static/"):
            response.headers["Cache-Control"] = "no-cache"
        response.headers["X-Content-Type-Options"] = "nosniff"
        response.headers["Referrer-Policy"] = "no-referrer"
        if request.url.path in ("/docs", "/redoc"):
            response.headers["Content-Security-Policy"] = "default-src 'self'; script-src 'self' 'unsafe-inline' https://cdn.jsdelivr.net; style-src 'self' 'unsafe-inline' https://cdn.jsdelivr.net; img-src 'self' data: https://fastapi.tiangolo.com; font-src 'self' https://fonts.gstatic.com; frame-ancestors 'none'"
        else:
            response.headers["Content-Security-Policy"] = "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; media-src 'self' blob:; frame-ancestors 'none'"
        return response

    def format_validation_error(exc):
        errors = exc.errors() if hasattr(exc, "errors") else []
        if not errors:
            return redact(config, str(exc))
        parts = []
        for err in errors[:3]:
            loc = [str(x) for x in err.get("loc", ()) if x not in ("body", "query", "path")]
            field = ".".join(loc)
            msg = err.get("msg", "参数无效")
            parts.append(f"{field}：{msg}" if field else msg)
        more = f"（另有 {len(errors) - 3} 项）" if len(errors) > 3 else ""
        return redact(config, "请求参数有误：" + "；".join(parts) + more)

    @app.exception_handler(KeyError)
    async def missing(request, exc):
        detail = exc.args[0] if exc.args and isinstance(exc.args[0], str) else str(exc)
        return JSONResponse({"detail": redact(config, detail)}, status_code=404)

    @app.exception_handler(ProjectBusy)
    async def busy(request, exc):
        return JSONResponse({"detail": redact(config, str(exc))}, status_code=409)

    @app.exception_handler(ValueError)
    async def invalid(request, exc):
        return JSONResponse({"detail": redact(config, str(exc))}, status_code=400)

    @app.exception_handler(ValidationError)
    async def validation(request, exc):
        return JSONResponse({"detail": format_validation_error(exc)}, status_code=422)

    @app.exception_handler(RequestValidationError)
    async def request_validation(request, exc):
        return JSONResponse({"detail": format_validation_error(exc)}, status_code=422)


def register_video_routes(app, config, service, submission_lock):
    """Download finished clips and join consecutive or whole-board clips into one MP4."""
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
                    data, gap = media.junction_preview(paths, Path(folder), current_config(config.path).app)
                cached_junction = (job_ids, data, gap)
            _, data, gap = cached_junction
        return Response(data, media_type="video/mp4", headers={"X-Junction-Gap-Ms": f"{gap:.3f}", "Cache-Control": "no-store"})

    @app.post("/api/videos/export-sequence", tags=["视频库"])
    def export_sequence(job_ids: list[str]):
        if len(job_ids) > 200:
            raise ValueError("一次最多合并导出 200 个片段")
        paths = sequence_clips(job_ids)
        temp = TemporaryDirectory(dir=service.store.root)
        try:
            with submission_lock("export", json.dumps(job_ids).encode()) as acquired:
                if not acquired:
                    raise ValueError("这些片段正在合并导出")
                path = media.join_clips(paths, Path(temp.name), current_config(config.path).app)
            return FileResponse(path, media_type="video/mp4", filename="sequence.mp4",
                                background=BackgroundTask(temp.cleanup))
        except Exception:
            temp.cleanup()
            raise

    @app.post("/api/videos/export-board", tags=["视频库"])
    def export_board(items: list[BoardExportItem]):
        """Join shots in order; shots without footage become stills or black. An item with footage
        and a duration is cut to that part of its take, so a stretch of the timeline exports exactly."""
        if not items or len(items) > 200:
            raise ValueError("请选择 1–200 个要导出的镜头")
        temp = TemporaryDirectory(dir=service.store.root)
        folder = Path(temp.name)

        def compose():
            footage = {i: generated_video(item.job) for i, item in enumerate(items) if item.job}
            records = {(request.get("mv_record_id"), request.get("version")) for request, _ in footage.values()}
            if len(records) > 1:
                raise ValueError("只能导出同一分镜版本的镜头")
            owner = next(iter(records))[0] if records else None
            size = (1280, 720)
            if footage:
                first = media.probe(next(iter(footage.values()))[1], current_config(config.path).app)
                size = (first["width"], first["height"])
            # Check every item first, then encode the pieces side by side: each is one ffmpeg run.
            tasks = []
            for i, item in enumerate(items):
                if i in footage:
                    tasks.append((lambda i=i, item=item: media.trim_clip(
                        footage[i][1], folder, i, item.start, item.duration, current_config(config.path).app))
                        if item.duration > 0 else (lambda path=footage[i][1]: path))
                    continue
                if item.duration <= 0:
                    raise ValueError(f"第 {i + 1} 个缺片占位需要时长")
                image = None
                if item.image:
                    parts = urlsplit(item.image).path.split("/")
                    if len(parts) != 7 or parts[1:4] != ["api", "mv", "records"] or parts[5] != "media":
                        raise ValueError("占位图片地址无效")
                    if owner and parts[4] != owner:
                        raise ValueError("占位图片不属于这个分镜版本")
                    _, data = mv_records_store.get_media(service.store, parts[4], unquote(parts[6]))
                    image = folder / f"still-{i}"
                    image.write_bytes(data)
                tasks.append(lambda i=i, item=item, image=image: media.placeholder_clip(
                    folder, i, item.duration, current_config(config.path).app, image, size))
            with ThreadPoolExecutor(max_workers=max(1, min(4, (os.cpu_count() or 2) // 2))) as pool:
                sources = list(pool.map(lambda task: task(), tasks))
            return media.join_clips(sources, folder, current_config(config.path).app)

        try:
            # The lock covers the transcoding too: a second identical export would redo all of it.
            with submission_lock("export", json.dumps([item.model_dump() for item in items]).encode()) as acquired:
                if not acquired:
                    raise ValueError("这些镜头正在合并导出")
                path = compose()
            return FileResponse(path, media_type="video/mp4", filename="board.mp4",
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
            take = next((i for i, job in enumerate(takes, 1) if job["id"] == source), None)
            if take is None:
                raise KeyError("此成片的原始版本已不存在")
            quality = (f"upscale-{min(request['target_width'], request['target_height'])}p" if request.get("upscale_of")
                       else "original-" + request.get("resolution", "source"))
            filename = f"board-{request['version']}-clip-{clip}-V{take}-{quality}.mp4"
        return FileResponse(path, media_type="video/mp4", filename=filename,
                            content_disposition_type="inline" if preview else "attachment")


def create_app(config_path="config.toml", start_worker=True):
    config = remember(Config(config_path))
    service = Service(config)

    @asynccontextmanager
    async def lifespan(app):
        service.store.catalog.sync()
        if start_worker:
            service.start()
        yield
        service.stop()

    def documented_header(x_videoreplicator: str = Header(default="1")):
        """Expose the local write-request header in the generated API documentation."""

    app = FastAPI(title="VideoReplicator", lifespan=lifespan, dependencies=[Depends(documented_header)],
                  docs_url=None, redoc_url=None)
    from .mv2 import register
    from .catalog import register as register_catalog
    service.store.catalog = register_catalog(app, service.store, config)
    register(app, config, service.store.catalog)
    app.state.service = service
    app.add_middleware(TrustedHostMiddleware, allowed_hosts=["localhost", "127.0.0.1", "[::1]", "testserver"])
    register_docs(app)
    protect(app, config)

    def submission_lock(kind, content):
        directory = service.store.root / "submission-locks"
        directory.mkdir(exist_ok=True)
        return process_lock(directory / (kind + "-" + hashlib.sha256(content).hexdigest() + ".lock"))

    register_mv_routes(app, config, service, submission_lock)
    register_library(app, config, service)
    register_video_routes(app, config, service, submission_lock)

    static = Path(__file__).parent / "static"
    app.mount("/static", StaticFiles(directory=static), name="static")

    @app.get("/", include_in_schema=False)
    @app.get("/mv-workspace", include_in_schema=False)
    def index():
        return FileResponse(static / "index.html")

    return app
