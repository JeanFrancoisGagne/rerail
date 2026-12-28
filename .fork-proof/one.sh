#!/usr/bin/env bash
set -uo pipefail
cut -d' ' -f1 /proc/loadavg | sed 's/^/LOAD /'
SIDE=$1 npx vitest run "test/engine/code-rule/$2" 2>&1 | sed 's/\x1b\[[0-9;]*m//g' | grep -aE "^(OPEN|COUNT)|Tests |AssertionError|Error:" 
[ "${PIPESTATUS[0]}" = 0 ]
