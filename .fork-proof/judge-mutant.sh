#!/usr/bin/env bash
set -uo pipefail
patch=$1; shift
out=${STEP_OUT:-./judge}
PROBE_BUILD=true bash "$STEP_FILES/probe-patch.sh" "$patch" npx vitest run "$@" --maxWorkers="${STEP_JOBS:-2}" \
  --reporter=default --reporter=json --outputFile="$out.json"
code=$?
case $code in 2|3) [ -s "$out.json" ] || { echo "patch $patch: probe-patch exit $code"; exit "$code"; } ;; esac
python3 -B "$STEP_FILES/failed-cases.py" "$out.json" > "$out.failed.txt" 2>&1
echo "patch $patch: vitest exit $code; failed cases:"
cat "$out.failed.txt"
[ "$code" -ne 0 ] && [ -s "$out.failed.txt" ]
