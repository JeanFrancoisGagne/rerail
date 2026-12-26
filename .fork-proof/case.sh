#!/usr/bin/env bash
set -uo pipefail
patch=$1 file=$2 pattern=$(cat "$STEP_FILES/$3") outcome=$4 count=$5
shift 5
report="$STEP_OUT.json"
bash "$STEP_FILES/probe-patch.sh" "$patch" \
  npx vitest run "$file" -t "$pattern" --maxWorkers="${STEP_JOBS:-2}" --reporter=default --reporter=json --outputFile="$report"
code=$?
if [ "$code" -gt 1 ]; then exit "$code"; fi
if [ "$outcome" = failed ] && [ "$code" = 0 ]; then
  python3 -I -B "$STEP_FILES/vitest-judge.py" "$report" "$pattern" passed "$count" "$code" || exit 2
  printf 'SURVIVED: %s, all %s selected cases passed\n' "$patch" "$count"
  exit 1
fi
python3 -I -B "$STEP_FILES/vitest-judge.py" "$report" "$pattern" "$outcome" "$count" "$code" "$@"
