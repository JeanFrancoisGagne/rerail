#!/usr/bin/env bash
set -eu
patch=$1 pattern=$2 line=$3
file=${4:-test/runtime/runtime/ledger-checkpoint.test.ts}
bash "$STEP_FILES/verify-source.sh" HEAD
code=0
bash "$STEP_FILES/probe-patch.sh" "$patch.patch" npx vitest run --maxWorkers=1 "$file" -t "$pattern" --reporter=json --outputFile="$STEP_OUT.json" || code=$?
bash "$STEP_FILES/verify-source.sh" HEAD
python3 -I -B "$STEP_FILES/vitest-judge.py" "$STEP_OUT.json" "$pattern" failed 1 "$code"
python3 -I -B "$STEP_FILES/vitest-judge.py" "$STEP_OUT.json" "$pattern" failed 1 "$code" --line "$file:$line"
