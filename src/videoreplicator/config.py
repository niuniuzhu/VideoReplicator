from pathlib import Path
import os
import shutil
import tomllib
from threading import Lock

from pydantic import BaseModel, ConfigDict, Field


class AppConfig(BaseModel):
    model_config = ConfigDict(extra="forbid")
    data_dir: str = "data"
    max_upload_mb: int = Field(default=500, ge=1, le=10000)
    max_duration_seconds: float = Field(default=600, gt=0, le=7200)
    # Accepted only for compatibility with old configuration files; no segmentation.
    vision_chunk_seconds: float | None = None
    audio_chunk_seconds: float | None = None
    video_fps: float = Field(default=2, ge=0.1, le=10)
    video_width: int = Field(default=960, ge=128, le=1920)
    max_model_file_mb: int = Field(default=24, ge=1, le=256)
    keyframe_count: int = Field(default=8, ge=1, le=32)
    clip_seconds: float = Field(default=15, ge=1, le=15)
    ffmpeg: str = "ffmpeg"
    ffprobe: str = "ffprobe"


class PromptFiles:
    """Read editable templates on demand, falling back to the packaged defaults."""
    defaults = Path(__file__).parent / "defaults" / "prompts"

    def __init__(self, directory=None):
        self.directory = directory or self.defaults

    def __getitem__(self, key):
        name = key.replace("_", "-") + ".txt"
        local = self.directory / name
        path = local if local.is_file() else self.defaults / name
        return path.read_text(encoding="utf-8").rstrip("\r\n")


class Config:
    def __init__(self, path="config.toml"):
        self.path = Path(path).resolve()
        if not self.path.is_file():
            raise ValueError(f"找不到配置文件 {self.path}；请运行 python -m videoreplicator 启动工作台并初始化配置")
        self.content = self.path.read_bytes()
        self.raw = tomllib.loads(self.content.decode("utf-8"))
        self.app = AppConfig.model_validate(self.raw.get("app", {}))
        self.data = (self.path.parent / self.app.data_dir).resolve()
        self.prompts = PromptFiles(self.path.parent / "prompts")
        self.models = self.raw.get("models", {})
        if "video" not in self.models:
            with (Path(__file__).parent / "defaults" / "config.toml").open("rb") as f:
                self.models["video"] = tomllib.load(f)["models"]["video"]

    def model(self, role):
        item = dict(self.models.get(role, {}))
        if not item.get("base_url") or not item.get("model"):
            raise ValueError(f"请填写配置文件 models.{role} 的 base_url 和 model")
        from urllib.parse import urlsplit
        url = urlsplit(item["base_url"])
        if url.scheme not in ("http", "https") or not url.netloc or url.username or url.query:
            raise ValueError(f"models.{role}.base_url 必须是无凭据、无查询参数的 HTTP(S) 地址")
        key = os.environ.get(item.get("api_key_env", ""), "") or item.get("api_key", "")
        item["api_key"] = key
        if role == "image":
            item.setdefault("endpoint", "images/generations")
            item.setdefault("retries", 0)
        prompt_file = item.get("system_prompt_file", "")
        if not prompt_file and role not in ("image", "video"):
            raise ValueError(f"models.{role}.system_prompt_file 未设置")
        if prompt_file:
            item["system_prompt"] = (self.path.parent / prompt_file).read_text(encoding="utf-8")
        if not 1 <= float(item.get("timeout_seconds", 180)) <= 1800:
            raise ValueError("模型 timeout_seconds 必须在 1–1800 之间")
        if not 0 <= int(item.get("retries", 2)) <= 5:
            raise ValueError("模型 retries 必须在 0–5 之间")
        return item

    def redact(self, value):
        text = str(value)
        for model in self.models.values():
            for secret in (model.get("api_key", ""), os.environ.get(model.get("api_key_env", ""), "")):
                if secret:
                    text = text.replace(secret, "[REDACTED]")
        return text


_current = {}
_current_lock = Lock()


def current(path):
    """The configuration as the file reads now, shared by every request and task: edits to config.toml
    (keys, models, limits) apply to the next call without a restart. Parsed again only when the bytes change."""
    path = Path(path).resolve()
    try:
        content = path.read_bytes()
    except OSError:
        return Config(path)  # Raises the usual missing-file message.
    with _current_lock:
        config = _current.get(path)
        if config is None or config.content != content:
            config = _current[path] = Config(path)
        return config


def remember(config):
    """Make a loaded configuration the current one for its file until the file changes (the app's own
    instance, so what holds it and what asks for the current configuration see the same object)."""
    with _current_lock:
        _current[config.path] = config
    return config


def initialize(path="config.toml"):
    target = Path(path).resolve()
    defaults = Path(__file__).parent / "defaults"
    target.parent.mkdir(parents=True, exist_ok=True)
    if not target.exists():
        shutil.copyfile(defaults / "config.toml", target)
    prompts = target.parent / "prompts"
    prompts.mkdir(exist_ok=True)
    for source in (defaults / "prompts").glob("*.txt"):
        destination = prompts / source.name
        if not destination.exists():
            shutil.copyfile(source, destination)
    return target
