#!/usr/bin/env bash
set -uo pipefail
patch="${1:?usage: judge.sh <patch> <test file> <filter> <passed|failed> <count> [--message <text>]}" file="$2" filter="$3" want="$4" count="$5"
shift 5
case "$file" in
  table) file=test/support/shards/unit-test-times.test.mjs ;;
  generator) file=test/scripts/unit-test-times.test.mjs ;;
esac
export RERAIL_PACK_FIXTURES_IN_CONFORMANCE=1
PROBE_BUILD=true bash "$STEP_FILES/probe-patch.sh" "$patch" npx vitest run --maxWorkers=1 -t "$filter" --reporter=default --reporter=json --outputFile.json="$STEP_OUT.json" "$file"
code=$?
python3 -I -B "$STEP_FILES/vitest-judge.py" "$STEP_OUT.json" "$filter" "$want" "$count" "$code" "$@"
