"""Whole-song listening reports shared by identical uploaded audio files."""
import base64
import hashlib
import subprocess
import time

import httpx

from .call_log import start_call, write_call
from .storage import process_lock, read_json, write_json


def saved_analysis(root, digest):
    path = root / "music-listening" / (digest + ".json")
    return read_json(path) if path.is_file() else None


def analyze_song(config, audio, duration, call_folder=None):
    digest = hashlib.sha256(audio).hexdigest()
    cached = saved_analysis(config.data, digest)
    if cached:
        return cached
    if "gemini" not in config.models:
        return None
    settings = config.model("gemini")
    if not settings["api_key"]:
        return None
    directory = config.data / "music-listening"
    directory.mkdir(parents=True, exist_ok=True)
    while True:
        with process_lock(directory / (digest + ".lock")) as acquired:
            if acquired:
                cached = saved_analysis(config.data, digest)
                if cached:
                    return cached
                report = request_analysis(config, settings, audio, duration, call_folder)
                write_json(directory / (digest + ".json"), report)
                return report
        time.sleep(0.5)


def request_analysis(config, settings, audio, duration, call_folder):
    bitrate = next(rate for rate in (128, 96, 64, 48, 32, 24, 16, 8) if rate * duration < 108000)
    try:
        mp3 = subprocess.run([config.app.ffmpeg, "-v", "error", "-protocol_whitelist", "pipe",
                              "-format_whitelist", "wav,mp3,flac", "-i", "pipe:0", "-map", "0:a:0",
                              "-map_metadata", "-1", "-t", str(duration), "-b:a", f"{bitrate}k", "-f", "mp3", "pipe:1"],
                             input=audio, capture_output=True, check=True, timeout=180).stdout
    except (OSError, subprocess.SubprocessError) as exc:
        raise ValueError("无法为整曲听感分析转换音频，请检查歌曲和 FFmpeg") from exc
    if len(mp3) * 4 / 3 > 19_000_000:
        raise ValueError("听感分析音频超过 Gemini 内联上传上限")
    parts = [{"inline_data": {"mime_type": "audio/mpeg", "data": base64.b64encode(mp3).decode()}},
             {"text": settings["system_prompt"]}]
    url = settings["base_url"].rstrip("/") + "/" + settings["endpoint"].lstrip("/")
    body = {"contents": [{"role": "user", "parts": parts}]}
    trace = None
    if call_folder:
        trace, entry = start_call(call_folder, "gemini", settings["model"], "music-listening",
                                  url, {"json": body}, 1)
        write_call(config, trace, entry)
    began = time.monotonic()
    response = None
    text = ""
    try:
        with httpx.Client(timeout=settings.get("timeout_seconds", 180)) as client:
            response = client.post(url, headers={"x-goog-api-key": settings["api_key"]},
                                   json=body)
        response.raise_for_status()
        candidate = response.json()["candidates"][0]
        if candidate.get("finishReason") != "STOP":
            raise ValueError("Gemini 未完成整曲听感分析")
        text = "\n".join(p["text"] for p in candidate["content"]["parts"] if p.get("text") and not p.get("thought")).strip()
        if not text:
            raise ValueError("Gemini 返回了空的听感分析")
    except httpx.HTTPStatusError as exc:
        raise ValueError(f"Gemini 听感分析 HTTP {exc.response.status_code}，请检查模型配置和额度") from exc
    except (httpx.RequestError, KeyError, IndexError) as exc:
        raise ValueError("Gemini 听感分析未收到有效结果，请重试") from exc
    finally:
        if trace:
            success = bool(text)
            entry.update(status="succeeded" if success else "failed", elapsed_seconds=round(time.monotonic()-began, 3),
                         http_status=response.status_code if response is not None else None,
                         response=text if success else None, error=None if success else "Gemini 整曲听感分析失败")
            write_call(config, trace, entry)
    return {"model": settings["model"], "text": text}
