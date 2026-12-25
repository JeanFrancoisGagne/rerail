#!/usr/bin/env bash
set -uo pipefail
mode="${1:?usage: case.sh changed <green|plain> | importers}"
jobs="${STEP_JOBS:-2}"
report=(--reporter=default --reporter=json --outputFile.json="$STEP_OUT.json")
changed=(test/support/shards/unit-test-times.test.mjs test/scripts/unit-test-times.test.mjs test/cli/setup-cli.test.ts
  test/support/upgrade/seed-shares.test.ts)
case "$mode" in
  changed)
    extra=()
    [ "${2:-plain}" = green ] && extra=(test/engine/storage/database-open-beside-writer.test.ts)
    npx vitest run --maxWorkers="$jobs" "${report[@]}" "${changed[@]}" "${extra[@]}" ;;
  importers)
    mapfile -t files < "$STEP_FILES/importers.list"
    npx vitest run --maxWorkers="$jobs" "${report[@]}" "${files[@]}" ;;
  *) echo "case.sh: unknown mode $mode" >&2; exit 2 ;;
esac
