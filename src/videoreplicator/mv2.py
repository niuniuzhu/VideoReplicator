"""Step-based MV projects with immutable scripts, asset files and storyboard snapshots."""
import base64
import io
import json
import re
from concurrent.futures import ThreadPoolExecutor, as_completed
from decimal import Decimal
from pathlib import Path
from typing import Literal
from uuid import UUID, uuid4

from fastapi import APIRouter
from fastapi.responses import FileResponse
from PIL import Image, UnidentifiedImageError
from pydantic import BaseModel, Field

from . import media, mv_records
from .models import ModelClient
from .music_listening import request_analysis
from .mv import MVInput, generate_mv_prompt, picture_content, rewrite_clip_content, song_lyrics, source_sections
from .mv2_projects import (COMPOSITIONS, Projects, adapt_for_display, adapt_old_reference,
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


class ScriptSection(StoryParagraph):
    time_range: str = ""


SubjectType = Literal["人物", "人形虚构角色", "多人组合", "完整场景", "动物", "非人形虚构角色", "场景", "道具"]
AspectRatio = Literal["16:9", "9:16", "1:1"]
IMAGE_SIZES = {"16:9": "1536x864", "9:16": "864x1536", "1:1": "1024x1024"}


class Reference(BaseModel):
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
        return Reference(name=self.name, category=category, subject_type=subject, aspect_ratio=ratio,
                         layout=layout, description=self.description.rstrip() + "\n\n" + framing)


class PlannedScript(BaseModel):
    director: Direction
    sections: list[StoryParagraph] = Field(min_length=1)
    references: list[PlannedReference] = Field(min_length=1, max_length=9)


class SlotRequest(Name):
    asset: UUID | None = None
    description: str = Field(default="", max_length=4000)
    script: int | None = Field(default=None, ge=1)


class ScriptRequest(BaseModel):
    document: ScriptDocument | None = None
    instruction: str = Field(default="", max_length=20000)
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


def register(app, config, catalog):
    router = APIRouter(prefix="/api/mv2", tags=["MV 制作 v2"])
    project_files = Projects(config)
    assets = project_files.root / "assets"

    def asset_bytes(aid):
        with catalog.store.connect() as db:
            return catalog.bytes(db, aid)

    @router.get("/projects")
    def projects():
        rows = [load(path) for path in project_files.root.glob("*/project.json")]
        return sorted(({k: p[k] for k in ("id", "name", "updated", "stage")} for p in rows),
                      key=lambda p: p["updated"], reverse=True)

    @router.post("/projects")
    def create(body: Name):
        if not body.name.strip():
            raise ValueError("请输入项目名称")
        pid = uuid4()
        project = dict(id=pid.hex, name=body.name.strip(), updated=now(), stage="待上传音频",
                       song=None, listening="", scripts=[], slots=[], boards=[])
        write_json(project_files.path(pid), project)
        return project

    @router.post("/projects/{pid}/name")
    def rename_project(pid: UUID, body: Name, expected: str):
        name = body.name.strip()
        if not name:
            raise ValueError("请输入项目名称")
        updated = project_files.change(pid, lambda project, folder: project.update(name=name), expected)
        return {"name": updated["name"], "updated": updated["updated"]}

    @router.get("/projects/{pid}")
    def project(pid: UUID):
        p=adapt_for_display(project_files.read(pid), config.prompts)
        checked={}
        with catalog.store.connect() as db:
            p["open_batch_versions"] = [row[0] for row in db.execute(
                "SELECT version FROM mv_batches WHERE owner=? AND state IN ('running','failed') ORDER BY version",
                ("mv2_" + pid.hex,))]
            for row in db.execute("SELECT number,snapshot FROM mv_versions WHERE record_id=?", ("mv2_" + pid.hex,)):
                if 1 <= row["number"] <= len(p["boards"]):
                    saved = json.loads(row["snapshot"])
                    for clip, current in zip(p["boards"][row["number"]-1]["clips"], saved["clips"]):
                        if current.get("revisions"):
                            clip["prompt"] = current["revisions"][-1]
                            if current.get("plan"):
                                clip["plan"] = current["plan"]
            for slot in [*p["slots"], *(r for b in p["boards"] for r in b["refs"])]:
                asset=slot.get("asset")
                if not asset: continue
                aid=asset["id"]
                if aid not in checked:
                    try:
                        catalog.bytes(db,aid)
                        checked[aid]=True
                    except (KeyError,ValueError):
                        checked[aid]=False
                if not checked[aid]:
                    asset["missing"]=True
        return p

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
        song = project(pid)["song"]
        if not song:
            raise KeyError("尚未上传音频")
        return FileResponse(project_files.path(pid).parent / song["file"])

    @router.post("/projects/{pid}/listen")
    def listen(pid: UUID):
        def analyze(p, folder):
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
                    write_json(project_files.path(pid), p)
            if errors:
                raise ValueError("；".join(errors))
        return project_files.change(pid, analyze)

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

    @router.post("/projects/{pid}/scripts")
    def script(pid: UUID, body: ScriptRequest):
        def save(p, folder):
            if not p["listening"]:
                raise ValueError("请先生成听感")
            if body.source:
                item(p["scripts"], body.source)
            text = body.text
            document = body.document
            if text is None and document is None:
                if "lyrics" not in p:
                    raise ValueError("请先到听歌页识别歌词")
                settings = dict(config.model("rewrite"), system_prompt="\n\n".join(
                    (config.prompts["mv-script"], config.prompts["mv-ref-description"])))
                client = ModelClient(config, "rewrite", folder, settings=settings)
                brief = {"duration_seconds": p["song"]["duration"], "music_listening": p["listening"],
                         "lyrics": p["lyrics"], "lyric_ranges": p.get("lyric_ranges", []), "instruction": body.instruction}
                content = [{"type": "text", "text": json.dumps(brief, ensure_ascii=False)}]
                plan = client.chat_result("mv-script", content, PlannedScript)
                document = ScriptDocument(director=plan.director, sections=[ScriptSection(**s.model_dump()) for s in plan.sections],
                                          references=[r.resolve(config.prompts) for r in plan.references])
            if document is not None:
                text = document.as_text()
                if len(text) > 20000:
                    raise ValueError("剧本超过两万字，请缩短后重试")
            if not text.strip():
                raise ValueError("剧本内容为空")
            p["scripts"].append(dict(text=text, source=body.source, document=document.model_dump() if document else None))
            p["stage"] = f"已有剧本 V{len(p['scripts'])}"
        return project_files.change(pid, save)

    def selected_asset(aid):
        row, _ = asset_bytes(aid.hex)
        path = assets / (aid.hex + ".json")
        return load(path) if path.exists() else dict(id=row["id"], name=row["name"], mime=row["mime"], source="资产库")

    @router.post("/projects/{pid}/slots")
    def slot(pid: UUID, body: SlotRequest, expected: str | None = None, version: int | None = None):
        def add(p, folder):
            owner = requested_slot_version(p, version, body.script)
            if len(slot_indices(p, owner)) >= 9 or not body.name.strip():
                raise ValueError("请填写槽位名称，最多 9 个槽位")
            slot = dict(name=body.name.strip(), description=body.description, script=owner, asset=None)
            if body.script:
                doc = item(p["scripts"], body.script).get("document") or {}
                for ref in doc.get("references", []):
                    resolved = ref.copy()
                    adapt_old_reference(resolved, config.prompts)
                    if ref["name"] == body.name and body.description in (ref["description"], resolved["description"]):
                        slot.update({k: resolved[k] for k in ("subject_type", "aspect_ratio", "layout", "description") if resolved.get(k)})
                        break
            if body.asset:
                slot["asset"] = selected_asset(body.asset)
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
        from fastapi.responses import Response
        meta, data = asset_bytes(aid.hex)
        return Response(data,media_type=meta["mime"],headers={"Cache-Control":"no-store"})

    @router.get("/assets/{aid}/prompt")
    def asset_prompt(aid: UUID):
        asset_bytes(aid.hex)
        meta = load(assets / (aid.hex + ".json"))
        if meta["source"] != "生成":
            raise KeyError("上传图片没有生图提示词")
        snapshot = assets / (aid.hex + ".prompt.txt")
        if snapshot.is_file():
            return {"prompt": snapshot.read_bytes().decode("utf-8")}

        # Early assets predate prompt snapshots. Generation and asset creation
        # were serialized by the origin project's lock.
        folder = project_files.path(UUID(meta["project"])).parent
        calls = (read_json(path) for path in (folder / "calls").glob("*.json"))
        latest = max((call for call in calls if call.get("tag") == "mv-reference"
                      and call["started_at"] <= meta["created"]),
                     key=lambda call: call["started_at"], default=None)
        if latest and latest["status"] == "succeeded":
            prompt = latest["request"]["json"]["prompt"]
            size = (assets / aid.hex).stat().st_size
            marker = f"[image omitted; {(size + 2) // 3 * 4} characters]"
            images = (latest.get("response") or {}).get("data") or []
            if (meta["instruction"] in prompt and images
                    and images[0].get("b64_json") == marker):
                return {"prompt": prompt}
        raise KeyError("未找到这张图片对应的原始生图记录")

    @router.post("/projects/{pid}/slots/{number}")
    def picture(pid: UUID, number: int, body: PictureRequest, expected: str | None = None, version: int | None = None):
        def choose(p, folder):
            owner = requested_slot_version(p, version, body.script)
            slot = p["slots"][item(slot_indices(p, owner), number)]
            if body.asset:
                slot["asset"] = selected_asset(body.asset)
                return
            if body.upload:
                if len(body.upload.data) > config.app.max_model_file_mb * 1024**2 * 4/3 + 100:
                    raise ValueError("图片超过大小限制")
                mime, data = uploaded_frame(body.upload.data)
                name = body.upload.name
            else:
                if not body.instruction.strip():
                    raise ValueError("请填写生图提示词")
                if body.script:
                    item(p["scripts"], body.script)
                slot_description, prompt = reference_prompt(config, folder, slot, body.script, body.instruction)
                client = ModelClient(config, "image", folder)
                parameters = dict(client.settings.get("parameters", {}))
                if slot.get("aspect_ratio"):
                    parameters.pop("aspect_ratio", None)
                    parameters.pop("resolution", None)
                    parameters["size"] = IMAGE_SIZES[slot["aspect_ratio"]]
                raw = client.request("mv-reference", json={**parameters,
                                     "model":client.settings["model"], "prompt":prompt,"n":1})
                mime, data = "image/png", base64.b64decode(raw["data"][0]["b64_json"], validate=True)
                name = slot["name"]
            white_background = not body.upload and slot.get("layout") in ("人物五视图", "生物多视图", "单件白底图")
            width, height, data = prepare_slot_image(data, mime, white_background)
            aid = uuid4().hex
            meta = dict(id=aid, name=name, width=width, height=height, mime=mime, created=now(), project=p["id"], script=body.script,
                        source="上传" if body.upload else "生成", instruction=body.instruction if body.upload else prompt)
            assets.mkdir(parents=True, exist_ok=True)
            with catalog.store.connect() as db:
                db.execute("BEGIN IMMEDIATE")
                target=assets/aid
                catalog.add(db,aid,p["id"],meta["source"],name,mime,data,meta["created"],
                                      catalog.store.relative(target),aid)
                # Source IDs retain their original generation metadata. All aliases
                # serve the same catalogue bytes, including older duplicate uploads.
                if not body.upload:
                    (assets / (aid + ".prompt.txt")).write_bytes(prompt.encode("utf-8"))
                write_json(assets / (aid + ".json"), meta)
            slot["asset"] = meta
            if not body.upload:
                slot["description"] = slot_description
        return project_files.change(pid, choose, expected)

    def board_images(refs):
        images = []
        for ref in refs:
            try:
                row, data = asset_bytes(ref["asset"]["id"])
            except (KeyError, ValueError) as exc:
                raise ValueError(f"槽位 {ref['number']} · {ref['name']}：缺失资产，请重新选图") from exc
            images.append(f"data:{row['mime']};base64," + base64.b64encode(data).decode())
        return images

    @router.post("/projects/{pid}/boards")
    def board(pid: UUID, body: BoardRequest, expected: str | None = None):
        def generate(p, folder):
            script = item(p["scripts"], body.script)
            indices = slot_indices(p, body.script)
            for i in indices:
                p["slots"][i].setdefault("slot_id", uuid4().hex)
            refs = [dict(number=n, **p["slots"][item(indices, n)]) for n in body.slots]
            if len(set(body.slots)) != len(refs) or any(not ref["asset"] for ref in refs):
                raise ValueError("请选择已填图的不同槽位")
            song = p["song"]
            def encoded(path):
                return base64.b64encode(path.read_bytes()).decode()
            images = board_images(refs)
            sections = board_sections(script, song["duration"])
            script_brief = dict(sections=sections, requirements=body.requirements,
                                rules=config.prompts["mv2-board-plan"])
            request = MVInput(duration=song["duration"], max_shot=body.max_shot, strategy="planned",
                              instruction="",
                              images=images, image_names=[r["asset"]["name"] for r in refs], pcm=encoded(folder / "audio.pcm"),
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
            p["stage"] = f"已有分镜 V{len(p['boards'])}"
        return project_files.change(pid, generate, expected)

    @router.post("/projects/{pid}/boards/{version}/workspace")
    def board_workspace(pid: UUID, version: int):
        owner = "mv2_" + pid.hex
        store = catalog.store
        with store.connect() as db:
            db.execute("BEGIN IMMEDIATE")
            exists = db.execute("SELECT 1 FROM mv_versions WHERE record_id=? AND number=?", (owner, version)).fetchone()
            if not exists:
                project = project_files.read(pid)
                board = item(project["boards"], version)
                song = project["song"]
                stamp = now()
                db.execute("""INSERT INTO mv_records(id,name,created_at,last_version) VALUES(?,?,?,?)
                              ON CONFLICT(id) DO UPDATE SET last_version=MAX(last_version,excluded.last_version)""",
                           (owner, project["name"], stamp, version))

                def media_entry(name, mime, data):
                    key = store.save_mv_media(db, owner, mime, data, name)
                    return {"name": name, "url": f"/api/mv/records/{owner}/media/{key}"}

                audio = project_files.path(pid).parent / song["file"]
                mime = {".mp3": "audio/mpeg", ".flac": "audio/flac", ".wav": "audio/wav"}[audio.suffix]
                track = media_entry(song["name"], mime, audio.read_bytes())
                images = []
                for ref in board["refs"]:
                    asset = ref["asset"]
                    try:
                        row, data = catalog.bytes(db, asset["id"])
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

    @router.post("/projects/{pid}/boards/{version}/shots/{number}/edit")
    def save_shot(pid: UUID, version: int, number: int, body: ShotEdit, expected: str):
        def save(project, folder):
            board = item(project["boards"], version)
            shot = item(board["clips"], number)
            validate_prompt(body.prompt, shot, len(board["refs"]))
            prompt = body.prompt.strip()
            sync_vocal_revision(shot, prompt)
            owner = "mv2_" + pid.hex
            with catalog.store.connect() as db:
                db.execute("BEGIN IMMEDIATE")
                try:
                    snapshot = mv_records.read_board(db, owner, version)
                except KeyError:
                    snapshot = None
                if snapshot:
                    current = item(snapshot["clips"], number)
                    validate_prompt(prompt, current, len(snapshot["images"]), current.get("excluded_images", []))
                    if (current.get("revisions") or [current["prompt"]])[-1] != prompt:
                        sync_vocal_revision(current, prompt)
                        current.setdefault("revisions", []).append(prompt)
                        current["edit_number"] = current.get("edit_number", 0) + 1
                        mv_records.save_board(db, owner, version, snapshot)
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
                   *picture_content(config, board_images(refs), [r["asset"]["name"] for r in refs])]
        prompt = rewrite_clip_content(config, {**board, "strategy": board.get("strategy", "planned")},
                                      number-1, duration, len(refs), [], content, project_files.path(pid).parent)
        return {"prompt": prompt}

    app.include_router(router)
