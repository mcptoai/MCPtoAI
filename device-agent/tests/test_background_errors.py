import tempfile
import unittest
from pathlib import Path
from mcptoai_agent.background_errors import run_background_entry, is_background_executable


class BackgroundErrorsTests(unittest.TestCase):
    def test_unhandled_error_is_logged_without_sensitive_message(self):
        def fail():
            raise RuntimeError("synthetic-secret")
        with tempfile.TemporaryDirectory() as tmp:
            with self.assertRaises(SystemExit) as raised:
                run_background_entry(fail, logdir=tmp)
            self.assertEqual(raised.exception.code, 1)
            contents = (Path(tmp) / "agent-error.log").read_text()
            self.assertIn("background_unhandled_exception", contents)
            self.assertIn("type=RuntimeError exit_code=1", contents)
            self.assertNotIn("synthetic-secret", contents)

    def test_normal_exit_and_cli_selection(self):
        self.assertEqual(run_background_entry(lambda: 42), 42)
        with self.assertRaises(SystemExit) as raised:
            run_background_entry(lambda: (_ for _ in ()).throw(SystemExit(7)))
        self.assertEqual(raised.exception.code, 7)
        self.assertTrue(is_background_executable("mcptoai-agent-background.exe"))
        self.assertFalse(is_background_executable("mcptoai-agent.exe"))
