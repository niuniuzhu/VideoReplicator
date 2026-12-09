"""MV formats: what kind of music video a direction is, and how that kind is planned.

A personal performance video, a concert film and a short drama are built from different
decisions, so each format names its own fields for a direction, its own starting angles,
how its timeline is divided, and what the script, reference pictures and shot list stress.

Everything the model reads about a format lives in an editable prompt file,
prompts/mv2-format-<key>.txt, split into 【section】 headings. The code only fixes which
formats exist and in what order.

A format's own fields are tagged with the stage that decides them: 方案 fields are part of a
direction; 设定 and 分镜 fields are settled with the script's 设定, and 分镜 fields are handed on
to shot planning. The fields every direction shares come from prompts/mv2-directions.txt.
"""
import re
from dataclasses import dataclass
from typing import Literal

from pydantic import Field, create_model

from .mv2_prompts import read_prompt

FORMAT_KEYS = ("performance", "group", "hybrid", "narrative", "session", "concert", "dance", "concept")
FormatKey = Literal["performance", "group", "hybrid", "narrative", "session", "concert", "dance", "concept"]
AUTO = "auto"
# Fields every direction has; a format's own fields may not reuse these names.
SHARED_FIELDS = {"title", "concept", "look", "performance_share", "timeline", "lyric_anchor", "music_cue",
                 "id", "format", "facets", "deleted"}
STAGES = ("方案", "设定", "分镜")
DIRECTION_FIELDS = ("title", "look", "lyric_anchor", "music_cue", "performance_share",
                    "timeline.time_range", "timeline.part", "timeline.plan")
DIRECTION_SECTIONS = ("任务", "歌曲结构", "写法", "切入角度", "避免重复", "交稿")


@dataclass(frozen=True)
class Facet:
    key: str
    label: str
    description: str
    # The stage that decides it: 方案, 设定 or 分镜.
    tag: str = "方案"


@dataclass(frozen=True)
class Format:
    key: str
    label: str
    summary: str
    concept: str
    facets: tuple[Facet, ...]
    angles: tuple[str, ...]
    # What one timeline segment is: a part of the song, a story beat or a mood stage.
    timeline: str
    song_sections: bool
    performance_share: bool
    direction_rules: str
    script_rules: str
    reference_rules: str
    board_rules: str

    @property
    def idea_facets(self):
        """Fields a direction answers."""
        return tuple(f for f in self.facets if f.tag == "方案")

    @property
    def bible_facets(self):
        """Fields settled with the script's 设定; the 分镜 ones among them also go to shot planning."""
        return tuple(f for f in self.facets if f.tag != "方案")


HEADING = re.compile(r"^【([^】]+)】(.*)$")
FACET = re.compile(r"字段\s+([a-z][a-z0-9_]*)\s*[｜|]\s*([^｜|]+?)\s*(?:[｜|]\s*(.+?)\s*)?")
REQUIRED = ("名称", "简介", "构想", "时间轴", "切入角度", "方案要求", "剧本要求", "参考图要求", "切镜要求")


def parse_format(key, text):
    """Read one format file: 【heading】 lines open sections; lines starting with # are notes."""
    name = f"mv2-format-{key}.txt"
    sections, facets, current = {}, [], None
    for line in text.splitlines():
        if line.lstrip().startswith("#"):
            continue
        match = HEADING.match(line.strip())
        if match:
            heading, rest = match.group(1).strip(), match.group(2).strip()
            facet = FACET.fullmatch(heading)
            if facet:
                tag = (facet.group(3) or "方案").strip()
                if tag not in STAGES:
                    raise ValueError(f"提示词 {name} 的字段 {facet.group(1)} 标注了“{tag}”，只能是" + "、".join(STAGES))
                facets.append([facet.group(1), facet.group(2).strip(), [rest] if rest else [], tag])
                current = facets[-1][2]
            else:
                if heading in sections:
                    raise ValueError(f"提示词 {name} 的【{heading}】重复")
                sections[heading] = current = [rest] if rest else []
        elif current is not None:
            current.append(line.rstrip())
        elif line.strip():
            raise ValueError(f"提示词 {name} 的内容需写在【】标题之下")
    body = {k: "\n".join(v).strip() for k, v in sections.items()}
    missing = [k for k in REQUIRED if not body.get(k)]
    if missing:
        raise ValueError(f"提示词 {name} 缺少" + "、".join(f"【{k}】" for k in missing))
    keys = [f[0] for f in facets]
    if not facets or len(set(keys)) != len(keys) or SHARED_FIELDS & set(keys):
        raise ValueError(f"提示词 {name} 需要至少一个【字段 英文名｜标签】，英文名不能重复，也不能用 "
                         + "、".join(sorted(SHARED_FIELDS)))
    if any(not "\n".join(f[2]).strip() for f in facets):
        raise ValueError(f"提示词 {name} 的每个字段都要写说明")
    if not any(f[3] == "方案" for f in facets):
        raise ValueError(f"提示词 {name} 至少要有一个标为“方案”的字段")
    yes = lambda heading: body.get(heading, "否") in ("是", "yes", "true")
    angles = tuple(a for a in (line.strip().lstrip("-•").strip() for line in body["切入角度"].splitlines()) if a)
    return Format(key=key, label=body["名称"], summary=body["简介"], concept=body["构想"],
                  facets=tuple(Facet(k, label, "\n".join(lines).strip(), tag) for k, label, lines, tag in facets),
                  angles=angles, timeline=body["时间轴"], song_sections=yes("按歌曲段落"),
                  performance_share=yes("表演占比"), direction_rules=body["方案要求"], script_rules=body["剧本要求"],
                  reference_rules=body["参考图要求"], board_rules=body["切镜要求"])


def load_formats(prompts):
    """The formats whose prompt files read cleanly, in their fixed order, and a message for each that does not.

    One broken file only takes its own format out of use; the others stay available."""
    usable, problems = {}, []
    for key in FORMAT_KEYS:
        try:
            usable[key] = parse_format(key, prompts["mv2-format-" + key])
        except (ValueError, OSError) as error:
            problems.append(dict(key=key, file=f"mv2-format-{key}.txt", message=str(error)))
    return usable, problems


def formats(prompts):
    return load_formats(prompts)[0]


def format_of(prompts, key):
    return parse_format(key, prompts["mv2-format-" + key]) if key in FORMAT_KEYS else None


PICK_SECTIONS = ("任务", "判断")


def pick_prompt(prompts):
    return read_prompt(prompts, "mv2-format-pick", required=PICK_SECTIONS, required_fields=("format", "reason"))


def pick_model(keys, spec):
    """The recommendation answer, limited to the formats that can be used right now."""
    described = {f.key: f.description for f in spec.fields}
    return create_model("FormatPick", format=(Literal[tuple(keys)], Field(description=described["format"])),
                        reason=(str, Field(min_length=1, description=described["reason"])))


def direction_prompt(prompts):
    return read_prompt(prompts, "mv2-directions", required=DIRECTION_SECTIONS, required_fields=DIRECTION_FIELDS,
                       groups=("", "timeline"))


def direction_rules(spec, fmt):
    """The system prompt for a batch of directions of this format."""
    return "\n\n".join([*(spec.section(h) for h in DIRECTION_SECTIONS),
                         f"【类型：{fmt.label}】\n{fmt.direction_rules}"])


def direction_model(fmt, spec):
    """The structured answer for one direction of this format: the shared fields, then its 方案 fields."""
    text = lambda description: (str, Field(min_length=1, description=description))
    shared = {f.key: f for f in spec.fields}
    segment = create_model("TimelineSegment", **{f.name: text(f.description) for f in spec.group("timeline")})
    fields = dict(title=text(shared["title"].description), concept=text(fmt.concept), look=text(shared["look"].description))
    fields.update({f.key: text(f.description) for f in fmt.idea_facets})
    if fmt.performance_share:
        fields["performance_share"] = (int, Field(ge=10, le=90, description=shared["performance_share"].description))
    fields["timeline"] = (list[segment], Field(min_length=2, max_length=14, description=fmt.timeline))
    fields.update({f.key: text(f.description) for f in spec.fields if not f.group and f.key not in ("title", "look", "performance_share")})
    return create_model("Direction_" + fmt.key, **fields)


def batch_model(fmt, count, spec):
    return create_model("DirectionBatch_" + fmt.key,
                        directions=(list[direction_model(fmt, spec)], Field(min_length=1, max_length=count + 1)))


def stored_direction(fmt, option):
    """Flatten a generated direction for the project file: the format's fields become labelled facets."""
    data = option.model_dump()
    facets = [dict(key=f.key, label=f.label, text=data.pop(f.key)) for f in fmt.idea_facets]
    return dict(data, format=fmt.key, facets=facets)


def public_formats(prompts):
    usable, problems = load_formats(prompts)
    try:
        labels = {f.key: f.label for f in direction_prompt(prompts).fields}
    except (ValueError, OSError) as error:
        labels = {}
        problems = [*problems, dict(key="directions", file="mv2-directions.txt", message=str(error))]
    return dict(formats=[dict(key=f.key, label=f.label, summary=f.summary, timeline_part="段落" if f.song_sections else "阶段")
                         for f in usable.values()], direction_fields=labels, problems=problems)


def direction_format(prompts, direction):
    return format_of(prompts, (direction or {}).get("format"))
