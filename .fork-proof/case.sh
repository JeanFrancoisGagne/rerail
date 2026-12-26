#!/usr/bin/env bash
set -euo pipefail
files=(test/engine/catalog/packs-rerail/ test/engine/catalog/packs.test.ts test/scripts/unit-test-times.test.mjs test/support/upgrade/seed-shares.test.ts)
if [[ $1 == main ]]; then
  files+=(test/cli/cli-dispatch.test.ts test/cli/react-practice-rules.test.ts test/cli/status/status-cli.test.ts test/upgrade/migrate-properties-crash-{1,2}.test.ts)
else
  files+=(test/cli/dispatch/ test/cli/react-practice-rules{,-2}.test.ts test/cli/status/status-{cli,connected-agents}.test.ts test/upgrade/migrate-properties-crash-{1..4}.test.ts)
fi
nice -n 19 npx vitest list --maxWorkers="${STEP_JOBS:-3}" --json="$STEP_OUT.json" "${files[@]}"
if [[ $1 == head ]]; then
  python3 -I -B "$STEP_FILES/cases-compare.py" "${STEP_OUT%cases-head}cases-main.json" "$STEP_OUT.json" "$STEP_FILES/cases-expected.txt"
fi
