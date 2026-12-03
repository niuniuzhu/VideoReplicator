"""Step-based MV projects with immutable scripts, asset files and storyboard snapshots."""
import base64
import io
import json
import random
import re
import shutil
import time
from types import SimpleNamespace
from concurrent.futures import ThreadPoolExecutor, as_completed
from decimal import Decimal
from pathlib import Path
from typing import Literal
from uuid import UUID, uuid4

from fastapi import APIRouter
from fastapi.responses import FileResponse, Response
from PIL import Image, UnidentifiedImageError
from pydantic import BaseModel, Field

from . import media, mv_records
from .mv2_dependencies import Dependency, PLAN_RULE, validate_edges, plan_existing, reference_number, dependency_assets
from .models import ModelClient
from .music_listening import request_analysis
from .mv import MVInput, generate_mv_prompt, picture_content, rewrite_clip_content, song_lyrics, source_sections
from .mv2_projects import (COMPOSITIONS, ProjectBusy, Projects, adapt_for_display, adapt_old_reference,
                           composition_type, item, load, requested_slot_version, slot_indices)
from .mv_clip import sync_vocal_revision, validate_prompt
from .mv_records import uploaded_frame
from .storage import now, read_json, write_json


class Name(BaseModel):
    name: str = Field(min_length=1, max_length=255)


class Upload(Name):
    data: str


class Direction(BaseModel):
    title: str = Field(min_length=1)
    concept: str = Field(min_length=1)
    visual_style: str = Field(min_length=1)


class StoryParagraph(BaseModel):
    title: str = ""
    narrative: str = Field(min_length=1)


class DirectionOption(Direction):
    lyric_anchor: str = Field(min_length=1, description="一个可见的行动或画面变化怎样表达全曲主旨；纯音乐写情绪落点")
    music_cue: str = Field(min_length=1, description="一处具体的声画落点")


DIRECTION_COUNT = 6


class DirectionBatch(BaseModel):
    song_interpretation: str = Field(min_length=1, description="本次各方案共用的全曲解读，包含主要表达与情绪变化")
    directions: list[DirectionOption] = Field(min_length=1, max_length=DIRECTION_COUNT)


class ScriptSection(StoryParagraph):
    time_range: str = ""


SubjectType = Literal["人物", "人形虚构角色", "多人组合", "完整场景", "动物", "非人形虚构角色", "场景", "道具"]
AspectRatio = Literal["16:9", "9:16", "1:1"]
IMAGE_SIZES = {"16:9": "1536x864", "9:16": "864x1536", "1:1": "1024x1024"}


class Reference(BaseModel):
    dependencies: list[Dependency] | None = None
    subject_type: SubjectType | None = None
    aspect_ratio: AspectRatio | None = None
    layout: str | None = None
    category: Literal["角色", "场景", "道具"]
    name: str = Field(min_length=1, max_length=255)
    description: str = Field(min_length=1, max_length=4000)


class ScriptDocument(BaseModel):
    director: Direction
    sections: list[ScriptSection] = Field(min_length=1)
    references: list[Reference] = Field(min_length=1, max_length=9)

    def as_text(self):
        d = self.director
        paragraphs = ["【导演方案】", d.title, d.concept, d.visual_style, "【段落剧本】"]
        paragraphs.extend("\n".join(filter(None, [" ".join(filter(None, (s.time_range, s.title))), s.narrative])) for s in self.sections)
        paragraphs.append("【建议参考图】")
        paragraphs.extend(f"{r.category}｜{r.name}\n{r.description}" for r in self.references)
        return "\n\n".join(paragraphs)


class ReferenceDescription(BaseModel):
    description: str = Field(min_length=1, max_length=3200)


class PlannedReference(ReferenceDescription):
    dependencies: list[Dependency] = Field(max_length=9, description=PLAN_RULE)
    name: str = Field(min_length=1, max_length=255)
    subject_type: SubjectType
    shape: Literal["横向", "纵向", "紧凑"]

    def resolve(self, prompts):
        subject = composition_type(self.subject_type, self.name, self.description)
        category = "场景" if subject == "完整场景" else subject if subject in ("场景", "道具") else "角色"
        ratio = "16:9"
        if subject in COMPOSITIONS:
            layout, template = COMPOSITIONS[subject]
            if subject == "完整场景" and self.shape == "纵向":
                ratio = "9:16"
        elif category == "角色":
            humanoid = subject in ("人物", "人形虚构角色")
            layout, template = ("人物五视图", "human") if humanoid else ("生物多视图", "creature")
        else:
            layout, template = ("完整环境图", "environment") if category == "场景" else ("单件白底图", "object")
            if self.shape == "纵向":
                ratio = "9:16"
            elif category == "道具" and self.shape == "紧凑":
                ratio = "1:1"
        framing = prompts["mv-ref-" + template].format(ratio=ratio)
        return Reference(dependencies=self.dependencies, name=self.name, category=category, subject_type=subject, aspect_ratio=ratio,
                         layout=layout, description=self.description.rstrip() + "\n\n" + framing)


class PlannedScript(BaseModel):
    director: Direction
    sections: list[StoryParagraph] = Field(min_length=1)
    references: list[PlannedReference] = Field(min_length=1, max_length=9)


class SlotRequest(Name):
    reference: int | None = Field(default=None, ge=1, le=9)
    asset: UUID | None = None
    description: str = Field(default="", max_length=4000)
    script: int | None = Field(default=None, ge=1)


class DirectionRequest(BaseModel):
    instruction: str = Field(default="", max_length=20000)

class DirectionsRequest(DirectionRequest):
    count: int = Field(default=3, ge=1, le=DIRECTION_COUNT)


class DirectionIds(BaseModel):
    ids: list[UUID] = Field(min_length=1, max_length=500)


class DraftRequest(DirectionRequest):
    direction_id: UUID | None = None


class ScriptRequest(DirectionRequest):
    direction_id: UUID | None = None
    document: ScriptDocument | None = None
    source: int | None = Field(default=None, ge=1)
    text: str | None = Field(default=None, min_length=1, max_length=20000)


class PictureRequest(BaseModel):
    asset: UUID | None = None
    upload: Upload | None = None
    instruction: str = Field(default="", max_length=4000)
    script: int | None = Field(default=None, ge=1)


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
    """A revision belongs to the direction of the script it was revised from."""
    seen = set()
    while number and number not in seen and 1 <= number <= len(project["scripts"]):
        seen.add(number)
        script = project["scripts"][number - 1]
        direction = script.get("direction_id") or (script.get("adopted_direction") or {}).get("id")
        if direction:
            return direction
        number = script.get("source")
    return None


def move_line(project, script=None, board=None):
    """New work becomes the current line: its script, that script's direction and storyboard."""
    project["current"] = dict(direction=script_direction(project, script), script=script, board=board)


class CopyRequest(Name):
    """Where a copied project starts: the song and its ideas, the current script and its images, or also its shot lists."""
    upto: Literal["song", "script", "board"] = "song"


def copied_project(source, name, numbers=(), boards=False):
    """A new project sharing the source's song analysis, with the given scripts, their images and
    (with boards) their shot lists. Shot lists are copied without their videos, which stay in the source."""
    clone = lambda value: json.loads(json.dumps(value))
    keep = ("song", "listening", "lyrics", "lyric_ranges", "direction_batches")
    project = dict(id=uuid4().hex, name=name, updated=now(), stage="待选导演方案" if source["listening"] else "待生成听感",
                   scripts=[], slots=[], boards=[], **{k: clone(source[k]) for k in keep if k in source})
    numbers = [n for n in numbers if 1 <= n <= len(source["scripts"])]
    renumber = {old: new for new, old in enumerate(numbers, 1)}
    slot_ids = {}
    for old in numbers:
        script = clone(source["scripts"][old - 1])
        direction = script_direction(source, old)
        script["source"] = renumber.get(script.get("source"))
        if direction and not script.get("direction_id"):
            script["direction_id"] = direction
        project["scripts"].append(script)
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
        project["stage"] = f"已有分镜 V{len(project['boards'])}" if project["boards"] else \
            f"剧本 V{last} 草稿" if project["scripts"][-1].get("draft") else f"已有剧本 V{last}"
    return project


class ScriptEdit(BaseModel):
    document: ScriptDocument | None = None
    text: str | None = Field(default=None, min_length=1, max_length=20000)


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
    document = script.get("document")
    if not document:
        return [dict(start=0, end=duration, title="剧本原文", narrative=script["text"])]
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


def reference_prompt(config, folder, slot, script, prompt):
    previous = slot.get("description")
    adapt_old_reference(slot, config.prompts)
    if prompt == previous:
        prompt = slot["description"]
    slot_description = prompt
    if script and slot.get("layout") and prompt == slot.get("description"):
        base, separator, framing = prompt.rpartition("\n\n")
        if separator and re.search(r"(?:\d+\s*秒[后前起处]|\d{1,2}:\d{2})", base):
            settings = dict(config.model("rewrite"), system_prompt=config.prompts["mv-ref-description"])
            content = [{"type": "text", "text": json.dumps({"references": [{
                "name": slot["name"], "subject_type": slot.get("subject_type"), "description": base
            }]}, ensure_ascii=False)}]
            static = ModelClient(config, "rewrite", folder, settings=settings).chat_result(
                "mv-ref-description", content, ReferenceDescription)
            if slot.get("subject_type") == "多人组合":
                framing = config.prompts["mv-ref-ensemble"].format(ratio=slot["aspect_ratio"])
            prompt = static.description.rstrip() + separator + framing
    return slot_description, prompt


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


def generate_direction_batch(request, config, folder, job_id):
    projects = Projects(config)
    pid = UUID(request["project_id"])
    brief = request["brief"]
    prompt = (
        "你是 MV 导演。先通读完整歌词，结合听感，用两句话概括全曲的主要表达，以及从开头到结尾的情绪或态度。"
        "结合前后文理解结尾，保留歌词中的犹豫、矛盾和未解决之处。氛围或意象型歌曲可以围绕情绪、重复或意象构思；"
        "歌词稀少时结合音乐结构，纯音乐以听感为依据。\n"
        "按 count 生成相应数量的中文导演方案，共用这份歌曲解读，并保留用户明确的创作要求。每个方案给出标题，用两三句话写清"
        "开头的处境、中间的变化和最后的画面。也可以写表演、空间或视觉意象的发展。简述视觉风格。"
        "歌词落点须点明哪个具体动作或画面变化承载全曲的主要表达；只引用一句歌词不足以说明关联。"
        "纯音乐写情绪落点。声画落点须来自给定听感，写清音乐变化时画面发生什么。\n"
        "creative_angles 是本次随机抽取的切入角度，每个方案各以其中一个作为构思起点，不必在文中点明；"
        "与用户的创作要求或歌曲明显不合时，以用户要求和歌曲为准。\n"
        "previous_concepts 仅用于识别旧方案的具体事件、关键行动与收束方式。歌曲主题、情绪和用户指定的元素"
        "可以反复出现。同一次生成的各个故事或视觉过程也应明显不同，只替换职业、场地或道具不算新构想。"
        "交稿前逐一检查：若与歌曲的联系只剩一句歌词、一个道具或一次踩点，重构该方案。"
        "只返回共同解读和 count 个完成的候选，不输出检查过程。")
    client = ModelClient(config, "rewrite", folder, settings=dict(config.model("rewrite"), system_prompt=prompt))
    batch = client.chat_result("mv2-directions", [{"type": "text", "text": json.dumps(brief, ensure_ascii=False)}], DirectionBatch)
    # Generation runs are still stored together: scripts read the shared interpretation and instruction.
    directions = [dict(d.model_dump(), id=uuid4().hex) for d in batch.directions[:brief.get("count", 3)]]
    def append(project, _folder):
        project.setdefault("direction_batches", []).append({
            "job_id": job_id, "version": request.get("version"), "instruction": brief["instruction"],
            "song_interpretation": batch.song_interpretation, "directions": directions,
        })
        if not project["scripts"]:
            project["stage"] = "已有导演方案"
    while True:
        try:
            projects.change(pid, append, touch=False)
            break
        except ProjectBusy:
            time.sleep(0.25)
    return {"id": directions[0]["id"]}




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


def song_brief(p, instruction):
    if not p["listening"]:
        raise ValueError("请先生成听感")
    if "lyrics" not in p:
        raise ValueError("请先到听歌页识别歌词")
    return {"duration_seconds": p["song"]["duration"], "music_listening": p["listening"],
            "lyrics": p["lyrics"], "lyric_ranges": p.get("lyric_ranges", []), "instruction": instruction}


PREVIOUS_CONCEPT_LIMIT = 12

CREATIVE_ANGLES = (
    "旁观者视角：故事由一个不在核心关系里的人看到", "倒叙：从结局画面开始，逐步回到起因",
    "循环结构：结尾回到开头的场景，但意义已经改变", "一镜到底感：在单一连续空间里推进",
    "表演型：以歌手或舞者的身体表演为主线", "意象型：一个反复出现的物件或自然现象承载情绪变化",
    "时间跨度：同一个人或地点跨越多年的变化", "双线并行：两条看似无关的线在结尾交汇",
    "极简空间：只用一个封闭空间和极少人物", "超现实：现实规则在某个时刻被打破",
    "群像：多个陌生人各自的片段拼成同一种情绪", "反差：画面情绪与歌词表面意思相反，到落点才揭示",
    "视角对调：后半段换成对方或另一方的立场", "纪实感：像偶然记录下的真实生活片段",
    "季节或天气变化作为情绪推进的骨架", "舞台与现实交替：表演空间和故事空间互相渗透",
)


def creative_angles(count=3):
    """Random starting points for one generation run, so new directions are pushed apart without relying on history alone."""
    return random.sample(CREATIVE_ANGLES, count)


def previous_concepts(p):
    """Recent stories already tried in this project, so a new batch of directions avoids repeating them.

    Deleted directions are no longer off-limits, and only the most recent concepts are sent so the
    brief stays short and later batches are not boxed in by every idea ever tried."""
    stories = [d["concept"] for batch in p.get("direction_batches", []) for d in batch["directions"]
               if not d.get("deleted")]
    for script in p["scripts"]:
        director = (script.get("document") or {}).get("director") or {}
        if not script.get("draft"):
            stories.append(director.get("concept") or script["text"][:1000])
    return list(dict.fromkeys(reversed(stories)))[:PREVIOUS_CONCEPT_LIMIT][::-1]


def library_direction(p, did):
    for batch in p.get("direction_batches", []):
        for direction in batch["directions"]:
            if direction["id"] == did.hex and not direction.get("deleted"):
                return batch, direction
    raise ValueError("导演方案已移除或不存在")


def document_text(document):
    validate_edges([r.dependencies or [] for r in document.references])
    text = document.as_text()
    if len(text) > 20000:
        raise ValueError("剧本超过两万字，请缩短后重试")
    return text


def mark_script_changes(p, version, script):
    """Shot lists cut from an edited script take the new section text and note which sections changed."""
    for board in p["boards"]:
        if board["script"] != version or board.get("strategy", "planned") != "planned":
            continue
        try:
            sections = board_sections(script, p["song"]["duration"])
        except ValueError:
            board["script_changes"] = None
            continue
        changes = changed_sections(board.get("sections", []), sections)
        if changes is None:
            board["script_changes"] = None
        elif changes:
            board["script_changes"] = sorted(set(board.get("script_changes") or []) | set(changes))
            for n in changes:
                board["sections"][n - 1] = sections[n - 1]


def plan_script(config, folder, p, body, version):
    """Have the writer model plan a script from the song, optionally following a chosen direction.
    Returns the document with the direction batch and direction it followed (or None)."""
    brief = song_brief(p, body.instruction)
    settings = dict(config.model("rewrite"), system_prompt="\n\n".join(
        (config.prompts["mv-script"], config.prompts["mv-ref-description"], PLAN_RULE)))
    batch = direction = None
    if body.direction_id:
        draft = item(p["scripts"], version) if version else {}
        if draft.get("adopted_direction"):
            if draft["direction_id"] != body.direction_id.hex:
                raise ValueError("请选择当前草稿已采用的方案")
            selected = draft, draft["adopted_direction"]
        else:
            selected = next(((batch, d) for batch in p.get("direction_batches", [])
                             if batch.get("version") == version
                             for d in batch["directions"] if d["id"] == body.direction_id.hex and not d.get("deleted")), None)
        if selected is None:
            raise ValueError("此导演方案不属于当前剧本版本")
        batch, direction = selected
        brief.update(instruction=batch["instruction"], selected_direction=direction)
        settings["system_prompt"] += "\n按 selected_direction 展开正文和参考素材，保留其标题、核心行动、结局、视觉风格与声画落点。"
        if batch.get("song_interpretation"):
            brief["song_interpretation"] = batch["song_interpretation"]
            settings["system_prompt"] += "以本轮全曲解读为依据，在正文中用具体行动或视觉变化兑现所选方案的歌词或情绪落点。"
    client = ModelClient(config, "rewrite", folder, settings=settings)
    content = [{"type": "text", "text": json.dumps(brief, ensure_ascii=False)}]
    plan = client.chat_result("mv-script", content, PlannedScript)
    document = ScriptDocument(director=plan.director, sections=[ScriptSection(**s.model_dump()) for s in plan.sections],
                              references=[r.resolve(config.prompts) for r in plan.references])
    return document, batch, direction


def analyze_song(config, files, pid, p, folder):
    """Fill in the missing listening notes and lyrics in parallel, saving each as soon as it arrives."""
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
        if not p["listening"]:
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
            if p["listening"] and "lyrics" in p and not p["scripts"]:
                p["stage"] = "待写剧本"
            # Keep each completed result even if its sibling fails or the service stops.
            write_json(files.path(pid), p)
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
                "first_direction": job["result_id"]}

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
        p = adapt_for_display(self.files.read(pid), self.config.prompts)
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
            for slot in [*p["slots"], *(r for b in p["boards"] for r in b["refs"])]:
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
        if snapshot.is_file():
            return {"prompt": snapshot.read_bytes().decode("utf-8")}

        # Early assets predate prompt snapshots. Generation and asset creation
        # were serialized by the origin project's lock.
        folder = self.files.path(UUID(meta["project"])).parent
        calls = (read_json(path) for path in (folder / "calls").glob("*.json"))
        latest = max((call for call in calls if call.get("tag") == "mv-reference"
                      and call["started_at"] <= meta["created"]),
                     key=lambda call: call["started_at"], default=None)
        if latest and latest["status"] == "succeeded":
            prompt = (latest["request"].get("json") or latest["request"]["data"])["prompt"]
            size = (self.assets / aid.hex).stat().st_size
            marker = f"[image omitted; {(size + 2) // 3 * 4} characters]"
            images = (latest.get("response") or {}).get("data") or []
            if (meta["instruction"] in prompt and images
                    and images[0].get("b64_json") == marker):
                return {"prompt": prompt}
        raise KeyError("未找到这张图片对应的原始生图记录")

    def generate_slot_image(self, p, folder, slot, owner, body):
        """Generate a slot's reference picture, feeding in the pictures it depends on.
        Returns the slot's new description, the prompt sent, the PNG and its input pictures."""
        config = self.config
        if not body.instruction.strip():
            raise ValueError("请填写生图提示词")
        if body.script:
            item(p["scripts"], body.script)
        slot_description, prompt = reference_prompt(config, folder, slot, body.script, body.instruction)
        script = item(p["scripts"], owner) if p["scripts"] else {}
        refs = (script.get("document") or {}).get("references", [])
        if reference_number(slot, refs) and len(refs) > 1:
            plan_existing(config, folder, script)
        inputs = dependency_assets(script, [p["slots"][i] for i in slot_indices(p, owner)], slot)
        settings = None
        files = []
        if inputs:
            settings = config.model("image")
            settings["endpoint"] = settings.get("edit_endpoint", "images/edits")
            for index, source in enumerate(inputs, 1):
                row, pixels = self.asset_bytes(source["asset_id"])
                if len(pixels) > config.app.max_model_file_mb * 1024**2:
                    raise ValueError("参考图超过模型文件大小上限")
                ext = row["mime"].split("/")[-1]
                files.append(("image[]", (source["asset_id"] + "." + ext, pixels, row["mime"])))
                prompt += f"\n输入图{index}「{source['name']}」：{source['use']}"
        client = ModelClient(config, "image", folder, settings=settings)
        parameters = dict(client.settings.get("parameters", {}))
        if slot.get("aspect_ratio"):
            parameters.pop("aspect_ratio", None)
            parameters.pop("resolution", None)
            parameters["size"] = IMAGE_SIZES[slot["aspect_ratio"]]
        payload = {**parameters, "model": client.settings["model"], "prompt": prompt, "n": 1}
        raw = client.request("mv-reference", **({"data": payload, "files": files} if files else {"json": payload}))
        return slot_description, prompt, base64.b64decode(raw["data"][0]["b64_json"], validate=True), inputs

    def add_slot_asset(self, p, name, mime, data, meta):
        """Store an uploaded or generated slot picture in the catalog; returns its metadata."""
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
                    mv_records.replace_board_image(self.catalog.store, owner, v, i + 1, body, self.config.app.max_model_file_mb)
                done.append((v, i, asset))
            except (KeyError, ValueError):
                continue  # Left as it was; the shot list still says its images changed.
        if done:
            def save(p, folder):
                for v, i, asset in done:
                    p["boards"][v - 1]["refs"][i]["asset"] = json.loads(json.dumps(asset))
            self.files.change(pid, save, touch=False)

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
                snapshot = dict(song=track, images=images, clips=board["clips"], duration=song["duration"],
                                strategy=board.get("strategy", "planned"), max_shot=board.get("max_shot", 15),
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

    # Projects

    @router.get("/projects")
    def projects():
        rows = [load(path) for path in project_files.root.glob("*/project.json")]
        return sorted(({k: p[k] for k in ("id", "name", "updated", "stage")} for p in rows),
                      key=lambda p: p["updated"], reverse=True)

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
            if body.document is not None:
                text = document_text(body.document)
                script["document"] = body.document.model_dump()
            elif body.text is not None:
                text = body.text
            else:
                raise ValueError("剧本内容为空")
            if not text.strip():
                raise ValueError("剧本内容为空")
            script["text"] = text
            mark_script_changes(p, version, script)
        return project_files.change(pid, save, expected)

    @router.post("/projects/{pid}/boards/{version}/script-changes/clear")
    def clear_script_changes(pid: UUID, version: int, expected: str):
        return project_files.change(pid, lambda p, folder: item(p["boards"], version).pop("script_changes", None), expected)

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

    # Song

    @router.post("/projects/{pid}/audio")
    def audio(pid: UUID, body: Upload):
        def save(p, folder):
            if p["song"]:
                raise ValueError("项目已有音频")
            ext = Path(body.name).suffix.lower()
            if ext not in (".mp3", ".flac", ".wav") or len(body.data) > (config.app.max_upload_mb * 1024**2 + 2)//3*4:
                raise ValueError("请选择大小符合限制的 MP3、FLAC 或 WAV")
            path = folder / ("song" + ext)
            path.write_bytes(base64.b64decode(body.data, validate=True))
            pcm = media.run([config.app.ffmpeg, "-v", "error", "-protocol_whitelist", "file",
                             "-format_whitelist", "mp3,wav,flac", "-i", str(path), "-t",
                             str(config.app.max_duration_seconds + 1), "-vn", "-ac", "1", "-ar", "16000",
                             "-f", "s16le", "pipe:1"])
            duration = len(pcm) / 32000
            if not 0 < duration <= config.app.max_duration_seconds:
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

    @router.post("/projects/{pid}/listen")
    def listen(pid: UUID):
        return project_files.change(pid, lambda p, folder: analyze_song(config, project_files, pid, p, folder))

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
            brief["previous_concepts"] = previous_concepts(p)
            brief["count"] = body.count
            brief["creative_angles"] = creative_angles(body.count)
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
            song_brief(p, body.instruction)
            draft = dict(draft=True, text="", instruction=body.instruction)
            if body.direction_id:
                batch, direction = library_direction(p, body.direction_id)
                draft.update(direction_id=direction["id"], adopted_direction=dict(direction),
                             instruction=batch["instruction"], song_interpretation=batch.get("song_interpretation", ""))
            if version is None:
                p["scripts"].append(draft)
            else:
                old = item(p["scripts"], version)
                if not old.get("draft") or old.get("direction_id") or not body.direction_id:
                    raise ValueError("请选择尚未采用方案的草稿")
                p["scripts"][version-1] = draft
            move_line(p, version or len(p["scripts"]))
            p["stage"] = f"剧本 V{version or len(p['scripts'])} 草稿"
        return project_files.change(pid, save, expected)

    @router.post("/projects/{pid}/scripts")
    def script(pid: UUID, body: ScriptRequest, expected: str | None = None, version: int | None = None):
        def save(p, folder):
            if version is not None and (not item(p["scripts"], version).get("draft") or not body.direction_id
                                        or body.source or body.text is not None or body.document is not None):
                raise ValueError("请选择当前草稿的导演方案")
            if not p["listening"]:
                raise ValueError("请先生成听感")
            if body.source:
                item(p["scripts"], body.source)
            text, document, batch, direction = body.text, body.document, None, None
            planned = text is None and document is None
            if planned:
                document, batch, direction = plan_script(config, folder, p, body, version)
            if document is not None:
                text = document_text(document)
            if not text.strip():
                raise ValueError("剧本内容为空")
            record = dict(text=text, source=body.source, document=document.model_dump() if document else None)
            if planned and direction is not None:
                record["direction_id"] = body.direction_id.hex
                record["adopted_direction"] = dict(direction)
                record["song_interpretation"] = batch.get("song_interpretation", "")
            elif body.source:
                parent = item(p["scripts"], body.source)
                record.update({k: parent[k] for k in ("direction_id", "adopted_direction", "song_interpretation") if k in parent})
            if version is None:
                p["scripts"].append(record)
            else:
                p["scripts"][version - 1] = record
            move_line(p, version or len(p["scripts"]))
            p["stage"] = f"已有剧本 V{version or len(p['scripts'])}"
        return project_files.change(pid, save, expected)

    @router.post("/projects/{pid}/scripts/{version}/dependencies")
    def prepare_dependencies(pid: UUID, version: int, expected: str):
        return project_files.change(pid, lambda p, folder: plan_existing(config, folder, item(p["scripts"], version)), expected)

    @router.put("/projects/{pid}/scripts/{version}/dependencies/{number}/{edge}/{source}")
    def confirm_dependency(pid: UUID, version: int, number: int, edge: int, source: int, expected: str):
        def save(p, folder):
            script = item(p["scripts"], version)
            ref = item(script["document"]["references"], number)
            options = item(ref["dependencies"], edge)["sources"]
            if source not in options:
                raise ValueError("请选择清单中的候选参考图")
            script.setdefault("dependency_choices", {})[f"{number}.{edge-1}"] = source
        return project_files.change(pid, save, expected)

    # Reference slots and assets

    @router.post("/projects/{pid}/slots")
    def slot(pid: UUID, body: SlotRequest, expected: str | None = None, version: int | None = None):
        def add(p, folder):
            owner = requested_slot_version(p, version, body.script)
            if len(slot_indices(p, owner)) >= 9 or not body.name.strip():
                raise ValueError("请填写槽位名称，最多 9 个槽位")
            slot = dict(name=body.name.strip(), description=body.description, script=owner, asset=None)
            if body.script:
                doc = item(p["scripts"], body.script).get("document") or {}
                refs = doc.get("references", [])
                if body.reference:
                    item(refs, body.reference)
                for ref_number, ref in enumerate(refs, 1):
                    if body.reference and body.reference != ref_number:
                        continue
                    resolved = ref.copy()
                    adapt_old_reference(resolved, config.prompts)
                    if ref["name"] == body.name and body.description in (ref["description"], resolved["description"]):
                        slot["reference"] = ref_number
                        slot.update({k: resolved[k] for k in ("subject_type", "aspect_ratio", "layout", "description") if resolved.get(k)})
                        break
                if body.reference and slot.get("reference") != body.reference:
                    raise ValueError("参考图清单已更新，请刷新后重试")
            if body.asset:
                slot["asset"] = desk.selected_asset(body.asset)
            p["slots"].append(slot)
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
            slot["asset"] = None
        return project_files.change(pid, remove, expected)

    @router.delete("/projects/{pid}/slots/{number}")
    def delete_slot(pid: UUID, number: int, expected: str, version: int | None = None):
        def remove(project, folder):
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

    @router.post("/projects/{pid}/slots/{number}")
    def picture(pid: UUID, number: int, body: PictureRequest, expected: str | None = None, version: int | None = None):
        def choose(p, folder):
            owner = requested_slot_version(p, version, body.script)
            slot = p["slots"][item(slot_indices(p, owner), number)]
            if body.asset:
                slot["asset"] = desk.selected_asset(body.asset)
                return
            if body.upload:
                if len(body.upload.data) > config.app.max_model_file_mb * 1024**2 * 4/3 + 100:
                    raise ValueError("图片超过大小限制")
                mime, data = uploaded_frame(body.upload.data)
                width, height, data = prepare_slot_image(data, mime, False)
                slot["asset"] = desk.add_slot_asset(p, body.upload.name, mime, data, dict(
                    width=width, height=height, script=body.script, source="上传", instruction=body.instruction))
                return
            slot_description, prompt, data, inputs = desk.generate_slot_image(p, folder, slot, owner, body)
            white_background = slot.get("layout") in ("人物五视图", "生物多视图", "单件白底图")
            width, height, data = prepare_slot_image(data, "image/png", white_background)
            meta = dict(width=width, height=height, script=body.script, source="生成", instruction=prompt)
            if inputs:
                meta["reference_inputs"] = inputs
            slot["asset"] = desk.add_slot_asset(p, slot["name"], "image/png", data, meta)
            slot["description"] = slot_description
        project_files.change(pid, choose, expected)
        desk.sync_shot_images(pid)
        return adapt_for_display(project_files.read(pid), config.prompts)

    # Shot lists

    @router.post("/projects/{pid}/boards")
    def board(pid: UUID, body: BoardRequest, expected: str | None = None):
        def generate(p, folder):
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
            script_brief = dict(sections=sections, requirements=body.requirements,
                                rules=config.prompts["mv2-board-plan"])
            request = MVInput(duration=song["duration"], max_shot=body.max_shot, strategy="planned",
                              instruction="",
                              images=images, image_names=[r["asset"]["name"] for r in refs],
                              pcm=base64.b64encode((folder / "audio.pcm").read_bytes()).decode(),
                              song_name=song["name"])
            if script.get("document"):
                script_brief["director"] = script["document"]["director"]
            bindings = [dict(picture=i, slot=r["name"], subject_type=r.get("subject_type"),
                             selected_asset=r["asset"]["name"]) for i, r in enumerate(refs, 1)]
            clips = generate_mv_prompt(config, request, call_folder=folder, listening_text=p["listening"],
                                       reference_bindings=bindings, script_brief=script_brief,
                                       transcript=([p["lyrics"]], p.get("lyric_ranges", [])) if "lyrics" in p else None)
            p["boards"].append(dict(script=body.script, refs=refs, clips=clips, sections=sections,
                                    strategy="planned", max_shot=body.max_shot, requirements=body.requirements,
                                    listening=p["listening"], writer_model=request._writer_model))
            move_line(p, body.script, len(p["boards"]))
            p["stage"] = f"已有分镜 V{len(p['boards'])}"
        return project_files.change(pid, generate, expected)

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
        return project_files.change(pid, save, expected)

    @router.post("/projects/{pid}/boards/{version}/shots/{number}/rewrite")
    def rewrite_shot(pid: UUID, version: int, number: int, body: ShotEdit):
        project = project_files.read(pid)
        board = item(project["boards"], version)
        shot = item(board["clips"], number)
        refs = board["refs"]
        sections = source_sections(board, shot)
        duration = Decimal(str(shot["end"])) - Decimal(str(shot["start"]))
        brief = dict(number=number, duration_seconds=float(duration), audio_duration_seconds=float(duration),
                     shot_start=shot["start"], shot_end=shot["end"], current_prompt=body.prompt,
                     primary_picture=shot["picture"], source_sections=sections,
                     script_context="" if sections else item(project["scripts"], board["script"])["text"],
                     script_rules=config.prompts["mv2-shot-rewrite"], direction=board.get("requirements", ""),
                     music_listening=board.get("listening", ""), rewrite_requirements=body.requirements)
        content = [dict(type="text", text=json.dumps(brief, ensure_ascii=False)),
                   *picture_content(config, desk.board_images(refs), [r["asset"]["name"] for r in refs])]
        prompt = rewrite_clip_content(config, {**board, "strategy": board.get("strategy", "planned")},
                                      number-1, duration, len(refs), [], content, project_files.path(pid).parent)
        return {"prompt": prompt}

    app.include_router(router)
