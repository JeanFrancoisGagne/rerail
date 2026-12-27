set -eu
test ! -e test/engine/code-rule/git-cost.test.ts
cp "$STEP_FILES/git-cost.test.ts" test/engine/code-rule/git-cost.test.ts
python3 -I -B "$STEP_FILES/choices.py"
