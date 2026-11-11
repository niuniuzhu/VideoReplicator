import base64
import hashlib
import io
import json
import re
import tempfile
import wave
from array import array
from decimal import Decimal
from pathlib import Path

from pydantic import Field

from .models import ModelClient
from .schema import StrictModel
from .transcripts import transcript_rows
from .storage import identifier, now


class MVInput(StrictModel):
    duration: float = Field(gt=0)
    max_shot: float = Field(ge=0.2, le=30)
    instruction: str = Field(max_length=20000)
    images: list[str] = Field(min_length=1, max_length=9)
    pcm: str = Field(min_length=1)
    song_name: str = Field(default="歌曲.wav", max_length=255)
    song_data: str | None = None
    image_names: list[str] = Field(default_factory=list, max_length=9)
    seed: str = Field(default="", pattern=r"^\d{0,20}$")


def save_version(store, record_id, request, clips, max_upload_mb):
    """Commit the record, original media and immutable generation result together."""
    if request.song_data:
        if len(request.song_data) > (max_upload_mb * 1024**2 + 2) // 3 * 4:
            raise ValueError("歌曲超过上传大小上限")
        audio = base64.b64decode(request.song_data, validate=True)
        mime = {".mp3": "audio/mpeg", ".wav": "audio/wav", ".flac": "audio/flac"}.get(
            Path(request.song_name).suffix.lower())
        if not mime or not audio:
            raise ValueError("无效的歌曲文件")
    else:
        stream = io.BytesIO()
        with wave.open(stream, "wb") as wav:
            wav.setparams((1, 2, 16000, 0, "NONE", ""))
            wav.writeframes(base64.b64decode(request.pcm, validate=True))
        audio, mime = stream.getvalue(), "audio/wav"
    stamp = now()
    with store.connect() as con:
        con.execute("BEGIN IMMEDIATE")
        if record_id is None:
            record_id = identifier("mv")
            name = Path(request.song_name).stem.strip() or "MV 制作"
            con.execute("INSERT INTO mv_records VALUES (?,?,?)", (record_id, name, stamp))
        elif not con.execute("SELECT 1 FROM mv_records WHERE id=?", (record_id,)).fetchone():
            raise KeyError("MV 制作记录已删除")

        def save_media(data, media_type, name):
            digest = hashlib.sha256(data).hexdigest()
            con.execute("INSERT OR IGNORE INTO mv_media VALUES (?,?,?,?)", (record_id, digest, media_type, data))
            return {"name": name, "url": f"/api/mv/records/{record_id}/media/{digest}"}

        song = save_media(audio, mime, request.song_name)
        images = []
        for i, uri in enumerate(request.images):
            header, encoded = uri.split(",", 1)
            name = request.image_names[i] if i < len(request.image_names) else f"参考图 {i+1}"
            images.append(save_media(base64.b64decode(encoded, validate=True), header[5:-7], name))
        number = con.execute("SELECT COALESCE(MAX(number),0)+1 FROM mv_versions WHERE record_id=?",
                             (record_id,)).fetchone()[0]
        snapshot = {"song": song, "images": images, "instruction": request.instruction,
                    "duration": request.duration, "max_shot": request.max_shot, "seed": request.seed,
                    "clips": clips, "prompt": "\n".join(c["prompt"] for c in clips)}
        con.execute("INSERT INTO mv_versions VALUES (?,?,?,?)",
                    (record_id, number, stamp, json.dumps(snapshot, ensure_ascii=False)))
    return {"record_id": record_id, "number": number, **snapshot}


class MVShot(StrictModel):
    start: float = Field(ge=0)
    end: float = Field(gt=0)
    picture: int = Field(ge=1)
    action: str = Field(min_length=1)
    camera: str = Field(min_length=1)


class MVBoard(StrictModel):
    shots: list[MVShot] = Field(min_length=1)


def format_prompt(board, request, template):
    cursor = Decimal(0)
    duration = Decimal(str(request.duration))
    limit = Decimal(str(request.max_shot))
    clips = []
    for shot in board.shots:
        start, end = Decimal(str(shot.start)), Decimal(str(shot.end))
        if start != cursor or not start < end <= duration or end - start > limit:
            raise ValueError("镜头必须连续，且不能超过歌曲总时长或每段分镜最长时间")
        if shot.picture > len(request.images):
            raise ValueError("镜头引用了未添加的参考图")
        prompt = template.format(start=start, end=end, picture=shot.picture,
                                 action=shot.action.strip(), camera=shot.camera.strip())
        clips.append({"start": shot.start, "end": shot.end, "picture": shot.picture, "prompt": prompt})
        cursor = end
    if cursor != duration:
        raise ValueError("分镜没有覆盖整首歌曲")
    return clips


def generate_mv_prompt(config, request):
    if request.duration > config.app.max_duration_seconds:
        raise ValueError(f"歌曲时长超过当前配置的 {config.app.max_duration_seconds:g} 秒上限")
    total = sum(map(len, request.images))
    if total > config.app.max_model_file_mb * 1024 * 1024 * 4 / 3 + 300:
        raise ValueError("参考图总大小超出模型输入上限")
    for uri in request.images:
        if not re.fullmatch(r"data:image/(?:png|jpeg|webp);base64,[A-Za-z0-9+/]+=*", uri):
            raise ValueError("参考图格式无效")
    if len(request.pcm) > 4 * ((round(request.duration * 16000) * 2 + 4) // 3):
        raise ValueError("音频数据与歌曲时长不一致")
    pcm = base64.b64decode(request.pcm, validate=True)
    if abs(len(pcm) / 32000 - request.duration) > 1 / 16000 or not pcm or len(pcm) % 2:
        raise ValueError("音频数据与歌曲时长不一致")
    with tempfile.TemporaryDirectory() as tmp:
        folder = Path(tmp)
        asr = ModelClient(config, "asr", folder)
        frames_per_call = min(int(float(asr.settings.get("max_duration_seconds", 300)) * 16000),
                              (config.app.max_model_file_mb * 1024**2 - 44) // 2)
        if frames_per_call < 1:
            raise ValueError("ASR 配置的单次时长上限无效")
        lyrics, timed_lyrics = [], []
        path = folder / "audio.wav"
        for offset in range(0, len(pcm), frames_per_call * 2):
            chunk = pcm[offset:offset + frames_per_call * 2]
            with wave.open(str(path), "wb") as wav:
                wav.setparams((1, 2, 16000, 0, "NONE", ""))
                wav.writeframes(chunk)
            text = asr.transcribe(path, f"mv-lyrics-{offset // (frames_per_call * 2) + 1}")
            if text.strip():
                lyrics.append(text)
                for row in transcript_rows(asr.last_response, text, len(chunk) / 32000):
                    timed_lyrics.append({**row, "start": row["start"] + offset / 32000,
                                         "end": row["end"] + offset / 32000})
        # Compare mean amplitude in 100 ms windows to locate prominent accents.
        samples = array("h", pcm)
        levels = [sum(map(abs, samples[i:i + 1600])) / len(samples[i:i + 1600])
                  for i in range(0, len(samples), 1600)]
        rises = [(levels[i] - levels[i-1], i) for i in range(1, len(levels)) if levels[i] > levels[i-1]]
        accents = sorted(i / 10 for _, i in sorted(rises, reverse=True)[:max(12, round(request.duration / 2))])
        settings = config.model("rewrite")
        settings["system_prompt"] = config.prompts["mv_storyboard"]
        client = ModelClient(config, "rewrite", folder, settings=settings)
        brief = {"duration_seconds": request.duration, "max_shot_seconds": request.max_shot,
                 "direction": request.instruction, "lyrics": "\n".join(lyrics), "lyric_ranges": timed_lyrics,
                 "accent_times_seconds": accents}
        content = [{"type": "text", "text": json.dumps(brief, ensure_ascii=False)}]
        for i, uri in enumerate(request.images, 1):
            content.extend([{"type": "text", "text": config.prompts["picture"].format(number=i)},
                            {"type": "image_url", "image_url": {"url": uri}}])
        for attempt in range(2):
            client.last_response = None
            try:
                return format_prompt(client.chat_result("mv-storyboard", content, MVBoard), request, config.prompts["mv_shot"])
            except ValueError as error:
                client.validation_failed(error)
                if attempt or not client.last_response:
                    raise
                content.append({"type": "text", "text": config.prompts["mv_retry"].format(error=str(error)[:500])})
