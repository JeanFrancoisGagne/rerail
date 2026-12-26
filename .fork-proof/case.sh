#!/usr/bin/env bash
set -euo pipefail
base=${1:?base commit}
STEP_OUT=${STEP_OUT:-$PWD/out}; case $STEP_OUT in /*) out=$STEP_OUT ;; *) out=$PWD/$STEP_OUT ;; esac
side="$PWD.base-list"
if [ -n "${STEP_RUNNER:-}" ]; then bash "$STEP_RUNNER" side "$side" "$base"; else git worktree add -q --detach "$side" "$base"; fi
ln -s "$PWD/node_modules" "$side/node_modules"
while IFS= read -r addon; do ln -s "$PWD/$addon" "$side/$addon"; done < <(git ls-files --others --ignored --exclude-standard -- 'native/*.node' '*.node' 2>/dev/null | grep -v '^node_modules/' || true)
(cd "$side" && npx vitest list --json="$out.base.json" \
  test/cli/cli-dispatch.test.ts test/cli/react-practice-rules.test.ts test/cli/status/status-cli.test.ts \
  test/upgrade/migrate-properties-crash-1.test.ts test/upgrade/migrate-properties-crash-2.test.ts \
  test/engine/catalog/packs-rerail/ test/engine/catalog/packs.test.ts test/scripts/unit-test-times.test.mjs \
  test/support/upgrade/seed-shares.test.ts)
[ -z "${STEP_RUNNER:-}" ] || bash "$STEP_RUNNER" turn 1
npx vitest list --json="$out.head.json" \
  test/cli/dispatch/ test/cli/react-practice-rules.test.ts test/cli/react-practice-rules-2.test.ts test/cli/status/ \
  test/upgrade/migrate-properties-crash- test/engine/catalog/packs-rerail/ test/engine/catalog/packs.test.ts \
  test/scripts/unit-test-times.test.mjs test/support/upgrade/seed-shares.test.ts
python3 -I -B "$STEP_FILES/cases-compare.py" "$out.base.json" "$out.head.json" "$STEP_FILES/cases-expected.txt"
