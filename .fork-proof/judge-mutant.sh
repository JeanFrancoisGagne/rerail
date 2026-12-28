#!/bin/bash
set -euo pipefail
file=test/runtime/merge-assist/conflicts.test.ts
pattern=$1
line=$2
rc=0
nice -n 19 node_modules/.bin/vitest run --maxWorkers=1 --reporter=default --reporter=json --outputFile.json="$STEP_OUT.json" -t "$pattern" "$file" || rc=$?
judge=(python3 -I -B "$STEP_FILES/vitest-judge.py" "$STEP_OUT.json" "$pattern" failed 1 "$rc")
"${judge[@]}"
"${judge[@]}" --line "$file:$line"
