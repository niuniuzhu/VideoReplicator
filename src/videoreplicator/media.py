import base64
import hashlib
import json
import math
import os
from pathlib import Path
import shutil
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


def placeholder_clip(folder, index, duration, app, image=None, size=(1280, 720)):
    """A silent stand-in for a shot without footage: its reference still, or black."""
    width, height = (value + value % 2 for value in size)
    source = (["-loop", "1", "-framerate", "30", "-i", str(image)] if image
              else ["-f", "lavfi", "-i", f"color=c=black:s={width}x{height}:r=30"])
    dest = folder / f"placeholder-{index}.mp4"
    run([app.ffmpeg, "-v", "error", "-nostdin", "-y", *source, "-f", "lavfi", "-i", "anullsrc=r=48000:cl=stereo",
         "-t", f"{duration:.3f}", "-map", "0:v:0", "-map", "1:a:0", "-vf",
         f"scale={width}:{height}:force_original_aspect_ratio=decrease,pad={width}:{height}:(ow-iw)/2:(oh-ih)/2,"
         "setsar=1,fps=30,format=yuv420p",
         "-c:v", "libx264", "-preset", "veryfast", "-crf", "20", "-c:a", "aac", "-ac", "2", "-ar", "48000",
         str(dest)], timeout=600)
    return dest


def trim_clip(path, folder, index, start, duration, app):
    """Part of a take, start..start+duration seconds in. A take that ends sooner holds its last
    frame and goes silent, as the shot plays on the timeline."""
    info = probe(path, app)
    width, height = (info[k] + info[k] % 2 for k in ("width", "height"))
    start = min(start, max(0, info["duration"] - 0.05))  # past the end: the last frame
    command = ffmpeg_input(path, app, start)
    audio = "0:a:0"
    if not info["has_audio"]:
        command += ["-f", "lavfi", "-i", "anullsrc=r=48000:cl=stereo"]
        audio = "1:a:0"
    dest = folder / f"trim-{index}.mp4"
    run(command + ["-t", f"{duration:.3f}", "-map", "0:v:0", "-map", audio, "-vf",
        f"tpad=stop_mode=clone:stop_duration={duration:.3f},"
        f"scale={width}:{height}:force_original_aspect_ratio=decrease,pad={width}:{height}:(ow-iw)/2:(oh-ih)/2,"
        "setsar=1,fps=30,format=yuv420p", "-af", "apad",
        "-c:v", "libx264", "-preset", "veryfast", "-crf", "17", "-c:a", "aac", "-ac", "2", "-ar", "48000",
        str(dest)], timeout=600)
    return dest


def join_clips(paths, folder, app):
    """Build one downloadable MP4 inside an export-specific temporary directory."""
    streams = []
    inputs = []
    for i, path in enumerate(paths):
        local = folder / f"clip-{i}.mp4"
        try:
            os.link(path, local)
        except OSError:
            shutil.copyfile(path, local)
        inputs.append(local)
        info = json.loads(run([app.ffprobe, "-v", "error", "-show_streams", "-show_data_hash",
                               "sha256", "-of", "json", str(local)]))
        streams.append(info["streams"])

    output = folder / "sequence.mp4"
    def concatenate(files, video_options=()):
        manifest = folder / "clips.txt"
        manifest.write_text("".join(f"file '{file.name}'\n" for file in files), encoding="ascii")
        run([app.ffmpeg, "-v", "error", "-nostdin", "-y", "-f", "concat", "-safe", "1",
             "-i", str(manifest), "-map", "0:v:0", "-map", "0:a:0?", "-c", "copy",
             *video_options, "-movflags", "+faststart", str(output)], timeout=900)

    fields = ("codec_type", "codec_name", "profile", "level", "extradata_hash", "width", "height",
              "pix_fmt", "sample_aspect_ratio", "avg_frame_rate", "time_base", "sample_rate",
              "channel_layout", "channels", "color_range", "color_space", "color_transfer", "color_primaries",
              "side_data_list")
    signatures = [[tuple(track.get(k) for k in fields) for track in tracks] for tracks in streams]
    if all(signature == signatures[0] for signature in signatures):
        try:
            concatenate(inputs)
            return output
        except ValueError:
            pass  # Retry with uniform tracks when the MP4 muxer rejects stream copy.

    # H.264 can carry each shot's parameter sets in-band (avc3). Its nominal
    # frame rate may vary between shots. The concat demuxer still requires
    # matching stream time bases, so rescale timestamps before joining.
    def remux_signature(track):
        ignored = {"extradata_hash", "avg_frame_rate", "time_base"} if track["codec_type"] == "video" else set()
        return tuple(track.get(k) for k in fields if k not in ignored)

    layout = [remux_signature(t) for t in streams[0]]
    if ([t["codec_type"] for t in streams[0]] in (["video"], ["video", "audio"])
            and streams[0][0]["codec_name"] == "h264"
            and all([remux_signature(t) for t in tracks] == layout for tracks in streams)):
        remuxed = []
        try:
            for i, source in enumerate(inputs):
                dest = folder / f"remux-{i}.mp4"
                run(ffmpeg_input(source, app) + ["-map", "0:v:0", "-map", "0:a:0?", "-c", "copy",
                    "-video_track_timescale", "90000", str(dest)], timeout=900)
                remuxed.append(dest)
            concatenate(remuxed, ("-tag:v", "avc3"))
            return output
        except ValueError:
            pass  # Fall back to encoding for inputs the muxer cannot represent.

    first = next(track for track in streams[0] if track["codec_type"] == "video")
    width, height = (first[k] + first[k] % 2 for k in ("width", "height"))
    has_audio = any(t["codec_type"] == "audio" for tracks in streams for t in tracks)
    normalized = []
    for i, (source, tracks) in enumerate(zip(inputs, streams)):
        command = ffmpeg_input(source, app)
        video = next(t for t in tracks if t["codec_type"] == "video")
        duration = video.get("duration") or probe(source, app)["duration"]
        if has_audio:
            audio = "0:a:0"
            if not any(t["codec_type"] == "audio" for t in tracks):
                command += ["-f", "lavfi", "-i", "anullsrc=r=48000:cl=stereo"]
                audio = "1:a:0"
            command += ["-map", audio, "-af", "apad", "-c:a", "aac", "-ac", "2", "-ar", "48000"]
        dest = folder / f"uniform-{i}.mp4"
        run(command + ["-t", str(duration), "-map", "0:v:0", "-vf",
            f"scale={width}:{height}:force_original_aspect_ratio=decrease,pad={width}:{height}:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=30",
            "-c:v", "libx264", "-preset", "veryfast", "-crf", "17", "-pix_fmt", "yuv420p", str(dest)], timeout=900)
        normalized.append(dest)
    concatenate(normalized)
    return output


def junction_preview(paths, folder, app):
    inputs, filters, lengths = [], [], []
    for i, path in enumerate(paths):
        info = probe(path, app)
        frames = json.loads(run([app.ffprobe, "-v", "error", "-select_streams", "v:0", "-show_frames",
                                 "-show_entries", "frame=best_effort_timestamp_time", "-of", "json", str(path)]))["frames"]
        times = [float(frame["best_effort_timestamp_time"]) for frame in frames]
        if not times:
            raise ValueError("接点预览需要两段都有可解码的视频帧")
        duration = info["duration"]
        length = min(3, duration)
        start = duration - length if i == 0 else 0
        inputs += ["-protocol_whitelist", "file,pipe", "-i", str(path)]
        if i == 0:
            width, height = (info[k] + info[k] % 2 for k in ("width", "height"))
            # Keep the image already on screen at the start of the three-second window.
            first = max((n for n, t in enumerate(times) if t <= start), default=0)
            trim = f"trim=start_frame={first}"
            left_count = len(times) - first
            offset = -start
        else:
            trim = f"trim=end={length:.6f}"
            offset = lengths[0]
        filters.append(f"[{i}:v:0]{trim},settb=AVTB,setpts=max(0\\,PTS+({offset:.6f})/TB),"
                       f"scale={width}:{height}:force_original_aspect_ratio=decrease,"
                       f"pad={width}:{height}:(ow-iw)/2:(oh-ih)/2,setsar=1,format=yuv420p[v{i}]")
        audio = (f"[{i}:a:0]aresample=48000:async=1:first_pts=0" if info["has_audio"]
                 else "anullsrc=r=48000:cl=stereo")
        filters.append(f"{audio},aformat=channel_layouts=stereo,apad,"
                       f"atrim=start={start:.6f}:duration={length:.6f},asetpts=PTS-STARTPTS[a{i}]")
        lengths.append(length)
    filters.extend(["[v0][v1]interleave=nb_inputs=2:duration=longest[v]", "[a0][a1]concat=n=2:v=0:a=1[a]"])
    output = folder / "junction.mp4"
    run([app.ffmpeg, "-v", "error", "-nostdin", *inputs, "-filter_complex", ";".join(filters),
         "-map", "[v]", "-map", "[a]", "-c:v", "libx264", "-preset", "veryfast", "-bf", "0",
         "-fps_mode", "vfr", "-enc_time_base:v", "1:1000000", "-c:a", "aac", "-movflags", "+faststart", str(output)])
    pts = run([app.ffprobe, "-v", "error", "-select_streams", "v:0", "-show_entries", "packet=pts_time",
               "-of", "csv=p=0", str(output)]).splitlines()
    if not 0 < left_count < len(pts):
        raise ValueError("无法测量接点的两帧")
    return output.read_bytes(), (float(pts[left_count]) - float(pts[left_count-1])) * 1000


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
