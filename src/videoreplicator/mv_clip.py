"""Read effective MV clip inputs and validate prompt revisions."""
from decimal import Decimal
import re
from typing import Literal

from pydantic import BaseModel


class MVOutputOptions(BaseModel):
    model: Literal["h3", "pi-H3"] = "pi-H3"
    deflicker: bool = False
    resolution: Literal["240p", "360p", "416p", "480p", "540p", "640p", "720p",
                        "768p", "832p", "928p", "1024p", "1080p"] = "720p"
    ratio: Literal["adaptive", "16:9", "3:2", "4:3", "1:1", "3:4", "2:3", "9:16", "21:9"] = "adaptive"


VOCAL_PREFIX = "画内演唱（镜内时间）："
VOCAL_SUFFIX = "。只在指定时段由对应人物同步口型。"
OFFSCREEN_VOCALS = "本镜无画内演唱，人物不随歌词对口型。"


def vocal_footer(spans):
    if not spans:
        return OFFSCREEN_VOCALS
    parts = [f"{Decimal(str(span.start)).normalize():f}–{Decimal(str(span.end)).normalize():f} 秒由{span.singer}演唱" for span in spans]
    return VOCAL_PREFIX + "；".join(parts) + VOCAL_SUFFIX


def sync_vocal_revision(clip, prompt):
    plan = clip.get("plan")
    if plan is None:
        return
    footer = prompt.strip().splitlines()[-1]
    if footer == OFFSCREEN_VOCALS:
        plan["singing"] = []
    elif footer.startswith(VOCAL_PREFIX):
        duration = Decimal(str(clip["end"])) - Decimal(str(clip["start"]))
        spans = []
        if not footer.endswith(VOCAL_SUFFIX):
            raise ValueError("镜内演唱时段格式无效")
        for part in footer[len(VOCAL_PREFIX):-len(VOCAL_SUFFIX)].split("；"):
            match = re.fullmatch(r"(\d+(?:\.\d+)?)–(\d+(?:\.\d+)?) 秒由(.+)演唱", part)
            if not match:
                raise ValueError("镜内演唱时段格式无效")
            a, b, singer = match.groups()
            if not singer.strip() or not 0 <= Decimal(a) < Decimal(b) <= duration:
                raise ValueError("镜内演唱时段超出原曲或格式无效")
            spans.append(dict(start=float(a), end=float(b), singer=singer))
        plan["singing"] = spans
    else:
        # A free-text edit or a restored legacy revision has no structured schedule.
        plan.pop("singing", None)


def get_clip(board, index):
    if not 0 <= index < len(board["clips"]):
        raise ValueError("分镜序号无效")
    return board["clips"][index]


def validate_ending(board, index, seconds, clip=None):
    seconds = Decimal(str(seconds))
    clip = clip or get_clip(board, index)
    if not seconds.is_finite() or seconds < 0:
        raise ValueError("片尾延长时间无效")
    if seconds and index != len(board["clips"]) - 1:
        raise ValueError("仅最后一个分镜支持片尾延长")
    if Decimal(str(clip["end"])) - Decimal(str(clip["start"])) + seconds > 30:
        raise ValueError("延长后最后一个分镜不能超过 30 秒")
    return seconds


def clip_inputs(board, index):
    clip = get_clip(board, index)
    revisions = clip.get("revisions", [])
    overrides = clip.get("image_overrides", {})
    pictures = [overrides.get(str(i), image) for i, image in enumerate(board["images"], 1)]
    while str(len(pictures) + 1) in overrides:
        pictures.append(overrides[str(len(pictures) + 1)])
    return {"prompt": revisions[-1] if revisions else clip["prompt"], "revision": len(revisions) + 1,
            **({"excluded_images": clip["excluded_images"]} if clip.get("excluded_images") else {}),
            "start": clip["start"], "end": clip["end"], "song": board["song"],
            "images": pictures}


def legacy_clip_inputs(board, index):
    """Reconstruct the original inputs used by jobs predating per-take snapshots."""
    clip = get_clip(board, index)
    history = board.get("image_history", {})
    return {**{key: clip[key] for key in ("prompt", "start", "end")}, "song": clip.get("song", board["song"]),
            "revision": 1, "picture": clip.get("picture"),
            "images": clip.get("images") or [history.get(str(i), [image])[0]
                                             for i, image in enumerate(board["images"], 1)]}


def validate_excluded_images(excluded, count):
    if any(not 1 <= slot <= count for slot in excluded):
        raise ValueError("要移除的参考图编号无效")
    if len(set(excluded)) >= count:
        raise ValueError("至少保留一张普通参考图，首尾帧不能代替普通参考图")


def reference_count(current, changes, count=None, minimum=1):
    if count is None:
        count = max([current, *changes])
    if (not minimum <= count <= 9 or any(not 1 <= slot <= count for slot in changes)
            or any(not changes.get(slot) for slot in range(current + 1, count + 1))):
        raise ValueError("参考图编号无效，请按顺序添加，最多 9 张")
    return count


def validate_prompt(text, clip, count, excluded=()):
    if not text.strip():
        raise ValueError("分镜提示词不能为空，请填写画面或表演要求")
    refs = []
    for tag in re.findall(r"<Picture\b[^>]*(?:>|$)", text, re.I):
        match = re.fullmatch(r"<Picture (-?[0-9]+)>", tag)
        if not match:
            raise ValueError(f"参考图标记格式错误：{tag[:80]}。请使用 <Picture 1> 这样的格式")
        refs.append(int(match[1]))
    invalid = sorted({i for i in refs if not 1 <= i <= count})
    if invalid:
        tags = "、".join(f"<Picture {i}>" for i in invalid)
        raise ValueError(f"参考图编号无效：{tags}。当前有 {count} 张参考图，可用编号为 1–{count}")
    removed = sorted(set(refs).intersection(excluded))
    if removed:
        tags = "、".join(f"<Picture {i}>" for i in removed)
        raise ValueError(f"提示词仍引用已移除的参考图：{tags}。请重新添加图片，或修改提示词中的图号")
    declared = re.match(r"\s*(\d+(?:\.\d+)?)\s*[- ]?seconds?\b", text, re.I)
    if declared and Decimal(declared[1]) != Decimal(str(clip["end"])) - Decimal(str(clip["start"])):
        raise ValueError("提示词开头的镜头时长与原曲区间不一致")
