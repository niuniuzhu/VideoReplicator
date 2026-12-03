"""Director desk project files, versioned slots and legacy reference compatibility."""
import re
from contextlib import contextmanager

from .storage import now, process_lock, read_json, write_json


ENSEMBLE_END = re.compile(r"(?:乐队|组合|合唱团|舞团|双人组|三人组|群像)(?:[）)]|$)")
GROUP_COUNT = r"[二两三四五六七八九十多\d]+(?:名|位|个)?(?:乐手|队员|成员|演员|人物|舞者|歌手)"


def composition_type(subject, name, description):
    if subject in ("人物", "人形虚构角色") and (
        ENSEMBLE_END.search(name) or re.search(r"(?:各一名|各一位)", description) or
        re.match(GROUP_COUNT, description)
    ):
        return "多人组合"
    if subject == "场景" and re.search(r"(?:主角|男主|女主|人物|演员).{0,16}(?:居前|居后|站在|站位|同框|站立|位于)|"
                                      + GROUP_COUNT + r".{0,8}(?:居后|居前|同框|站在)", description):
        return "完整场景"
    return subject


COMPOSITIONS = {"多人组合": ("群像站位图", "ensemble"), "完整场景": ("人物与环境全景图", "scene")}


def adapt_old_reference(ref, prompts):
    """Adapt the rendering instructions of older single-person and empty-set references."""
    subject = ref.get("subject_type")
    if subject == "多人组合":
        base, separator, framing = ref.get("description", "").rpartition("\n\n")
        ratio = ref.get("aspect_ratio") or "16:9"
        if framing.startswith(f"{ratio} 横版，多人组合站位参考图。用一个完整视角把指定成员"):
            ref["description"] = base + separator + prompts["mv-ref-ensemble"].format(ratio=ratio)
        return
    if subject not in ("人物", "人形虚构角色", "场景"):
        return
    description = ref.get("description", "")
    ratio = ref.get("aspect_ratio") or "16:9"
    old_template = "environment" if subject == "场景" else "human"
    suffix = prompts["mv-ref-" + old_template].format(ratio=ratio)
    base = description.removesuffix("\n\n" + suffix).rstrip()
    if base == description:
        # A project can outlive edits to its configured framing templates.
        base = re.split(r"\r?\n\s*\n\s*\d+:\d+\s+(?:横版，同一角色的服装与造型五视图设定表|完整环境设计图)", base, maxsplit=1)[0]
    kind = composition_type(subject, ref["name"], base)
    if kind in COMPOSITIONS:
        layout, template = COMPOSITIONS[kind]
        ratio = "16:9" if kind == "多人组合" else ratio
        ref.update(subject_type=kind, layout=layout, aspect_ratio=ratio,
                   description=base + "\n\n" + prompts["mv-ref-" + template].format(ratio=ratio))


def load(path):
    if not path.is_file():
        raise KeyError("记录不存在")
    return read_json(path)


def item(items, index):
    if index < 1 or index > len(items):
        raise ValueError("所选版本或槽位不存在")
    return items[index - 1]


def slot_version(project, version):
    latest = max(1, len(project["scripts"]))
    if version is None:
        return latest
    if not 1 <= version <= latest:
        raise ValueError("剧本版本不存在")
    return version


def slot_indices(project, version):
    owner = slot_version(project, version)
    return [i for i, slot in enumerate(project["slots"]) if slot["script"] == owner]


def requested_slot_version(project, version, script):
    owner = slot_version(project, version if version is not None else script)
    if script and script != owner:
        raise ValueError("槽位与剧本版本不一致")
    return owner


def adapt_for_display(project, prompts):
    project["supports_reference_dependencies"] = True
    project["lyrics_editable"] = "lyrics" in project
    project["lyrics_ready"] = "lyrics" in project
    for script in project["scripts"]:
        for ref in (script.get("document") or {}).get("references", []):
            adapt_old_reference(ref, prompts)
    for slot in project["slots"]:
        adapt_old_reference(slot, prompts)
    return project


class ProjectBusy(ValueError):
    pass


class Projects:
    def __init__(self, config):
        self.config = config
        self.root = config.data / "mv2"

    def path(self, pid):
        return self.root / pid.hex / "project.json"

    def read(self, pid):
        project = load(self.path(pid))
        # Legacy manual slots had no owner. Assign them before appending a new script.
        default = max(1, len(project["scripts"]))
        for slot in project["slots"]:
            if not slot.get("script"):
                slot["script"] = default
        return project

    @contextmanager
    def locked(self, pid):
        """Hold the project's process lock; another operation in progress is a ProjectBusy error."""
        with process_lock(self.path(pid).with_suffix(".lock")) as acquired:
            if not acquired:
                raise ProjectBusy("项目正在处理另一个操作，请稍后重试")
            yield

    def change(self, pid, action, expected=None, *, touch=True):
        path = self.path(pid)
        if not path.exists():
            raise KeyError("项目不存在")
        with self.locked(pid):
            project = self.read(pid)
            if expected is not None and project["updated"] != expected:
                raise ValueError("项目已更新，请刷新后重试")
            action(project, path.parent)
            if touch:
                project["updated"] = now()
            write_json(path, project)
            return adapt_for_display(project, self.config.prompts)
