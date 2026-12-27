#!/usr/bin/env bash
set -euo pipefail
export WT_NAME=${1:?row} WT_KINDS=${2:?commands} WT_FILES=${3:?count}
case $WT_NAME in
  *-base-*) export WT_SOURCE=61e8eaf9ec2591cc5e1dc33ed52f2c787bc4d4bc ;;
  *-head-*) export WT_SOURCE=ca1c9a0bd6a9adc8db5c75639ca80455944d77c5 ;;
  *) exit 2 ;;
esac
sha256sum --check "$STEP_FILES/${WT_SOURCE:0:12}.sha256"
[[ $WT_KINDS == own-switch || $WT_KINDS == add-commit,switch ]] || exit 2
[[ -f dist/cli/daemon-entry.js && -f dist/engine/code-rule/code-rule-bridge.js ]] || exit 3
export WT_WATCHDOG_LOG="${STEP_OUT:?}.watchdog.log"
read -r load rest < /proc/loadavg
cores=$(getconf _NPROCESSORS_ONLN)
printf 'source %s load %s cores %s\n' "$WT_SOURCE" "$load" "$cores"
if (( 10#${load//./} > 100 * cores )); then exit 75; fi
mkdir -p "$HOME/.cache"
root=$(mktemp -d "$HOME/.cache/switch.XXXXXXXX")
export WT_ROOT=$root
ulimit -c 0
cleanup() {
  local status=$?
  if [[ -n ${dog:-} ]]; then
    kill "$dog" 2>/dev/null || :
    wait "$dog" 2>/dev/null || :
  fi
  python3 -I -B "$STEP_FILES/watchdog.py" "$root" 0 "$WT_WATCHDOG_LOG" || status=1
  rm -rf -- "$root"
  exit "$status"
}
trap cleanup EXIT
trap 'exit 143' TERM HUP INT
python3 -I -B "$STEP_FILES/watchdog.py" "$root" 5700 "$WT_WATCHDOG_LOG" &
dog=$!
node "$STEP_FILES/worktree.mjs"
kill -0 "$dog"
[[ ! -s $WT_WATCHDOG_LOG ]]
