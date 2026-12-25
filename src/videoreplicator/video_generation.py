"""Submit a storyboard clip and advance its remote job one step at a time."""
from contextlib import contextmanager
import base64
import io
from decimal import Decimal
import json
import logging
import math
import time
import re
from pathlib import Path
import tempfile
import wave

import httpx

from .config import PromptFiles
from . import media
from .call_log import log_value, start_call, write_call
from .mv_clip import legacy_clip_inputs, validate_ending, validate_excluded_images, validate_prompt
from .schema import h3_prompt
from .storage import merge_mv_metadata


MAX_BYTES = 32 * 1024**2

_STAGE_LABELS = {
    "preparing": "准备模型与输入",
    "sampling": "采样中",
    "decoding": "解码与帧处理",
    "deflickering": "去闪烁中",
    "encoding": "正在编码",
}


def _format_elapsed(seconds):
    if not isinstance(seconds, (int, float)) or isinstance(seconds, bool) or not math.isfinite(seconds) or seconds < 0:
        return ""
    total = int(round(seconds))
    if total < 60:
        return f"已用 {total}s"
    minutes, secs = divmod(total, 60)
    return f"已用 {minutes}m{secs:02d}s"


def _format_remote_progress(result):
    status = result.get("status")
    stage = result.get("stage")
    if status == "queued" or stage == "queued":
        ahead = result.get("queue_ahead")
        if isinstance(ahead, int) and not isinstance(ahead, bool) and ahead >= 0:
            return "远端排队中 · 下一位" if ahead == 0 else f"远端排队中 · 前方 {ahead} 个任务"
        return "远端排队中"
    parts = []
    label = _STAGE_LABELS.get(stage)
    if label:
        parts.append(label)
    step, total_steps = result.get("current_step"), result.get("total_steps")
    blocks_done, blocks_total = result.get("processed_blocks"), result.get("total_blocks")
    nodes_done, nodes_total = result.get("nodes_completed"), result.get("nodes_total")
    if (isinstance(step, int) and not isinstance(step, bool)
            and isinstance(total_steps, int) and not isinstance(total_steps, bool) and total_steps > 0):
        parts.append(f"{step}/{total_steps} 步")
    elif (isinstance(blocks_done, int) and not isinstance(blocks_done, bool)
            and isinstance(blocks_total, int) and not isinstance(blocks_total, bool) and blocks_total > 0):
        parts.append(f"{blocks_done}/{blocks_total} 块")
    elif (isinstance(nodes_done, int) and not isinstance(nodes_done, bool)
            and isinstance(nodes_total, int) and not isinstance(nodes_total, bool) and nodes_total > 0):
        parts.append(f"{nodes_done}/{nodes_total} 节点")
    pct = result.get("progress_percent")
    if isinstance(pct, (int, float)) and not isinstance(pct, bool) and math.isfinite(pct) and 0 <= pct <= 100:
        parts.append(f"{round(pct)}%")
    elapsed = _format_elapsed(result.get("elapsed_seconds"))
    if elapsed:
        parts.append(elapsed)
    return " · ".join(parts) if parts else "正在生成视频"


def fetch_system_stats(config):
    try:
        settings = config.model("video")
    except (ValueError, OSError) as exc:
        return {"configured": False, "reachable": False, "error": config.redact(str(exc))}
    base = settings["base_url"].rstrip("/")
    headers = {"X-API-Key": settings["api_key"]} if settings.get("api_key") else {}
    timeout = min(5.0, float(settings.get("timeout_seconds", 180)))
    try:
        with httpx.Client(base_url=base + "/", headers=headers, timeout=timeout) as client:
            response = client.get("v1/system/status")
    except httpx.HTTPError as exc:
        return {"configured": True, "reachable": False,
                "error": f"无法连接视频服务：{config.redact(str(exc))[:300]}"}
    if response.status_code == 401:
        return {"configured": True, "reachable": False, "http_status": 401,
                "error": "视频服务拒绝鉴权（HTTP 401），请核对 models.video 的密钥"}
    if response.status_code == 404:
        return {"configured": True, "reachable": False, "http_status": 404,
                "error": "当前视频服务不支持系统状态查询（HTTP 404）"}
    if not response.is_success:
        return {"configured": True, "reachable": False, "http_status": response.status_code,
                "error": f"视频服务返回 HTTP {response.status_code}"}
    try:
        payload = response.json()
    except ValueError:
        return {"configured": True, "reachable": False, "http_status": response.status_code,
                "error": "视频服务返回了无效的系统状态数据"}
    if not isinstance(payload, dict):
        return {"configured": True, "reachable": False, "http_status": response.status_code,
                "error": "视频服务返回了无效的系统状态数据"}
    return {"configured": True, "reachable": True, "stats": payload}


def build_request(store, board, index, config):
    clip = board["result"]["clips"][index]
    selected = board.get("selected_images", {})
    if len(selected) > 9:
        raise ValueError("此版分镜选用了超过 9 张参考图，请减少选图并生成新分镜")
    story = store.get(board["parent_id"], "story")
    prompt = h3_prompt(clip, config.prompts)
    content = [{"type": "text", "text": prompt}]
    raw_size = 0
    for number, (key, image_id) in enumerate(selected.items(), 1):
        image = store.get(image_id, "asset")
        if image["parent_id"] != story["id"]:
            raise ValueError("参考图不属于当前故事")
        path = store.asset_path(image)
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
        content[0]["text"] += "\n" + config.prompts["h3_reference"].format(number=number, label=label)
        content.append({"type": "image_url", "role": "reference_image",
                        "image_url": {"url": media.data_uri(path, "image/png", 32)}})
    body = {"model": config.model("video")["model"], "content": content,
            "duration": max(4, math.ceil(clip["duration"]))}
    encoded = json.dumps(body, ensure_ascii=False, separators=(",", ":")).encode()
    if len(encoded) > MAX_BYTES:
        raise ValueError("参考图编码后的请求超过 32 MiB，请缩小参考图后生成新分镜")
    return encoded


def mv_song_excerpt(data, start, end, app, ending_seconds=0):
    with tempfile.TemporaryDirectory() as tmp:
        source = Path(tmp) / "song"
        output = Path(tmp) / "clip.wav"
        source.write_bytes(data)
        rate = int(media.run([app.ffprobe, "-v", "error", "-protocol_whitelist", "file,pipe",
                              "-select_streams", "a:0", "-show_entries", "stream=sample_rate",
                              "-of", "csv=p=0", str(source)]))
        first, stop = (round(Decimal(str(t)) * rate) for t in (start, end))
        media.run(media.ffmpeg_input(source, app) + ["-map", "0:a:0", "-af",
                  f"atrim=start_sample={first}:end_sample={stop}", "-c:a", "pcm_s16le", str(output)])
        with wave.open(str(output), "rb") as audio:
            if audio.getnframes() != stop - first:
                raise ValueError("原曲未完整覆盖本镜的音频区间")
        if not ending_seconds:
            return output.read_bytes()
        with wave.open(str(output), "rb") as audio:
            params = audio.getparams()
            samples = audio.readframes(audio.getnframes())
        silence = bytes(round(Decimal(str(ending_seconds)) * rate) * params.nchannels * params.sampwidth)
        stream = io.BytesIO()
        with wave.open(stream, "wb") as extended:
            extended.setparams(params)
            extended.writeframes(samples + silence)
        return stream.getvalue()


def build_mv_request(store, request, app, prompts=None):
    owner = request["mv_record_id"]
    with store.connect() as con:
        row = con.execute("SELECT snapshot FROM mv_versions WHERE record_id=? AND number=?",
                          (owner, request["version"])).fetchone()
        if not row:
            raise KeyError("MV 分镜版本不存在")
        snapshot = json.loads(row[0])
        clip = request.get("clip_inputs") or legacy_clip_inputs(snapshot, request["clip_index"])
        duration = Decimal(str(clip["end"])) - Decimal(str(clip["start"]))
        ending = validate_ending(snapshot, request["clip_index"], request.get("ending_seconds", 0), clip)
        if not Decimal("0.2") <= duration <= 30:
            raise ValueError("H3 要求每段分镜时长在 0.2 至 30 秒之间")
        prompt = clip["prompt"]
        excluded = clip.get("excluded_images", [])
        pictures = clip.get("images", snapshot["images"])
        validate_excluded_images(excluded, len(pictures))
        if excluded:
            validate_prompt(prompt, clip, len(pictures), excluded)
            mapping = {old: new for new, old in enumerate((i for i in range(1, len(pictures)+1) if i not in excluded), 1)}
            # H3 numbers reference images by submitted order; keep the UI's slot numbers stable.
            prompt = re.sub(r"<Picture ([0-9]+)>", lambda match: f"<Picture {mapping[int(match[1])]}>" , prompt)
        # Older classic prompts start with the absolute song range.
        prefix = re.match(r"^(\d+(?:\.\d+)?)–(\d+(?:\.\d+)?)s:", prompt)
        if prefix and (Decimal(prefix[1]), Decimal(prefix[2])) == (Decimal(str(clip["start"])), Decimal(str(clip["end"]))):
            prompt = f"0–{duration:f}s:" + prompt[prefix.end():]
        content = [{"type": "text", "text": prompt}]
        if "script_version" in snapshot:
            content[0]["text"] += "\n" + (prompts or PromptFiles())["mv2-vocal-playback"]
        if ending:
            content[0]["text"] += (
                f"\n片尾延长设置：本次总时长 {duration + ending:f} 秒。所有动作按镜内时间执行。"
                f"原曲在镜内第 {duration:f} 秒结束，随后 {ending:f} 秒为无声收尾。"
                "无声段按提示词指定的动作收尾；未指定时自然收口、呼吸，延续人物情绪和细微动作。"
                "收尾段保持静音，停止演唱口型；选定尾帧作为整个延长片段的结束画面。"
            )
        size = 0
        assets = [("image_url", image) for slot, image in enumerate(pictures, 1) if slot not in excluded]
        assets.append(("audio_url", clip.get("song", snapshot["song"])))
        for role in ("first_frame", "last_frame", "video_url"):
            if request.get(role):
                assets.append((role, request[role]))
        for kind, asset in assets:
            digest = asset["url"].rsplit("/", 1)[-1]
            from .mv_records import get_media
            try:
                mime,data=get_media(store, owner, digest)
            except KeyError as exc:
                raise ValueError("缺失资产：请重新选择素材") from exc
            if kind == "audio_url":
                data = mv_song_excerpt(data, clip["start"], clip["end"], app, ending)
                mime = "audio/wav"
            size += 4 * ((len(data) + 2) // 3)
            if size > MAX_BYTES:
                raise ValueError("歌曲和参考图编码后的请求超过 32 MiB，请缩小素材后生成新版本")
            url = "data:" + mime + ";base64," + base64.b64encode(data).decode("ascii")
            if kind in ("first_frame", "last_frame"):
                content.append({"type": "image_url", "role": kind, "image_url": {"url": url}})
            else:
                content.append({"type": kind, kind: {"url": url}})
    body = {"model": request.get("model", "h3"), "content": content,
            "resolution": request["resolution"], "ratio": request["ratio"]}
    seed = request.get("seed", snapshot.get("seed"))
    if seed:
        if int(seed) >= 2**64:
            raise ValueError("随机种子必须是无符号 64 位整数")
        body["seed"] = seed
    encoded = json.dumps(body, ensure_ascii=False, separators=(",", ":")).encode()
    if len(encoded) > MAX_BYTES:
        raise ValueError("编码后的请求超过 32 MiB，请缩小素材后生成新版本")
    return encoded


def check_response(response):
    if response.status_code in (408, 429) or response.status_code >= 500:
        response.raise_for_status()
    if response.status_code == 401:
        raise ValueError("视频服务拒绝鉴权（HTTP 401），请核对 models.video 的服务地址和可选密钥")
    if not response.is_success:
        try:
            detail = response.json().get("error")
        except (ValueError, AttributeError):
            detail = None
        raise ValueError(f"视频服务 HTTP {response.status_code} · {str(detail or response.reason_phrase)[:300]}")


@contextmanager
def video_call(config, folder, model, stage, url, request):
    path, entry = start_call(folder, "video", model, stage, url, request, 1)
    def persist():
        try:
            write_call(config, path, entry)
        except OSError:
            logging.getLogger(__name__).exception("Cannot write video call log %s", path.name)

    persist()
    began = time.monotonic()
    try:
        yield entry
    except Exception as exc:
        entry.update(status="failed", error=str(exc) if isinstance(exc, ValueError) else type(exc).__name__)
        if stage == "submit" and isinstance(exc, httpx.TransportError):
            entry["error"] = "提交结果未确认，未自动重新提交"
        raise
    finally:
        if entry["status"] == "running":
            entry["status"] = "succeeded"
        entry["elapsed_seconds"] = round(time.monotonic() - began, 3)
        persist()


def record_response(entry, response, store, job):
    entry["http_status"] = response.status_code
    try:
        entry["response"] = log_value(response.json())
    except ValueError:
        entry["response"] = {"non_json_response": response.text[:4000]}
    request = job["request"]
    merge_mv_metadata(request, entry["response"])
    if not response.is_success:
        entry.update(status="failed", error=f"HTTP {response.status_code}")
        if request.get("remote_metadata"):
            store.update_job(job["id"], request=request)


def advance_video(store, job, config, folder):
    try:
        _advance_video(store, job, config, folder)
    except (httpx.TimeoutException, httpx.NetworkError, httpx.RemoteProtocolError,
            httpx.ProxyError, httpx.HTTPStatusError) as exc:
        request = job["request"]
        delay = request.get("retry_delay", 0)
        # A lost POST response may still mean the provider created a job.
        if "mv_record_id" in request and request.get("remote_id"):
            transient = (not isinstance(exc, httpx.HTTPStatusError)
                         or exc.response.status_code in (408, 429)
                         or exc.response.status_code >= 500)
            if transient:
                delay = min(60, max(5, delay * 2))
                store.update_job(job["id"], request={**request, "retry_delay": delay},
                                 progress=f"连接暂时失败，{delay} 秒后自动重试")
                return
            request.pop("retry_delay", None)
            store.update_job(job["id"], status="interrupted", progress="状态查询中断",
                             request=request, error=config.redact(str(exc))[:2500])
            return
        if "mv_record_id" in request or not request.get("remote_id") or delay >= 60:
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
            _submit_video(client, store, job, config, folder)
            return

        endpoint = "v1/jobs/" + remote_id
        model = request.get("model", "h3") if "mv_record_id" in request else settings["model"]
        if request.get("upscale_of"):
            model = "ReCaVSR"
        if job.get("cancel_state") == "pending":
            # Persist before sending. After a worker restart only query the existing ID.
            store.update_job(job["id"], cancel_state="checking", progress="正在确认取消")
            with video_call(config, folder, model, "cancel", base + "/" + endpoint + "/cancel", {"remote_id": remote_id}) as call:
                response = client.post(endpoint + "/cancel")
                record_response(call, response, store, job)
                check_response(response)
                result = response.json()
                if result.get("job_id") != remote_id or not isinstance(result.get("cancel_requested"), bool):
                    raise ValueError("取消结果未确认，请继续查询任务状态")
                if result["cancel_requested"]:
                    store.update_job(job["id"], cancel_state="requested")
            return
        with video_call(config, folder, model, "poll", base + "/" + endpoint, {"remote_id": remote_id}) as call:
            response = client.get(endpoint)
            record_response(call, response, store, job)
            if response.status_code in (404, 410):
                store.update_job(job["id"], status="failed", progress="远端任务不可用",
                                 error="未找到可访问的远端任务，可能已过期或客户密钥已改变。",
                                 request={**request, "remote_failed": True})
                return
            check_response(response)
            result = response.json()
            status = result.get("status")
            if status == "failed":
                call.update(status="failed", error=result.get("error") or "视频生成失败")
            elif status not in ("queued", "running", "succeeded"):
                raise ValueError("视频服务返回了未知任务状态")
        if status in ("queued", "running"):
            request.pop("retry_delay", None)
            # Only clear an unconfirmed cancel after polling. A newly queued cancel
            # may have arrived while an ordinary poll was in flight.
            changes = {"cancel_state": None} if job.get("cancel_state") == "checking" else {}
            store.update_job(job["id"], request=request, progress=_format_remote_progress(result), **changes)
        elif status == "failed" and result.get("error_code") == "job_cancelled":
            store.update_job(job["id"], status="cancelled", progress="已取消", error=None,
                             request={**request, "remote_failed": True})
        elif status == "failed":
            store.update_job(job["id"], status="failed", progress="远端生成失败",
                             error=config.redact(result.get("error") or "视频生成失败")[:1000],
                             request={**request, "remote_failed": True})
        elif status == "succeeded":
            _download_video(client, store, job, config, folder, model)


def _submit_video(client, store, job, config, folder):
    request = job["request"]
    if request.get("upscale_of"):
        endpoint = "v1/recavsr/upscale/jobs"
        path = store.resolve(f"jobs/{request['upscale_of']}/result.mp4")
        payload = {"model": "ReCaVSR", "source_video": request["upscale_of"], "scale": request["scale"]}
    elif "mv_record_id" in request:
        endpoint = "v1/h3/music-video/jobs"
        body = build_mv_request(store, request, config.app, config.prompts)
        payload = json.loads(body)
    else:
        endpoint = "v1/pika/ref2va-firstlast/jobs"
        board = store.get(request["storyboard_id"], "storyboard")
        body = build_request(store, board, request["clip_index"], config)
        payload = json.loads(body)
    with video_call(config, folder, payload["model"], "submit", str(client.base_url.join(endpoint)), payload) as call:
        if request.get("upscale_of"):
            with path.open("rb") as source:
                upload = client.build_request("POST", endpoint, data={"scale": str(request["scale"])},
                                              files={"source_video": ("source.mp4", source, "video/mp4")})
                if int(upload.headers["Content-Length"]) > MAX_BYTES:
                    raise ValueError("原片连同上传表单超过服务的 32 MiB 上限")
                response = client.send(upload)
        else:
            # Never retry this POST automatically: a lost response may still have started a paid remote job.
            # Recovery polls the remote_id saved below; without one, a person checks the call trace.
            response = client.post(endpoint, content=body, headers={"Content-Type": "application/json"})
        record_response(call, response, store, job)
        check_response(response)
        remote_id = response.json().get("job_id")
        if not isinstance(remote_id, str) or not re.fullmatch(r"[A-Za-z0-9_-]+", remote_id):
            raise ValueError("视频服务未返回有效任务 ID，请检查远端提交结果")
    store.update_job(job["id"], request={**request, "remote_id": remote_id}, progress="远端排队中")


def _download_video(client, store, job, config, folder, model):
    request = job["request"]
    remote_id = request["remote_id"]
    endpoint = "v1/jobs/" + remote_id
    store.update_job(job["id"], request=request, progress="正在下载 MP4")
    target = folder / "result.mp4"
    temporary = folder / "result.part"
    with video_call(config, folder, model, "download", str(client.base_url.join(endpoint + "/result")),
                    {"remote_id": remote_id}) as call:
        try:
            with client.stream("GET", endpoint + "/result") as response:
                call["http_status"] = response.status_code
                if not response.is_success:
                    response.read()
                    record_response(call, response, store, job)
                if response.status_code == 410:
                    call.update(status="failed", error="远端结果已过期")
                    store.update_job(job["id"], status="failed", progress="视频已过期",
                                     error="远端结果已过期，可重新生成。",
                                     request={**request, "remote_failed": True})
                    return
                check_response(response)
                with temporary.open("wb") as f:
                    for chunk in response.iter_bytes():
                        f.write(chunk)
                call["response"] = {"media_bytes": temporary.stat().st_size}
            media.probe(temporary, config.app)
            temporary.replace(target)
        finally:
            temporary.unlink(missing_ok=True)
    store.update_job(job["id"], status="succeeded", progress="视频已保存")
