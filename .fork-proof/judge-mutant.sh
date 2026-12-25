#!/usr/bin/env bash
patch=$1
shift
report="$STEP_OUT.report.json"
bash "$STEP_FILES/probe-patch.sh" "$patch" npx vitest run --maxWorkers="${STEP_JOBS:-2}" --reporter=default --reporter=json --outputFile="$report" "$@"
code=$?
grep -a -o '"fullName":"[^"]*","status":"failed"' "$report" > "$STEP_OUT.failed.txt" 2>/dev/null
echo "MUTANT $patch: vitest exit $code; failed cases:"
cat "$STEP_OUT.failed.txt"
case $code in
  0) echo "MUTANT $patch survived"; exit 1 ;;
  1) echo "MUTANT $patch killed"; exit 0 ;;
  *) echo "MUTANT $patch: no verdict (code $code)"; exit "$code" ;;
esac
