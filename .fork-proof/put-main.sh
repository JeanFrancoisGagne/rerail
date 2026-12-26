#!/usr/bin/env bash
set -euo pipefail
for copy in "$STEP_FILES"/main--*; do
  path=$(basename "$copy"); path=${path#main--}; path=${path//--//}
  cp "$copy" "${path%.test.ts}.main.test.ts"
  echo "main's $path at ${path%.test.ts}.main.test.ts"
done
