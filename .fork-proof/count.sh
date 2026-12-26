#!/usr/bin/env bash
set -euo pipefail
log=${STEP_OUT:?}.entries.log
export RERAIL_PACK_FIXTURES_IN_CONFORMANCE=1
nice -n 19 npx vitest run --maxWorkers="${STEP_JOBS:-2}" --disableConsoleIntercept --silent=false --reporter=default --reporter=json --outputFile.json="$STEP_OUT.json" test/engine/catalog/packs-rerail/ -t '^pack sql ' 2>&1 | tee "$log"
python3 -I -B "$STEP_FILES/sql-cases.py" "$STEP_OUT.json"
status=0
for check in Rules Proof Examples Ports Package Licences Manifest Text; do
  n=$(grep -acF "ENTER-CHECK $check" "$log" || :)
  printf 'pack sql: %s ran %s times; expected %s\n' "$check" "$n" "$1"
  if [ "$n" != "$1" ]; then status=1; fi
done
exit "$status"
