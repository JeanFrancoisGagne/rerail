#!/usr/bin/env bash
set -euo pipefail
mode=${1:?selection}
walk=test/engine/code-rule/worktree-walks/worktree-walks.test.ts
files=("$walk")
report=$STEP_OUT.json
args=()
pattern=
count=1
case "$mode" in
  changed|mixed) ;;
  folders) files=(test/engine/code-rule/bridge test/engine/code-rule/attribution test/engine/code-rule/worktree-walks) ;;
  importers|importers-base)
    mapfile -t files < "$STEP_FILES/importers-unit.txt"
    [[ ${#files[@]} == 442 ]] ;;
  progress) pattern='finishes its own folder and both shared looks before another session releases its Write' ;;
  room) pattern='keeps at most two files of source text alive'; line=257 ;;
  defer) pattern='keeps at most two files of source text alive'; line=258 ;;
  parity) pattern='judges a session switch when'; line=563; count=6 ;;
  head) pattern='commits a rewrite beside'; line=563 ;;
  queue) pattern='counts only queue time with two short waits'; line=377 ;;
  order) pattern='rereads a missed walk in parts'; line=738 ;;
  final) pattern='rereads a missed walk in parts'; line=739 ;;
  fresh) pattern='records a file that changed again after the walk it takes read it'; line=756 ;;
  busy) pattern='takes a file it cannot read as it takes a walk'; line=771 ;;
  *) exit 2 ;;
esac
if [[ -n "$pattern" ]]; then args=(-t "$pattern"); fi
code=0
npx vitest run --maxWorkers="${STEP_JOBS:-2}" --reporter=json --outputFile="$report" "${files[@]}" "${args[@]}" || code=$?
printf '%s\n' "$code" > "$STEP_OUT.exit"
if [[ $mode == progress ]]; then
  python3 -I -B "$STEP_FILES/vitest-judge.py" "$report" "$pattern" passed 1 "$code"
elif [[ -n "$pattern" ]]; then
  python3 -I -B "$STEP_FILES/vitest-judge.py" "$report" "$pattern" failed "$count" "$code" --line "$walk:$line"
else
  python3 -I -B "$STEP_FILES/files.py" "$mode" "$report" "$code" "${files[@]}"
fi
