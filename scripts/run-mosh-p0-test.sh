#!/bin/sh
set -eu
ROOT=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd -P)
exec python3 "$ROOT/scripts/mosh-ios/run-p0.py" "$@"
