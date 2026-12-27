set -eu
pattern=$1
count=$2
file=${3:-test/engine/code-rule/bridge/git-and-sessions.test.ts}
report="${STEP_OUT:-$STEP_FILES/proof}.json"
code=0
node node_modules/vitest/vitest.mjs run "$file" --maxWorkers=1 -t "$pattern" --reporter=json --outputFile="$report" || code=$?
python3 -I -B "$STEP_FILES/vitest-judge.py" "$report" "$pattern" failed "$count" "$code"
