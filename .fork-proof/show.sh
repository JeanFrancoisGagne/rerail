#!/usr/bin/env bash
set -uo pipefail
run=(npx vitest run test/engine/code-rule/worktree-walks/worktree-walks.test.ts --maxWorkers=1 -t 'rewrites (and commits )?a file after a branch switch' --reporter=default --reporter=json --outputFile="$STEP_OUT.json")
if [ -n "${1:-}" ]; then bash "$STEP_FILES/probe-patch.sh" "$1" "${run[@]}"; else "${run[@]}"; fi
exit 0
