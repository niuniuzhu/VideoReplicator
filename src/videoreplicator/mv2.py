"""Step-based MV projects with immutable scripts, asset files and storyboard snapshots."""
import base64
import io
import json
import random
import re
import shutil
import time
from threading import Lock
from types import SimpleNamespace
from concurrent.futures import ThreadPoolExecutor, as_completed
from decimal import Decimal
from pathlib import Path
from typing import Literal
from uuid import UUID, uuid4

from fastapi import APIRouter
from fastapi.responses import FileResponse, JSONResponse, Response
from PIL import Image, UnidentifiedImageError
from pydantic import BaseModel, Field

from . import media, mv_records
from .config import current as current_config
# Tests patch videoreplicator.mv2.ModelClient and the names imported from .mv by this module path:
# keep these model calls here, or update every patch() in tests/ together.
from .models import ModelClient
from .music_listening import request_analysis
from .mv import MVInput, generate_mv_prompt, picture_content, rewrite_clip_content, song_lyrics, source_sections
from .mv2_projects import ProjectBusy, Projects, cut_label, adapt_for_display, item, load, requested_slot_version, set_picture, slot_indices
from .mv_clip import sync_vocal_revision, validate_prompt
from .mv_records import uploaded_frame
from .mv2_formats import (AUTO, FormatKey, batch_model, direction_format, direction_prompt, direction_rules, format_of, formats,
                          pick_model, pick_prompt, public_formats, stored_direction, PICK_SECTIONS)
from .mv2_frames import FRAME_RATIOS, first_frame_request
from .mv2_song import analyze_structure
from .mv2_script import (bible_prompt, board_rules, derive_references, document_text, edited_document, film_brief,
                         picture_subjects, public_fields, reference_prompt, variant_prompt, write_script)
from .storage import now, read_json, write_json


class Name(BaseModel):
    name: str = Field(min_length=1, max_length=255)


class Upload(Name):
    data: str


DIRECTION_COUNT = 6
IMAGE_SIZES = {"16:9": "1536x864", "9:16": "864x1536", "1:1": "1024x1024"}


class SlotRequest(Name):
    reference: int | None = Field(default=None, ge=1, le=9)
    asset: UUID | None = None
    description: str = Field(default="", max_length=4000)
    script: int | None = Field(default=None, ge=1)


class DirectionRequest(BaseModel):
    instruction: str = Field(default="", max_length=20000)

class DirectionsRequest(DirectionRequest):
    count: int = Field(default=3, ge=1, le=DIRECTION_COUNT)
    format: FormatKey | Literal["auto"] = AUTO


class DirectionIds(BaseModel):
    ids: list[UUID] = Field(min_length=1, max_length=500)


class DraftRequest(BaseModel):
    direction_id: UUID


class ScriptRequest(BaseModel):
    direction_id: UUID


class PictureRequest(BaseModel):
    asset: UUID | None = None
    upload: Upload | None = None
    instruction: str = Field(default="", max_length=4000)
    script: int | None = Field(default=None, ge=1)
    vary: bool = False
    restore_matched: bool = False
    aspect_ratio: Literal["16:9", "9:16", "1:1"] | None = None


class ReferenceVariant(BaseModel):
    appearance: str = Field(min_length=1, description="改写后的外观设定段落（不含构图版式与解释说明）")


class VaryPromptRequest(BaseModel):
    script: int | None = Field(default=None, ge=1)
    instruction: str = Field(min_length=1, max_length=4000)
    name: str = Field(default="", max_length=255)
    subject_type: str = Field(default="", max_length=40)
    layout: str = Field(default="", max_length=40)


class FrameRequest(BaseModel):
    """The shape of a shot's first frame; with an adaptive video ratio it also sets the video's shape."""
    ratio: Literal[FRAME_RATIOS] = "16:9"


class BoardRequest(BaseModel):
    script: int = Field(ge=1)
    slots: list[int] = Field(min_length=1, max_length=9)

    max_shot: Literal[5, 10, 15, 30] = 15
    requirements: str = Field(default="", max_length=4000)


class CurrentLine(BaseModel):
    """The version the director desk is working on at each level of the project tree."""
    direction: UUID | None = None
    script: int | None = Field(default=None, ge=1)
    board: int | None = Field(default=None, ge=1)


def script_direction(project, number):
    """The direction a script was written from."""
    if number and 1 <= number <= len(project["scripts"]):
        return project["scripts"][number - 1].get("direction_id")
    return None


def script_format(prompts, project, number):
    """The MV format of the direction a script was written from."""
    return direction_format(prompts, item(project["scripts"], number).get("adopted_direction"))


def move_line(project, script=None, board=None):
    """New work becomes the current line: its script, that script's direction and storyboard."""
    project["current"] = dict(direction=script_direction(project, script), script=script, board=board)


def dependent_names(project, slot):
    """Names of script references in the same version that depend on this slot."""
    script_no = slot.get("script") or 1
    if script_no < 1 or script_no > len(project["scripts"]):
        return []
    refs = project["scripts"][script_no - 1].get("document", {}).get("references", [])
    name = slot.get("name")
    return [r["name"] for r in refs if name in (r.get("depends_on") or ())]


VARIATION_CUES = (
    "更换明显不同的整体造型剪裁与轮廓感，跳出原描述里的色彩惯性",
    "探索更有辨识度的个人气质、发型氛围或器物时代工艺感",
    "采用与原描述明显区分的协调色系与材质质感组合",
    "在贴合整体氛围的前提下，尝试更利落现代的款式线条与细节取舍",
    "在贴合整体氛围的前提下，尝试更柔和松弛、富有生活气息的款式质感",
    "在贴合整体氛围的前提下，尝试更具视觉记忆点与设计感的单品组合",
    "换一种明显不同的表面材质、色调明度与造型重心",
    "保持品类与核心定位不变，改用全新选角气质或截然不同的经典款式",
)


def vary_reference_instruction(config, folder, project, owner, slot, instruction):
    """Rewrite only the appearance block into a fresh visual variation while preserving framing & direction."""
    parts = instruction.split("\n\n", 1)
    appearance = parts[0].strip()
    tail = parts[1] if len(parts) > 1 else ""
    if not appearance:
        return instruction
    script_rec = project["scripts"][owner - 1] if owner and owner <= len(project["scripts"]) else {}
    direction = script_rec.get("adopted_direction") or {}
    subject = {"场景": "地点", "多人组合": "群体", "道具": "道具"}.get(
        slot.get("subject_type"), "生物" if slot.get("layout") == "生物多视图" else "人物")
    spec = variant_prompt(config.prompts)
    rewrite_cfg = dict(config.model("rewrite"))
    params = dict(rewrite_cfg.get("parameters", {}))
    params.setdefault("temperature", 1.0)
    rewrite_cfg["parameters"] = params
    rewrite_cfg["system_prompt"] = spec.section("任务")
    payload = {
        "subject": subject,
        "name": slot.get("name", ""),
        "appearance": appearance,
        "direction": {
            "title": direction.get("title", ""),
            "concept": direction.get("concept", ""),
            "look": direction.get("look", ""),
            "user_instruction": script_rec.get("instruction", ""),
        },
        "exploration_cue": random.choice(VARIATION_CUES),
    }
    client = ModelClient(config, "rewrite", folder, settings=rewrite_cfg)
    result = client.chat_result("mv2-ref-variant", [{"type": "text", "text": json.dumps(payload, ensure_ascii=False)}], ReferenceVariant)
    varied = result.appearance.strip()
    if not varied:
        return instruction
    return f"{varied}\n\n{tail}" if tail else varied


def sync_bible_shape(project, owner, slot, aspect_ratio, prompts):
    """Sync a user-chosen slot aspect_ratio back to the linked bible entity's shape & derived references."""
    if not owner or owner > len(project.get("scripts", [])):
        return
    script = project["scripts"][owner - 1]
    doc = script.get("document") or {}
    refs = doc.get("references") or []
    ref_num = slot.get("reference")
    ref = refs[ref_num - 1] if ref_num and 1 <= ref_num <= len(refs) else None
    entity_info = ref.get("entity") if ref else None
    if not entity_info or entity_info.get("list") not in ("locations", "props"):
        return
    group = entity_info["list"]
    shape_map = {"16:9": "横向", "9:16": "纵向"} if group == "locations" else {"16:9": "横向", "9:16": "纵向", "1:1": "紧凑"}
    shape = shape_map.get(aspect_ratio)
    if not shape:
        return
    bible = doc.get("bible") or {}
    entity = next((e for e in bible.get(group, []) if e.get("name") == entity_info.get("name")), None)
    if not entity or entity.get("shape") == shape:
        return
    entity["shape"] = shape
    doc["references"] = derive_references(bible, bible_prompt(prompts), reference_prompt(prompts))
    script["text"] = document_text(doc, prompts)


def restore_matched_downstream(project, owner, root_slot, select_asset):
    """When an upstream slot is restored to a previous version, also restore any downstream slots
    that already have a matching historical version generated from the same upstream asset ids."""
    refs = project["scripts"][owner - 1].get("document", {}).get("references", []) if owner <= len(project["scripts"]) else []
    if not refs:
        return
    version_slots = [project["slots"][i] for i in slot_indices(project, owner)]
    by_name = {s.get("name"): s for s in version_slots if s.get("name")}
    changed = {root_slot.get("name")}
    for ref in refs:
        deps = list(ref.get("depends_on") or ())
        if not deps or not any(d in changed for d in deps):
            continue
        target = by_name.get(ref["name"])
        if not target or not target.get("history"):
            continue
        wanted = {d: by_name[d]["asset"]["id"] for d in deps if d in by_name and by_name[d].get("asset") and not by_name[d]["asset"].get("missing")}
        if len(wanted) != len(deps):
            continue
        match = next((h for h in target["history"] if (h.get("dep_assets") or {}) == wanted), None)
        if not match:
            continue
        try:
            asset = select_asset(UUID(match["id"]))
        except (KeyError, ValueError):
            continue
        set_picture(project, target, asset, dep_assets=match.get("dep_assets"))
        changed.add(target.get("name"))


def slot_reference_inputs(project, owner, number, slot, prompts):
    """Automatically resolve earlier filled slots declared in the 设定 dependencies for visual consistency."""
    version_slots = [project["slots"][i] for i in slot_indices(project, owner)]
    refs = project["scripts"][owner - 1].get("document", {}).get("references", []) if owner <= len(project["scripts"]) else []
    planned = refs[slot["reference"] - 1] if slot.get("reference") and slot["reference"] <= len(refs) else None
    if planned is None:
        planned = next((r for r in refs if r.get("name") == slot.get("name")), None)
    dep_names = list(planned.get("depends_on") or ()) if planned else []
    if not dep_names:
        return []
    chosen, seen = [], set()
    for dep_name in dep_names:
        for pos, dep in enumerate(version_slots, 1):
            if pos == number or pos in seen:
                continue
            if dep.get("name") == dep_name and dep.get("asset") and not dep["asset"].get("missing"):
                seen.add(pos)
                chosen.append(dep)
                break
    if not chosen:
        return []
    layouts = reference_prompt(prompts)
    subject = {"场景": "地点", "多人组合": "群体", "道具": "道具"}.get(
        slot.get("subject_type"), "生物" if slot.get("layout") == "生物多视图" else "人物")
    use_text = (planned.get("dependency_use")
                or layouts.sections.get(f"{subject}·依赖", "").strip()
                or "严格保持这张输入参考图中对象的外观与细节一致。")
    return [dict(asset_id=dep["asset"]["id"], name=dep["name"], use=use_text) for dep in chosen]


class CopyRequest(Name):
    """Where a copied project starts: the song and its ideas, the current script and its images, or also its shot lists."""
    upto: Literal["song", "script", "board"] = "song"


def copied_project(source, name, numbers=(), boards=False):
    """A new project sharing the source's song analysis, with the given scripts, their images and
    (with boards) their shot lists. Shot lists are copied without their videos, which stay in the source."""
    clone = lambda value: json.loads(json.dumps(value))
    keep = ("song", "listening", "lyrics", "lyric_ranges", "song_structure", "direction_batches")
    project = dict(id=uuid4().hex, name=name, updated=now(), stage="待选导演方案" if source["listening"] else "待生成听感",
                   scripts=[], slots=[], boards=[], **{k: clone(source[k]) for k in keep if k in source})
    numbers = [n for n in numbers if 1 <= n <= len(source["scripts"])]
    renumber = {old: new for new, old in enumerate(numbers, 1)}
    slot_ids = {}
    for old in numbers:
        project["scripts"].append(clone(source["scripts"][old - 1]))
        for slot in source["slots"]:
            if slot.get("script") == old:
                copy = dict(clone(slot), script=renumber[old], slot_id=uuid4().hex)
                if slot.get("slot_id"):
                    slot_ids[slot["slot_id"]] = copy["slot_id"]
                project["slots"].append(copy)
    if boards:
        for board in source["boards"]:
            if board["script"] in renumber:
                copy = dict(clone(board), script=renumber[board["script"]])
                for ref in copy["refs"]:
                    if ref.get("slot_id") in slot_ids:
                        ref["slot_id"] = slot_ids[ref["slot_id"]]
                project["boards"].append(copy)
    if numbers:
        last = len(numbers)
        own = [n for n, b in enumerate(project["boards"], 1) if b["script"] == last]
        project["current"] = dict(direction=script_direction(project, last), script=last, board=own[-1] if own else None)
        project["stage"] = "已切分镜" if project["boards"] else \
            f"剧本草稿 · 第 {last} 稿" if project["scripts"][-1].get("draft") else f"已有剧本 · 第 {last} 稿"
    return project


class ScriptEdit(BaseModel):
    document: dict


def changed_sections(old, new):
    """Sections of a shot list whose script text changed; None when the structure itself changed."""
    if len(old) != len(new) or any((a.get("start"), a.get("end")) != (b.get("start"), b.get("end")) for a, b in zip(old, new)):
        return None
    return [n for n, (a, b) in enumerate(zip(old, new), 1)
            if (a.get("title"), a.get("narrative")) != (b.get("title"), b.get("narrative"))]


class ShotEdit(BaseModel):
    prompt: str = Field(min_length=1, max_length=20000)
    requirements: str = Field(default="", max_length=4000)


def board_sections(script, duration):
    document = script["document"]
    if not any(section.get("time_range") for section in document["sections"]):
        return [dict(section, number=n) for n, section in enumerate(document["sections"], 1)]
    sections = []
    cursor = 0
    for number, section in enumerate(document["sections"], 1):
        stamp = r"(?:(\d+):)?(\d+(?:\.\d+)?)"
        match = re.fullmatch(stamp + r"\s*(?:[-–—~～至]|到)\s*" + stamp,
                             section.get("time_range", "").strip().replace("：", ":"))
        if not match:
            raise ValueError(f"剧本第 {number} 段时间格式无效，请在段落剧本中修正")
        a, b, c, d = match.groups()
        start, end = int(a or 0)*60 + float(b), int(c or 0)*60 + float(d)
        if start != cursor or not start < end:
            raise ValueError(f"剧本第 {number} 段时间不连续，请在段落剧本中修正")
        sections.append(dict(section, start=start, end=end))
        cursor = end
    # Script timecodes are often rounded to the displayed fraction of a second.
    precision = len(d.partition(".")[2])
    if abs(Decimal(str(cursor)) - Decimal(str(duration))) > Decimal("0.5") * Decimal(10)**-precision or duration <= sections[-1]["start"]:
        raise ValueError("剧本段落未覆盖歌曲全长，请修正最后一段时间")
    sections[-1]["end"] = duration
    return sections


def prepare_slot_image(data, mime, white_background):
    try:
        with Image.open(io.BytesIO(data)) as img:
            if Image.MIME.get(img.format) != mime:
                raise ValueError("图片格式不匹配")
            width, height = img.size
            img.verify()
        if white_background:
            with Image.open(io.BytesIO(data)) as source:
                if "A" in source.getbands() or "transparency" in source.info:
                    rgba = source.convert("RGBA")
                    white = Image.new("RGB", rgba.size, "white")
                    white.paste(rgba, mask=rgba.getchannel("A"))
                    output = io.BytesIO()
                    white.save(output, format="PNG")
                    data = output.getvalue()
    except (UnidentifiedImageError, OSError, SyntaxError) as error:
        raise ValueError("图片文件损坏，请重新选择") from error
    return width, height, data


def pick_format(config, folder, brief):
    """Let the director recommend a format when the user left it open."""
    spec = pick_prompt(config.prompts)
    rules = "\n\n".join(spec.section(h) for h in PICK_SECTIONS)
    client = ModelClient(config, "rewrite", folder, settings=dict(config.model("rewrite"), system_prompt=rules))
    ask = {k: brief[k] for k in ("duration_seconds", "music_listening", "lyrics", "lyric_ranges", "instruction") if k in brief}
    if brief.get("song_structure"):
        ask["song_structure"] = brief["song_structure"]
    usable = formats(config.prompts)
    if not usable:
        raise ValueError("所有 MV 类型的提示词文件都有误，请先修正 prompts/mv2-format-*.txt")
    ask["formats"] = [dict(key=f.key, name=f.label, summary=f.summary) for f in usable.values()]
    return client.chat_result("mv2-format", [{"type": "text", "text": json.dumps(ask, ensure_ascii=False)}], pick_model(usable, spec))


# How long a finished direction batch waits for a project held by another operation (a song analysis or
# a script can hold it for minutes) before the task fails; the batch is kept so a retry only writes it.
DIRECTION_WRITE_WAIT_SECONDS = 600
SAVED_DIRECTIONS = "directions.json"


def write_direction_batch(request, config, folder):
    """Ask the model for one batch of directions; the stored batch, without its job id."""
    brief = dict(request["brief"])
    count = brief.get("count", 3)
    recommendation = None
    if brief.get("format", "narrative") == AUTO:
        pick = pick_format(config, folder, brief)
        recommendation = pick.model_dump()
        brief["format"] = pick.format
    fmt = format_of(config.prompts, brief.get("format", "narrative"))
    brief["creative_angles"] = creative_angles(count, fmt)
    brief["previous_concepts"] = recent_concepts(brief.get("previous_concepts", []), fmt.key)
    spec = direction_prompt(config.prompts)
    client = ModelClient(config, "rewrite", folder, settings=dict(config.model("rewrite"), system_prompt=direction_rules(spec, fmt)))
    asked = dict(brief, format=fmt.label)
    batch = client.chat_result("mv2-directions", [{"type": "text", "text": json.dumps(asked, ensure_ascii=False)}],
                               batch_model(fmt, count, spec))
    # Generation runs are still stored together: scripts read the shared interpretation and instruction.
    directions = [dict(stored_direction(fmt, d), id=uuid4().hex) for d in batch.directions[:count]]
    return {"version": request.get("version"), "instruction": brief["instruction"], "format": fmt.key,
            "recommendation": recommendation, "song_interpretation": brief["song_structure"]["interpretation"],
            "directions": directions}


def generate_direction_batch(request, config, folder, job_id):
    projects = Projects(config)
    pid = UUID(request["project_id"])
    if request.get("saved_batch"):
        # A retry of a task whose batch was made but could not be written: no new model call.
        entry = read_json(folder.parent / request["saved_batch"] / SAVED_DIRECTIONS)
    else:
        entry = write_direction_batch(request, config, folder)

    def append(project, _folder):
        project.setdefault("direction_batches", []).append({"job_id": job_id, **entry})
        if not project["scripts"]:
            project["stage"] = "已有导演方案"
    deadline = time.monotonic() + DIRECTION_WRITE_WAIT_SECONDS
    while True:
        try:
            projects.change(pid, append, touch=False)
            break
        except ProjectBusy:
            if time.monotonic() >= deadline:
                write_json(folder / SAVED_DIRECTIONS, entry)
                raise ValueError("方案已生成，但项目长时间被其他操作占用，未能写入；重试会直接写入已生成的方案，不再调用模型")
            time.sleep(0.25)
    return {"id": entry["directions"][0]["id"]}


# Long model operations run as mv2_operation jobs in the worker's model lane, not in the request:
# the page polls the job (see operation_status) and the project lock is held only while it runs.
# Each builder returns the project change; args is the JSON the route queued.

def listen_action(desk, pid, args):
    current = desk.current_config()
    return lambda p, folder: analyze_song(current, desk.files, pid, p, folder, args.get("redo", False))


def script_action(desk, pid, args):
    body, version = ScriptRequest.model_validate(args["body"]), args["version"]

    def save(p, folder):
        draft = item(p["scripts"], version)
        if not draft.get("draft") or draft.get("direction_id") != body.direction_id.hex:
            raise ValueError("请选择当前草稿已采用的方案")
        current = desk.current_config()
        document = plan_script(current, folder, p, version)
        p["scripts"][version - 1] = dict(text=document_text(document, current.prompts), document=document,
                                         **{k: draft[k] for k in ("direction_id", "adopted_direction", "instruction", "song_interpretation")})
        move_line(p, version)
        p["stage"] = f"已有剧本 · 第 {version} 稿"
    return save


def picture_action(desk, pid, args):
    body, version, number = PictureRequest.model_validate(args["body"]), args.get("version"), args["number"]

    def choose(p, folder):
        owner = requested_slot_version(p, version, body.script)
        slot = p["slots"][item(slot_indices(p, owner), number)]
        if body.asset:
            set_picture(p, slot, desk.selected_asset(body.asset))
            if body.restore_matched:
                restore_matched_downstream(p, owner, slot, desk.selected_asset)
            return
        if body.upload:
            if len(body.upload.data) > desk.current_config().app.max_model_file_mb * 1024**2 * 4/3 + 100:
                raise ValueError("图片超过大小限制")
            mime, data = uploaded_frame(body.upload.data)
            width, height, data = prepare_slot_image(data, mime, False)
            set_picture(p, slot, desk.add_asset(p, body.upload.name, mime, data, dict(
                width=width, height=height, script=body.script, source="上传", instruction=body.instruction)))
            return
        instruction = body.instruction.strip()
        if not instruction:
            raise ValueError("请填写生图提示词")
        current = desk.current_config()
        if body.aspect_ratio:
            slot["aspect_ratio"] = body.aspect_ratio
            sync_bible_shape(p, owner, slot, body.aspect_ratio, current.prompts)
        else:
            refs = p["scripts"][owner - 1].get("document", {}).get("references", []) if owner and owner <= len(p["scripts"]) else []
            ref_num = slot.get("reference")
            if ref_num and 1 <= ref_num <= len(refs) and refs[ref_num - 1].get("aspect_ratio"):
                slot["aspect_ratio"] = refs[ref_num - 1]["aspect_ratio"]
        inputs = slot_reference_inputs(p, owner, number, slot, current.prompts)
        send_instruction = vary_reference_instruction(current, folder, p, owner, slot, instruction) if body.vary else instruction
        prompt, data = desk.generate_image(folder, send_instruction, slot.get("aspect_ratio") or "16:9", inputs)
        white_background = slot.get("layout") in ("人物五视图", "生物多视图", "单件白底图")
        width, height, data = prepare_slot_image(data, "image/png", white_background)
        meta = dict(width=width, height=height, script=body.script, source="生成", instruction=prompt)
        dep_assets = {src["name"]: src["asset_id"] for src in inputs}
        set_picture(p, slot, desk.add_asset(p, slot["name"], "image/png", data, meta), dep_assets=dep_assets)
        slot["description"] = instruction
    return choose


def board_action(desk, pid, args):
    body = BoardRequest.model_validate(args["body"])

    def generate(p, folder):
        current = desk.current_config()
        script = item(p["scripts"], body.script)
        if script.get("draft"):
            raise ValueError("请先将草稿写成剧本")
        indices = slot_indices(p, body.script)
        for i in indices:
            p["slots"][i].setdefault("slot_id", uuid4().hex)
        refs = [dict(number=n, **p["slots"][item(indices, n)]) for n in body.slots]
        if len(set(body.slots)) != len(refs) or any(not ref["asset"] for ref in refs):
            raise ValueError("请选择已填图的不同槽位")
        song = p["song"]
        images = desk.board_images(refs)
        sections = board_sections(script, song["duration"])
        fmt = script_format(current.prompts, p, body.script)
        script_brief = dict(sections=sections, requirements=body.requirements, rules=board_rules(current.prompts, fmt),
                            film=film_brief(current.prompts, script["document"], refs))
        if p.get("song_structure"):
            script_brief["song_structure"] = p["song_structure"]
        request = MVInput(duration=song["duration"], max_shot=body.max_shot, strategy="planned",
                          instruction="",
                          images=images, image_names=[r["asset"]["name"] for r in refs],
                          pcm=base64.b64encode((folder / "audio.pcm").read_bytes()).decode(),
                          song_name=song["name"])
        subjects = picture_subjects(script["document"], refs)
        bindings = [dict(picture=i, slot=r["name"], subject_type=r.get("subject_type"), selected_asset=r["asset"]["name"],
                         **({"subject": subjects[i - 1]} if subjects[i - 1] else {})) for i, r in enumerate(refs, 1)]
        clips = generate_mv_prompt(current, request, call_folder=folder, listening_text=p["listening"],
                                   reference_bindings=bindings, script_brief=script_brief,
                                   transcript=([p["lyrics"]], p.get("lyric_ranges", [])) if "lyrics" in p else None)
        p["boards"].append(dict(script=body.script, refs=refs, clips=clips, sections=sections,
                                strategy="planned", max_shot=body.max_shot, requirements=body.requirements,
                                listening=p["listening"], writer_model=request._writer_model))
        move_line(p, body.script, len(p["boards"]))
        p["stage"] = "已切分镜"
    return generate


OPERATIONS = {"listen": ("分析歌曲（通常 1–3 分钟）", listen_action), "script": ("写剧本", script_action),
              "board": ("切分镜", board_action), "picture": ("生成参考图", picture_action)}
OPERATION_WAIT_SECONDS = 600


def run_operation(catalog, request, config, folder, job_id):
    """Worker handler of an mv2_operation job: wait for the project, then run the change under the
    operation's label, so every step of the desk shows what is running. Waiting happens before any
    model call, so a project busy for too long fails the job without a charge."""
    desk = Desk(config, catalog)
    pid = UUID(request["project_id"])
    label, build = OPERATIONS[request["operation"]]
    action = build(desk, pid, request["args"])
    deadline = time.monotonic() + OPERATION_WAIT_SECONDS
    while True:
        try:
            desk.files.change(pid, action, label=label)
            break
        except ProjectBusy:
            if time.monotonic() >= deadline:
                raise ValueError(f"项目长时间被其他操作占用，未开始{label}，请稍后重试")
            time.sleep(0.25)
    if request["operation"] == "picture":
        desk.sync_shot_images(pid)
    return {"id": request["project_id"]}


def filmed_shots(db):
    """How many shots of each director-desk board have a take, keyed by (workspace owner, board):
    one query for the whole project list instead of one scan of the jobs per project."""
    return {(owner, version): count for owner, version, count in db.execute("""
        SELECT json_extract(request,'$.mv_record_id') AS owner, json_extract(request,'$.version'),
               count(DISTINCT json_extract(request,'$.clip_index')) FROM jobs
        WHERE status='succeeded' AND kind='video_generation' AND json_extract(request,'$.upscale_of') IS NULL
          AND owner LIKE 'mv2\\_%' ESCAPE '\\' GROUP BY 1, 2""")}


def list_progress(p, filmed):
    """Where the project's current line stands, for the project list: how many of the seven
    steps (歌曲 方案 剧本 参考图 分镜 拍摄 成片) are done and what comes next. Read from the
    project and its video jobs (filmed_shots) each time, so it never lags behind the work."""
    line = p.get("current") or {}
    if not p.get("song"):
        return dict(done=0, label="待上传歌曲")
    if not p.get("listening") or p.get("lyrics_ready") is False or not p.get("song_structure"):
        return dict(done=0, label="待分析歌曲")
    if not line.get("direction"):
        return dict(done=1, label="待选方案" if p.get("direction_batches") else "待生成方案")
    script = line.get("script") and p["scripts"][line["script"] - 1]
    if not script or script.get("draft"):
        return dict(done=2, label="剧本草稿" if script else "待写剧本")
    slots = [s for s in p.get("slots", []) if s.get("script") == line["script"]]
    ready = sum(1 for s in slots if s.get("asset"))
    needed = max(len((script.get("document") or {}).get("references") or []), 1)
    if ready < needed:
        return dict(done=3, label=f"参考图 {ready} / {needed}")
    board = line.get("board") and p["boards"][line["board"] - 1]
    if not board:
        return dict(done=4, label="待切分镜")
    shots = len(board["clips"])
    done = filmed.get(("mv2_" + p["id"], line["board"]), 0)
    if done < shots:
        return dict(done=5, label=f"拍摄中 · {done} / {shots} 镜有成片" if done else f"待拍摄 · {shots} 镜")
    return dict(done=6, label=f"{shots} 镜都有成片 · 可导出")


def workspace_owner(pid):
    """The MV record in SQLite that holds a project's shooting and review workspace."""
    return "mv2_" + pid.hex


def project_name(name):
    name = name.strip()
    if not name:
        raise ValueError("请输入项目名称")
    return name


def data_url(mime, data):
    return f"data:{mime};base64," + base64.b64encode(data).decode()


def lyric_brief(p):
    """Timed lyrics when there are any (edits keep their text current); the plain text only otherwise."""
    ranges = p.get("lyric_ranges") or []
    return {"lyric_ranges": ranges} if ranges else {"lyrics": p["lyrics"], "lyric_ranges": []}


def song_brief(p, instruction):
    if not p["listening"]:
        raise ValueError("请先生成听感")
    if "lyrics" not in p:
        raise ValueError("请先到听歌页识别歌词")
    brief = {"duration_seconds": p["song"]["duration"], "music_listening": p["listening"], **lyric_brief(p),
             "instruction": instruction}
    if p.get("song_structure"):
        brief["song_structure"] = p["song_structure"]
    return brief


PREVIOUS_CONCEPT_LIMIT = 12

def creative_angles(count, fmt):
    """Random starting points for one generation run, so new directions are pushed apart without relying on history alone."""
    return random.sample(fmt.angles, min(count, len(fmt.angles)))


def recent_concepts(pairs, key):
    """The most recent concepts a batch of this format should avoid, oldest first. Filtered by format
    before the limit is applied, so a run of other formats cannot crowd this format's ideas out; only the
    most recent are kept so the brief stays short and later batches are not boxed in by every idea tried."""
    kept = [concept for fmt, concept in pairs if fmt == key]
    return list(dict.fromkeys(reversed(kept)))[:PREVIOUS_CONCEPT_LIMIT][::-1]


def previous_concepts(p, key=None):
    """Ideas already tried in this project as [format, concept] pairs, oldest first. Deleted directions are
    no longer off-limits. With a format, only that format's most recent ones are kept; without one (the
    director picks the format later) all are kept, and recent_concepts trims them once the format is known."""
    stories = [(d["format"], d["concept"]) for batch in p.get("direction_batches", []) for d in batch["directions"]
               if not d.get("deleted")]
    stories += [(s["adopted_direction"]["format"], s["document"]["concept"]) for s in p["scripts"] if not s.get("draft")]
    if key:
        stories = [(f, c) for f, c in stories if f == key]
    latest = list(dict.fromkeys(reversed(stories)))
    return [list(s) for s in (latest[:PREVIOUS_CONCEPT_LIMIT] if key else latest)[::-1]]


def library_direction(p, did):
    for batch in p.get("direction_batches", []):
        for direction in batch["directions"]:
            if direction["id"] == did.hex and not direction.get("deleted"):
                return batch, direction
    raise ValueError("导演方案已移除或不存在")


def shot_sections(shot):
    return shot.get("section_numbers") or [shot.get("section")]


def mark_script_changes(p, version, script):
    """Shot lists cut from an edited script take the new section text and note which sections changed.
    script_changes_rewritten lists the affected shots already rewritten since; a further change to a
    shot's section puts it back on the list."""
    for board in p["boards"]:
        if board["script"] != version or board.get("strategy", "planned") != "planned":
            continue
        try:
            sections = board_sections(script, p["song"]["duration"])
        except ValueError:
            board["script_changes"] = None
            board.pop("script_changes_rewritten", None)
            continue
        changes = changed_sections(board.get("sections", []), sections)
        if changes is None:
            board["script_changes"] = None
            board.pop("script_changes_rewritten", None)
        elif changes:
            board["script_changes"] = sorted(set(board.get("script_changes") or []) | set(changes))
            if "script_changes_rewritten" in board:
                board["script_changes_rewritten"] = [
                    n for n in board["script_changes_rewritten"]
                    if not set(shot_sections(board["clips"][n - 1])) & set(changes)]
            for n in changes:
                board["sections"][n - 1] = sections[n - 1]


def plan_script(config, folder, p, version):
    """Write the draft's script from the direction it adopted: sections, then the 设定 and its pictures."""
    draft = item(p["scripts"], version)
    direction = draft.get("adopted_direction")
    if not draft.get("draft") or not direction:
        raise ValueError("请先在方案页采用一个方案")
    fmt = direction_format(config.prompts, direction)
    if fmt is None:
        raise ValueError("方案的 MV 类型已不存在，请重新生成方案")
    brief = song_brief(p, draft.get("instruction", ""))
    return write_script(config, folder, brief, direction, fmt, fmt.bible_facets)


def analyze_song(config, files, pid, p, folder, fresh=False):
    """Fill in the missing listening notes and lyrics in parallel, saving each as soon as it arrives, then
    the song analysis that needs both. fresh listens again: the new report replaces the old one only once it
    arrives, and the song analysis made from the old report is redone."""
    if not p["song"]:
        raise ValueError("请先上传音频")

    def listening():
        song = p["song"]
        settings = config.model("gemini")
        if not settings["api_key"]:
            raise ValueError("请配置 Gemini 听感模型后重试")
        result = request_analysis(config, settings, (folder / song["file"]).read_bytes(), song["duration"], folder)
        return {"listening": result["text"]}

    def lyrics():
        lines, ranges = song_lyrics(config, (folder / "audio.pcm").read_bytes(), folder, folder)
        return {"lyrics": "\n".join(lines), "lyric_ranges": ranges}

    errors = []
    with ThreadPoolExecutor(max_workers=2) as pool:
        tasks = {}
        if not p["listening"] or fresh:
            tasks[pool.submit(listening)] = "听感分析"
        if "lyrics" not in p:
            tasks[pool.submit(lyrics)] = "歌词识别"
        for task in as_completed(tasks):
            try:
                result = task.result()
            except (ValueError, RuntimeError, OSError) as exc:
                errors.append(f"{tasks[task]}失败：{exc}")
                continue
            p.update(result, updated=now())
            if fresh and "listening" in result:
                p.pop("song_structure", None)
            # Keep each completed result even if its sibling fails or the service stops.
            write_json(files.path(pid), p)
    if p["listening"] and "lyrics" in p and not p.get("song_structure"):
        try:
            p.update(song_structure=analyze_structure(config, folder, p), updated=now())
            if not p["scripts"] and not p.get("direction_batches"):
                p["stage"] = "待选导演方案"
            write_json(files.path(pid), p)
        except (ValueError, RuntimeError, OSError) as exc:
            errors.append(f"歌曲分析失败：{exc}")
    if errors:
        raise ValueError("；".join(errors))


class Desk:
    """What the director-desk routes share: config, project files and the asset catalog."""

    def __init__(self, config, catalog):
        self.config = config
        self.catalog = catalog
        self.files = Projects(config)
        self.assets = self.files.root / "assets"

    def asset_bytes(self, aid):
        with self.catalog.store.connect() as db:
            return self.catalog.bytes(db, aid)

    def selected_asset(self, aid):
        row, _ = self.asset_bytes(aid.hex)
        path = self.assets / (aid.hex + ".json")
        return load(path) if path.exists() else dict(id=row["id"], name=row["name"], mime=row["mime"], source="资产库")

    def running(self, pid):
        """The long operation holding the project, or one queued for it (it waits for the worker)."""
        running = self.files.running(pid)
        if running:
            return running
        with self.catalog.store.connect() as db:
            row = db.execute("""SELECT json_extract(request,'$.operation') FROM jobs WHERE kind='mv2_operation'
                AND status IN ('queued','running') AND json_extract(request,'$.project_id')=?""", (pid.hex,)).fetchone()
        return {"label": OPERATIONS[row[0]][0] + " · 排队中", "elapsed": 0} if row else None

    def direction_status(self, pid, job=None):
        store = self.catalog.store
        if job is None:
            with store.connect() as db:
                row = db.execute("""SELECT id FROM jobs WHERE kind='mv2_directions'
                    AND json_extract(request,'$.project_id')=? ORDER BY rowid DESC LIMIT 1""", (pid.hex,)).fetchone()
            if not row:
                return None
            job = store.job(row[0])
        return {"id": job["id"], "status": job["status"], "error": job["error"],
                "instruction": job["request"]["brief"]["instruction"], "count": job["request"]["brief"].get("count", 3),
                "format": job["request"]["brief"].get("format", "narrative"), "first_direction": job["result_id"]}

    def write_copy(self, pid, project):
        """Write a copied project next to the source, with the source's audio files."""
        source = self.files.read(pid)
        folder = self.files.root / project["id"]
        folder.mkdir(parents=True)
        try:
            for file in ([source["song"]["file"], "audio.pcm"] if source.get("song") else []):
                if (self.files.path(pid).parent / file).exists():
                    shutil.copyfile(self.files.path(pid).parent / file, folder / file)
            write_json(folder / "project.json", project)
        except Exception:
            shutil.rmtree(folder, ignore_errors=True)
            raise

    def project_view(self, pid):
        """The project as the desk shows it: latest shot prompts from the workspace and missing assets marked."""
        p = adapt_for_display(self.files.read(pid))
        p["running"] = self.running(pid)
        owner = workspace_owner(pid)
        checked = {}
        with self.catalog.store.connect() as db:
            p["open_batch_versions"] = [row[0] for row in db.execute(
                "SELECT version FROM mv_batches WHERE owner=? AND state IN ('running','failed') ORDER BY version",
                (owner,))]
            for row in db.execute("SELECT number,snapshot FROM mv_versions WHERE record_id=?", (owner,)):
                if 1 <= row["number"] <= len(p["boards"]):
                    saved = json.loads(row["snapshot"])
                    for clip, current in zip(p["boards"][row["number"]-1]["clips"], saved["clips"]):
                        if current.get("revisions"):
                            clip["prompt"] = current["revisions"][-1]
                            if current.get("plan"):
                                clip["plan"] = current["plan"]
            frames = (c["opening_frame"] for b in p["boards"] for c in b["clips"] if c.get("opening_frame"))
            for slot in [*p["slots"], *(r for b in p["boards"] for r in b["refs"]), *frames]:
                asset = slot.get("asset")
                if not asset:
                    continue
                aid = asset["id"]
                if aid not in checked:
                    try:
                        self.catalog.bytes(db, aid)
                        checked[aid] = True
                    except (KeyError, ValueError):
                        checked[aid] = False
                if not checked[aid]:
                    asset["missing"] = True
        return p

    def asset_prompt(self, aid):
        self.asset_bytes(aid.hex)
        meta = load(self.assets / (aid.hex + ".json"))
        if meta["source"] != "生成":
            raise KeyError("上传图片没有生图提示词")
        snapshot = self.assets / (aid.hex + ".prompt.txt")
        if not snapshot.is_file():
            raise KeyError("未找到这张图片的生图提示词")
        return {"prompt": snapshot.read_bytes().decode("utf-8")}

    def current_config(self):
        """config.toml as it reads now (keys, models and limits apply without a restart)."""
        path = getattr(self.config, "path", None)
        return current_config(path) if path else self.config

    def generate_image(self, folder, prompt, ratio, inputs=()):
        """One picture from the image model, sized to the ratio. inputs are catalog pictures to hold to,
        each a dict with asset_id, name and use; they are listed after the prompt and sent with it.
        Returns the prompt as sent and the PNG."""
        config = self.current_config()
        settings = None
        files = []
        if inputs:
            settings = config.model("image")
            settings["endpoint"] = settings.get("edit_endpoint", "images/edits")
            for index, source in enumerate(inputs, 1):
                row, pixels = self.asset_bytes(source["asset_id"])
                if len(pixels) > config.app.max_model_file_mb * 1024**2:
                    raise ValueError("参考图超过模型文件大小上限")
                files.append(("image[]", (source["asset_id"] + "." + row["mime"].split("/")[-1], pixels, row["mime"])))
                prompt += f"\n输入图{index}「{source['name']}」：{source['use']}"
        client = ModelClient(config, "image", folder, settings=settings)
        parameters = dict(client.settings.get("parameters", {}))
        parameters.pop("aspect_ratio", None)
        parameters.pop("resolution", None)
        parameters["size"] = IMAGE_SIZES[ratio]
        payload = {**parameters, "model": client.settings["model"], "prompt": prompt, "n": 1}
        raw = client.request("mv-reference", **({"data": payload, "files": files} if files else {"json": payload}))
        return prompt, base64.b64decode(raw["data"][0]["b64_json"], validate=True)

    def add_asset(self, p, name, mime, data, meta):
        """Store an uploaded or generated picture in the catalog; returns its metadata."""
        aid = uuid4().hex
        meta = dict(id=aid, name=name, width=meta.pop("width"), height=meta.pop("height"), mime=mime,
                    created=now(), project=p["id"], **meta)
        generated = meta["source"] == "生成"
        self.assets.mkdir(parents=True, exist_ok=True)
        with self.catalog.store.connect() as db:
            db.execute("BEGIN IMMEDIATE")
            target = self.assets / aid
            self.catalog.add(db, aid, p["id"], meta["source"], name, mime, data, meta["created"],
                             self.catalog.store.relative(target), aid)
            # Source IDs retain their original generation metadata. All aliases
            # serve the same catalogue bytes, including older duplicate uploads.
            if generated:
                (self.assets / (aid + ".prompt.txt")).write_bytes(meta["instruction"].encode("utf-8"))
            write_json(self.assets / (aid + ".json"), meta)
        return meta

    def sync_shot_images(self, pid):
        """Give every shot list the current image of each slot it was cut with. Shots that already
        have videos keep them; a shot with its own image keeps that too."""
        p = self.files.read(pid)
        owner = workspace_owner(pid)
        updates = []
        for v, board in enumerate(p["boards"], 1):
            for i, ref in enumerate(board["refs"]):
                slot = ref.get("slot_id") and next((x for x in p["slots"] if x.get("slot_id") == ref["slot_id"]), None)
                asset = slot and slot.get("asset")
                if asset and not asset.get("missing") and asset["id"] != (ref.get("asset") or {}).get("id"):
                    updates.append((v, i, asset))
        done = []
        for v, i, asset in updates:
            try:
                row, data = self.asset_bytes(asset["id"])
                with self.catalog.store.connect() as db:
                    snapshot = db.execute("SELECT snapshot FROM mv_versions WHERE record_id=? AND number=?", (owner, v)).fetchone()
                if snapshot:
                    current = json.loads(snapshot[0])["images"][i]["url"]
                    body = SimpleNamespace(data=data_url(row["mime"], data),
                                           name=asset["name"], expected_url=current, expected_shots=None)
                    mv_records.replace_board_image(self.catalog.store, owner, v, i + 1, body, self.current_config().app.max_model_file_mb)
                done.append((v, i, asset))
            except (KeyError, ValueError):
                continue  # Left as it was; the shot list still says its images changed.
        if done:
            def save(p, folder):
                for v, i, asset in done:
                    p["boards"][v - 1]["refs"][i]["asset"] = json.loads(json.dumps(asset))
            self.files.change(pid, save, touch=False)

    def set_workspace_frame(self, pid, version, number, asset):
        """Give the shooting workspace the shot's first frame (or take it away), if the workspace exists."""
        owner, store = workspace_owner(pid), self.catalog.store
        with store.connect() as db:
            db.execute("BEGIN IMMEDIATE")
            try:
                snapshot = mv_records.read_board(db, owner, version)
            except KeyError:
                return
            clip = item(snapshot["clips"], number)
            if asset:
                row, data = self.catalog.bytes(db, asset["id"])
                key = store.save_mv_media(db, owner, row["mime"], data, asset["name"])
                clip["first_frame"] = dict(name=asset["name"], url=f"/api/mv/records/{owner}/media/{key}", planned=True)
            else:
                clip.pop("first_frame", None)
            mv_records.save_board(db, owner, version, snapshot)

    def board_images(self, refs):
        images = []
        for ref in refs:
            try:
                row, data = self.asset_bytes(ref["asset"]["id"])
            except (KeyError, ValueError) as exc:
                raise ValueError(f"槽位 {ref['number']} · {ref['name']}：缺失资产，请重新选图") from exc
            images.append(data_url(row["mime"], data))
        return images

    def open_workspace(self, pid, version):
        """Create the shooting workspace snapshot of a shot list the first time it is opened."""
        owner = workspace_owner(pid)
        store = self.catalog.store
        with store.connect() as db:
            db.execute("BEGIN IMMEDIATE")
            exists = db.execute("SELECT 1 FROM mv_versions WHERE record_id=? AND number=?", (owner, version)).fetchone()
            if not exists:
                project = self.files.read(pid)
                board = item(project["boards"], version)
                song = project["song"]
                stamp = now()
                db.execute("""INSERT INTO mv_records(id,name,created_at,last_version) VALUES(?,?,?,?)
                              ON CONFLICT(id) DO UPDATE SET last_version=MAX(last_version,excluded.last_version)""",
                           (owner, project["name"], stamp, version))

                def media_entry(name, mime, data):
                    key = store.save_mv_media(db, owner, mime, data, name)
                    return {"name": name, "url": f"/api/mv/records/{owner}/media/{key}"}

                audio = self.files.path(pid).parent / song["file"]
                mime = {".mp3": "audio/mpeg", ".flac": "audio/flac", ".wav": "audio/wav"}[audio.suffix]
                track = media_entry(song["name"], mime, audio.read_bytes())
                images = []
                for ref in board["refs"]:
                    asset = ref["asset"]
                    try:
                        row, data = self.catalog.bytes(db, asset["id"])
                    except (KeyError, ValueError) as exc:
                        if "缺失资产" not in str(exc):
                            raise
                        images.append({"name": asset["name"], "url": f"/api/mv/records/{owner}/media/{asset['id']}"})
                    else:
                        images.append(media_entry(asset["name"], row["mime"], data))
                clips = []
                for clip in board["clips"]:
                    clip = dict(clip)
                    frame = clip.pop("opening_frame", None)
                    if frame:
                        try:
                            row, data = self.catalog.bytes(db, frame["asset"]["id"])
                            clip["first_frame"] = dict(media_entry(frame["asset"]["name"], row["mime"], data), planned=True)
                        except (KeyError, ValueError):
                            pass  # A first frame deleted from the library is simply not used.
                    clips.append(clip)
                snapshot = dict(song=track, images=images, clips=clips, duration=song["duration"],
                                strategy=board.get("strategy", "planned"), max_shot=board.get("max_shot", 15),
                                frame_ratio=board.get("frame_ratio", ""),
                                seed="", listening_version=0, writer_model=board.get("writer_model"),
                                sections=board.get("sections", []), script_version=board["script"],
                                instruction=project["scripts"][board["script"]-1]["text"],
                                requirements=board.get("requirements", ""), listening=board.get("listening", project["listening"]),
                                prompt="\n".join(c["prompt"] for c in board["clips"]))
                db.execute("INSERT INTO mv_versions VALUES (?,?,?,?)",
                           (owner, version, stamp, json.dumps(snapshot, ensure_ascii=False)))
        return mv_records.get_record(store, owner, version)


def register(app, config, catalog):
    router = APIRouter(prefix="/api/mv2", tags=["MV 制作 v2"])
    desk = Desk(config, catalog)
    project_files = desk.files
    varying, varying_lock = set(), Lock()

    # Projects

    @router.get("/formats")
    def format_list():
        """MV formats a direction batch can be generated in."""
        return public_formats(config.prompts)

    @router.get("/fields")
    def field_list():
        """Labels of the script and 设定 fields, as the prompt files name them."""
        return public_fields(config.prompts)

    @router.get("/projects")
    def projects():
        rows = [load(path) for path in project_files.root.glob("*/project.json")]
        with catalog.store.connect() as db:
            filmed = filmed_shots(db)
        listed = [{**{k: p[k] for k in ("id", "name", "updated", "stage")}, "progress": list_progress(p, filmed)} for p in rows]
        return sorted(listed, key=lambda p: p["updated"], reverse=True)

    @router.post("/projects")
    def create(body: Name):
        pid = uuid4()
        project = dict(id=pid.hex, name=project_name(body.name), updated=now(), stage="待上传音频",
                       song=None, listening="", scripts=[], slots=[], boards=[])
        write_json(project_files.path(pid), project)
        return project

    @router.post("/projects/{pid}/copy")
    def copy_project(pid: UUID, body: CopyRequest):
        """Try another idea in a project of its own; the source project is left as it is."""
        name = project_name(body.name)
        source = project_files.read(pid)
        number = (source.get("current") or {}).get("script")
        project = copied_project(source, name, [number] if body.upto != "song" and number else [], body.upto == "board")
        desk.write_copy(pid, project)
        return {k: project[k] for k in ("id", "name", "updated", "stage")}

    @router.put("/projects/{pid}/scripts/{version}")
    def edit_script(pid: UUID, version: int, body: ScriptEdit, expected: str):
        """Edit the script in place; shot lists cut from it note which sections changed."""
        def save(p, folder):
            script = item(p["scripts"], version)
            if script.get("draft"):
                raise ValueError("请先将草稿写成剧本")
            fmt = script_format(config.prompts, p, version)
            old_refs = script["document"].get("references", [])
            script["document"] = edited_document(config.prompts, fmt, script["document"], body.document, fmt.bible_facets)
            new_refs = script["document"]["references"]
            new_index = {r["name"]: idx for idx, r in enumerate(new_refs, 1)}
            for idx in slot_indices(p, version):
                s = p["slots"][idx]
                num = s.get("reference")
                if num and num <= len(old_refs) and old_refs[num - 1]["name"] in new_index:
                    new_num = new_index[old_refs[num - 1]["name"]]
                    s["reference"] = new_num
                    ref = new_refs[new_num - 1]
                    for key in ("subject_type", "aspect_ratio", "layout"):
                        if key in ref:
                            s[key] = ref[key]
            script["text"] = document_text(script["document"], config.prompts)
            mark_script_changes(p, version, script)
        return project_files.change(pid, save, expected)

    @router.post("/projects/{pid}/boards/{version}/script-changes/clear")
    def clear_script_changes(pid: UUID, version: int, expected: str):
        def clear(p, folder):
            board = item(p["boards"], version)
            board.pop("script_changes", None)
            board.pop("script_changes_rewritten", None)
        return project_files.change(pid, clear, expected)

    @router.delete("/projects/{pid}")
    def delete_project(pid: UUID):
        """Delete a director-desk project with its shooting workspace; catalog images stay."""
        path = project_files.path(pid)
        if not path.exists():
            raise KeyError("项目不存在")
        owner = workspace_owner(pid)
        with project_files.locked(pid):
            task = desk.direction_status(pid)
            if task and task["status"] in ("queued", "running"):
                raise ValueError("导演方案生成中，完成后可以删除项目")
            with catalog.store.connect() as db:
                has_workspace = db.execute("SELECT 1 FROM mv_records WHERE id=?", (owner,)).fetchone()
            # Refuses while a batch, model operation or video job is still running.
            pending = has_workspace and mv_records.delete_record(catalog.store, owner)["cleanup_pending"]
            path.unlink()
        try:
            shutil.rmtree(path.parent)
        except OSError:
            pending = True
        return {"deleted": True, "cleanup_pending": bool(pending)}

    @router.post("/projects/{pid}/name")
    def rename_project(pid: UUID, body: Name, expected: str):
        name = project_name(body.name)
        updated = project_files.change(pid, lambda project, folder: project.update(name=name), expected)
        return {"name": updated["name"], "updated": updated["updated"]}

    @router.put("/projects/{pid}/current")
    def set_current(pid: UUID, body: CurrentLine):
        """Remember the version being worked on; not an edit, so the revision stays."""
        def save(p, folder):
            if body.script is not None:
                item(p["scripts"], body.script)
            if body.board is not None and item(p["boards"], body.board)["script"] != body.script:
                raise ValueError("分镜与剧本版本不一致")
            direction = body.direction.hex if body.direction else None
            if body.script is not None and script_direction(p, body.script) not in (None, direction):
                raise ValueError("剧本与导演方案不一致")
            if direction and not any(d["id"] == direction for b in p.get("direction_batches", []) for d in b["directions"]) \
                    and script_direction(p, body.script) != direction:
                raise ValueError("导演方案不存在")
            p["current"] = dict(direction=direction, script=body.script, board=body.board)
        return {"current": project_files.change(pid, save, touch=False)["current"]}

    @router.get("/projects/{pid}")
    def project(pid: UUID):
        return desk.project_view(pid)

    @router.get("/projects/{pid}/running")
    def running(pid: UUID):
        if not project_files.path(pid).exists():
            raise KeyError("项目不存在")
        return {"running": desk.running(pid)}

    def operation_view(job):
        return {"operation": job["id"], "kind": job["request"]["operation"],
                "label": OPERATIONS[job["request"]["operation"]][0], "status": job["status"], "error": job["error"]}

    def queue_operation(pid, name, args, expected=None):
        """Queue a long model operation (see OPERATIONS). The checks run under the project lock, so a
        stale page or a project another operation holds is refused before anything is queued."""
        with project_files.locked(pid):
            if expected is not None and project_files.read(pid)["updated"] != expected:
                raise ValueError("项目已更新，请刷新后重试")
            job = catalog.store.enqueue("mv2_operation", {"project_id": pid.hex, "operation": name, "args": args})
        return JSONResponse(operation_view(job), status_code=202)

    @router.get("/projects/{pid}/operations/{job_id}")
    def operation_status(pid: UUID, job_id: str):
        """How a queued operation stands; once it succeeded, the project it changed."""
        job = catalog.store.job(job_id)
        if job["kind"] != "mv2_operation" or job["request"]["project_id"] != pid.hex:
            raise KeyError("找不到这个操作")
        view = operation_view(job)
        if job["status"] == "succeeded":
            view["project"] = desk.project_view(pid)
        return view

    # Song

    @router.post("/projects/{pid}/audio")
    def audio(pid: UUID, body: Upload):
        def save(p, folder):
            if p["song"]:
                raise ValueError("项目已有音频")
            ext = Path(body.name).suffix.lower()
            if ext not in (".mp3", ".flac", ".wav") or len(body.data) > (desk.current_config().app.max_upload_mb * 1024**2 + 2)//3*4:
                raise ValueError("请选择大小符合限制的 MP3、FLAC 或 WAV")
            path = folder / ("song" + ext)
            path.write_bytes(base64.b64decode(body.data, validate=True))
            pcm = media.run([desk.current_config().app.ffmpeg, "-v", "error", "-protocol_whitelist", "file",
                             "-format_whitelist", "mp3,wav,flac", "-i", str(path), "-t",
                             str(desk.current_config().app.max_duration_seconds + 1), "-vn", "-ac", "1", "-ar", "16000",
                             "-f", "s16le", "pipe:1"])
            duration = len(pcm) / 32000
            if not 0 < duration <= desk.current_config().app.max_duration_seconds:
                raise ValueError("音频时长超出限制")
            (folder / "audio.pcm").write_bytes(pcm)
            p.update(song=dict(name=body.name, file=path.name, duration=duration), stage="待分析听感")
        return project_files.change(pid, save)

    @router.get("/projects/{pid}/audio")
    def stream(pid: UUID):
        song = project_files.read(pid)["song"]
        if not song:
            raise KeyError("尚未上传音频")
        return FileResponse(project_files.path(pid).parent / song["file"])

    @router.post("/projects/{pid}/listen", status_code=202)
    def listen(pid: UUID, redo: bool = False):
        return queue_operation(pid, "listen", {"redo": redo})

    @router.put("/projects/{pid}/lyrics")
    def edit_lyrics(pid: UUID, expected: str, lines: list[str]):
        def save(p, folder):
            if "lyrics" not in p:
                raise ValueError("请先识别歌词")
            ranges = p.get("lyric_ranges") or []
            if len(lines) != (len(ranges) or 1):
                raise ValueError("歌词行数已变化，请刷新后重试")
            cleaned = [line.strip() for line in lines]
            for row, text in zip(ranges, cleaned):
                row["text"] = text
            if p["lyrics"] != "\n".join(cleaned):
                # The song's sections are aligned to the lyrics; they are made again from the edited lines.
                p.pop("song_structure", None)
            p["lyrics"] = "\n".join(cleaned)
        return project_files.change(pid, save, expected)

    # Directions and scripts

    @router.get("/projects/{pid}/direction-task")
    def latest_direction_task(pid: UUID):
        task = desk.direction_status(pid)
        if task and task["status"] in ("succeeded", "interrupted"):
            for index, batch in enumerate(project_files.read(pid).get("direction_batches", []), 1):
                if batch.get("job_id") == task["id"]:
                    task.update(status="succeeded", batch={**batch, "index": index})
                    break
        return task

    @router.post("/projects/{pid}/directions", status_code=202)
    def directions(pid: UUID, body: DirectionsRequest, expected: str | None = None, version: int | None = None):
        with project_files.locked(pid):
            p = project_files.read(pid)
            if expected is not None and p["updated"] != expected:
                raise ValueError("项目已更新，请刷新后重试")
            if version is not None and not item(p["scripts"], version).get("draft"):
                raise ValueError("只有草稿可以生成候选方案")
            brief = song_brief(p, body.instruction)
            if "song_structure" not in brief:
                raise ValueError("请先在歌曲页完成歌曲分析")
            brief["previous_concepts"] = previous_concepts(p, None if body.format == AUTO else body.format)
            brief["count"] = body.count
            brief["format"] = body.format
            # A format whose prompt file is broken is refused here, before a job is queued.
            if body.format == AUTO and not formats(config.prompts):
                raise ValueError("所有 MV 类型的提示词文件都有误，请先修正 prompts/mv2-format-*.txt")
            if body.format == AUTO:
                pick_prompt(config.prompts)
            if body.format != AUTO:
                format_of(config.prompts, body.format)
            direction_prompt(config.prompts)
            job = catalog.store.enqueue("mv2_directions", {"project_id": pid.hex, "version": version, "brief": brief})
        return desk.direction_status(pid, job)

    def remove_directions(pid, ids, expected):
        def save(p, folder):
            for did in dict.fromkeys(ids):
                _, direction = library_direction(p, did)
                direction["deleted"] = True
            if not p["scripts"] and not any(not d.get("deleted") for b in p["direction_batches"] for d in b["directions"]):
                p["stage"] = "待选导演方案"
        return project_files.change(pid, save, expected)

    @router.delete("/projects/{pid}/directions/{did}")
    def delete_direction(pid: UUID, did: UUID, expected: str):
        return remove_directions(pid, [did], expected)

    @router.post("/projects/{pid}/directions/delete")
    def delete_directions(pid: UUID, body: DirectionIds, expected: str):
        """Delete several directions at once; scripts already written from them keep their copy."""
        return remove_directions(pid, body.ids, expected)

    @router.post("/projects/{pid}/script-drafts")
    def create_draft(pid: UUID, body: DraftRequest, expected: str, version: int | None = None):
        def save(p, folder):
            batch, direction = library_direction(p, body.direction_id)
            song_brief(p, batch["instruction"])
            draft = dict(draft=True, text="", direction_id=direction["id"], adopted_direction=dict(direction),
                         instruction=batch["instruction"], song_interpretation=batch.get("song_interpretation", ""))
            if version is None:
                p["scripts"].append(draft)
            else:
                old = item(p["scripts"], version)
                if not old.get("draft") or old.get("direction_id"):
                    raise ValueError("请选择尚未采用方案的草稿")
                p["scripts"][version-1] = draft
            move_line(p, version or len(p["scripts"]))
            p["stage"] = f"剧本草稿 · 第 {version or len(p['scripts'])} 稿"
        return project_files.change(pid, save, expected)

    @router.post("/projects/{pid}/scripts", status_code=202)
    def script(pid: UUID, body: ScriptRequest, version: int, expected: str | None = None):
        """Write the draft's script from the direction it adopted."""
        return queue_operation(pid, "script", {"body": body.model_dump(mode="json"), "version": version}, expected)

    # Reference slots and assets

    @router.post("/projects/{pid}/slots")
    def slot(pid: UUID, body: SlotRequest, expected: str | None = None, version: int | None = None):
        def add(p, folder):
            owner = requested_slot_version(p, version, body.script)
            if len(slot_indices(p, owner)) >= 9 or not body.name.strip():
                raise ValueError("请填写槽位名称，最多 9 个槽位")
            slot = dict(name=body.name.strip(), description=body.description, script=owner, asset=None)
            if body.reference:
                ref = item(item(p["scripts"], owner)["document"]["references"], body.reference)
                if ref["name"] != slot["name"]:
                    raise ValueError("参考图清单已更新，请刷新后重试")
                slot.update(reference=body.reference, **{k: ref[k] for k in ("subject_type", "aspect_ratio", "layout", "description")})
            p["slots"].append(slot)
            if body.asset:
                set_picture(p, slot, desk.selected_asset(body.asset))
        return project_files.change(pid, add, expected)

    @router.post("/projects/{pid}/slots/{number}/move/{position}")
    def move_slot(pid: UUID, number: int, position: int, expected: str, version: int | None = None):
        def move(p, folder):
            indices = slot_indices(p, version)
            slots = [p["slots"][i] for i in indices]
            item(slots, number)
            item(slots, position)
            slots.insert(position - 1, slots.pop(number - 1))
            for i, slot in zip(indices, slots):
                p["slots"][i] = slot
        return project_files.change(pid, move, expected)

    @router.post("/projects/{pid}/slots/{number}/remove/{aid}")
    def remove_slot_image(pid: UUID, number: int, aid: UUID, expected: str | None = None, version: int | None = None):
        def remove(project, folder):
            slot = project["slots"][item(slot_indices(project, version), number)]
            if slot["asset"] and slot["asset"]["id"] != aid.hex:
                raise ValueError("此槽位的图片已更换，请刷新后再操作")
            deps = dependent_names(project, slot)
            if deps:
                raise ValueError(f"「{slot['name']}」被 {'、'.join(deps)} 依赖，不能清空图片，请直接重新生成或换图")
            slot["asset"] = None
            slot.pop("dep_assets", None)
        return project_files.change(pid, remove, expected)

    @router.delete("/projects/{pid}/slots/{number}")
    def delete_slot(pid: UUID, number: int, expected: str, version: int | None = None):
        def remove(project, folder):
            slot = project["slots"][item(slot_indices(project, version), number)]
            deps = dependent_names(project, slot)
            if deps:
                raise ValueError(f"「{slot['name']}」被 {'、'.join(deps)} 依赖，不能删除槽位")
            del project["slots"][item(slot_indices(project, version), number)]
        return project_files.change(pid, remove, expected)

    @router.get("/assets")
    def library():
        catalog.sync()
        with catalog.store.connect() as db:
            return [dict(row) for row in db.execute("SELECT * FROM pictures WHERE deleted=0 ORDER BY created DESC")]

    @router.get("/assets/{aid}")
    def image(aid: UUID):
        meta, data = desk.asset_bytes(aid.hex)
        return Response(data, media_type=meta["mime"], headers={"Cache-Control": "no-store"})

    @router.get("/assets/{aid}/prompt")
    def asset_prompt(aid: UUID):
        return desk.asset_prompt(aid)

    @router.post("/projects/{pid}/refs/vary-prompt")
    def vary_prompt(pid: UUID, body: VaryPromptRequest):
        p = project_files.read(pid)
        owner = requested_slot_version(p, None, body.script)
        instruction = body.instruction.strip()
        if not instruction:
            raise ValueError("请先填写槽位描述")
        slot_stub = {
            "name": body.name.strip(),
            "subject_type": body.subject_type.strip(),
            "layout": body.layout.strip(),
        }
        # A paid rewrite: the same request already in flight is refused, not sent twice.
        key = (pid, json.dumps([owner, slot_stub, instruction], ensure_ascii=False))
        with varying_lock:
            if key in varying:
                raise ProjectBusy("正在改写这条描述，请稍候")
            varying.add(key)
        try:
            varied = vary_reference_instruction(
                desk.current_config(), project_files.path(pid).parent, p, owner, slot_stub, instruction
            )
        finally:
            with varying_lock:
                varying.discard(key)
        return {"instruction": varied}

    @router.post("/projects/{pid}/slots/{number}")
    def picture(pid: UUID, number: int, body: PictureRequest, expected: str | None = None, version: int | None = None):
        args = {"body": body.model_dump(mode="json"), "version": version, "number": number}
        if not (body.asset or body.upload):
            return queue_operation(pid, "picture", args, expected)  # Generating calls the image model.
        project_files.change(pid, picture_action(desk, pid, args), expected, label="更新参考图")
        desk.sync_shot_images(pid)
        return adapt_for_display(project_files.read(pid))

    # Shot lists

    @router.post("/projects/{pid}/boards", status_code=202)
    def board(pid: UUID, body: BoardRequest, expected: str | None = None):
        return queue_operation(pid, "board", {"body": body.model_dump(mode="json")}, expected)

    @router.post("/projects/{pid}/boards/{version}/workspace")
    def board_workspace(pid: UUID, version: int):
        return desk.open_workspace(pid, version)

    @router.post("/projects/{pid}/boards/{version}/shots/{number}/edit")
    def save_shot(pid: UUID, version: int, number: int, body: ShotEdit, expected: str):
        def save(project, folder):
            board = item(project["boards"], version)
            shot = item(board["clips"], number)
            validate_prompt(body.prompt, shot, len(board["refs"]))
            prompt = body.prompt.strip()
            sync_vocal_revision(shot, prompt)
            with catalog.store.connect() as db:
                db.execute("BEGIN IMMEDIATE")
                try:
                    snapshot = mv_records.read_board(db, workspace_owner(pid), version)
                except KeyError:
                    snapshot = None
                if snapshot:
                    current = item(snapshot["clips"], number)
                    validate_prompt(prompt, current, len(snapshot["images"]), current.get("excluded_images", []))
                    if (current.get("revisions") or [current["prompt"]])[-1] != prompt:
                        sync_vocal_revision(current, prompt)
                        current.setdefault("revisions", []).append(prompt)
                        current["edit_number"] = current.get("edit_number", 0) + 1
                        mv_records.save_board(db, workspace_owner(pid), version, snapshot)
            shot["prompt"] = prompt
            # A shot revised after its script section changed no longer needs the script-change rewrite.
            changes = board.get("script_changes")
            if changes and set(shot_sections(shot)) & set(changes):
                board["script_changes_rewritten"] = sorted(set(board.get("script_changes_rewritten", [])) | {number})
        return project_files.change(pid, save, expected)

    @router.post("/projects/{pid}/boards/{version}/shots/{number}/rewrite")
    def rewrite_shot(pid: UUID, version: int, number: int, body: ShotEdit):
        project = project_files.read(pid)
        board = item(project["boards"], version)
        shot = item(board["clips"], number)
        refs = board["refs"]
        sections = source_sections(board, shot)
        duration = Decimal(str(shot["end"])) - Decimal(str(shot["start"]))
        fmt = script_format(config.prompts, project, board["script"])
        brief = dict(number=number, duration_seconds=float(duration), audio_duration_seconds=float(duration),
                     shot_start=shot["start"], shot_end=shot["end"], current_prompt=body.prompt,
                     primary_picture=shot["picture"], source_sections=sections,
                     script_context="" if sections else item(project["scripts"], board["script"])["text"],
                     script_rules=config.prompts["mv2-shot-rewrite"] + (f"\n【类型：{fmt.label}】{fmt.board_rules}" if fmt else ""),
                     direction=board.get("requirements", ""),
                     film=film_brief(config.prompts, item(project["scripts"], board["script"])["document"], refs),
                     music_listening=board.get("listening", ""), rewrite_requirements=body.requirements)
        current = desk.current_config()
        content = [dict(type="text", text=json.dumps(brief, ensure_ascii=False)),
                   *picture_content(current, desk.board_images(refs), [r["asset"]["name"] for r in refs])]
        prompt = rewrite_clip_content(current, {**board, "strategy": board.get("strategy", "planned")},
                                      number-1, duration, len(refs), [], content, project_files.path(pid).parent)
        return {"prompt": prompt}

    @router.post("/projects/{pid}/boards/{version}/shots/{number}/first-frame")
    def first_frame(pid: UUID, version: int, number: int, body: FrameRequest):
        """Make the shot's first frame from its reference pictures; takes that name no first frame start from it."""
        project = project_files.read(pid)
        board = item(project["boards"], version)
        clip = item(board["clips"], number)
        script = item(project["scripts"], board["script"])
        prompt, inputs = first_frame_request(config.prompts, script["document"], board, clip, body.ratio)
        if not inputs:
            raise ValueError("这个镜头的参考图已缺失，请先重新切镜或补图")
        prompt, data = desk.generate_image(project_files.path(pid).parent, prompt, body.ratio, inputs)
        width, height, data = prepare_slot_image(data, "image/png", False)
        asset = desk.add_asset(project, f"镜 {number:02d} · 首帧 · {cut_label(project, version)}", "image/png", data, dict(
            width=width, height=height, script=board["script"], source="生成", instruction=prompt))

        def save(p, folder):
            target = item(p["boards"], version)
            item(target["clips"], number)["opening_frame"] = dict(
                asset={k: asset[k] for k in ("id", "name", "mime", "width", "height")}, prompt=prompt)
            target["frame_ratio"] = body.ratio
            desk.set_workspace_frame(pid, version, number, asset)
        return project_files.change(pid, save)

    @router.delete("/projects/{pid}/boards/{version}/shots/{number}/first-frame")
    def remove_first_frame(pid: UUID, version: int, number: int, expected: str):
        """Stop starting the shot's takes from its first frame; the picture stays in the library."""
        def save(p, folder):
            item(item(p["boards"], version)["clips"], number).pop("opening_frame", None)
            desk.set_workspace_frame(pid, version, number, None)
        return project_files.change(pid, save, expected)

    app.include_router(router)
