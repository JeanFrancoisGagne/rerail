set -eu
export SIDE=$1
exec node node_modules/vitest/vitest.mjs run test/engine/code-rule/git-cost.test.ts --maxWorkers=1
