import json
from typing import Annotated, Literal

from pydantic import BaseModel, ConfigDict, Field, model_validator


class StrictModel(BaseModel):
    model_config = ConfigDict(extra="forbid", allow_inf_nan=False)


class VisualShot(StrictModel):
    start: float = Field(ge=0)
    end: float = Field(gt=0)
    description: str = Field(min_length=1)
    camera: str = ""
    visible_text: str = ""


def validate_timeline(shots, duration):
    cursor = 0.0
    for shot in shots:
        if shot.end <= shot.start or abs(shot.start - cursor) > 0.15:
            raise ValueError("镜头时间必须连续、有序，且 end > start")
        if shot.end > duration + 0.15:
            raise ValueError("镜头超出片段时长")
        cursor = shot.end
    if abs(cursor - duration) > 0.15:
        raise ValueError("镜头必须覆盖完整片段")


class VisualResult(StrictModel):
    summary: str
    shots: list[VisualShot] = Field(min_length=1)
    uncertainties: list[str] = Field(default_factory=list)


class Transcript(StrictModel):
    start: float = Field(ge=0)
    end: float = Field(gt=0)
    text: str
    timing: str = "segment"


class Analysis(VisualResult):
    duration: float = Field(gt=0)
    transcript: list[Transcript] = Field(default_factory=list)
    audio_status: str
    timing_note: str = "视觉时间为模型估计；转写时间为音频分段范围，不是逐字对齐。"

    @model_validator(mode="after")
    def timeline(self):
        validate_timeline(self.shots, self.duration)
        for row in self.transcript:
            if row.end <= row.start or row.end > self.duration + 0.15:
                raise ValueError("转写时间超出视频范围")
        return self


class PromptShot(StrictModel):
    scene_view_keys: list[str] = Field(default_factory=list, description="Keys of selected scene views matching this shot's camera position; use keys supplied with the storyboard input.")
    asset_indices: list[Annotated[int, Field(ge=0, strict=True)]] = Field(default_factory=list, description="Zero-based indices of the saved story assets depicted in this shot.")
    start: float = Field(ge=0)
    end: float = Field(gt=0)
    description: str = Field(min_length=1)
    source_start: float = Field(ge=0)
    source_end: float = Field(gt=0)


class PromptClip(StrictModel):
    context: str = ""
    duration: float = Field(gt=0, le=15)
    shots: list[PromptShot] = Field(min_length=1)
    overall_soundscape: str = Field(min_length=1)
    non_diegetic_music: str = Field(min_length=1)

    @model_validator(mode="after")
    def timeline(self):
        validate_timeline(self.shots, self.duration)
        if any(s.source_end <= s.source_start for s in self.shots):
            raise ValueError("来源镜头时间无效")
        return self


class StoryAsset(StrictModel):
    kind: Literal["character", "scene", "prop"]
    name: str = Field(min_length=1)
    design: str = Field(min_length=1)


class ScenePlan(StrictModel):
    views: list[Annotated[str, Field(min_length=1)]] = Field(min_length=1, max_length=3)

    @model_validator(mode="after")
    def distinct_views(self):
        self.views = [view.strip() for view in self.views]
        if not all(self.views) or len(set(self.views)) != len(self.views):
            raise ValueError("场景视角必须清晰且互不重复")
        return self


class Story(StrictModel):
    title: str = Field(min_length=1)
    narrative: str = Field(min_length=1)
    visual_style: str = Field(min_length=1)
    assets: list[StoryAsset] = Field(min_length=1)


class FullScript(StrictModel):
    title: str
    summary: str
    visual_context: str
    target_duration: int = Field(gt=0, strict=True)
    shots: list[PromptShot] = Field(min_length=1, max_length=1000)
    overall_soundscape: str = Field(min_length=1)
    non_diegetic_music: str = Field(min_length=1)


class Storyboard(StrictModel):
    title: str
    summary: str
    continuity: str
    target_duration: float = Field(gt=0)
    clips: list[PromptClip] = Field(min_length=1)
    audio_note: str = "ASR 仅识别对白；提示词中的音乐与音效属于创作建议。"

    @model_validator(mode="after")
    def timeline(self):
        if abs(sum(c.duration for c in self.clips) - self.target_duration) > 0.15:
            raise ValueError("各片段时长总和必须等于目标时长")
        return self


def parse_json(text):
    text = text.strip()
    if text.startswith("```") and text.endswith("```"):
        text = text.split("\n", 1)[1].rsplit("```", 1)[0]
    return json.loads(text)


def h3_prompt(clip, templates=None):
    if templates is None:
        from .config import PromptFiles
        templates = PromptFiles()
    parts = []
    for i, shot in enumerate(clip["shots"], 1):
        cut = ""
        if i > 1:
            milliseconds = round(shot["start"] * 1000)
            minutes, remainder = divmod(milliseconds, 60000)
            cut = templates["h3_cut"].format(minutes=minutes, seconds=remainder / 1000) + " "
        context = (clip.get('context', '') + '\n') if i == 1 and clip.get('context') else ''
        parts.append(templates["h3_shot"].format(index=i, cut=cut, context=context, description=shot["description"]))
    return templates["h3_clip"].format(shots="\n".join(parts), overall_soundscape=clip["overall_soundscape"],
                                       non_diegetic_music=clip["non_diegetic_music"])
