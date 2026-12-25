#!/usr/bin/env bash
set -uo pipefail
pattern=$(cat "$STEP_FILES/new-cases.txt")
exec bash "$STEP_FILES/judge-mutant.sh" "$1" test/engine/code-rule/worktree-walks/worktree-walks.test.ts -t "$pattern"
