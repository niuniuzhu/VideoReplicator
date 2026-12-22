import base64
import hashlib
import json
import re
import tempfile
import wave
from array import array
from decimal import Decimal
from pathlib import Path
from typing import Literal

from pydantic import Field, PrivateAttr

# Tests patch videoreplicator.mv.ModelClient.chat_result: keep model calls going through this name.
from .models import ModelClient
from .storage import process_lock, read_json, write_json
from .music_listening import analyze_song
from .mv_reference import model_image_uri
from .mv_clip import vocal_footer, clip_inputs, reference_count, validate_ending, validate_prompt, validate_excluded_images
from .mv_records import extract_frame, get_media, song_bytes, uploaded_frame
from .schema import StrictModel
from .transcripts import transcript_rows


class MVInput(StrictModel):
    _writer_model: str | None = PrivateAttr(default=None)
    _lyric_ranges: list[dict] | None = PrivateAttr(default=None)
    duration: float = Field(gt=0)
    strategy: Literal["classic", "planned", "vision_planned"] = "planned"
    max_shot: float = Field(ge=0.2, le=30)
    listening_version: int = Field(default=1, ge=0)
    instruction: str = Field(max_length=20000)
    images: list[str] = Field(min_length=1, max_length=9)
    pcm: str = Field(min_length=1)
    song_name: str = Field(default="歌曲.wav", max_length=255)
    song_data: str | None = None
    image_names: list[str] = Field(default_factory=list, max_length=9)
    image_asset_ids: list[str | None] = Field(default_factory=list, max_length=9)
    seed: str = Field(default="", pattern=r"^\d{0,20}$")


class MVDirectionInput(StrictModel):
    instruction: str = Field(default="", max_length=20000)
    images: list[str] = Field(default_factory=list, max_length=9)
    image_names: list[str] = Field(default_factory=list, max_length=9)
    image_asset_ids: list[str | None] = Field(default_factory=list, max_length=9)
    song_name: str = Field(default="", max_length=255)
    record_id: str | None = Field(default=None, max_length=100)
    version: int | None = Field(default=None, ge=1)
    listening_version: int | None = Field(default=None, ge=0)


class MVDirection(StrictModel, str_strip_whitespace=True):
    prompt: str = Field(min_length=1, max_length=20000)


def picture_content(config, images, names):
    content = []
    for i, uri in enumerate(images, 1):
        mime, data = uploaded_frame(uri)
        name = names[i-1] if i <= len(names) else ""
        uri = model_image_uri(config.data, mime, data, name)
        content.extend([{"type": "text", "text": config.prompts["picture"].format(number=i)},
                        {"type": "image_url", "image_url": {"url": uri}}])
    return content


def generate_mv_direction(config, request, music, *, call_folder):
    if not (request.instruction.strip() or request.images or music.get("music_listening") or music.get("lyrics")):
        raise ValueError("请先添加参考图或写一句创作方向。")
    if sum(map(len, request.images)) > config.app.max_model_file_mb * 1024**2 * 4 / 3 + 300:
        raise ValueError("参考图总大小超出模型输入上限")
    brief = {"current_direction": request.instruction.strip(), "song_name": request.song_name,
             "picture_count": len(request.images), **music}
    content = [{"type": "text", "text": json.dumps(brief, ensure_ascii=False)},
               *picture_content(config, request.images, request.image_names)]
    settings = {**config.model("rewrite"), "system_prompt": config.prompts["mv-direction"], "retries": 0}
    with tempfile.TemporaryDirectory() as tmp:
        client = ModelClient(config, "rewrite", tmp, settings=settings, call_folder=call_folder)
        try:
            return client.chat_result("mv-direction", content, MVDirection)
        except ValueError as error:
            client.validation_failed(error)
            raise


class ClassicShot(StrictModel):
    start: float = Field(ge=0)
    end: float = Field(gt=0)
    picture: int = Field(ge=1)
    action: str = Field(min_length=1)
    camera: str = Field(min_length=1)


class ClassicBoard(StrictModel):
    shots: list[ClassicShot] = Field(min_length=1)


def format_classic_prompt(board, request, template, sections=None):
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
        if sections:
            section = next((i for i, row in enumerate(sections, 1)
                            if row["start"] <= shot.start and shot.end <= row["end"]), None)
            if section is None:
                raise ValueError(f"镜头 {len(clips)} 跨越剧本段落，请重新生成")
            validate_prompt(prompt, clips[-1], len(request.images))
            clips[-1]["section"] = section
        cursor = end
    if cursor != duration:
        raise ValueError("分镜没有覆盖整首歌曲")
    return clips


class MusicCue(StrictModel):
    song_time: float
    action: str = Field(min_length=1)


class MVShot(StrictModel):
    start: float = Field(ge=0)
    end: float = Field(gt=0)
    picture: int = Field(ge=1)
    entry: Literal["开场", "新镜硬切", "同镜续段"]
    reason: str = Field(min_length=1)
    opening: str = Field(min_length=1)
    ending: str = Field(min_length=1)
    action: str = Field(min_length=1)
    continuity: str = Field(min_length=1)
    cues: list[MusicCue]


class MVBoard(StrictModel):
    shots: list[MVShot] = Field(min_length=1)


class SingingInterval(StrictModel):
    singer: str = Field(min_length=1)
    start: float = Field(ge=0)
    end: float = Field(gt=0)


class ScriptShot(MVShot):
    singing: list[SingingInterval]


class ScriptCutPlan(MVBoard):
    shots: list[ScriptShot] = Field(min_length=1)
    required_cut_times: list[float]


class StoryShot(ScriptShot):
    section_numbers: list[int] = Field(min_length=1, description="本镜呈现的故事段落编号，按原文顺序，从 1 开始")


class StoryCutPlan(ScriptCutPlan):
    shots: list[StoryShot] = Field(min_length=1)


def source_sections(board, shot):
    indices = shot.get("section_numbers") or ([shot["section"]] if shot.get("section") else [])
    return [board["sections"][n-1] for n in indices]


class ContinuityRepair(StrictModel):
    singing: list[SingingInterval] | None = None
    number: int = Field(ge=1)
    opening: str | None = Field(default=None, min_length=1)
    ending: str | None = Field(default=None, min_length=1)
    action: str | None = Field(default=None, min_length=1)
    continuity: str | None = Field(default=None, min_length=1)
    picture: int | None = Field(default=None, ge=1)


class ContinuityReview(StrictModel):
    repairs: list[ContinuityRepair]


class WrittenShot(StrictModel):
    number: int
    prompt: str = Field(min_length=1)


class WrittenBoard(StrictModel):
    shots: list[WrittenShot]


def prepare_shots(board, start, end, limit, image_count):
    cursor = Decimal(str(start))
    prepared = []
    for number, shot in enumerate(board.shots, 1):
        begin, finish = Decimal(str(shot.start)), Decimal(str(shot.end))
        length = finish - begin
        if begin != cursor or not Decimal("0.2") <= length <= Decimal(str(limit)) or finish > Decimal(str(end)):
            raise ValueError("镜头时间必须连续，每镜至少 0.2 秒且符合时长上限")
        if (start == 0 and number == 1) != (shot.entry == "开场"):
            raise ValueError("仅全曲第一镜标记开场")
        if shot.picture > image_count:
            raise ValueError("参考图编号超出范围")
        if isinstance(shot, ScriptShot):
            for interval in shot.singing:
                if not interval.singer.strip() or not Decimal(str(interval.start)) < Decimal(str(interval.end)) <= length:
                    raise ValueError("演唱者或镜内演唱时间范围无效")
        cues = []
        for cue in shot.cues:
            offset = Decimal(str(cue.song_time)) - begin
            if not 0 <= offset < length:
                raise ValueError("音乐落点超出本镜")
            cues.append({"seconds": float(offset), "action": cue.action})
        prepared.append({**shot.model_dump(exclude={"start", "end", "cues"}), "number": number,
                         "duration": float(length), "cues": cues})
        cursor = finish
    if cursor != Decimal(str(end)):
        raise ValueError("分镜没有覆盖整个指定区间")
    return prepared


SHOT_HEADING = re.compile(r"^#{1,6}[^\S\n]*(?:分镜\s*)?\d+[ \t]*(?:\r?\n|$)")


def write_clips(written, plan, image_count):
    if [s.number for s in written.shots] != list(range(1, len(plan.shots) + 1)):
        raise ValueError("提示词镜号与计划不一致")
    clips = []
    for shot, result in zip(plan.shots, written.shots):
        prompt = SHOT_HEADING.sub("", result.prompt.strip()).lstrip()
        refs = [int(n) for n in re.findall(r"<Picture (\d+)>", prompt)]
        if shot.picture not in refs or any(not 1 <= n <= image_count for n in refs):
            raise ValueError("提示词须引用计划指定的参考图，且编号必须有效")
        if isinstance(shot, ScriptShot):
            prompt += "\n" + vocal_footer(shot.singing)
        clips.append({"start": shot.start, "end": shot.end, "picture": shot.picture,
                      "plan": shot.model_dump(exclude={"start", "end", "picture"}), "prompt": prompt})
    return clips


class RewrittenShot(WrittenShot):
    duration_seconds: Decimal = Field(gt=0)


class ScriptRewrittenShot(RewrittenShot):
    singing: list[SingingInterval]


class ReframedShot(ScriptRewrittenShot):
    opening: str = Field(min_length=1, max_length=4000)


def _rewrite_shot_plan(clips):
    plan = []
    for number, shot in enumerate(clips, 1):
        start = Decimal(str(shot["start"]))
        duration = Decimal(str(shot["end"])) - start
        item = {**(shot.get("plan") or {}), "number": number, "duration": float(duration), "picture": shot["picture"]}
        if shot.get("plan"):
            item["cues"] = [{"seconds": float(Decimal(str(c["song_time"])) - start), "action": c["action"]}
                            for c in item.get("cues", [])]
        else:
            item["prompt"] = shot["prompt"]
        plan.append(item)
    return plan


def _rewritten_prompt(result, index, locked, clip, image_count, excluded):
    if result.number != index + 1:
        raise ValueError(f"改写返回了分镜 {result.number}，当前是分镜 {index + 1}")
    if result.duration_seconds != locked:
        raise ValueError(f"改写返回时长 {result.duration_seconds:f} 秒，当前画面总时长为 {locked:f} 秒")
    prose = result.prompt.strip()
    # Legacy prompts may put the shot heading before or after the duration.
    while prose:
        heading = SHOT_HEADING.match(prose)
        if heading:
            prose = prose[heading.end():].lstrip()
            continue
        header = re.match(r"^(?:0(?:\.0+)?\s*[-–—]\s*|时长\s*)(\d+(?:\.\d+)?)\s*(?:s|秒)\s*[:：,，。]\s*", prose, re.I)
        if not header:
            break
        if Decimal(header[1]) != locked:
            raise ValueError("改写提示词的时长与本镜不一致")
        prose = prose[header.end():]
    for start, end in re.findall(r"(\d+(?:\.\d+)?)\s*[-–—]\s*(\d+(?:\.\d+)?)\s*(?:s\b|seconds?\b|秒)", prose, re.I):
        if not Decimal(start) <= Decimal(end) <= locked:
            raise ValueError("改写提示词的时间范围无效")
    for timestamp in re.findall(r"(?<![\d.])(\d+(?:\.\d+)?)\s*(?:s\b|seconds?\b|秒)", prose, re.I):
        if Decimal(timestamp) > locked:
            raise ValueError("改写提示词的时间超出本镜时长")
    validate_prompt(prose, clip, image_count, excluded)
    return f"0–{locked:f}s: {prose}"


def _mv2_writer_context(config, owner, board):
    script_brief = {"sections": board.get("sections", []), "requirements": board.get("requirements", "")}
    selected_references = None
    if owner.startswith("mv2_"):
        try:
            from .mv2_projects import Projects, item
            from .mv2_script import film_brief, picture_subjects
            project = Projects(config.data).read(owner[4:])
            script = item(project["scripts"], board["script_version"])
            boards = [b for b in project.get("boards", []) if b.get("script") == board["script_version"]]
            mv2_board = next((b for b in reversed(boards) if len(b.get("clips", [])) == len(board["clips"])),
                             boards[-1] if boards else None)
            refs = (mv2_board or {}).get("refs") or []
            if script.get("document") and refs:
                script_brief["film"] = film_brief(config.prompts, script["document"], refs)
                subjects = picture_subjects(script["document"], refs)
                bindings = [dict(picture=i, slot=r["name"], subject_type=r.get("subject_type"),
                                 selected_asset=r["asset"]["name"],
                                 **({"subject": subjects[i - 1]} if subjects[i - 1] else {}))
                            for i, r in enumerate(refs, 1)]
                selected_references = {"usage": config.prompts["mv2-board-references"], "pictures": bindings}
            if project.get("song_structure"):
                script_brief["song_structure"] = project["song_structure"]
        except Exception:
            pass
    return script_brief, selected_references


def rewrite_one_clip(config, store, owner, board, index, body, folder):
    current = clip_inputs(board, index)
    clips = board["clips"]
    if clips[index].get("edit_number", 0) != body.expected:
        raise ValueError("此镜已更新，请重新打开")
    plan = _rewrite_shot_plan(clips)
    audio_duration = Decimal(str(current["end"])) - Decimal(str(current["start"]))
    locked = audio_duration + validate_ending(board, index, body.ending_seconds, current)
    plan[index]["duration"] = float(locked)
    excluded = current.get("excluded_images", []) if body.excluded_images is None else body.excluded_images
    count = reference_count(len(current["images"]), body.images, body.image_count, len(board["images"]))
    validate_excluded_images(excluded, count)
    regenerate = bool(getattr(body, "regenerate", False))
    if regenerate:
        # Regenerate this shot from scratch with the same mv-h3-prompt rules and writer context as initial generation.
        listening = board.get("listening") or (board.get("music_listening") or {}).get("text", "")
        brief = {"planned_shots": plan, "music_listening": listening, "number": index + 1}
        if body.ending_seconds:
            brief["duration_seconds"] = float(locked)
            brief["audio_duration_seconds"] = float(audio_duration)
        if "script_version" in board:
            script_brief, selected_references = _mv2_writer_context(config, owner, board)
            brief["script"] = script_brief
            if selected_references:
                brief["selected_references"] = selected_references
        elif (board.get("instruction") or "").strip():
            brief["direction"] = board["instruction"]
    else:
        brief = {"direction": board["instruction"], "planned_shots": plan, "number": index + 1,
                 "duration_seconds": float(locked), "audio_duration_seconds": float(audio_duration),
                 "primary_picture": clips[index]["picture"],
                 "current_prompt": body.prompt if body.prompt is not None else current["prompt"],
                 "rewrite_requirements": body.requirements, "music_listening": (board.get("music_listening") or {}).get("text")}
        if "script_version" in board:
            brief["script_rules"] = config.prompts["mv2-shot-rewrite"]
            brief["board_requirements"] = board.get("requirements", "")
            brief["source_sections"] = source_sections(board, clips[index])
    if excluded:
        brief["removed_pictures"] = excluded
        brief["available_pictures"] = [i for i in range(1, count+1) if i not in excluded]
        brief["reference_instruction"] = "仅使用 available_pictures 中的图号；删去或改写与已移除图片相关的描述，不得再引用 removed_pictures。"
    content = [{"type": "text", "text": json.dumps(brief, ensure_ascii=False)}]
    total_size = 0

    def add_image(label, name, mime, data):
        nonlocal total_size
        if mime not in ("image/png", "image/jpeg", "image/webp"):
            raise ValueError("请选择 PNG、JPEG 或 WebP 图片")
        total_size += len(data)
        if total_size > config.app.max_model_file_mb * 1024**2:
            raise ValueError("本镜参考图和首尾帧总大小超限")
        url = model_image_uri(config.data, mime, data, name)
        content.extend([{"type": "text", "text": label}, {"type": "image_url", "image_url": {"url": url}}])

    for number in range(1, count + 1):
        if number in excluded:
            continue
        if body.images.get(number):
            name = body.images[number].name
            mime, data = uploaded_frame(body.images[number].data)
        else:
            images = board["images"] if number in body.images else current["images"]
            if number > len(images):
                raise ValueError("新增参考图没有对应的整版图")
            image = images[number-1]
            name = image["name"]
            mime, data = get_media(store, owner, image["url"].split("/")[-1])
        add_image(config.prompts["picture"].format(number=number), name, mime, data)
    for frame, label in ((body.first_frame, "首帧（本镜起始画面）"), (body.last_frame, "尾帧（本镜结束画面）")):
        if frame is None:
            continue
        if hasattr(frame, "media_digest"):
            mime, data = get_media(store, owner, frame.media_digest)
        elif hasattr(frame, "job_id"):
            _, data = extract_frame(store, config.app, owner, frame.job_id, frame.edge)
            mime = "image/png"
        else:
            mime, data = uploaded_frame(frame.data)
        add_image(label, getattr(frame, "name", label), mime, data)
    if regenerate:
        return regenerate_clip_content(config, board, index, count, excluded, content, folder)
    return rewrite_clip_content(config, board, index, locked, count, excluded, content, folder,
                                update_description=getattr(body, "update_description", False))


def regenerate_clip_content(config, board, index, count, excluded, content, folder):
    role = "vision" if board["strategy"] == "vision_planned" else "rewrite"
    settings = {**config.model(role), "retries": 0}
    if board.get("writer_model"):
        settings["model"] = board["writer_model"]
    settings["system_prompt"] = config.prompts["mv-h3-prompt"]
    with tempfile.TemporaryDirectory() as tmp:
        client = ModelClient(config, role, tmp, settings=settings, call_folder=folder)
        try:
            result = client.chat_result("mv-h3-prompt", content, WrittenShot)
            if result.number != index + 1:
                raise ValueError(f"提示词返回了分镜 {result.number}，当前是分镜 {index + 1}")
            clip = board["clips"][index]
            prose = SHOT_HEADING.sub("", result.prompt.strip()).lstrip()
            validate_prompt(prose, clip, count, excluded)
            if "script_version" in board or "script" in board:
                singing = [SingingInterval.model_validate(s) for s in (clip.get("plan") or {}).get("singing", [])]
                prose += "\n" + vocal_footer(singing)
            return prose
        except ValueError as error:
            client.validation_failed(error)
            raise


def rewrite_clip_content(config, board, index, locked, count, excluded, content, folder, *, update_description=False):
    role = "vision" if board["strategy"] == "vision_planned" else "rewrite"
    settings = {**config.model(role), "retries": 0}
    if board.get("writer_model"):
        settings["model"] = board["writer_model"]
    settings["system_prompt"] = config.prompts["mv-shot-rewrite"]
    with tempfile.TemporaryDirectory() as tmp:
        client = ModelClient(config, role, tmp, settings=settings, call_folder=folder)
        try:
            scripted = "script_version" in board or "script" in board
            schema = ScriptRewrittenShot if scripted else RewrittenShot
            if update_description:
                schema = ReframedShot
            result = client.chat_result("mv-rewrite-clip", content, schema)
            clip = board["clips"][index]
            prompt = _rewritten_prompt(result, index, locked, clip, count, excluded)
            if scripted:
                duration = Decimal(str(clip["end"])) - Decimal(str(clip["start"]))
                for span in result.singing:
                    if not span.singer.strip() or not Decimal(str(span.start)) < Decimal(str(span.end)) <= duration:
                        raise ValueError("演唱者或镜内演唱时间范围无效")
                prompt += "\n" + vocal_footer(result.singing)
            return (result.opening, prompt) if update_description else prompt
        except ValueError as error:
            client.validation_failed(error)
            raise


def cached_lyrics(config, pcm, asr, frames_per_call, folder):
    directory = config.data / "mv-transcripts"
    directory.mkdir(parents=True, exist_ok=True)
    # Keep recognition inputs and chunk boundaries; transport policy and credentials
    # have no bearing on the words or their timestamps.
    fields = ("base_url", "endpoint", "protocol", "model", "system_prompt", "parameters", "json_mode")
    settings = {k: asr.settings.get(k) for k in fields}
    settings["frames_per_call"] = frames_per_call
    digest = hashlib.sha256(pcm)

    def cache_path(signature):
        key = digest.copy()
        key.update(json.dumps(signature, sort_keys=True).encode())
        return directory / (key.hexdigest() + ".json")

    cache = cache_path(settings)
    if cache.is_file():
        return read_json(cache)
    with process_lock(cache.with_suffix(".lock")) as acquired:
        if cache.is_file():
            return read_json(cache)
        if not acquired:
            raise ValueError("这首歌的歌词正在识别，请在识别完成后生成分镜")
        legacy = cache_path({k: v for k, v in asr.settings.items() if k != "api_key"})
        if legacy.is_file():
            result = read_json(legacy)
            write_json(cache, result)
            return result
        lyrics, timed_lyrics = [], []
        path = folder / "audio.wav"
        for offset in range(0, len(pcm), frames_per_call * 2):
            chunk = pcm[offset:offset + frames_per_call * 2]
            with wave.open(str(path), "wb") as wav:
                wav.setparams((1, 2, 16000, 0, "NONE", ""))
                wav.writeframes(chunk)
            try:
                text = asr.transcribe(path, f"mv-lyrics-{offset // (frames_per_call * 2) + 1}")
            except ValueError as error:
                asr.validation_failed(error)
                raise
            if text.strip():
                lyrics.append(text)
                for row in transcript_rows(asr.last_response, text, len(chunk) / 32000):
                    timed_lyrics.append({**row, "start": row["start"] + offset / 32000,
                                         "end": row["end"] + offset / 32000})
        write_json(cache, [lyrics, timed_lyrics])
        return lyrics, timed_lyrics


def song_lyrics(config, pcm, folder, call_folder=None):
    asr = ModelClient(config, "asr", folder, settings={**config.model("asr"), "retries": 0}, call_folder=call_folder)
    frames_per_call = min(int(float(asr.settings.get("max_duration_seconds", 300)) * 16000),
                          (config.app.max_model_file_mb * 1024**2 - 44) // 2)
    if frames_per_call < 1:
        raise ValueError("ASR 配置的单次时长上限无效")
    return cached_lyrics(config, pcm, asr, frames_per_call, folder)


def generate_mv_prompt(config, request, *, call_folder=None, planning_range=None, listening_text=None,
                       reference_bindings=None, script_brief=None, transcript=None):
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
        lyrics, timed_lyrics = transcript if transcript is not None else song_lyrics(config, pcm, folder, call_folder)
        request._lyric_ranges = timed_lyrics
        # Compare mean amplitude in 100 ms windows to locate prominent accents.
        samples = array("h", pcm)
        levels = [sum(map(abs, samples[i:i + 1600])) / len(samples[i:i + 1600])
                  for i in range(0, len(samples), 1600)]
        rises = [(levels[i] - levels[i-1], i) for i in range(1, len(levels)) if levels[i] > levels[i-1]]
        accents = sorted(i / 10 for _, i in sorted(rises, reverse=True)[:max(12, round(request.duration / 2))])
        start, end = planning_range or (0, request.duration)
        brief = {"duration_seconds": request.duration, "max_shot_seconds": request.max_shot,
                 "plan_from": start, "plan_until": end, "lyric_ranges": timed_lyrics, "accent_times_seconds": accents}
        # Timed lyrics carry the same words; the plain text goes only when there are no ranges.
        if not timed_lyrics:
            brief["lyrics"] = "\n".join(lyrics)
        if request.instruction.strip():
            brief["direction"] = request.instruction
        if script_brief:
            brief["script"] = script_brief
        if reference_bindings:
            brief["selected_references"] = {"usage": config.prompts["mv2-board-references"],
                                            "pictures": reference_bindings}
        return generate_from_brief(config, request, brief, folder, call_folder=call_folder, listening_text=listening_text)


def generate_from_brief(config, request, brief, folder, *, call_folder=None, listening_text=None):
    if listening_text is None and request.listening_version:
        audio, _ = song_bytes(request, config.app.max_upload_mb)
        analysis = analyze_song(config, audio, request.duration, call_folder, version=request.listening_version)
        listening_text = analysis["text"] if analysis else None
    if listening_text:
        brief = {**brief, "music_listening": listening_text}
    else:
        request.listening_version = 0
    images = picture_content(config, request.images, request.image_names)

    role = "vision" if request.strategy == "vision_planned" else "rewrite"

    def stage(tag, brief, schema, validate):
        settings = {**config.model(role), "retries": 0}
        request._writer_model = settings["model"]
        settings["system_prompt"] = config.prompts[tag]
        client = ModelClient(config, role, folder, settings=settings, call_folder=call_folder)
        content = [{"type": "text", "text": json.dumps(brief, ensure_ascii=False)}, *images]
        try:
            result = client.chat_result(tag, content, schema)
            return result, validate(result)
        except ValueError as error:
            client.validation_failed(error)
            raise

    if request.strategy == "classic":
        _, clips = stage("mv-storyboard", brief, ClassicBoard, lambda board: format_classic_prompt(
            board, request, config.prompts["mv_shot"], brief.get("script", {}).get("sections")))
        return clips

    script = brief.get("script")

    story = bool(script and "start" not in script["sections"][0])

    def prepare_plan(plan):
        prepared = prepare_shots(plan, brief["plan_from"], brief["plan_until"],
                                 request.max_shot, len(request.images))
        if script:
            if set(plan.required_cut_times).difference(shot.start for shot in plan.shots):
                raise ValueError("切镜计划未落实剧本指定的硬切时点")
            for shot, row in zip(plan.shots, prepared):
                if story:
                    numbers = shot.section_numbers
                    if sorted(set(numbers)) != numbers or min(numbers) < 1 or max(numbers) > len(script["sections"]):
                        raise ValueError("镜头引用的剧本段落编号无效")
                else:
                    numbers = [n for n, section in enumerate(script["sections"], 1)
                               if section["start"] < shot.end and shot.start < section["end"]]
                row.update(start=shot.start, end=shot.end, section_numbers=numbers)
            if story and len({n for row in prepared for n in row["section_numbers"]}) != len(script["sections"]):
                raise ValueError("分镜规划未覆盖完整剧本")
        return prepared

    plan, prepared = stage("mv-cut-plan", brief, StoryCutPlan if story else ScriptCutPlan if script else MVBoard, prepare_plan)
    if script:
        review_brief = {"shots": prepared, "sections": script["sections"],
                        "requirements": script.get("requirements", ""),
                        "references": brief.get("selected_references", {}),
                        "music_listening": listening_text, "lyric_ranges": brief.get("lyric_ranges", [])}

        def apply_repairs(review):
            changed = list(plan.shots)
            seen = set()
            for repair in review.repairs:
                if repair.number > len(changed) or repair.number in seen:
                    raise ValueError("连戏复核返回无效或重复的镜号")
                seen.add(repair.number)
                fields = repair.model_dump(exclude={"number"}, exclude_none=True)
                original = changed[repair.number - 1]
                changed[repair.number - 1] = type(original).model_validate({**original.model_dump(), **fields})
            revised = plan.model_copy(update={"shots": changed})
            return revised, prepare_plan(revised)

        _, (plan, prepared) = stage("mv2-continuity", review_brief, ContinuityReview, apply_repairs)
    writer_brief = {"planned_shots": prepared, "music_listening": brief.get("music_listening", "")}
    if request.instruction.strip():
        writer_brief["direction"] = request.instruction
    if script:
        writer_brief["script"] = {key: value for key, value in script.items() if key != "rules"}
    if "selected_references" in brief:
        writer_brief["selected_references"] = brief["selected_references"]
    _, clips = stage("mv-h3-prompt", writer_brief, WrittenBoard,
                     lambda board: write_clips(board, plan, len(request.images)))
    if script:
        for clip, row in zip(clips, prepared):
            clip["section_numbers"] = row["section_numbers"]
    return clips
