#!/usr/bin/env bash
set -uo pipefail
out=$(bash "$STEP_FILES/command-cost-pairs.sh" 1 50 20 2>&1)
code=$?
printf '%s\n' "$out"
lines=$(printf '%s\n' "$out" | grep -c '^COST side=')
agents=$(printf '%s\n' "$out" | grep -c '^COST side=.* audited=writer:20$')
echo "case.sh: pairs script exit $code, $lines COST lines, $agents with the 20 files audited as the agent's"
[ "$code" = 0 ] && [ "$lines" = 8 ] && [ "$agents" = 8 ]
