"""Submit a storyboard clip and advance its remote job one step at a time."""
import json
import math
import re

import httpx

from . import media
from .schema import h3_prompt


MAX_BYTES = 32 * 1024**2


def build_request(store, board, index, config):
    clip = board["result"]["clips"][index]
    selected = board.get("selected_images", {})
    if len(selected) > 9:
        raise ValueError("此版分镜选用了超过 9 张参考图，请减少选图并生成新分镜")
    story = store.get(board["parent_id"], "story")
    prompt = h3_prompt(clip)
    content = [{"type": "text", "text": prompt}]
    raw_size = 0
    for number, (key, image_id) in enumerate(selected.items(), 1):
        image = store.get(image_id, "asset")
        if image["parent_id"] != story["id"]:
            raise ValueError("参考图不属于当前故事")
        path = store.resolve(image["path"])
        raw_size += path.stat().st_size
        if raw_size > MAX_BYTES:
            raise ValueError("参考图原始大小合计超过 32 MiB")
        # Asset generation and edits store PNG. Inspect the dimensions before decoding.
        with path.open("rb") as f:
            header = f.read(24)
        if (header[:8] != b"\x89PNG\r\n\x1a\n" or header[12:16] != b"IHDR"
                or int.from_bytes(header[16:20], "big") * int.from_bytes(header[20:24], "big") > 32_000_000):
            raise ValueError(f"第 {number} 张参考图必须为不超过 3200 万像素的 PNG")
        meta = json.loads(media.run([config.app.ffprobe, "-v", "error", "-select_streams", "v:0",
                                     "-show_entries", "stream=codec_name", "-of", "json", str(path)]))
        if [stream.get("codec_name") for stream in meta["streams"]] != ["png"]:
            raise ValueError(f"第 {number} 张参考图必须为单帧 PNG")
        asset_index, _, view = key.partition(":")
        label = story["result"]["assets"][int(asset_index)]["name"]
        views = story.get("scene_views", {}).get(asset_index, [])
        if int(view or 0) < len(views):
            label += " · " + views[int(view or 0)]
        content[0]["text"] += f"\n<Picture {number}> {label}"
        content.append({"type": "image_url", "role": "reference_image",
                        "image_url": {"url": media.data_uri(path, "image/png", 32)}})
    body = {"model": config.model("video")["model"], "content": content,
            "duration": max(4, math.ceil(clip["duration"]))}
    encoded = json.dumps(body, ensure_ascii=False, separators=(",", ":")).encode()
    if len(encoded) > MAX_BYTES:
        raise ValueError("参考图编码后的请求超过 32 MiB，请缩小参考图后生成新分镜")
    return encoded


def check_response(response):
    if response.status_code in (408, 429, 500, 502, 503, 504):
        response.raise_for_status()
    if response.status_code == 401:
        raise ValueError("视频服务拒绝鉴权（HTTP 401），请核对 models.video 的服务地址和可选密钥")
    if not response.is_success:
        try:
            detail = response.json().get("error")
        except (ValueError, AttributeError):
            detail = None
        raise ValueError(f"视频服务 HTTP {response.status_code} · {str(detail or response.reason_phrase)[:300]}")


def advance_video(store, job, config, folder):
    try:
        _advance_video(store, job, config, folder)
    except (httpx.TimeoutException, httpx.NetworkError, httpx.RemoteProtocolError,
            httpx.ProxyError, httpx.HTTPStatusError) as exc:
        request = job["request"]
        delay = request.get("retry_delay", 0)
        # A lost POST response may still mean the provider created a job.
        if not request.get("remote_id") or delay >= 60:
            raise
        delay = min(60, max(5, delay * 2))
        reason = f"HTTP {exc.response.status_code}" if isinstance(exc, httpx.HTTPStatusError) else "连接中断或超时"
        store.update_job(job["id"], request={**request, "retry_delay": delay},
                         progress=f"{reason}，{delay} 秒后继续获取视频")


def _advance_video(store, job, config, folder):
    request = job["request"]
    settings = config.model("video")
    base = settings["base_url"].rstrip("/")
    if base != request["base_url"]:
        raise ValueError("视频服务地址已变更，恢复原地址后可继续任务")
    headers = {"X-API-Key": settings["api_key"]} if settings["api_key"] else {}
    with httpx.Client(base_url=base + "/", headers=headers, timeout=settings.get("timeout_seconds", 180)) as client:
        remote_id = request.get("remote_id")
        if not remote_id:
            board = store.get(request["storyboard_id"], "storyboard")
            body = build_request(store, board, request["clip_index"], config)
            response = client.post("v1/pika/ref2va-firstlast/jobs", content=body,
                                   headers={"Content-Type": "application/json"})
            check_response(response)
            remote_id = response.json().get("job_id")
            if not isinstance(remote_id, str) or not re.fullmatch(r"[A-Za-z0-9_-]+", remote_id):
                raise ValueError("视频服务未返回有效任务 ID，请检查远端提交结果")
            store.update_job(job["id"], request={**request, "remote_id": remote_id}, progress="远端排队中")
            return

        endpoint = "v1/jobs/" + remote_id
        response = client.get(endpoint)
        if response.status_code in (404, 410):
            store.update_job(job["id"], status="failed", progress="远端任务不可用",
                             error="未找到可访问的远端任务，可能已过期或客户密钥已改变。",
                             request={**request, "remote_failed": True})
            return
        check_response(response)
        result = response.json()
        status = result.get("status")
        if status in ("queued", "running"):
            request.pop("retry_delay", None)
            store.update_job(job["id"], request=request, progress="远端排队中" if status == "queued" else "正在生成视频")
        elif status == "failed":
            store.update_job(job["id"], status="failed", progress="远端生成失败",
                             error=config.redact(result.get("error") or "视频生成失败")[:1000],
                             request={**request, "remote_failed": True})
        elif status == "succeeded":
            store.update_job(job["id"], progress="正在下载 MP4")
            target = folder / "result.mp4"
            temporary = folder / "result.part"
            try:
                with client.stream("GET", endpoint + "/result") as response:
                    if response.status_code == 410:
                        store.update_job(job["id"], status="failed", progress="视频已过期",
                                         error="远端结果已过期，可重新生成。",
                                         request={**request, "remote_failed": True})
                        return
                    if not response.is_success:
                        response.read()
                        check_response(response)
                    with temporary.open("wb") as f:
                        for chunk in response.iter_bytes():
                            f.write(chunk)
                media.probe(temporary, config.app)
                temporary.replace(target)
            finally:
                temporary.unlink(missing_ok=True)
            store.update_job(job["id"], status="succeeded", progress="视频已保存")
        else:
            raise ValueError("视频服务返回了未知任务状态")
