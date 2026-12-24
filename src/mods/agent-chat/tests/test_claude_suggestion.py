import runpy
import unittest
from pathlib import Path

source = Path(__file__).parents[1] / "mods/agent-chat/agents/claude_suggestion.py"
suggestion = runpy.run_path(str(source))["suggestion"]


class ClaudeSuggestionTest(unittest.TestCase):
    def test_only_dim_text_at_the_empty_editor_cursor(self):
        rule = "\x1b[0m\x1b[38;2;136;136;136m" + "─" * 114 + "\x1b[0m"
        text = "次の作業を確認して"
        prompt = f"❯\xa0\x1b[0m\x1b[2m{text}\x1b[0m"
        paint = (
            f"history\r\n\x1b[H{rule}\r\n{prompt}\r\n{rule}\r\nfooter\x1b[2;3H\x1b[0m"
        )
        self.assertEqual(suggestion(paint.encode()), text)
        for draft in (
            paint.replace("\x1b[2m", ""),
            paint.replace("\x1b[2m", "draft\x1b[2m"),
            paint.replace(text, text + "\x1b[0mdraft"),
            paint.replace("2;3H", "2;4H"),
            paint.replace("2;3H", "1;3H"),
            paint.replace(prompt, prompt + "\r\nmore"),
            paint.replace(rule, ""),
            paint[:-1],
        ):
            self.assertIsNone(suggestion(draft.encode()))
