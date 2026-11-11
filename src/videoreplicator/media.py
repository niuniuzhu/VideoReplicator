import base64
import hashlib
import json
import math
from pathlib import Path
import subprocess
import time
from urllib.parse import urlsplit

import httpx


def run(command, timeout=180):
    try:
        result = subprocess.run(command, capture_output=True, timeout=timeout,
                                creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
    except FileNotFoundError as exc:
        raise ValueError(f"找不到 {command[0]}，请安装 FFmpeg 并配置路径") from exc
    except subprocess.TimeoutExpired as exc:
        raise ValueError("视频处理超时") from exc
    if result.returncode:
        raise ValueError("视频处理失败：" + result.stderr.decode("utf-8", errors="replace")[-1500:])
    return result.stdout


def probe(path, app):
    raw = run([app.ffprobe, "-v", "error", "-protocol_whitelist", "file,pipe", "-show_format", "-show_streams",
               "-of", "json", str(path)])
    data = json.loads(raw)
    video = next((s for s in data.get("streams", []) if s["codec_type"] == "video"
                  and not s.get("disposition", {}).get("attached_pic")), None)
    if not video:
        raise ValueError("文件不包含可读取的视频轨道")
    duration = float(data.get("format", {}).get("duration") or video.get("duration") or 0)
    if not math.isfinite(duration) or duration <= 0 or duration > app.max_duration_seconds:
        raise ValueError(f"视频时长必须在 0–{app.max_duration_seconds:g} 秒之间")
    return {"duration": duration, "width": video["width"], "height": video["height"],
            "has_audio": any(s["codec_type"] == "audio" for s in data["streams"]),
            "codec": video.get("codec_name"), "size": Path(path).stat().st_size}


def copy_stream(source, destination, limit):
    digest, size = hashlib.sha256(), 0
    with Path(destination).open("wb") as target:
        while block := source.read(1024 * 1024):
            size += len(block)
            if size > limit:
                raise ValueError("视频文件超过配置的大小上限")
            target.write(block)
            digest.update(block)
    if not size:
        raise ValueError("视频文件为空")
    return digest.hexdigest()


def is_video_url(url):
    parsed = urlsplit(url)
    return parsed.scheme in ("http", "https") and bool(parsed.netloc) and not parsed.username


def download(url, destination, limit):
    if not is_video_url(url):
        raise ValueError("只支持无内嵌凭据的 HTTP(S) 视频直链")
    size, digest, started = 0, hashlib.sha256(), time.monotonic()
    with httpx.Client(follow_redirects=True, max_redirects=5, timeout=60) as client:
        with client.stream("GET", url) as response:
            response.raise_for_status()
            if int(response.headers.get("content-length", 0)) > limit:
                raise ValueError("视频文件超过配置的大小上限")
            with Path(destination).open("wb") as f:
                for block in response.iter_bytes(1024 * 1024):
                    size += len(block)
                    if size > limit or time.monotonic() - started > 900:
                        raise ValueError("下载超出大小或时间限制")
                    f.write(block)
                    digest.update(block)
    if not size:
        raise ValueError("下载结果为空")
    return digest.hexdigest()


def ffmpeg_input(path, app, start=0):
    return [app.ffmpeg, "-hide_banner", "-loglevel", "error", "-nostdin", "-y",
            "-ss", str(start), "-protocol_whitelist", "file,pipe", "-i", str(path)]


def motion_tail(path, app):
    duration = float(run([app.ffprobe, "-v", "error", "-select_streams", "v:0", "-show_entries",
                          "stream=duration", "-of", "csv=p=0", str(path)]).strip())
    return run(ffmpeg_input(path, app, max(0, duration - 1)) + [
        "-map", "0:v:0", "-an", "-t", "1", "-c:v", "libx264", "-pix_fmt", "yuv420p",
        "-movflags", "frag_keyframe+empty_moov+default_base_moof", "-bf", "0", "-f", "mp4", "pipe:1"])


def video_clip(path, output, app, start, duration):
    width = app.video_width - app.video_width % 2
    run(ffmpeg_input(path, app, start) + ["-t", str(duration), "-map", "0:v:0", "-an",
        "-vf", f"scale={width}:-2,fps={app.video_fps}", "-c:v", "libx264", "-preset", "veryfast",
        "-crf", "26", "-pix_fmt", "yuv420p", "-movflags", "+faststart", str(output)])


def audio_clip(path, output, app, start, duration):
    run(ffmpeg_input(path, app, start) + ["-t", str(duration), "-vn", "-map", "0:a:0",
        "-ac", "1", "-ar", "16000", "-c:a", "pcm_s16le", str(output)])


def frame(path, output, app, timestamp):
    run(ffmpeg_input(path, app, timestamp) + ["-frames:v", "1", "-vf", "scale=768:-2", str(output)])
    if not Path(output).is_file():
        raise ValueError("无法提取关键帧")


def data_uri(path, mime, limit_mb):
    if Path(path).stat().st_size > limit_mb * 1024 * 1024:
        raise ValueError("完整媒体超过模型输入大小限制，请使用更短视频、降低分辨率或调整大小上限；不会自动分段")
    return f"data:{mime};base64," + base64.b64encode(Path(path).read_bytes()).decode("ascii")
