"""Plan scene views and generate the PNG for one asset job."""
import base64
import json

from . import media
from .models import ModelClient
from .schema import ScenePlan
from .storage import image_key


def plan_scene_views(config, folder, asset, narrative):
    settings = {**config.model("rewrite"), "system_prompt": config.prompts["scene-plan"], "retries": 0}
    planner = ModelClient(config, "rewrite", folder, settings=settings)
    try:
        prompt = {"scene": asset, "narrative": narrative}
        content = [{"type": "text", "text": json.dumps(prompt, ensure_ascii=False)}]
        return planner.chat_result("scene-plan", content, ScenePlan).views
    except Exception as exc:
        planner.validation_failed(exc)
        raise


def _reference_images(store, request, views, body, max_mb, template):
    files = []
    for earlier in range(request["view_index"]):
        ref = store.get(request["selected_images"][image_key(request["asset_index"], earlier)], "asset")
        path = store.resolve(ref["path"])
        if path.stat().st_size > max_mb * 1024 * 1024:
            raise ValueError("场景参考图超过模型文件大小上限")
        files.append(("image[]", (f"view-{earlier+1}.png", path.read_bytes(), "image/png")))
        body["prompt"] += "\n" + template.format(number=earlier+1, view=views[earlier])
    return files


def _edit_files(store, request, app):
    source = store.resolve(store.get(request["edit_source"], "asset")["path"])
    if source.stat().st_size > app.max_model_file_mb * 1024 * 1024:
        raise ValueError("候选图超过模型文件大小上限")
    files = [("image", ("source.png", source.read_bytes(), "image/png"))]
    if request.get("region"):
        left, top, right, bottom = request["region"]
        # Transparent pixels identify the editable area. Use the source dimensions.
        alpha = f"if(between(X,floor({left}*W),ceil({right}*W)-1)*between(Y,floor({top}*H),ceil({bottom}*H)-1),0,255)"
        mask = media.run(media.ffmpeg_input(source, app) + ["-frames:v", "1", "-vf",
            f"format=rgba,geq=r=255:g=255:b=255:a='{alpha}',format=rgba",
            "-c:v", "png", "-f", "image2pipe", "pipe:1"])
        files.append(("mask", ("region.png", mask, "image/png")))
    return files


def generate_asset_image(store, request, config, folder, asset, visual_style, views):
    view = request.get("view_index", 0)
    settings = config.model("image")
    edit = bool(request.get("edit_source"))
    if view or edit:
        settings["endpoint"] = settings.get("edit_endpoint", "images/edits")
    parameters = dict(settings.get("parameters", {}))
    # New jobs store None when the provider should choose. Older jobs may lack the field.
    quality = request.get("quality", parameters.get("quality"))
    if quality is None:
        parameters.pop("quality", None)
    else:
        parameters["quality"] = quality
    if edit:
        mask = config.prompts["asset_mask"] if request.get("region") else ""
        prompt = config.prompts["asset_edit"].format(mask=mask, instruction=request["instruction"])
    else:
        prompt = config.prompts[asset["kind"]].format(
            name=asset["name"], design=asset["design"], visual_style=visual_style)
    if asset["kind"] in ("character", "scene"):
        parameters["size"] = "1536x864"
        parameters.pop("aspect_ratio", None)
        parameters.pop("resolution", None)
    if views and not edit:
        prompt += "\n" + config.prompts["scene_view"].format(view=views[view])
    client = ModelClient(config, "image", folder, settings={**settings, "parameters": parameters})
    try:
        body = {**parameters, "model": client.settings["model"], "prompt": prompt, "n": 1}
        if view or edit:
            files = _edit_files(store, request, config.app) if edit else _reference_images(store, request, views, body, config.app.max_model_file_mb, config.prompts["scene_reference"])
            raw = client.request("asset-image", data=body, files=files)
        else:
            raw = client.request("asset-image", json=body)
        data = base64.b64decode(raw["data"][0]["b64_json"], validate=True)
        if not data.startswith(b"\x89PNG\r\n\x1a\n"):
            raise ValueError("生图接口需返回 PNG 格式的 b64_json")
        path = folder / "asset.png"
        path.write_bytes(data)
    except Exception as exc:
        client.validation_failed(exc)
        raise
    return path
