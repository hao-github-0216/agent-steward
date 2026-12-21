#!/usr/bin/env python3
"""Run one command with a deadline and terminate only its process group."""

import os
import signal
import subprocess
import sys


def main():
    if len(sys.argv) == 2 and sys.argv[1] == "--help":
        print("Usage: python3 scripts/mosh-ios/with-timeout.py SECONDS COMMAND [ARG ...]\n"
              "Example: python3 scripts/mosh-ios/with-timeout.py 2400 sh scripts/build-mosh-ios.sh")
        return 0
    if len(sys.argv) < 3:
        print("Usage: with-timeout.py SECONDS COMMAND [ARG ...]", file=sys.stderr)
        return 2
    seconds = int(sys.argv[1])
    child = subprocess.Popen(sys.argv[2:], start_new_session=True)

    def terminate():
        if child.poll() is not None:
            return
        try:
            os.killpg(child.pid, signal.SIGTERM)
            child.wait(timeout=10)
        except subprocess.TimeoutExpired:
            os.killpg(child.pid, signal.SIGKILL)
            child.wait()
        except ProcessLookupError:
            child.wait()

    def interrupted(signum, _frame):
        terminate()
        raise SystemExit(128 + signum)

    signal.signal(signal.SIGTERM, interrupted)
    signal.signal(signal.SIGINT, interrupted)
    try:
        result = child.wait(timeout=seconds)
        return result if result >= 0 else 128 - result
    except subprocess.TimeoutExpired:
        print(f"ERROR: command exceeded {seconds} seconds", file=sys.stderr, flush=True)
        terminate()
        return 124


if __name__ == "__main__":
    sys.exit(main())
