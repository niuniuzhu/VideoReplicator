"""Real-model regression for restoring a continuous performance from an older draft."""
import json
import os
import tempfile
import unittest
from decimal import Decimal
from pathlib import Path

from videoreplicator.config import Config
from videoreplicator.mv import rewrite_clip_content
from videoreplicator.mv_clip import sync_vocal_revision


@unittest.skipUnless(os.environ.get("MV_LIVE_PROMPT_TEST") == "1", "requires configured rewrite model")
class LiveVocalRewriteTest(unittest.TestCase):
    def test_continuous_phrase_across_a_breath(self):
        config = Config()
        clip = {"start": 0, "end": 13.08, "picture": 1, "plan": {}}
        brief = {
            "number": 1, "duration_seconds": 13.08, "audio_duration_seconds": 13.08,
            "primary_picture": 1, "script_rules": config.prompts["mv2-shot-rewrite"],
            "current_prompt": "<Picture 1> 主唱持续可见，边弹边唱，全镜同一乐句。"
                              "0–7.16 秒演唱，自然换气，7.20–13.08 秒继续唱完。",
            "rewrite_requirements": "摄影机改为缓缓后退，保持原有表演。",
        }
        with tempfile.TemporaryDirectory() as tmp:
            result = rewrite_clip_content(config, {"script_version": 1, "strategy": "planned", "clips": [clip]},
                                          0, Decimal("13.08"), 1, [],
                                          [{"type":"text","text":json.dumps(brief, ensure_ascii=False)}], Path(tmp))
        sync_vocal_revision(clip, result)
        intervals = clip["plan"]["singing"]
        self.assertEqual([(s["start"], s["end"]) for s in intervals], [(0, 13.08)])
        self.assertTrue(intervals[0]["singer"].strip())
