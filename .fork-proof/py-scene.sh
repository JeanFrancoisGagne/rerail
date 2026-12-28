#!/usr/bin/env bash
set -euo pipefail
name=${1:?name} variant=${2:?variant}
[[ -s dist/cli/daemon-entry.js ]]
. "$STEP_FILES/host-load.sh"
export WT_CORES=$(nproc)
read -r avg rest < /proc/loadavg
host_load linux "$avg" "$WT_CORES" || :
mkdir -p "$HOME/.cache"
root=$(mktemp -d "$HOME/.cache/large-py.XXXXXXXX")
export WT_ROOT=$root TMPDIR=$root WT_NAME=$name SCENE_VARIANT=$variant
ulimit -c 0
watch=${STEP_OUT:?}.watchdog.log
cleanup() {
  local rc=$?
  if [[ -n ${dog:-} ]]; then kill "$dog" 2>/dev/null || :; wait "$dog" 2>/dev/null || :; fi
  python3 -I -B "$STEP_FILES/watchdog.py" "$root" 0 "$watch" || rc=1
  if [[ -f $root/home/.rerail/daemon.log ]]; then tail -c 400000 "$root/home/.rerail/daemon.log" > "$STEP_OUT.daemon.log" || :; fi
  rm -rf -- "$root" || rc=1
  exit "$rc"
}
trap cleanup EXIT
trap 'exit 143' TERM HUP INT
python3 -I -B "$STEP_FILES/watchdog.py" "$root" 6000 "$watch" &
dog=$!
headers=$(node "$STEP_FILES/headers.cjs")
gcc -shared -fPIC -I"$headers" -o "$root/malloc.node" "$STEP_FILES/malloc.c"
node "$STEP_FILES/${SCENE_SCRIPT:-py-scene.mjs}"
read -r avg rest < /proc/loadavg
host_load linux "$avg" "$WT_CORES" || :
