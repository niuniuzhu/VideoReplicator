"""Structured prompt files: editable text the program can also read.

A prompt file is split into 【heading】 sections; lines starting with # are notes for whoever edits the
file and are never sent to a model. A heading of the form 【字段 key｜标签】 (or 【字段 key｜标签｜tag】)
declares an answer field: its label is shown to the user, the text below it becomes the field's
description in the answer schema, and the optional tag says where the field is used.

The program fixes which sections and fields must exist and what type a field holds; the wording,
order and any extra free-text fields are up to the file.
"""
import re
from dataclasses import dataclass

HEADING = re.compile(r"^【([^】]+)】(.*)$")
FIELD = re.compile(r"字段\s+([a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*)?)\s*[｜|]\s*([^｜|]+?)\s*(?:[｜|]\s*(.+?)\s*)?")


@dataclass(frozen=True)
class PromptField:
    key: str
    label: str
    description: str
    tag: str = ""

    @property
    def group(self):
        """The part before the dot: 'character' in 'character.face'; '' for an ungrouped key."""
        return self.key.partition(".")[0] if "." in self.key else ""

    @property
    def name(self):
        return self.key.rpartition(".")[2]


@dataclass(frozen=True)
class PromptFile:
    name: str
    sections: dict
    fields: tuple

    def section(self, heading, default=None):
        if heading in self.sections:
            return self.sections[heading]
        if default is None:
            raise ValueError(f"提示词 {self.name} 缺少【{heading}】")
        return default

    def flag(self, heading):
        return self.sections.get(heading, "否").strip() in ("是", "yes", "true")

    def lines(self, heading):
        """A section written as a list, one item per line, with any leading dash removed."""
        return tuple(item for item in (line.strip().lstrip("-•").strip() for line in self.section(heading).splitlines()) if item)

    def group(self, prefix):
        return tuple(f for f in self.fields if f.group == prefix)

    def field(self, key):
        return next((f for f in self.fields if f.key == key), None)


def parse_prompt(name, text, required=(), required_fields=(), groups=None):
    """Read a structured prompt file.

    required: section headings that must have text; required_fields: field keys the program reads;
    groups: when given, the only key prefixes a field may use ('' for an ungrouped key)."""
    sections, fields, current = {}, [], None
    for line in text.splitlines():
        if line.lstrip().startswith("#"):
            continue
        match = HEADING.match(line.strip())
        if match:
            heading, rest = match.group(1).strip(), match.group(2).strip()
            field = FIELD.fullmatch(heading)
            if field:
                fields.append([field.group(1), field.group(2).strip(), field.group(3) or "", [rest] if rest else []])
                current = fields[-1][3]
            else:
                if heading in sections:
                    raise ValueError(f"提示词 {name} 的【{heading}】重复")
                sections[heading] = current = [rest] if rest else []
        elif current is not None:
            current.append(line.rstrip())
        elif line.strip():
            raise ValueError(f"提示词 {name} 的内容需写在【】标题之下")
    body = {k: "\n".join(v).strip() for k, v in sections.items()}
    missing = [k for k in required if not body.get(k)]
    if missing:
        raise ValueError(f"提示词 {name} 缺少" + "、".join(f"【{k}】" for k in missing))
    parsed = tuple(PromptField(key, label, "\n".join(lines).strip(), tag.strip()) for key, label, tag, lines in fields)
    keys = [f.key for f in parsed]
    if len(set(keys)) != len(keys):
        raise ValueError(f"提示词 {name} 的字段英文名重复")
    if any(not f.description for f in parsed):
        raise ValueError(f"提示词 {name} 的每个字段都要写说明")
    absent = [k for k in required_fields if k not in keys]
    if absent:
        raise ValueError(f"提示词 {name} 缺少字段 " + "、".join(absent))
    if groups is not None:
        stray = [f.key for f in parsed if f.group not in groups]
        if stray:
            raise ValueError(f"提示词 {name} 的字段 " + "、".join(stray) + " 不属于 " + "、".join(g or "（无前缀）" for g in groups))
    return PromptFile(name=name, sections=body, fields=parsed)


def read_prompt(prompts, key, **rules):
    return parse_prompt(key + ".txt", prompts[key], **rules)
