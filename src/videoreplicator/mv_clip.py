"""Read effective MV clip inputs and validate prompt revisions."""
from decimal import Decimal
import re
from typing import Literal

from pydantic import BaseModel


class MVOutputOptions(BaseModel):
    model: Literal["h3", "pi-H3"] = "h3"
    deflicker: bool = True
    resolution: Literal["240p", "360p", "416p", "480p", "540p", "640p", "720p",
                        "768p", "832p", "928p", "1024p", "1080p"] = "720p"
    ratio: Literal["adaptive", "16:9", "3:2", "4:3", "1:1", "3:4", "2:3", "9:16", "21:9"] = "adaptive"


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
