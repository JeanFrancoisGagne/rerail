#!/bin/bash
set -eu
export SIDE=$1 REAL_GIT=$(command -v git) GIT_CALLS_FILE="$STEP_OUT.calls"
chmod +x "$STEP_FILES/git"
export PATH="$STEP_FILES:$PATH"
nice -n 19 npx vitest run --maxWorkers=1 test/engine/code-rule/count-git.test.ts
