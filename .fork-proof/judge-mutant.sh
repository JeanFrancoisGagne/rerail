#!/usr/bin/env bash
set -uo pipefail
file=test/engine/catalog/packs-validation/rerail-rules-examples-and-range.test.ts
case $1 in
  whole|rule) pattern='reports each pack check once' ;;
  subset) pattern='checks the caught example for the selected rules: only print' ;;
  omitted) pattern='checks the caught example for the selected rules: all by default' ;;
  empty) pattern='checks the caught example for the selected rules: none' ;;
  selected) pattern='checks the caught example for the selected rules: only assert' ;;
  partition) file=test/engine/catalog/packs.test.ts; pattern='each .rerail rule once and each pack' ;;
  *) exit 2 ;;
esac
nice -n 19 npx vitest run "$file" -t "$pattern" --reporter=default --reporter=json --outputFile.json="$STEP_OUT.json"
raw=$?
python3 -I -B "$STEP_FILES/vitest-judge.py" "$STEP_OUT.json" "$pattern" failed 1 "$raw"
