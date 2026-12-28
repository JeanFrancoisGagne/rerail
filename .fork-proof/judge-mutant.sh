set -eu
pattern='first HEAD read falls between two commits'
report="$STEP_OUT.json"
code=0
node node_modules/vitest/vitest.mjs run test/engine/code-rule/bridge/git-and-sessions.test.ts --maxWorkers=1 -t "$pattern" --reporter=json --outputFile="$report" || code=$?
python3 -I -B "$STEP_FILES/vitest-judge.py" "$report" "$pattern" failed 1 "$code" --message 'expected [] to deeply equal'
