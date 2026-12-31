"""Exercise the native qualification contract without building or starting the application."""
import runpy
import os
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

    def exercise(self, failure=None, summaries=SUMMARY * TARGETS, bridge=None):
        def simulate(command, **kw):
            self.calls.append(command)
            if command[1] == "check" and failure:
                kw["stderr"].write(b"synthetic compile diagnostic")
                if failure == "timeout":
                    raise subprocess.TimeoutExpired(command, 7200)
                return subprocess.CompletedProcess(command, 101)
            if "--ignored" in command:
                self.bridge_env = kw["env"]
                kw["stdout"].write(bridge)
            elif command[1] == "test":
                kw["stdout"].write(summaries)
            return subprocess.CompletedProcess(command, 0)

        with patch.dict(gate["qualify"].__globals__, assert_source=lambda _: None), \
                patch.object(subprocess, "run", side_effect=simulate):
            gate["qualify"](SHA, self.out, 2, webview2=bridge is not None)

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

    def test_bridge_is_opt_in_and_has_private_data(self):
        with patch.dict(os.environ, WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS="unwanted",
                        WEBVIEW2_USER_DATA_FOLDER="shared", TAURI_CONFIG="override"):
            self.exercise(bridge=b"FLOWBOOK_WEBVIEW2_PASS 151.0.0.0\n" + SUMMARY)
        self.assertNotIn("WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS", self.bridge_env)
        self.assertNotIn("TAURI_CONFIG", self.bridge_env)
        root = self.out.resolve() / "bridge"
        self.assertEqual(self.bridge_env["FLOWBOOK_BRIDGE_ROOT"], str(root))
        self.assertEqual(self.bridge_env["WEBVIEW2_USER_DATA_FOLDER"], str(root / "profile"))
        self.assertEqual(self.receipt()["stages"][-1]["edge_user_agent_version"], "151.0.0.0")
        self.assertIn("bridge_test::webview2_round_trip", self.calls[-1])

    def test_zero_bridge_tests_is_incomplete(self):
        with self.assertRaises(ValueError):
            self.exercise(bridge=b"FLOWBOOK_WEBVIEW2_PASS 151.0\n" + SUMMARY.replace(b"1 passed", b"0 passed"))
        self.assertEqual(self.receipt()["status"], "INCOMPLETE")

    def test_bridge_requires_runtime_marker(self):
        with self.assertRaises(ValueError):
            self.exercise(bridge=SUMMARY)
        self.assertEqual(self.receipt()["stages"][-1]["status"], "INCOMPLETE")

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
