"""Director-desk projects in their current shape, for tests that need a direction, a script or a 设定."""
from videoreplicator.config import PromptFiles
from videoreplicator.mv2_formats import format_of
from videoreplicator.mv2_script import document


def direction(id="1" * 32, fmt="narrative", title="甲", concept="出门又回家", prompts=None, **extra):
    """A stored direction of the format, with every field the format asks for."""
    spec = format_of(prompts or PromptFiles(), fmt)
    values = dict(id=id, format=fmt, title=title, concept=concept, look="真人实拍，冷灰色调，当代江南小城", lyric_anchor="出发",
                  music_cue="鼓声", timeline=[dict(time_range="0:00-0:05", part="起", plan="出门"),
                                              dict(time_range="0:05-0:10", part="落", plan="回家")],
                  facets=[dict(key=f.key, label=f.label, text=f.label) for f in spec.idea_facets])
    if spec.performance_share:
        values["performance_share"] = 40
    return dict(values, **extra)


def format_answers(fmt, prompts=None):
    """The 设定 call's answers for the format's own 设定 and 分镜 fields."""
    return {f.key: f.label + "的设定" for f in format_of(prompts or PromptFiles(), fmt).bible_facets}


def plan(sections=None, title="甲", concept="出门又回家"):
    """The first call's answer: sections naming who and what appears."""
    return dict(title=title, concept=concept, sections=sections or [
        dict(title="起", time_range="", narrative="男人出门", characters=["男人"], location="街口", props=["雨伞"], cue=""),
        dict(title="落", time_range="", narrative="男人回家", characters=["男人"], location="街口", props=[], cue="鼓声落下时关门")])


def bible(photographic=True, **lists):
    """The second call's answer for plan(): the look and one entry per name."""
    value = dict(
        look=dict(photographic=photographic, medium="真人实拍的写实摄影", palette="冷灰", light="阴天散光", texture="细颗粒", period="当代江南小城"),
        shoot=dict(camera="固定机位为主"),
        characters=[dict(name="男人", kind="人物", age="三十岁上下", ethnicity="东亚", face="方脸，单眼皮", build="中等身材",
                         hair="黑色短发", wardrobe="灰色夹克")],
        groups=[],
        locations=[dict(name="街口", shape="横向", space="窄街", layout="两侧骑楼", landmarks="红色邮筒", light="阴天")],
        props=[dict(name="雨伞", shape="纵向", form="长柄伞", material="黑色尼龙", details="木柄")])
    value.update(lists)
    return value


def script_document(prompts=None, plan_value=None, bible_value=None, fmt="narrative"):
    prompts = prompts or PromptFiles()
    return document(prompts, plan_value or plan(), bible_value or bible(), format_of(prompts, fmt).bible_facets)


def script(direction_value=None, prompts=None, **document_parts):
    """A written script adopted from the direction."""
    chosen = direction_value or direction(prompts=prompts)
    doc = script_document(prompts, document_parts.get("plan"), document_parts.get("bible"), chosen["format"])
    return dict(text="剧本", document=doc, direction_id=chosen["id"], adopted_direction=chosen, instruction="",
                song_interpretation="前行")


def song_structure(duration=10):
    """The project's song analysis: one reading and sections that tile the song."""
    half = duration / 2
    return dict(interpretation="离开又回来", sections=[
        dict(time_range=f"0:00-0:{half:02g}", part="主歌", summary="出发"),
        dict(time_range=f"0:{half:02g}-0:{duration:02g}", part="副歌", summary="回家")])
