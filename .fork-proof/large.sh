#!/usr/bin/env bash
set -euo pipefail
files=${1:?files} packs=${2:?packs} extra=${3:-}
[[ -s dist/cli/daemon-entry.js ]]
base=${RUNNER_TEMP:-$HOME/.cache}
mkdir -p "$base"
root=$(mktemp -d "$base/large-python.XXXXXXXX")
export LP_ROOT=$root LP_FILES=$files LP_PACKS=$packs LP_CORES=$(nproc)
export LP_MEM_MIB=$(awk '/^MemTotal:/ { print int($2 / 1024) }' /proc/meminfo)
[[ $extra == try-again ]] && export LP_TRY_AGAIN=1
[[ $extra == mem=* ]] && export LP_RR_MEMORY_MB=${extra#mem=}
[[ $extra == store=* ]] && export LP_RR_STORE=${extra#store=}
[[ $extra == half ]] && export LP_OFF_HALF=1
cleanup() {
  local rc=$?
  python3 -I -B "$STEP_FILES/watchdog.py" "$root" 0 /dev/null || rc=1
  if [[ -f $root/home/.rerail/daemon.log ]]; then tail -c 600000 "$root/home/.rerail/daemon.log" > "$STEP_OUT.daemon.log" || :; fi
  rm -rf -- "$root" || rc=1
  exit "$rc"
}
trap cleanup EXIT
trap 'exit 143' TERM HUP INT
if [[ $extra == sympy ]]; then
  python3 -m pip download --quiet --no-deps --only-binary :all: --dest "$root/dl" sympy==1.13.1
  python3 -I -B -m zipfile -e "$root"/dl/sympy-1.13.1-*.whl "$root/real"
  export LP_REAL_DIR=$root/real/sympy
fi
echo "host: $(nproc) cores, $LP_MEM_MIB MiB, load $(cut -d' ' -f1-3 /proc/loadavg)"
node "$STEP_FILES/large.mjs"
echo "host after: load $(cut -d' ' -f1-3 /proc/loadavg)"
