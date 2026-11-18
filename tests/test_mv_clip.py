import unittest

from videoreplicator.mv_clip import validate_prompt


class PromptValidationTest(unittest.TestCase):
    def test_references_need_only_valid_numbers(self):
        clip = {"start": 0, "end": 3, "picture": 1}
        for prompt in ("改用 <Picture 2>", "<Picture 3> 和 <Picture 2>", "自然收口，镜头缓慢后退"):
            with self.subTest(prompt=prompt):
                validate_prompt(prompt, clip, 3)
        for prompt, message in (
            ("  ", "分镜提示词不能为空"),
            ("<Picture 2> <Picture 9> <Picture 0>", "参考图编号无效：<Picture 0>、<Picture 9>。当前有 3 张参考图，可用编号为 1–3"),
            ("<Picture -1>", "参考图编号无效：<Picture -1>"),
            ("<Picture N>", "参考图标记格式错误：<Picture N>"),
            ("<picture 2>", "参考图标记格式错误：<picture 2>"),
            ("<Picture 2", "参考图标记格式错误：<Picture 2"),
            ("4-second shot <Picture 2>", "提示词开头的镜头时长与原曲区间不一致"),
        ):
            with self.subTest(prompt=prompt):
                with self.assertRaises(ValueError) as error:
                    validate_prompt(prompt, clip, 3)
                self.assertIn(message, str(error.exception))
