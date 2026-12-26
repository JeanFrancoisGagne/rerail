#!/usr/bin/env bash
set -uo pipefail
bash "$STEP_FILES/probe-patch.sh" "$1" npx vitest run test/engine/code-rule/worktree-walks/worktree-walks.test.ts --maxWorkers=2 --reporter=default --reporter=json --outputFile="$STEP_OUT.json"
code=$?
[ "$code" = 1 ] && exit 0
[ "$code" = 0 ] && { echo "SURVIVED: $1"; exit 1; }
exit "$code"
