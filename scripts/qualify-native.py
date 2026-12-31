"""Windows source checks and optional isolated WebView2 acceptance."""
import argparse
import ctypes
from ctypes import wintypes as win
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import time

ROOT = Path(__file__).resolve().parents[1]
MANIFEST = "src-tauri/Cargo.toml"
LIMIT = 2 * 60 * 60


def contain_build():
    """Own this standalone Python process and all future children until exit."""
    # A non-inheritable, unnamed, kill-on-close job. The OS closes the handle
    # when this process exits, including on interruption. Never adopt other PIDs.
    class Basic(ctypes.Structure):
        _fields_ = [("process_time", ctypes.c_int64), ("job_time", ctypes.c_int64),
                    ("flags", win.DWORD), ("min_ws", ctypes.c_size_t),
                    ("max_ws", ctypes.c_size_t), ("processes", win.DWORD),
                    ("affinity", ctypes.c_size_t), ("priority", win.DWORD),
                    ("scheduling", win.DWORD)]

    class Extended(ctypes.Structure):
        _fields_ = [("basic", Basic), ("io", ctypes.c_uint64 * 6),
                    ("memory", ctypes.c_size_t * 4)]

    kernel = ctypes.WinDLL("kernel32", use_last_error=True)
    create = kernel.CreateJobObjectW
    create.argtypes, create.restype = [win.LPVOID, win.LPCWSTR], win.HANDLE
    configure = kernel.SetInformationJobObject
    configure.argtypes = [win.HANDLE, ctypes.c_int, win.LPVOID, win.DWORD]
    assign = kernel.AssignProcessToJobObject
    assign.argtypes = [win.HANDLE, win.HANDLE]
    kernel.GetCurrentProcess.restype = win.HANDLE
    limits = Extended()
    limits.basic.flags = 0x2000  # JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
    job = create(None, None)
    if not job or not configure(job, 9, ctypes.byref(limits), ctypes.sizeof(limits)):
        raise ctypes.WinError(ctypes.get_last_error())
    if not assign(job, kernel.GetCurrentProcess()):
        raise ctypes.WinError(ctypes.get_last_error())


def assert_source(expected):
    def git(*args):
        return subprocess.check_output(["git", *args], cwd=ROOT, timeout=30).strip()
    if not re.fullmatch("[0-9a-f]{40}", expected) or git("rev-parse", "HEAD") != expected.encode():
        raise ValueError("Unexpected Flowbook revision")
    if git("status", "--porcelain=v1", "--untracked-files=all"):
        raise ValueError("Use a clean checkout without generated evidence")
    if not (ROOT / "src-tauri/Cargo.lock").is_file():
        raise ValueError("Missing committed Cargo.lock")


def test_count(log):
    # Rust emits a summary per target. Empty binary/doc targets are allowed,
    # but the library and each source integration target must actually run.
    counts = []
    with log.open("rb") as stream:
        for line in stream:
            if line.startswith(b"test result:"):
                match = re.match(rb"test result: ok\. (\d+) passed; 0 failed; 0 ignored; 0 measured; 0 filtered out;", line)
                if not match:
                    raise ValueError("Unexpected, failed or incomplete Rust suite")
                counts.append(int(match[1]))
    if sum(count > 0 for count in counts) < 1 + len(list((ROOT / "src-tauri/tests").glob("*.rs"))):
        raise ValueError("Missing Rust test targets")
    return sum(counts)


def bridge_version(log):
    output = log.read_bytes()
    versions = re.findall(rb"^FLOWBOOK_WEBVIEW2_PASS (\d+(?:\.\d+){1,3})\r?$", output, re.M)
    summaries = re.findall(rb"^test result:.*", output, re.M)
    if len(versions) != 1 or len(summaries) != 1 or not summaries[0].startswith(
            b"test result: ok. 1 passed; 0 failed; 0 ignored; 0 measured;"):
        raise ValueError("Missing or incomplete WebView2 round trip")
    return versions[0].decode("ascii")


def qualify(revision, evidence, jobs, webview2=False):
    assert_source(revision)
    run = evidence.resolve()
    if run.is_relative_to(ROOT):
        raise ValueError("Use a new evidence directory outside the repository")
    run.mkdir(exist_ok=False)
    deadline = time.monotonic() + LIMIT
    report = {"tested_code_sha": revision, "status": "RUNNING", "jobs": jobs,
              "limit_seconds": LIMIT, "stages": []}

    def record():
        pending = run / "result.tmp"
        pending.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
        pending.replace(run / "result.json")

    record()
    args = ["--manifest-path", MANIFEST]
    locked = [*args, "--locked", "--offline", "--jobs", str(jobs)]
    stages = [
        ("rustc", ["rustc", "--version"]),
        ("cargo", ["cargo", "--version"]),
        ("format", ["cargo", "fmt", *args, "--all", "--", "--check"]),
        ("check", ["cargo", "check", *locked]),
        ("test", ["cargo", "test", *locked]),
    ]
    if webview2:
        stages.append(("webview2", ["cargo", "test", *locked, "--lib", "--features",
                                   "custom-protocol", "--", "--ignored", "--exact",
                                   "bridge_test::webview2_round_trip", "--nocapture"]))
    step = None
    try:
        for name, command in stages:
            step = {"name": name, "command": command, "status": "RUNNING"}
            report["stages"].append(step)
            record()
            print("Flowbook", name, flush=True)
            started = time.monotonic()
            out = run / (name + ".stdout")
            environment = None
            if name == "webview2":
                assert_source(revision)
                root = run / "bridge"
                environment = {k: v for k, v in os.environ.items()
                               if not k.upper().startswith(("WEBVIEW2_", "TAURI_"))}
                environment["FLOWBOOK_BRIDGE_ROOT"] = str(root)
                environment["WEBVIEW2_USER_DATA_FOLDER"] = str(root / "profile")
            with out.open("xb") as stdout, (run / (name + ".stderr")).open("xb") as stderr:
                result = subprocess.run(command, cwd=ROOT, stdin=subprocess.DEVNULL, env=environment,
                                        stdout=stdout, stderr=stderr, timeout=max(0, deadline - started))
            step.update(seconds=round(time.monotonic() - started, 2), exit_code=result.returncode)
            result.check_returncode()
            if name in ("rustc", "cargo"):
                step["version"] = out.read_text(encoding="utf-8").strip()
            if name == "test":
                step["passed"] = test_count(out)
            if name == "webview2":
                step["edge_user_agent_version"] = bridge_version(out)
                step["passed"] = 1
            step["status"] = "PASS"
            record()
        assert_source(revision)
        report["status"] = "PASS"
    except BaseException as exc:
        report["status"] = "TIMEOUT" if isinstance(exc, subprocess.TimeoutExpired) else "INCOMPLETE"
        report["reason"] = type(exc).__name__
        if step and step["status"] == "RUNNING":
            step["status"] = report["status"]
        raise
    finally:
        record()
    print("PASS | Windows Rust source checks |", next(s["passed"] for s in report["stages"]
          if s["name"] == "test"), "tests", flush=True)
    if webview2:
        print("PASS | WebView2 bridge | Edge UA", step["edge_user_agent_version"], flush=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--head", required=True)
    parser.add_argument("--evidence", type=Path, required=True)
    parser.add_argument("--jobs", type=int, choices=(1, 2, 3), default=2)
    parser.add_argument("--webview2", action="store_true", help="also run the isolated desktop bridge")
    options = parser.parse_args()
    if sys.platform != "win32":
        parser.error("Requires Windows")
    contain_build()
    qualify(options.head, options.evidence, options.jobs, options.webview2)
