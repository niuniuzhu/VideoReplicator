"""Scripts and their 设定 (bible).

A script is written in two model calls. The first writes the sections and names who and what appears
in each (characters, location, props). The second, the 设定, fixes the film's look and writes every
named subject's appearance. Reference pictures are derived from the 设定 by the program, so every
picture of the film carries the same medium, period and texture, and a person is described once.

Which fields each call answers, and their wording, come from prompts/mv2-script.txt and
prompts/mv2-bible.txt; the picture layouts come from prompts/mv2-references.txt.
"""
import json
import re
from decimal import Decimal
from typing import Literal

from pydantic import Field, create_model

from .models import ModelClient
from .mv2_prompts import read_prompt

ENTITY_LIMIT = 9
CHARACTER_KINDS = ("人物", "人形虚构角色", "动物", "非人形虚构角色")
SCRIPT_FIELDS = ("title", "concept", "section.title", "section.time_range", "section.narrative",
                 "section.characters", "section.location", "section.props")
BIBLE_FIELDS = ("look.photographic", "character.kind", "location.shape", "prop.shape")
BIBLE_GROUPS = ("look", "shoot", "character", "group", "location", "prop")
# Fields that steer the program rather than describe how something looks.
REF_FIELDS = {"character.refs", "group.refs", "location.refs"}
OPTIONAL_BIBLE_FIELDS = {"character.face", "character.hair", "location.landmarks", "prop.details"}
STRUCTURAL = {"look.photographic", "character.kind", "location.shape", "prop.shape", *REF_FIELDS}
# The 设定 lists, in the order their reference pictures are listed.
ENTITY_LISTS = (("characters", "character"), ("groups", "group"), ("locations", "location"), ("props", "prop"))
SUBJECTS = ("人物", "生物", "群体", "地点", "道具")
LAYOUTS = {"人物": "人物五视图", "生物": "生物多视图", "群体": "群像站位图", "地点": "完整环境图", "道具": "单件白底图"}
CATEGORIES = {"人物": "角色", "生物": "角色", "群体": "角色", "地点": "场景", "道具": "道具"}
RATIOS = {"横向": "16:9", "纵向": "9:16", "紧凑": "1:1"}


def script_prompt(prompts):
    return read_prompt(prompts, "mv2-script", required=("任务", "写法", "出场清单", "按歌曲段落", "不按歌曲段落"),
                       required_fields=SCRIPT_FIELDS, groups=("", "section"))


def bible_prompt(prompts):
    return read_prompt(prompts, "mv2-bible", required=("任务", "写法", "分类", "名称", "类型字段"),
                       required_fields=BIBLE_FIELDS, groups=BIBLE_GROUPS)


def reference_prompt(prompts):
    return read_prompt(prompts, "mv2-references",
                       required=tuple(f"{s}·{m}" for s in SUBJECTS for m in ("实拍", "非实拍")))


def variant_prompt(prompts):
    return read_prompt(prompts, "mv2-ref-variant", required=("任务",))


def text_field(f, required=True):
    return (str, Field(min_length=1, description=f.description)) if required else (str, Field("", description=f.description))


def script_model(spec, timed):
    """The first call's answer: the film's title and concept, and the sections with who and what is in each."""
    section = {}
    for f in spec.group("section"):
        if f.name in ("characters", "props"):
            section[f.name] = (list[str], Field(max_length=ENTITY_LIMIT, description=f.description))
        elif f.name == "time_range":
            section[f.name] = text_field(f, timed)
        else:
            section[f.name] = text_field(f, f.name in ("narrative", "location"))
    top = {f.key: text_field(f) for f in spec.fields if not f.group}
    return create_model("PlannedScript", sections=(list[create_model("PlannedSection", **section)], Field(min_length=1, max_length=30)), **top)


def script_entities(sections):
    """The names a script uses, by kind, in order of first appearance."""
    names = {"characters": {}, "locations": {}, "props": {}}
    for s in sections:
        for name in s.get("characters", []):
            names["characters"][name.strip()] = None
        names["locations"][s.get("location", "").strip()] = None
        for name in s.get("props", []):
            names["props"][name.strip()] = None
    found = {kind: [n for n in found if n] for kind, found in names.items()}
    every = [n for kind in found.values() for n in kind]
    if len(set(every)) != len(every):
        clash = sorted({n for n in every if every.count(n) > 1})
        raise ValueError("同一个名称不能既是人物又是地点或道具：" + "、".join(clash))
    if len(every) > ENTITY_LIMIT:
        raise ValueError(f"剧本用到 {len(every)} 个人物、地点和道具名称，最多 {ENTITY_LIMIT} 个，请合并或删去次要的")
    return found


def bible_model(spec, format_fields=()):
    """The second call's answer: the look, shooting notes and one entry per named subject.
    format_fields are the chosen MV format's fields that belong to this stage."""
    def typed(f):
        if f.key == "look.photographic":
            return (bool, Field(description=f.description))
        if f.key == "character.kind":
            return (Literal[CHARACTER_KINDS], Field(description=f.description))
        if f.key == "location.shape":
            return (Literal["横向", "纵向"], Field(description=f.description))
        if f.key == "prop.shape":
            return (Literal["横向", "纵向", "紧凑"], Field(description=f.description))
        if f.key in REF_FIELDS:
            return (list[str], Field(default_factory=list, max_length=ENTITY_LIMIT, description=f.description))
        if f.key in OPTIONAL_BIBLE_FIELDS:
            return text_field(f, required=False)
        return text_field(f)

    name = (str, Field(min_length=1, description=spec.section("名称")))
    lists = {}
    for key, group in ENTITY_LISTS:
        entry = create_model("Bible_" + group, name=name, **{f.name: typed(f) for f in spec.group(group)})
        lists[key] = (list[entry], Field(max_length=ENTITY_LIMIT))
    look = create_model("BibleLook", **{f.name: typed(f) for f in spec.group("look")})
    shoot = create_model("BibleShoot", **{f.name: typed(f) for f in spec.group("shoot")})
    fields = dict(look=(look, ...), shoot=(shoot, ...), **lists)
    if format_fields:
        fields["format"] = (create_model("BibleFormat", **{f.key: text_field(f) for f in format_fields}), ...)
    return create_model("Bible", **fields)


def clean_refs(entity):
    seen, out = set(), []
    for raw in entity.get("refs") or ():
        name = str(raw).strip()
        if name and name not in seen:
            seen.add(name)
            out.append(name)
    return out


def check_bible(bible, entities):
    """Every name the script uses has exactly one entry, in the list for its kind."""
    def names(key):
        return [e["name"].strip() for e in bible.get(key, [])]
    people = names("characters") + names("groups")
    for label, got, want in (("人物", people, entities["characters"]), ("地点", names("locations"), entities["locations"]),
                             ("道具", names("props"), entities["props"])):
        if len(set(got)) != len(got):
            raise ValueError(f"设定里的{label}名称重复")
        if set(got) != set(want):
            missing, extra = sorted(set(want) - set(got)), sorted(set(got) - set(want))
            raise ValueError(f"设定的{label}与剧本不一致" + (f"，缺少 {'、'.join(missing)}" if missing else "")
                             + (f"，多出 {'、'.join(extra)}" if extra else ""))
    char_set = set(names("characters"))
    prop_set = set(names("props"))
    graph = {}
    for key, allowed, hint in (
        ("characters", char_set, "只能填写已在 characters 中建档的主角色名称"),
        ("groups", char_set, "只能填写已在 characters 中建档的成员名称"),
        ("locations", prop_set, "只能填写已在 props 中建档的固定陈设道具，严禁填写人物或群体"),
    ):
        for entity in bible.get(key, []):
            name = entity["name"].strip()
            deps = clean_refs(entity)
            for dep in deps:
                if dep == name:
                    raise ValueError(f"「{name}」的参考依赖不能引用自己")
                if dep not in allowed:
                    raise ValueError(f"「{name}」的参考依赖「{dep}」无效：{hint}")
            graph[name] = deps
    state = {}
    def visit(node):
        if state.get(node) == 1:
            raise ValueError(f"参考依赖存在循环，涉及「{node}」")
        if state.get(node) == 2:
            return
        state[node] = 1
        for dep in graph.get(node, ()):
            visit(dep)
        state[node] = 2
    for node in graph:
        visit(node)


def _topo_order(references):
    """Stable topological order so every dependency appears before the reference that uses it."""
    by_name = {ref["name"]: idx for idx, ref in enumerate(references)}
    deps = {idx: [by_name[n] for n in ref.get("depends_on", ()) if n in by_name and by_name[n] != idx]
            for idx, ref in enumerate(references)}
    ordered, emitted = [], set()
    while len(ordered) < len(references):
        ready = [idx for idx in range(len(references)) if idx not in emitted and all(d in emitted for d in deps[idx])]
        if not ready:
            ready = [idx for idx in range(len(references)) if idx not in emitted]
            ordered.extend(references[idx] for idx in ready)
            break
        pick = ready[0]
        emitted.add(pick)
        ordered.append(references[pick])
    return ordered


def subject_of(group, entity):
    if group == "character":
        return "人物" if entity["kind"] in ("人物", "人形虚构角色") else "生物"
    return {"group": "群体", "location": "地点", "prop": "道具"}[group]


def derive_references(bible, spec, layouts):
    """One reference picture per subject of the 设定: its appearance, the layout for the film's medium
    and the parts of the look that kind of picture should carry, ordered after any dependencies."""
    look_labels = {f.name: f.label for f in spec.group("look")}
    medium = "实拍" if bible["look"].get("photographic", True) else "非实拍"
    references = []
    for key, group in ENTITY_LISTS:
        for entity in bible.get(key, []):
            subject = subject_of(group, entity)
            shape = entity.get("shape", "横向")
            ratio = RATIOS[shape] if group in ("location", "prop") else "16:9"
            looks = [f"{entity['name']}"] + [f"{f.label}：{entity[f.name].strip()}" for f in spec.group(group)
                                              if f.key not in STRUCTURAL and str(entity.get(f.name, "")).strip()]
            framing = layouts.section(f"{subject}·{medium}").replace("{ratio}", ratio)
            carried = [f"{look_labels[k]}：{bible['look'][k].strip()}" for k in layouts.sections.get(f"{subject}·视觉设定", "").split()
                       if k in look_labels and k != "photographic" and str(bible["look"].get(k, "")).strip()]
            description = "\n".join(looks) + "\n\n" + framing + ("\n\n" + "\n".join(carried) if carried else "")
            depends_on = [n for n in clean_refs(entity) if n != entity["name"]]
            dependency_use = layouts.sections.get(f"{subject}·依赖", "").strip() if depends_on else ""
            entry = dict(name=entity["name"], category=CATEGORIES[subject],
                         subject_type=entity.get("kind") if group == "character" else
                         {"群体": "多人组合", "地点": "场景", "道具": "道具"}[subject],
                         aspect_ratio=ratio, layout=LAYOUTS[subject], description=description,
                         entity=dict(list=key, name=entity["name"]))
            if depends_on:
                entry["depends_on"] = depends_on
                if dependency_use:
                    entry["dependency_use"] = dependency_use
            references.append(entry)
    return _topo_order(references)


def ask(client, tag, content, model, check=None):
    """A structured answer, asked once more with the problem stated when it does not hold together."""
    for attempt in range(2):
        try:
            result = client.chat_result(tag, content, model)
            if check:
                check(result.model_dump())
            return result
        except ValueError as error:
            client.validation_failed(error)
            if attempt:
                raise
            content = [*content, {"type": "text", "text": f"上一次的回答有问题：{str(error)[:1500]}\n请修正后完整重答。"}]


def tile_check(sections, duration):
    """Section times, when given, must run from the start of the song to its end without gaps."""
    stamp = r"(?:(\d+):)?(\d+(?:\.\d+)?)"
    cursor, last = 0, ""
    for number, section in enumerate(sections, 1):
        match = re.fullmatch(stamp + r"\s*(?:[-–—~～至]|到)\s*" + stamp, section.get("time_range", "").strip().replace("：", ":"))
        if not match:
            raise ValueError(f"第 {number} 段时间格式无效")
        a, b, c, d = match.groups()
        start, end = int(a or 0) * 60 + float(b), int(c or 0) * 60 + float(d)
        if start != cursor or not start < end:
            raise ValueError(f"第 {number} 段时间不连续")
        cursor, last = end, d
    precision = len(last.partition(".")[2])
    if abs(Decimal(str(cursor)) - Decimal(str(duration))) > Decimal("0.5") * Decimal(10) ** -precision:
        raise ValueError("段落时间未覆盖歌曲全长")


def write_script(config, folder, brief, direction, fmt, format_fields=()):
    """Write a script from a chosen direction: sections first, then the 设定 and its reference pictures.
    Returns the script document."""
    prompts = config.prompts
    spec = script_prompt(prompts)
    rules = "\n\n".join((spec.section("任务"), spec.section("写法"), spec.section("出场清单"),
                         spec.section("按歌曲段落" if fmt.song_sections else "不按歌曲段落"),
                         f"【类型：{fmt.label}】本片类型已定，以下要求优先于上文的通用写法。\n{fmt.script_rules}",
                         f"【类型：{fmt.label}·出场清单】每个名称之后各生成一张参考图，按以下要求决定列哪些名称。\n{fmt.reference_rules}"))
    asked = dict(brief, selected_direction=direction)
    client = ModelClient(config, "rewrite", folder, settings=dict(config.model("rewrite"), system_prompt=rules))

    def check(plan):
        script_entities(plan["sections"])
        if fmt.song_sections:
            tile_check(plan["sections"], brief["duration_seconds"])

    plan = ask(client, "mv2-script", [{"type": "text", "text": json.dumps(asked, ensure_ascii=False)}],
               script_model(spec, fmt.song_sections), check).model_dump()
    entities = script_entities(plan["sections"])
    bible = write_bible(config, folder, plan, entities, direction, fmt, brief, format_fields)
    return document(prompts, plan, bible, format_fields)


def write_bible(config, folder, plan, entities, direction, fmt, brief, format_fields=()):
    """The 设定 for the script's names. It also reads the listening report and timed lyrics: a band's
    instruments and who sings which line are settled here and must come from the song, not be guessed."""
    spec = bible_prompt(config.prompts)
    rules = "\n\n".join((spec.section("任务"), spec.section("写法"), spec.section("分类"),
                         *((spec.section("类型字段"),) if format_fields else ()), f"【类型】{fmt.label}"))
    client = ModelClient(config, "rewrite", folder, settings=dict(config.model("rewrite"), system_prompt=rules))
    content = dict(selected_direction=direction, script=plan, entities=entities, instruction=brief.get("instruction", ""),
                   music_listening=brief.get("music_listening", ""), lyric_ranges=brief.get("lyric_ranges", []))
    return ask(client, "mv2-bible", [{"type": "text", "text": json.dumps(content, ensure_ascii=False)}],
               bible_model(spec, format_fields), lambda bible: check_bible(bible, entities)).model_dump()


def document(prompts, plan, bible, format_fields=()):
    """The stored script: the plan's title, concept and sections, the 设定 and the pictures it calls for.
    format_fields name the format's own 设定 and 分镜 fields, answered in bible["format"]."""
    return dict(title=plan["title"], concept=plan["concept"], sections=plan["sections"], bible=bible,
                format_fields=[dict(key=f.key, label=f.label, tag=f.tag) for f in format_fields],
                references=derive_references(bible, bible_prompt(prompts), reference_prompt(prompts)))


def edited_document(prompts, fmt, current, edited, format_fields=()):
    """Check a script edited on the page and derive its pictures again. Names stay as written:
    the page edits wording, not which subjects exist."""
    spec = script_prompt(prompts)
    plan = script_model(spec, fmt.song_sections).model_validate(
        {k: v for k, v in edited.items() if k not in ("bible", "references")}).model_dump()
    entities = script_entities(plan["sections"])
    bible = bible_model(bible_prompt(prompts), format_fields).model_validate(edited.get("bible") or {}).model_dump()
    check_bible(bible, entities)
    for key, _ in ENTITY_LISTS:
        if [e["name"] for e in bible[key]] != [e["name"] for e in current["bible"].get(key, [])]:
            raise ValueError("设定里的名称不能在这里修改")
    return document(prompts, plan, bible, format_fields)


def document_text(doc, prompts):
    """A readable copy of the script, kept for the shooting workspace and for spotting repeated ideas."""
    spec = bible_prompt(prompts)
    parts = ["【导演构想】", doc["title"], doc["concept"], "【段落剧本】"]
    for s in doc["sections"]:
        head = " ".join(filter(None, (s.get("time_range"), s.get("title"))))
        parts.append("\n".join(filter(None, (head, s["narrative"]))))
    parts.append("【视觉设定】")
    parts.append("\n".join(f"{f.label}：{doc['bible']['look'][f.name]}" for f in spec.group("look")
                           if f.key not in STRUCTURAL and f.name in doc["bible"]["look"]))
    if doc.get("format_fields"):
        parts.append("【类型设定】")
        parts.append("\n".join(f"{f['label']}：{doc['bible']['format'][f['key']]}" for f in doc["format_fields"]))
    parts.append("【参考图】")
    parts.extend(f"{r['category']}｜{r['description']}" for r in doc["references"])
    return "\n\n".join(parts)


BOARD_SECTIONS = ("剧本", "设定", "时间", "演唱")
ENTITY_KINDS = {"characters": "人物", "groups": "群体", "locations": "地点", "props": "道具"}


def board_rules(prompts, fmt):
    """The shot planner's rules: prompts/mv2-board-plan.txt, then the format's own."""
    spec = read_prompt(prompts, "mv2-board-plan", required=BOARD_SECTIONS)
    return "\n".join(spec.section(h) for h in BOARD_SECTIONS) + (f"\n【类型：{fmt.label}】{fmt.board_rules}" if fmt else "")


def picture_subjects(doc, refs):
    """For each picture of a shot list, the 设定 subject it shows: the one its slot was made for, or one of
    the same name; None for a picture of something the 设定 does not list."""
    names = {e["name"] for key, _ in ENTITY_LISTS for e in doc["bible"].get(key, [])}
    subjects = []
    for ref in refs:
        number = ref.get("reference")
        planned = doc["references"][number - 1] if number and number <= len(doc["references"]) else None
        subjects.append(planned["entity"]["name"] if planned and planned.get("entity") else
                        ref["name"] if ref["name"] in names else None)
    return subjects


def film_brief(prompts, doc, refs):
    """What shot planning needs from the 设定: the look, the camera language, the format's own fields (its
    line-up and staging as well as its cutting notes) and who and what appears, with the pictures that show them."""
    spec, bible = bible_prompt(prompts), doc["bible"]
    labelled = lambda group, values: {f.label: values[f.name] for f in spec.group(group)
                                      if f.key not in STRUCTURAL and str(values.get(f.name, "")).strip()}
    shown = picture_subjects(doc, refs)
    look = {"画面类型": "真人实拍" if bible["look"].get("photographic", True) else "非实拍", **labelled("look", bible["look"])}
    cast = [dict(name=e["name"], kind=e.get("kind") or ENTITY_KINDS[key],
                 pictures=[n for n, subject in enumerate(shown, 1) if subject == e["name"]])
            for key, _ in ENTITY_LISTS for e in bible.get(key, [])]
    notes = {f["label"]: bible["format"][f["key"]] for f in doc.get("format_fields", [])
             if str(bible.get("format", {}).get(f["key"], "")).strip()}
    return dict(title=doc["title"], concept=doc["concept"], look=look, shooting=labelled("shoot", bible["shoot"]),
                format_notes=notes, cast=cast)


def public_fields(prompts):
    """Labels of the script and 设定 fields, for the page to show and edit them."""
    script, bible = script_prompt(prompts), bible_prompt(prompts)
    options = {"character.kind": list(CHARACTER_KINDS), "location.shape": ["横向", "纵向"], "prop.shape": ["横向", "纵向", "紧凑"]}
    labels = lambda spec, group: [dict(key=f.name, label=f.label, **({"options": options[f.key]} if f.key in options else {}))
                                  for f in spec.group(group)]
    return dict(script=[dict(key=f.key, label=f.label) for f in script.fields if not f.group],
                section=labels(script, "section"),
                **{group: labels(bible, group) for group in BIBLE_GROUPS})
