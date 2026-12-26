#!/usr/bin/env bash
set -uo pipefail
if [ "${1:-}" = --run ]; then
  shift
  files=()
  while [ $# -gt 0 ] && [ "$1" != -- ]; do
    files+=("$1")
    shift
  done
  shift
  report="$STEP_OUT.json"
  npx vitest run --maxWorkers="${STEP_JOBS:-2}" --reporter=default --reporter=json --outputFile="$report" "${files[@]}" > "$STEP_OUT.log" 2>&1
  code=$?
  read -r load _ < /proc/loadavg
  echo "RUN vitest exit $code, load $load"
  python3 -I -B "$STEP_FILES/case-status.py" "$report" "$@"
  verdict=$?
  if [ "$verdict" -ne 0 ]; then grep -a -E 'FAIL |AssertionError|Expected|Received|^\s+[-+] ' "$STEP_OUT.log" | head -60; fi
  echo "CASES: exit $verdict"
  exit "$verdict"
fi
patch=$1
shift
if [ "$patch" = - ]; then
  bash "$0" --run "$@"
else
  bash "$STEP_FILES/probe-patch.sh" "$patch" bash "$0" --run "$@"
fi
