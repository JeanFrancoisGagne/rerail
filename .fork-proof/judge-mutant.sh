#!/usr/bin/env bash
set -uo pipefail
patch=$1; shift
report="$STEP_OUT.json"
rm -f "$report"
bash "$STEP_FILES/probe-patch.sh" "$patch" \
  npx vitest run "$@" --maxWorkers="${STEP_JOBS:-2}" --reporter=dot --reporter=json --outputFile="$report"
code=$?
[ "$code" -eq 2 ] && { echo "mutant $patch: not applied (exit 2)"; exit 2; }
[ -s "$report" ] || { echo "mutant $patch: no report (vitest exit $code)"; exit 3; }
failed=$(python3 -I -B "$STEP_FILES/failed-cases.py" "$report")
echo "mutant $patch: vitest exit $code; failed cases:"
printf '%s\n' "$failed"
[ "$code" -ne 0 ] && [ -n "$failed" ]
