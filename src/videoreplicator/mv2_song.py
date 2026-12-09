"""The song analysis: one reading of the whole song and its sections, made once per project.

Made after the listening report and the lyrics are in, it is what every direction and script works
from, so a batch of directions no longer interprets the song on its own and timelines share the same
section boundaries. The wording comes from prompts/mv2-song.txt.
"""
import json

from pydantic import Field, create_model

from .models import ModelClient
from .mv2_prompts import read_prompt
from .mv2_script import ask, tile_check

SONG_FIELDS = ("interpretation", "section.time_range", "section.part", "section.summary")


def song_prompt(prompts):
    return read_prompt(prompts, "mv2-song", required=("任务", "写法", "分段"), required_fields=SONG_FIELDS,
                       groups=("", "section"))


def song_model(spec):
    text = lambda f: (str, Field(min_length=1, description=f.description))
    section = create_model("SongSection", **{f.name: text(f) for f in spec.group("section")})
    top = {f.key: text(f) for f in spec.fields if not f.group}
    return create_model("SongAnalysis", sections=(list[section], Field(min_length=1, max_length=24)), **top)


def analyze_structure(config, folder, p):
    """The song's reading and sections, from its listening report and timed lyrics."""
    spec = song_prompt(config.prompts)
    rules = "\n\n".join(spec.section(h) for h in ("任务", "写法", "分段"))
    client = ModelClient(config, "rewrite", folder, settings=dict(config.model("rewrite"), system_prompt=rules))
    ranges = p.get("lyric_ranges") or []
    brief = {"duration_seconds": p["song"]["duration"], "music_listening": p["listening"],
             **({"lyric_ranges": ranges} if ranges else {"lyrics": p["lyrics"]})}
    answer = ask(client, "mv2-song", [{"type": "text", "text": json.dumps(brief, ensure_ascii=False)}], song_model(spec),
                 lambda result: tile_check(result["sections"], p["song"]["duration"]))
    return answer.model_dump()
