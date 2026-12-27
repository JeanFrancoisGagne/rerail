#!/usr/bin/env bash
set -uo pipefail
name=$1
export WT_NAME=$name WT_FILES=$2 WT_TIPS=$3 WT_ARMED_S=${4:-0}
[ "$name" = wt11000 ] && export WT_PLAN="2000:10,400,3800;11000:3800"
[ -n "${5:-}" ] && export WT_PLAN=$5
[ -n "${6:-}" ] && export WT_KINDS=$6
export WT_WATCHDOG_LOG="${STEP_OUT:-$HOME/.cache/fl-fl1-$name}.watchdog.log"
ulimit -c 0
mkdir -p "$HOME/.cache/fl-fl1-$name"
python3 -B "$STEP_FILES/watchdog.py" "$HOME/.cache/fl-fl1-$name" "${WT_CAP_MIB:-5700}" "$WT_WATCHDOG_LOG" &
dog=$!
trap 'kill "$dog" 2>/dev/null; wait "$dog" 2>/dev/null' EXIT
node "$STEP_FILES/worktree.mjs"
