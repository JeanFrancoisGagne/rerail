#!/bin/bash
set -euo pipefail
mkdir -p "$HOME/.cache"
bin=$(mktemp -d "$HOME/.cache/git-count.XXXXXXXX")
trap 'rm -rf "$bin"' EXIT
install -m 755 "$STEP_FILES/log-git.sh" "$bin/git"
PATH="$bin:$PATH" nice -n 19 node_modules/.bin/vitest run --maxWorkers=1 --reporter=default --reporter=json --outputFile.json="$STEP_OUT.json" test/runtime/merge-assist/conflicts.test.ts
cp "$bin/calls.tsv" "$STEP_OUT.calls.tsv"
cp "$bin/upstream.tsv" "$STEP_OUT.upstream.tsv"
grep -c '^fixture' "$STEP_OUT.calls.tsv"
grep -c '^service' "$STEP_OUT.calls.tsv"
