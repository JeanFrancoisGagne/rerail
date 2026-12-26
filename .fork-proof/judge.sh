#!/usr/bin/env bash
set -uo pipefail
patch=$1
case $2 in
  groups) file=test/engine/code-rule/bridge/git-blob-groups.test.ts ;;
  sessions) file=test/engine/code-rule/bridge/git-and-sessions.test.ts ;;
  reader) file=test/engine/git.test.ts ;;
  *) exit 2 ;;
esac
pattern=$3
count=$4
shift 4
bash "$STEP_FILES/verify-source.sh" HEAD || exit 2
PROBE_BUILD=true bash "$STEP_FILES/probe-patch.sh" "$patch.patch" npx vitest run "$file" -t "$pattern" --reporter=default --reporter=json --outputFile="$STEP_OUT.json"
code=$?
bash "$STEP_FILES/verify-source.sh" HEAD || exit 2
python3 -I -B "$STEP_FILES/vitest-judge.py" "$STEP_OUT.json" "$pattern" failed "$count" "$code" "$@"
