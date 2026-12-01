"""Version-local reference numbers are independent of the order of the image slots."""
import json
from pydantic import BaseModel, Field

from .models import ModelClient


class Dependency(BaseModel):
    sources: list[int] = Field(min_length=1, max_length=9, description="同一用途的候选清单编号，从1开始。明确时只有一个；有歧义才列多个供用户确认。")
    use: str = Field(min_length=1, max_length=250, description="这张图中需要保持一致的具体特征")


class DependencyRow(BaseModel):
    number: int
    dependencies: list[Dependency]


class DependencyPlan(BaseModel):
    references: list[DependencyRow]


PLAN_RULE = ("在生成参考图清单时同时规划视觉依赖。按基础图在前、组合图在后排列。对画面中必须一致的人物、"
             "道具及环境分别记录 dependencies；每项 use 说明用途，sources 是清单中的编号（从1开始），"
             "明确引用一个编号。仅当确实无法分辨同一用途的对象时列出多个候选供用户确认。独立图返回空数组。")


def validate_edges(rows):
    visited = set()
    def visit(n, path):
        if n in path:
            raise ValueError("参考图依赖存在循环")
        if n in visited:
            return
        for edge in rows[n - 1]:
            if len(set(edge.sources)) != len(edge.sources):
                raise ValueError("参考图候选编号重复")
            for source in edge.sources:
                if not 1 <= source <= len(rows):
                    raise ValueError("引用的参考图不存在")
                visit(source, path | {n})
        visited.add(n)
    for n in range(1, len(rows) + 1):
        visit(n, set())


def plan_existing(config, folder, script):
    refs = (script.get("document") or {}).get("references", [])
    if not refs or all(ref.get("dependencies") is not None for ref in refs):
        return
    settings = dict(config.model("rewrite"), system_prompt=PLAN_RULE + "保持已有编号、名称和内容，逐项返回原编号及依赖。")
    client = ModelClient(config, "rewrite", folder, settings=settings)
    content = [{"type":"text", "text":json.dumps(script["document"], ensure_ascii=False)}]
    plan = client.chat_result("mv-reference-dependencies", content, DependencyPlan)
    rows = sorted(plan.references, key=lambda row: row.number)
    if [r.number for r in rows] != list(range(1, len(refs) + 1)):
        raise ValueError("依赖规划未覆盖原参考图清单")
    validate_edges([r.dependencies for r in rows])
    for ref, row in zip(refs, rows):
        ref["dependencies"] = [edge.model_dump() for edge in row.dependencies]


def reference_number(slot, refs):
    if slot.get("reference"):
        return slot["reference"]
    matches = [i for i, r in enumerate(refs, 1) if r["name"] == slot["name"]]
    return matches[0] if len(matches) == 1 else None


def dependency_assets(script, slots, target):
    refs = (script.get("document") or {}).get("references", [])
    number = reference_number(target, refs)
    inputs = []
    if number:
        for index, edge in enumerate(refs[number - 1].get("dependencies") or []):
            sources = edge["sources"]
            choice = sources[0] if len(sources) == 1 else script.get("dependency_choices", {}).get(f"{number}.{index}")
            if choice not in sources:
                raise ValueError(f"请在参考图清单确认「{edge['use']}」的引用对象")
            source = next((s for s in slots if reference_number(s, refs) == choice and s.get("asset") and not s["asset"].get("missing")), None)
            name = refs[choice - 1]["name"]
            if not source:
                raise ValueError(f"请先生成参考图「{name}」")
            inputs.append(dict(reference=choice, name=name, use=edge["use"], asset_id=source["asset"]["id"]))
    return inputs
