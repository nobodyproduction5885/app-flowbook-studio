"""Exercise the native qualification contract without building or starting the application."""
import runpy
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch
import json

ROOT = Path(__file__).resolve().parents[1]
gate = runpy.run_path(str(ROOT / "scripts/qualify-native.py"))
SHA = "1" * 40
SUMMARY = b"test result: ok. 1 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 1s\n"
TARGETS = 1 + len(list((ROOT / "src-tauri/tests").glob("*.rs")))


class NativeChecks(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.out = Path(temp.name) / "run"
        self.calls = []

    def exercise(self, failure=None, summaries=SUMMARY * TARGETS):
        def simulate(command, **kw):
            self.calls.append(command)
            if command[1] == "check" and failure:
                kw["stderr"].write(b"synthetic compile diagnostic")
                if failure == "timeout":
                    raise subprocess.TimeoutExpired(command, 7200)
                return subprocess.CompletedProcess(command, 101)
            if command[1] == "test":
                kw["stdout"].write(summaries)
            return subprocess.CompletedProcess(command, 0)

        with patch.dict(gate["qualify"].__globals__, assert_source=lambda _: None), \
                patch.object(subprocess, "run", side_effect=simulate):
            gate["qualify"](SHA, self.out, 2)

    def receipt(self):
        return json.loads((self.out / "result.json").read_text(encoding="utf-8"))

    def test_pass_and_no_overwrite(self):
        self.exercise()
        self.assertEqual(self.receipt()["status"], "PASS")
        self.assertEqual(self.receipt()["stages"][-1]["passed"], TARGETS)
        for command in self.calls[-2:]:
            self.assertTrue({"--locked", "--offline"}.issubset(command))
        with self.assertRaises(FileExistsError):
            self.exercise()

    def test_timeout_preserves_log_and_stops_before_tests(self):
        with self.assertRaises(subprocess.TimeoutExpired):
            self.exercise("timeout")
        self.assertEqual(self.receipt()["status"], "TIMEOUT")
        self.assertEqual(self.calls[-1][1], "check")
        self.assertEqual((self.out / "check.stderr").read_bytes(), b"synthetic compile diagnostic")

    def test_compile_failure_is_not_timeout(self):
        with self.assertRaises(subprocess.CalledProcessError):
            self.exercise("compile")
        self.assertEqual(self.receipt()["status"], "INCOMPLETE")
        self.assertEqual(self.receipt()["stages"][-1]["exit_code"], 101)

    def test_missing_suite_fails_even_with_zero_exit(self):
        with self.assertRaises(ValueError):
            self.exercise(summaries=SUMMARY * (TARGETS - 1))
        self.assertEqual(self.receipt()["status"], "INCOMPLETE")

    def test_reject_filtered_tests(self):
        with self.assertRaises(ValueError):
            self.exercise(summaries=SUMMARY * TARGETS + SUMMARY.replace(b"0 filtered", b"1 filtered"))

    def test_refuse_wrong_commit(self):
        with self.assertRaises(ValueError):
            gate["assert_source"]("invalid")

    def test_refuse_dirty_checkout(self):
        with patch.object(subprocess, "check_output", side_effect=[SHA.encode(), b" M src-tauri/Cargo.toml"]):
            with self.assertRaises(ValueError):
                gate["assert_source"](SHA)


if __name__ == "__main__":
    unittest.main()
