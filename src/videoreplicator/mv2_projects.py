"""Director desk project files and versioned slots."""
from contextlib import contextmanager

from .storage import now, process_lock, read_json, write_json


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


def reference_of(project, slot):
    """Return the planned script reference entry for a slot, if any."""
    script_no = slot.get("script") or 1
    if script_no < 1 or script_no > len(project["scripts"]):
        return None
    refs = project["scripts"][script_no - 1].get("document", {}).get("references", [])
    number = slot.get("reference")
    if number and 1 <= number <= len(refs):
        return refs[number - 1]
    return next((r for r in refs if r.get("name") == slot.get("name")), None)


def current_dep_assets(project, slot):
    """Map each declared upstream dependency name to the current non-missing asset id in the same script."""
    ref = reference_of(project, slot)
    dep_names = list(ref.get("depends_on") or ()) if ref else []
    if not dep_names:
        return {}
    version_slots = [project["slots"][i] for i in slot_indices(project, slot.get("script"))]
    result = {}
    for dep_name in dep_names:
        for other in version_slots:
            if other is slot:
                continue
            if other.get("name") == dep_name and other.get("asset") and not other["asset"].get("missing"):
                result[dep_name] = other["asset"]["id"]
                break
    return result


MAX_SLOT_HISTORY = 10


def _history_entry(asset, dep_assets=None):
    keep = ("id", "name", "width", "height", "mime", "created", "source")
    entry = {k: asset[k] for k in keep if k in asset}
    if dep_assets:
        entry["dep_assets"] = dict(dep_assets)
    return entry


def set_picture(project, slot, asset, dep_assets=None):
    """Put a picture in a slot, recording previous versions in history and tracking 设定 / upstream snapshots."""
    prev = slot.get("asset")
    history = list(slot.get("history") or ())
    restored_deps = None
    if asset:
        for entry in history:
            if entry.get("id") == asset.get("id"):
                restored_deps = entry.get("dep_assets")
                break
        history = [entry for entry in history if entry.get("id") != asset.get("id")]
    if prev and not prev.get("missing") and (not asset or prev.get("id") != asset.get("id")):
        history = [entry for entry in history if entry.get("id") != prev.get("id")]
        history.insert(0, _history_entry(prev, slot.get("dep_assets")))
    if history:
        slot["history"] = history[:MAX_SLOT_HISTORY]
    else:
        slot.pop("history", None)

    slot["asset"] = asset
    number = slot.get("reference")
    if number and asset:
        refs = item(project["scripts"], slot["script"]).get("document", {}).get("references", [])
        slot["basis"] = refs[number - 1]["description"] if number <= len(refs) else None
    if asset:
        tracked = (dict(dep_assets) if dep_assets is not None
                   else dict(restored_deps) if restored_deps is not None
                   else current_dep_assets(project, slot))
        if tracked:
            slot["dep_assets"] = tracked
        else:
            slot.pop("dep_assets", None)
    else:
        slot.pop("dep_assets", None)


def adapt_for_display(project):
    """The project as the page reads it: a reference slot whose 设定 or upstream dependencies changed
    since its picture was generated is marked stale / deps_stale."""
    project["lyrics_editable"] = project["lyrics_ready"] = "lyrics" in project
    for slot in project["slots"]:
        refs = project["scripts"][slot["script"] - 1].get("document", {}).get("references", []) \
            if slot["script"] <= len(project["scripts"]) else []
        number = slot.get("reference")
        slot["stale"] = bool(number and slot.get("asset") and number <= len(refs)
                             and refs[number - 1]["description"] != slot.get("basis"))
        ref = reference_of(project, slot)
        dep_names = list(ref.get("depends_on") or ()) if ref else []
        deps_stale = False
        if dep_names and slot.get("asset") and not slot["asset"].get("missing"):
            current_deps = current_dep_assets(project, slot)
            recorded = slot.get("dep_assets") or {}
            deps_stale = any(dep in current_deps and recorded.get(dep) != current_deps[dep] for dep in dep_names)
        slot["deps_stale"] = deps_stale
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
        return load(self.path(pid))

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
            for key in ("lyrics_editable", "lyrics_ready"):
                project.pop(key, None)
            for slot in project["slots"]:
                slot.pop("stale", None)
                slot.pop("deps_stale", None)
            if touch:
                project["updated"] = now()
            write_json(path, project)
            return adapt_for_display(project)
