#!/usr/bin/env bash
set -u
regex=$1
want=$2
count=$3
npx vitest run test/engine/code-rule/many-worktrees/seen-sources-walk-cost.test.ts -t "$regex" \
  --reporter=default --reporter=json --outputFile="$STEP_OUT.json"
code=$?
python3 -I -B "$STEP_FILES/vitest-judge.py" "$STEP_OUT.json" "$regex" "$want" "$count" "$code"
