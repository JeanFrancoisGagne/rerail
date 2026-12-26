#!/usr/bin/env bash
set -uo pipefail
mode=$1; shift
here=$PWD
shim=$here/.slow-sync.so
slow=$here/.slow-tmp
cleanup() { rm -rf "$shim" "$slow" "$here/.sync-marks.ts" "$here/.sync-count.config.ts" "$here/.sync.log" "$here/.over.tsv"; }
trap cleanup EXIT
prepare() {
  cc -shared -fPIC -o "$shim" "$STEP_FILES/slow-sync.c" -ldl || exit 2
  mkdir -p "$slow"
  echo "temporary folder file system: $(df --output=fstype "$slow" | tail -1); load: $(cut -d' ' -f1-3 /proc/loadavg)"
  cp "$STEP_FILES/sync-marks.ts" "$here/.sync-marks.ts"
  cp "$STEP_FILES/sync-count.config.ts" "$here/.sync-count.config.ts"
  : > "$here/.sync.log"
}
run() {  # <ms> [vitest args...]
  local ms=$1; shift
  SYNC_MS=$ms SYNC_LOG=$here/.sync.log LD_PRELOAD=$shim TMPDIR=$slow npx vitest run --config .sync-count.config.ts \
    --no-file-parallelism --maxWorkers=1 --reporter=verbose --reporter=json --outputFile.json="$STEP_OUT.json" "$@"
  local rc=$?
  cp "$here/.sync.log" "$STEP_OUT.synclog"
  python3 -B "$STEP_FILES/sync-table.py" "$STEP_OUT.synclog" "$STEP_OUT.json" "$ms" > "$STEP_OUT.tsv"
  cat "$STEP_OUT.tsv"
  echo "vitest exit $rc, each sync $ms ms late"
}
case $mode in
  count) prepare; run 0 "$@";;
  late) prepare; ms=$1 patterns=$2; shift 2; run "$ms" -t "$(paste -sd'|' "$STEP_FILES/$patterns")" "$@";;
  search)
    prepare; counted=${STEP_OUT%.*}.$1; shift
    python3 -B "$STEP_FILES/sync-table.py" "$counted.synclog" "$counted.json" 200 --over 4000 > "$here/.over.tsv"
    echo "$(wc -l < "$here/.over.tsv") case(s) past 4 s at 200 ms by their count:"; cat "$here/.over.tsv"
    [ -s "$here/.over.tsv" ] || exit 0
    mapfile -t files < <(cut -f1 "$here/.over.tsv" | sort -u)
    pattern=$(sed 's/^[^\t]*\t//; s/.* > //' "$here/.over.tsv" | python3 -B "$STEP_FILES/escape-lines.py" | paste -sd'|')
    run 200 -t "$pattern" "${files[@]}";;
  plain)
    npx vitest run --no-file-parallelism --maxWorkers=1 --reporter=verbose --reporter=json --outputFile.json="$STEP_OUT.json" "$@"
    echo "vitest exit $?, no shim";;
  *) echo "unknown mode $mode"; exit 2;;
esac
