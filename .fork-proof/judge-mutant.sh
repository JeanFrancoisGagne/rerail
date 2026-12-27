#!/bin/bash
set -eu
file=${3:-test/engine/code-rule/bridge/git-blob-groups.test.ts}
report="$STEP_OUT.json"
code=0
node node_modules/vitest/vitest.mjs run --maxWorkers=1 "$file" -t "$1" --reporter=json --outputFile="$report" || code=$?
python3 -I -B "$STEP_FILES/vitest-judge.py" "$report" "$1" failed 1 "$code" --line "${file##*/}:$2"
