#!/usr/bin/env bash
set -euo pipefail
side=${1:?side} kind=${2:?kind} count=${3:?count}
[[ -s dist/cli/daemon-entry.js ]]
bash "$STEP_FILES/source.sh" "$side"
read -r base _ head _ < "$STEP_FILES/trees.txt"
export WT_SOURCE=$base
if [[ $side = head ]]; then export WT_SOURCE=$head; fi
export WT_NAME="$side-$kind-$count" WT_FILES=$count
win=0
case $(uname -s) in MINGW*|MSYS*|CYGWIN*) win=1;; esac
if (( win )); then
  [[ $kind = steady || $kind = switch ]]
  root=$(mktemp -d)
  export WT_ROOT=$(cygpath -am "$root") STEP_FILES=$(cygpath -am "$STEP_FILES") STEP_OUT=$(cygpath -am "$STEP_OUT")
  if [[ -n ${RERAIL_ENGINE_PATH:-} ]]; then export RERAIL_ENGINE_PATH=$(cygpath -am "$RERAIL_ENGINE_PATH"); fi
else
  . "$STEP_FILES/host-load.sh"
  export WT_CORES=$(nproc)
  read -r avg rest < /proc/loadavg
  HOST_LOAD_MAX=0 host_load linux "$avg" "$WT_CORES"
  mkdir -p "$HOME/.cache"
  root=$(mktemp -d "$HOME/.cache/reading.XXXXXXXX")
  export WT_ROOT=$root TMPDIR=$root
  ulimit -c 0
fi
watch=${STEP_OUT:?}.$kind.watchdog.log
cleanup() {
  local rc=$?
  if [[ -n ${dog:-} ]]; then kill "$dog" 2>/dev/null || :; wait "$dog" 2>/dev/null || :; fi
  if (( ! win )); then python3 -I -B "$STEP_FILES/watchdog.py" "$root" 0 "$watch" || rc=1; fi
  rm -rf -- "$root" || rc=1
  exit "$rc"
}
trap cleanup EXIT
trap 'exit 143' TERM HUP INT
if [[ $kind = memory || $kind = switch ]] && (( ! win )); then
  python3 -I -B "$STEP_FILES/watchdog.py" "$root" 5700 "$watch" &
  dog=$!
fi
if [[ $kind = memory ]]; then
  export WT_KINDS=own-switch
  headers=$(node "$STEP_FILES/headers.cjs")
  gcc -shared -fPIC -I"$headers" -o "$root/malloc.node" "$STEP_FILES/malloc.c"
  bash "$STEP_FILES/probe-at.sh" 1 worktree.mjs
  grep -aE 'Scavenge|Mark-|Minor M|Memory [Rr]educer' "$root/home/.rerail/daemon.log" > "$STEP_OUT.gc.log"
  ! grep -ai 'unrecognized flag' "$root/home/.rerail/daemon.log" || exit 1
else
  bash "$STEP_FILES/probe-at.sh" 1 sessions.mjs "$kind" "$count"
fi
if [[ -n ${dog:-} ]]; then kill -0 "$dog"; [[ ! -s $watch ]]; fi
