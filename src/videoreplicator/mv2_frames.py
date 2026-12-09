"""First frames: the opening picture of a shot, made on the storyboard from the shot's reference pictures.

A take that names no first frame of its own starts from it (see Store.enqueue), so the video opens on a
composed frame that already holds the film's people, places and look. The wording comes from
prompts/mv2-first-frame.txt.
"""
import re

from .mv2_prompts import read_prompt
from .mv2_script import STRUCTURAL, bible_prompt

SECTIONS = ("开头", "开场", "内容", "构图", "输入图·角色", "输入图·场景", "输入图·道具", "输入图·其他")
USES = {"人物五视图": "角色", "生物多视图": "角色", "群像站位图": "角色", "完整环境图": "场景", "单件白底图": "道具"}
FRAME_RATIOS = ("16:9", "9:16", "1:1")
# Lines the shot prompt carries for the video model only: the lip-sync schedule and its absence.
VIDEO_ONLY = re.compile(r"^(画内演唱（镜内时间）：|本镜无画内演唱)")


def frame_prompt(prompts):
    return read_prompt(prompts, "mv2-first-frame", required=SECTIONS)


def shot_pictures(clip, count):
    """The pictures a shot uses, its main picture first."""
    named = [int(n) for n in re.findall(r"<Picture (\d+)>", clip["prompt"])]
    return [n for n in dict.fromkeys([clip["picture"], *named]) if 1 <= n <= count]


def first_frame_request(prompts, doc, board, clip, ratio):
    """The image prompt and input pictures for a shot's first frame."""
    spec, bible = frame_prompt(prompts), doc["bible"]
    refs = board["refs"]
    text = re.sub(r"<Picture (\d+)>\s*", lambda m: "「" + refs[int(m[1]) - 1]["name"] + "」" if int(m[1]) <= len(refs) else m[0],
                  clip["prompt"])
    content = "\n".join(line for line in text.splitlines() if line.strip() and not VIDEO_ONLY.match(line.strip()))
    look = bible_prompt(prompts)
    looks = [f"{f.label}：{bible['look'][f.name]}" for f in look.group("look")
             if f.key not in STRUCTURAL and str(bible["look"].get(f.name, "")).strip()]
    opening = (clip.get("plan") or {}).get("opening")
    parts = [spec.section("开头"), *([spec.section("开场") + opening] if opening else []),
             spec.section("内容") + content, "\n".join(looks), spec.section("构图").replace("{ratio}", ratio)]
    inputs = [dict(asset_id=refs[n - 1]["asset"]["id"], name=refs[n - 1]["name"],
                   use=spec.section("输入图·" + USES.get(refs[n - 1].get("layout"), "其他")))
              for n in shot_pictures(clip, len(refs)) if refs[n - 1].get("asset")]
    return "\n\n".join(p for p in parts if p.strip()), inputs
