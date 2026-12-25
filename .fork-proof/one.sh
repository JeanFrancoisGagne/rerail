#!/usr/bin/env bash
bash "$STEP_FILES/probe-patch.sh" "$1" npx vitest run test/engine/code-rule/worktree-walks/worktree-walks-notices.test.ts -t "put back for the walk's listing and written again" --maxWorkers=2 --reporter=default
echo "vitest exit $?"
