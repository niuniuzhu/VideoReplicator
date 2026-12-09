"""Whole-song listening reports shared by identical uploaded audio files."""
import base64
import hashlib
import subprocess
import time

import httpx

from .call_log import start_call, write_call
from .storage import process_lock, read_json, write_json


def report_path(root, digest, version):
    directory = root / "music-listening"
    return directory / (digest + ".json") if version == 1 else directory / digest / f"{version}.json"


def report_versions(root, digest):
    directory = root / "music-listening" / digest
    versions = [1] if report_path(root, digest, 1).exists() else []
    return versions + sorted(int(p.stem) for p in directory.glob("*.json") if p.stem.isdigit())


def saved_analysis(root, digest, version=1):
    path = report_path(root, digest, version)
    return read_json(path) if path.is_file() else None


def analyze_song(config, audio, duration, call_folder=None, *, version=1, regenerate=False):
    digest = hashlib.sha256(audio).hexdigest()
    cached = saved_analysis(config.data, digest, version)
    if version > 1 and not cached:
        raise ValueError("所选听感版本不属于这首歌曲")
    if cached and not regenerate:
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
                if cached and not regenerate:
                    return cached
                report = request_analysis(config, settings, audio, duration, call_folder)
                versions = report_versions(config.data, digest)
                number = max(versions, default=0) + 1
                report["version"] = number
                path = report_path(config.data, digest, number)
                path.parent.mkdir(parents=True, exist_ok=True)
                write_json(path, report)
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
    # A busy model answers 429/5xx; the same request usually succeeds a little later.
    for attempt in range(1, len(RETRY_DELAYS) + 2):
        try:
            text = _listen_once(config, settings, url, body, call_folder, attempt)
            break
        except _Busy as busy:
            if attempt > len(RETRY_DELAYS):
                raise ValueError(f"Gemini 听感分析 HTTP {busy.status}，模型繁忙，请稍后重试") from busy
            time.sleep(RETRY_DELAYS[attempt - 1])
    return {"model": settings["model"], "text": text}


RETRY_DELAYS = (5, 20)
BUSY = {429, 500, 502, 503, 504}


class _Busy(Exception):
    def __init__(self, status):
        super().__init__(f"HTTP {status}")
        self.status = status


def _listen_once(config, settings, url, body, call_folder, attempt):
    trace = None
    if call_folder:
        trace, entry = start_call(call_folder, "gemini", settings["model"], "music-listening",
                                  url, {"json": body}, attempt)
        write_call(config, trace, entry)
    began = time.monotonic()
    response = None
    text = ""
    try:
        with httpx.Client(timeout=settings.get("timeout_seconds", 180)) as client:
            response = client.post(url, headers={"x-goog-api-key": settings["api_key"]},
                                   json=body)
        if response.status_code in BUSY:
            raise _Busy(response.status_code)
        response.raise_for_status()
        candidate = response.json()["candidates"][0]
        if candidate.get("finishReason") != "STOP":
            raise ValueError("Gemini 未完成整曲听感分析")
        text = "\n".join(p["text"] for p in candidate["content"]["parts"] if p.get("text") and not p.get("thought")).strip()
        if not text:
            raise ValueError("Gemini 返回了空的听感分析")
    except httpx.HTTPStatusError as exc:
        raise ValueError(f"Gemini 听感分析 HTTP {exc.response.status_code}，请检查模型配置和额度") from exc
    except httpx.TimeoutException as exc:
        raise ValueError("Gemini 听感分析超时，可在配置中调大 models.gemini.timeout_seconds 后重试") from exc
    except (httpx.RequestError, KeyError, IndexError) as exc:
        raise ValueError("Gemini 听感分析未收到有效结果，请重试") from exc
    finally:
        if trace:
            success = bool(text)
            entry.update(status="succeeded" if success else "failed", elapsed_seconds=round(time.monotonic()-began, 3),
                         http_status=response.status_code if response is not None else None,
                         response=text if success else None, error=None if success else "Gemini 整曲听感分析失败")
            write_call(config, trace, entry)
    return text
