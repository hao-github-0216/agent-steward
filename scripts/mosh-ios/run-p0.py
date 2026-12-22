#!/usr/bin/env python3
"""Run the MOSH iOS P0 test on one iPhone and one iPad simulator.

This script is meant to be started from inside sim-lock, which already holds
the external simulator lock:

    sim-lock run --name agent-steward:mosh-p0 -- sh scripts/run-mosh-p0-test.sh

It therefore never acquires sim-lock itself; it only runs `sim-lock check`.
Mosh session keys are secrets: they are never printed and never placed on a
command line (they reach the tests only via TEST_RUNNER_MOSH_KEY in env).
"""

import argparse
import json
import os
import re
import shutil
import signal
import subprocess
import sys
import time
import uuid
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
WORK = ROOT / "ios-native" / ".mosh-build"
SUPPORT = ROOT / "scripts" / "mosh-ios"

REQUIRED_TOOLS = ["mosh-server", "xcodebuild", "xcodegen", "xcrun", "pgrep", "sim-lock"]
XCFRAMEWORK_PLIST = ROOT / "ios-native" / "Vendor" / "Mosh.xcframework" / "Info.plist"
XCODEPROJ = ROOT / "ios-native" / "Steward.xcodeproj"

TEST_TIMEOUT_SECONDS = 1200
BOOTSTATUS_TIMEOUT_SECONDS = 180
CASE_RE = re.compile(
    r"Test Case .*MoshP0Tests.*testRoundTripResizeAndStop.*(passed|skipped)"
)
UTF8_CASE_RE = re.compile(
    r"Test Case .*MoshUTF8Tests.*testRoundTripUTF8ScreenAndColumns(?!InCLocale).*(passed|skipped)"
)
UTF8_C_CASE_RE = re.compile(
    r"Test Case .*MoshUTF8Tests.*testRoundTripUTF8ScreenAndColumnsInCLocale.*(passed|skipped)"
)


class P0Error(Exception):
    """Generic failure; messages must never contain server stdout/stderr.

    owned_pid/owned_identity carry a mosh-server pid the caller started but
    has not registered yet, so the caller's finally can still clean it up.
    """

    def __init__(self, message, owned_pid=None, owned_identity=None):
        super().__init__(message)
        self.owned_pid = owned_pid
        self.owned_identity = owned_identity


def fail(message, **kwargs):
    raise P0Error(message, **kwargs)


def utc_now():
    return datetime.now(timezone.utc).isoformat()


def check_tools():
    for tool in REQUIRED_TOOLS:
        if shutil.which(tool) is None:
            fail(f"required tool not installed: {tool}")


def run_sim_lock_check(context):
    result = subprocess.run(["sim-lock", "check"])
    if result.returncode != 0:
        # A failing check may mean the lock environment is broken (e.g.
        # taskgated); abort the whole run instead of continuing to a device.
        print(
            f"ERROR: sim-lock check failed ({context}, exit {result.returncode})",
            flush=True,
        )
        raise SystemExit(result.returncode)


def generate_project():
    if not XCFRAMEWORK_PLIST.exists():
        fail("Mosh.xcframework Info.plist is missing")
    result = subprocess.run(["xcodegen", "generate"], cwd=str(ROOT / "ios-native"))
    if result.returncode != 0:
        fail(f"xcodegen generate failed (exit {result.returncode})")


def prebuild_tests(udid):
    """Build the test target once, before any server exists, so device test
    runs do not pay for a cold build while a server waits."""
    # SwiftTerm 的編譯外掛只產生版本資訊與 terminfo 表，版本已釘死，所以略過 Xcode 的互動式外掛信任確認。
    cmd = [
        sys.executable, str(SUPPORT / "with-timeout.py"),
        str(TEST_TIMEOUT_SECONDS),
        "xcodebuild", "build-for-testing", "-skipPackagePluginValidation",
        "-project", str(XCODEPROJ),
        "-scheme", "Steward",
        "-destination", f"platform=iOS Simulator,id={udid}",
        "-parallel-testing-enabled", "NO",
        "-only-testing:StewardTests/MoshP0Tests",
        "-only-testing:StewardTests/MoshUTF8Tests",
    ]
    result = subprocess.run(cmd)
    if result.returncode != 0:
        fail(f"test prebuild failed (exit {result.returncode})")


def boot_device(udid):
    """Boot the simulator and wait until it is ready. True on success."""
    result = subprocess.run(
        ["xcrun", "simctl", "boot", udid],
        capture_output=True,
        text=True,
    )
    if result.returncode != 0:
        return False
    try:
        result = subprocess.run(
            ["xcrun", "simctl", "bootstatus", udid, "-b"],
            capture_output=True,
            text=True,
            timeout=BOOTSTATUS_TIMEOUT_SECONDS,
        )
    except subprocess.TimeoutExpired:
        return False
    return result.returncode == 0


def pgrep_mosh_server(context):
    result = subprocess.run(
        ["pgrep", "-x", "mosh-server"],
        capture_output=True,
        text=True,
    )
    if result.returncode not in (0, 1):
        fail(f"pgrep mosh-server failed ({context}, exit {result.returncode})")
    pids = set()
    for line in result.stdout.splitlines():
        line = line.strip()
        if line:
            pids.add(int(line))
    return pids


def ps_identity(pid):
    """Return 'lstart comm' identity string for pid, or None if not running."""
    result = subprocess.run(
        ["ps", "-p", str(pid), "-o", "lstart=", "-o", "comm="],
        capture_output=True,
        text=True,
    )
    if result.returncode != 0:
        return None
    identity = result.stdout.strip()
    return identity if identity else None


def start_mosh_server(baseline_pids):
    env = dict(os.environ)
    env["MOSH_SERVER_NETWORK_TMOUT"] = "1300"
    cmd = [
        "mosh-server", "new", "-s", "-i", "127.0.0.1",
        "-l", "LANG=en_US.UTF-8",
        "--", "/bin/bash", "--norc", "--noprofile",
    ]
    try:
        result = subprocess.run(
            cmd,
            capture_output=True,
            text=True,
            timeout=10,
            env=env,
        )
    except subprocess.TimeoutExpired:
        # Startup output may contain the session key; never echo it.
        fail("mosh-server startup timed out")

    # Resolve the detached pid first so every later failure path (bad return
    # code, unparseable MOSH CONNECT line) can still clean up that pid.
    detached = re.findall(r"\[mosh-server detached, pid = (\d+)\]", result.stderr)
    owned_pid = None
    owned_identity = None
    if len(detached) == 1:
        pid = int(detached[0])
        if pid in baseline_pids:
            # Not ours; never clean a baseline pid.
            fail("detached mosh-server pid collides with the baseline pid set")
        owned_pid = pid
        owned_identity = ps_identity(pid)

    if result.returncode != 0:
        fail(
            f"mosh-server startup failed (exit {result.returncode})",
            owned_pid=owned_pid,
            owned_identity=owned_identity,
        )

    connects = re.findall(r"(?m)^MOSH CONNECT (\d+) (\S+)", result.stdout)
    if len(connects) != 1:
        fail(
            "could not parse exactly one MOSH CONNECT line from mosh-server",
            owned_pid=owned_pid,
            owned_identity=owned_identity,
        )
    port, key = connects[0]

    if owned_pid is None:
        fail("could not parse exactly one detached mosh-server pid")
    return owned_pid, port, key


def cleanup_server(pid, identity, baseline_pids):
    """Terminate only the server we own. Returns True if it is not running."""
    if pid is None:
        return True
    if pid in baseline_pids:
        print(f"Refusing to kill baseline mosh-server pid {pid}", flush=True)
        return ps_identity(pid) is None
    if ps_identity(pid) != identity:
        # Gone already, or the pid was recycled by someone else: hands off.
        return True
    try:
        os.kill(pid, signal.SIGTERM)
    except ProcessLookupError:
        return True
    deadline = time.monotonic() + 5
    while time.monotonic() < deadline:
        if ps_identity(pid) != identity:
            return True
        time.sleep(0.1)
    if ps_identity(pid) != identity:
        return True
    try:
        os.kill(pid, signal.SIGKILL)
    except ProcessLookupError:
        return True
    deadline = time.monotonic() + 5
    while time.monotonic() < deadline:
        if ps_identity(pid) != identity:
            return True
        time.sleep(0.1)
    return ps_identity(pid) != identity


def runtime_version(runtime_id):
    match = re.search(r"\.iOS-([\d._-]+)$", runtime_id)
    if not match:
        return (0,)
    return tuple(int(t) for t in re.split(r"[._-]", match.group(1)) if t.isdigit())


def list_shutdown_ios_devices():
    result = subprocess.run(
        ["xcrun", "simctl", "list", "devices", "available", "--json"],
        capture_output=True,
        text=True,
    )
    if result.returncode != 0:
        fail(f"xcrun simctl list devices failed (exit {result.returncode})")
    try:
        data = json.loads(result.stdout)
    except json.JSONDecodeError:
        fail("could not parse simctl device list")
    phones = []
    pads = []
    for runtime_id, devices in data.get("devices", {}).items():
        if ".iOS-" not in runtime_id:
            continue
        version = runtime_version(runtime_id)
        for device in devices:
            if not device.get("isAvailable"):
                continue
            if device.get("state") != "Shutdown":
                continue
            name = device.get("name", "")
            udid = device.get("udid")
            if not name or not udid:
                continue
            entry = {"name": name, "udid": udid, "version": version}
            if name.startswith("iPhone"):
                phones.append(entry)
            elif name.startswith("iPad"):
                pads.append(entry)
    return phones, pads


def pick_by_name(devices, name):
    matches = [d for d in devices if d["name"] == name]
    if not matches:
        return None
    return max(matches, key=lambda d: d["version"])


def pick_first(devices):
    """First device in simctl order; same name on several runtimes -> latest."""
    best = {}
    order = []
    for entry in devices:
        name = entry["name"]
        if name not in best:
            best[name] = entry
            order.append(name)
        elif entry["version"] > best[name]["version"]:
            best[name] = entry
    if not order:
        return None
    return best[order[0]]


def run_xcodebuild_test(family, udid, port, key, utf8_port, utf8_key, utf8_c_port, utf8_c_key):
    results_dir = WORK / "test-results"
    results_dir.mkdir(parents=True, exist_ok=True)
    bundle = results_dir / f"{family}-{uuid.uuid4()}.xcresult"

    xcodebuild_cmd = [
        "xcodebuild", "test", "-skipPackagePluginValidation",
        "-project", str(XCODEPROJ),
        "-scheme", "Steward",
        "-destination", f"platform=iOS Simulator,id={udid}",
        "-parallel-testing-enabled", "NO",
        "-only-testing:StewardTests/MoshP0Tests",
        "-only-testing:StewardTests/MoshUTF8Tests",
        "-resultBundlePath", str(bundle),
    ]
    env = dict(os.environ)
    env["TEST_RUNNER_MOSH_PORT"] = port
    env["TEST_RUNNER_MOSH_KEY"] = key
    env["TEST_RUNNER_MOSH_UTF8_PORT"] = utf8_port
    env["TEST_RUNNER_MOSH_UTF8_KEY"] = utf8_key
    env["TEST_RUNNER_MOSH_UTF8_C_PORT"] = utf8_c_port
    env["TEST_RUNNER_MOSH_UTF8_C_KEY"] = utf8_c_key
    wrapper = [
        sys.executable, str(SUPPORT / "with-timeout.py"),
        str(TEST_TIMEOUT_SECONDS),
    ] + xcodebuild_cmd

    proc = subprocess.Popen(
        wrapper,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
        env=env,
    )
    passed = False
    skipped = False
    utf8_passed = False
    utf8_skipped = False
    utf8_c_passed = False
    utf8_c_skipped = False
    try:
        for line in proc.stdout:
            match = CASE_RE.search(line)
            if match:
                if match.group(1) == "passed":
                    passed = True
                else:
                    skipped = True
            utf8_match = UTF8_CASE_RE.search(line)
            if utf8_match:
                if utf8_match.group(1) == "passed":
                    utf8_passed = True
                else:
                    utf8_skipped = True
            utf8_c_match = UTF8_C_CASE_RE.search(line)
            if utf8_c_match:
                if utf8_c_match.group(1) == "passed":
                    utf8_c_passed = True
                else:
                    utf8_c_skipped = True
            safe = line.rstrip("\n").replace(key, "[REDACTED]").replace(utf8_key, "[REDACTED]").replace(utf8_c_key, "[REDACTED]")
            print(safe, flush=True)
        returncode = proc.wait()
    finally:
        # A signal (SystemExit) while reading stdout must not leave the
        # xcodebuild wrapper running unattended.
        terminate_wrapper(proc)
    return proc, returncode, passed, skipped, utf8_passed, utf8_skipped, utf8_c_passed, utf8_c_skipped


def terminate_wrapper(proc):
    if proc is None or proc.poll() is not None:
        return
    try:
        proc.terminate()
    except OSError:
        pass
    try:
        proc.wait(10)
        return
    except subprocess.TimeoutExpired:
        pass
    try:
        proc.kill()
        proc.wait(5)
    except (OSError, subprocess.TimeoutExpired):
        pass


def shutdown_owned_simulator(name, udid):
    try:
        result = subprocess.run(
            ["xcrun", "simctl", "shutdown", udid],
            capture_output=True,
            text=True,
            timeout=30,
        )
    except subprocess.TimeoutExpired:
        print(f"WARNING: simctl shutdown {name} ({udid}) timed out", flush=True)
        return
    if result.returncode == 0:
        print(f"Shutdown owned simulator: {name} ({udid})", flush=True)
    else:
        print(
            f"WARNING: simctl shutdown {name} ({udid}) exited "
            f"{result.returncode}",
            flush=True,
        )


def run_device(family, label, device, baseline_pids, owned_pids):
    name = device["name"]
    udid = device["udid"]
    print(f"Selected {label}: {name} ({udid})", flush=True)

    proc = None
    pid = None
    identity = None
    cleanup_failed = False
    booted = False
    utf8_pid = None
    utf8_identity = None
    utf8_c_pid = None
    utf8_c_identity = None
    try:
        try:
            # The device is Shutdown when selected; boot it before the
            # server is created so no server waits on device startup.
            booted = True
            if not boot_device(udid):
                print(
                    f"ERROR: {label} simulator failed to boot ({name}); "
                    "running sim-lock check",
                    flush=True,
                )
                run_sim_lock_check(f"{label} boot failure")
                raise SystemExit(1)
            pid, port, key = start_mosh_server(baseline_pids)
        except P0Error as error:
            # Server started but startup later failed; clean it up anyway.
            if getattr(error, "owned_pid", None) is not None:
                pid = error.owned_pid
                identity = error.owned_identity
                owned_pids.add(pid)
            raise
        owned_pids.add(pid)
        identity = ps_identity(pid)
        if identity is None:
            fail(f"owned mosh-server pid {pid} is not running after startup")
        print(
            f"{label} mosh-server started at {utc_now()}: "
            f"pid {pid} bound to 127.0.0.1:{port}",
            flush=True,
        )

        try:
            utf8_pid, utf8_port, utf8_key = start_mosh_server(baseline_pids | owned_pids)
        except P0Error as error:
            if error.owned_pid is not None:
                utf8_pid = error.owned_pid
                utf8_identity = error.owned_identity
                owned_pids.add(utf8_pid)
            raise
        owned_pids.add(utf8_pid)
        utf8_identity = ps_identity(utf8_pid)
        if utf8_identity is None:
            fail(f"owned UTF-8 mosh-server pid {utf8_pid} is not running after startup")
        print(f"{label} UTF-8 mosh-server started: pid {utf8_pid} bound to 127.0.0.1:{utf8_port}", flush=True)

        try:
            utf8_c_pid, utf8_c_port, utf8_c_key = start_mosh_server(baseline_pids | owned_pids)
        except P0Error as error:
            if error.owned_pid is not None:
                utf8_c_pid = error.owned_pid
                utf8_c_identity = error.owned_identity
                owned_pids.add(utf8_c_pid)
            raise
        owned_pids.add(utf8_c_pid)
        utf8_c_identity = ps_identity(utf8_c_pid)
        if utf8_c_identity is None:
            fail(f"owned C-locale mosh-server pid {utf8_c_pid} is not running after startup")
        print(f"{label} C-locale mosh-server started: pid {utf8_c_pid} bound to 127.0.0.1:{utf8_c_port}", flush=True)

        print(
            f"{label} starting xcodebuild test at {utc_now()}",
            flush=True,
        )
        proc, returncode, passed, skipped, utf8_passed, utf8_skipped, utf8_c_passed, utf8_c_skipped = run_xcodebuild_test(
            family, udid, port, key, utf8_port, utf8_key, utf8_c_port, utf8_c_key
        )
        if returncode == 124:
            print(
                f"ERROR: {label} test exceeded {TEST_TIMEOUT_SECONDS}s; "
                "running sim-lock check",
                flush=True,
            )
            run_sim_lock_check(f"{label} test timeout")
            fail(f"{label} test timed out")
        if returncode != 0:
            fail(f"{label} xcodebuild test failed (exit {returncode})")
        if skipped or not passed:
            fail(
                f"{label} MoshP0Tests.testRoundTripResizeAndStop did not "
                "produce a passing Test Case line"
            )
        print(f"PASS: {label} MoshP0Tests on {name} (not skipped)", flush=True)
        if utf8_skipped or not utf8_passed:
            fail(f"{label} MoshUTF8Tests.testRoundTripUTF8ScreenAndColumns did not produce a passing Test Case line")
        print(f"PASS: {label} MoshUTF8Tests on {name} (not skipped)", flush=True)
        if utf8_c_skipped or not utf8_c_passed:
            fail(f"{label} MoshUTF8Tests.testRoundTripUTF8ScreenAndColumnsInCLocale did not produce a passing Test Case line")
        print(f"PASS: {label} MoshUTF8Tests in C locale on {name} (not skipped)", flush=True)
    finally:
        terminate_wrapper(proc)
        if utf8_c_pid is not None:
            if not cleanup_server(utf8_c_pid, utf8_c_identity, baseline_pids):
                print(f"ERROR: owned C-locale mosh-server pid {utf8_c_pid} is still running", flush=True)
                cleanup_failed = True
        if utf8_pid is not None:
            if not cleanup_server(utf8_pid, utf8_identity, baseline_pids):
                print(f"ERROR: owned UTF-8 mosh-server pid {utf8_pid} is still running", flush=True)
                cleanup_failed = True
        if pid is not None:
            if not cleanup_server(pid, identity, baseline_pids):
                print(
                    f"ERROR: owned mosh-server pid {pid} is still running; "
                    f"{label} run is marked failed",
                    flush=True,
                )
                cleanup_failed = True
        if booted:
            shutdown_owned_simulator(name, udid)
    return not cleanup_failed


def parse_args(argv):
    parser = argparse.ArgumentParser(
        description=(
            "Run StewardTests/MoshP0Tests on one iPhone and one iPad "
            "simulator with a fresh mosh-server per device."
        ),
        epilog=(
            "This script must run inside the external simulator lock.\n"
            "Example:\n"
            "  sim-lock run --name agent-steward:mosh-p0 -- "
            "sh scripts/run-mosh-p0-test.sh\n"
        ),
        formatter_class=argparse.RawDescriptionHelpFormatter,
    )
    parser.add_argument(
        "--iphone", default="iPhone 17",
        help="iPhone simulator name (default: %(default)s)",
    )
    parser.add_argument(
        "--ipad", default=None,
        help="iPad simulator name (default: first available shutdown iPad)",
    )
    return parser.parse_args(argv)


def _interrupted(signum, _frame):
    raise SystemExit(128 + signum)


def main(argv=None):
    args = parse_args(argv)
    os.umask(0o077)
    signal.signal(signal.SIGINT, _interrupted)
    signal.signal(signal.SIGTERM, _interrupted)

    check_tools()
    run_sim_lock_check("startup")
    generate_project()

    baseline_pids = pgrep_mosh_server("baseline")
    phones, pads = list_shutdown_ios_devices()

    iphone = pick_by_name(phones, args.iphone)
    if iphone is None:
        fail(f"no available shutdown iPhone simulator named {args.iphone!r}")
    if args.ipad is not None:
        ipad = pick_by_name(pads, args.ipad)
        if ipad is None:
            fail(f"no available shutdown iPad simulator named {args.ipad!r}")
    else:
        ipad = pick_first(pads)
        if ipad is None:
            fail("no available shutdown iPad simulator found")

    # Build the test target up front so no mosh-server is ever started
    # while a cold build is still running.
    prebuild_tests(iphone["udid"])

    owned_pids = set()
    failures = 0
    try:
        for family, device in (("iphone", iphone), ("ipad", ipad)):
            label = "iPhone" if family == "iphone" else "iPad"
            try:
                if not run_device(family, label, device, baseline_pids, owned_pids):
                    failures += 1
            except P0Error as error:
                print(f"ERROR: {error}", flush=True)
                failures += 1
            except SystemExit:
                # Interrupted by SIGINT/SIGTERM; per-device finally already ran.
                failures += 1
                raise
            except Exception as error:
                print(
                    f"ERROR: unexpected failure during {label} run "
                    f"({type(error).__name__})",
                    flush=True,
                )
                failures += 1
    finally:
        current = pgrep_mosh_server("residual")
        leftover = owned_pids & current
        if leftover:
            print(
                "ERROR: mosh-server pids started by this script are still "
                f"running: {sorted(leftover)}",
                flush=True,
            )
            failures += 1

    if failures:
        print(f"FAILED: {failures} device run(s) failed", flush=True)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
