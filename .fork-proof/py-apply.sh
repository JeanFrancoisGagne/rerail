#!/usr/bin/env bash
set -euo pipefail
which=${1:?rules}
[[ -s dist/engine/native/native.js ]]
. "$STEP_FILES/host-load.sh"
read -r avg rest < /proc/loadavg
host_load linux "$avg" "$(nproc)" || :
mkdir -p "$HOME/.cache"
root=$(mktemp -d "$HOME/.cache/large-py-apply.XXXXXXXX")
cleanup() { local rc=$?; [[ -n ${guard:-} ]] && kill "$guard" 2>/dev/null; rm -rf -- "$root" || rc=1; exit "$rc"; }
trap cleanup EXIT
trap 'exit 143' TERM HUP INT
ulimit -c 0
HOME=$root node "$STEP_FILES/py-apply.mjs" "$which" &
pid=$!
python3 -I -B "$STEP_FILES/rss-cap.py" "$pid" 6000 &
guard=$!
wait "$pid"
