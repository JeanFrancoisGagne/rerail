#!/usr/bin/env bash
set -euo pipefail
commit=${1:?commit} name=${2:?name}
shift 2
side="$PWD.$name"
if [ -n "${STEP_RUNNER:-}" ]; then bash "$STEP_RUNNER" side "$side" "$commit"; else git worktree add -q --detach "$side" "$commit"; fi
ln -s "$PWD/node_modules" "$side/node_modules"
while IFS= read -r addon; do ln -s "$PWD/$addon" "$side/$addon"; done < <(git ls-files --others --ignored --exclude-standard -- 'native/*.node' 2>/dev/null || true)
cd "$side"
npx vitest run --maxWorkers="${STEP_JOBS:-4}" "$@"
