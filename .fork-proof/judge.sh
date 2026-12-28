set -eu
pattern='names the commit the newest move since a commit'
report="$STEP_OUT.json"
code=0
node node_modules/vitest/vitest.mjs run test/engine/git.test.ts --maxWorkers=1 -t "$pattern" --reporter=json --outputFile="$report" || code=$?
python3 -I -B "$STEP_FILES/vitest-judge.py" "$report" "$pattern" "$1" 1 "$code"
