"""Read effective MV clip inputs and validate prompt revisions."""
from decimal import Decimal
import re


def get_clip(board, index):
    if not 0 <= index < len(board["clips"]):
        raise ValueError("分镜序号无效")
    return board["clips"][index]


def clip_inputs(board, index):
    clip = get_clip(board, index)
    revisions = clip.get("revisions", [])
    overrides = clip.get("image_overrides", {})
    return {"prompt": revisions[-1] if revisions else clip["prompt"], "revision": len(revisions) + 1,
            "start": clip["start"], "end": clip["end"], "song": board["song"],
            "images": [overrides.get(str(i), image) for i, image in enumerate(board["images"], 1)]}


def validate_prompt(text, clip, count):
    refs = [int(i) for i in re.findall(r"<Picture (\d+)>", text)]
    if not text.strip() or clip["picture"] not in refs or any(not 1 <= i <= count for i in refs):
        raise ValueError("请保留主参考图 <Picture N> 并使用有效的图片编号")
    declared = re.match(r"\s*(\d+(?:\.\d+)?)\s*[- ]?seconds?\b", text, re.I)
    if declared and Decimal(declared[1]) != Decimal(str(clip["end"])) - Decimal(str(clip["start"])):
        raise ValueError("提示词开头的镜头时长与原曲区间不一致")
