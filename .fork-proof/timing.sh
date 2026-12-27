#!/bin/bash
set -eu
. "$STEP_FILES/host-load.sh"
read -r load _ < /proc/loadavg
host_load "$(hostname -s)" "$load" "$(nproc)"
awk -v avg="$load" 'BEGIN {exit (avg > 12)}' || { printf 'Above timing load stop, not timed.\n'; exit 76; }
export SIDE=$1
printf 'Timing %s, one worker\n' "$SIDE"
if [[ $SIDE = cold* ]]; then
  nice -n 19 node node_modules/vitest/vitest.mjs run --maxWorkers=1 test/engine/code-rule/cold.test.ts
else
  nice -n 19 node node_modules/vitest/vitest.mjs run --maxWorkers=1 --reporter=default --reporter=json --outputFile.json="$STEP_OUT.json" test/runtime/engine-service/engine-service-left-edits.test.ts test/engine/code-rule/bridge/git-blob-groups.test.ts test/engine/code-rule/bridge/concurrent-and-checkpoints.test.ts test/engine/git-head-reader.test.ts test/engine/code-rule/worktree-walks/session-notices.test.ts
fi
