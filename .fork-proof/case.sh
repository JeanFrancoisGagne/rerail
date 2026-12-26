#!/usr/bin/env bash
set -uo pipefail
bash "$STEP_FILES/probe-at.sh" "${1:-3}" person-switch.mjs --root "$PWD" --out "$STEP_OUT"
