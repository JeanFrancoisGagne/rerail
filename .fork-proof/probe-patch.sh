#!/usr/bin/env bash
set -uo pipefail
if [ $# -lt 2 ]; then
  printf '%s\n' 'usage: bash remote/probe-patch.sh <patch> <command> [args...] (exit 2)' \
    'Vitest or Playwright JSON proof: python3 -I -B remote/vitest-judge.py <report> <name-regex> <passed|failed> <case-count> <raw-exit>'
  exit 2
fi
patch=$1; shift
[ -f "$patch" ] || [ -z "${STEP_FILES:-}" ] || patch=$STEP_FILES/$patch
[ -f "$patch" ] || { echo "probe-patch: no patch file $patch (exit 2)"; exit 2; }
name=${patch##*/}; log=${STEP_OUT:-./probe}.probe-build.log; build=${PROBE_BUILD:-npm run build:js}
mapfile -t paths < <(git apply --numstat "$patch" 2> /dev/null | cut -f3- | grep -v '^src/')
made=$(git apply --summary "$patch" 2> /dev/null | sed -En 's/^ create (mode [0-7]+ )?//p')

head_src() {  # src/ and each named path the head holds, as the head has them; the files the patch made go
  local f held=()
  for f in "${paths[@]}"; do [ -z "$(git ls-tree --name-only HEAD -- "$f")" ] || held+=("$f"); done
  git checkout -q HEAD -- src "${held[@]}" 2> /dev/null || return 1
  [ "${applied:-}" = 1 ] || return 0
  printf '%s\n' "$made" | while IFS= read -r f; do [ -z "$f" ] || [ -n "$(git ls-tree --name-only HEAD -- "$f")" ] || rm -f -- "$f"; done
}
restore() {  # the head's source and its build; no untracked file the patch did not make is touched
  head_src
  [ "${built:-}" = 1 ] && { bash -c "$build" > "$log.after" 2>&1 || echo "probe-patch: the head's build did not build again (see $log.after)"; }
  return 0
}
tree_of() {
  rm -f "$1"
  GIT_INDEX_FILE=$1 git read-tree "$2" || return 1
  if [ -n "${3:-}" ]; then GIT_INDEX_FILE=$1 git apply --cached "$3" || return 1
  else GIT_INDEX_FILE=$1 git add -A -- src "${paths[@]}" || return 1; fi
  GIT_INDEX_FILE=$1 git write-tree
}

applied=0
head_src || { echo "probe-patch: the head's src/ could not be checked out (exit 2)"; exit 2; }
trap restore EXIT
git apply "$patch" 2> /dev/null || { echo "probe-patch: $name does not apply over the head $(git rev-parse --short=10 HEAD) (exit 2)"; exit 2; }
applied=1
gitdir=$(git rev-parse --git-dir)
want=$(tree_of "$gitdir/probe-patch.want" HEAD "$patch") && have=$(tree_of "$gitdir/probe-patch.have" HEAD) \
  || { rm -f "$gitdir"/probe-patch.*; echo "probe-patch: the trees could not be compared (exit 2)"; exit 2; }
rm -f "$gitdir"/probe-patch.*
mix=$(git diff --name-only "$want" "$have" -- src "${paths[@]}")
if [ -n "$mix" ]; then
  echo "probe-patch: REFUSED: src/ is not the head with $name applied: $(printf '%s\n' "$mix" | head -10 | tr '\n' ' ')(exit 2)"
  exit 2
fi
echo "probe-patch: src/ is the head $(git rev-parse --short=10 HEAD) with $name applied (tree ${want:0:10}): building"
schema=src/engine/storage/schema-sql.generated.ts
patched=$(git apply --numstat "$patch" 2> /dev/null | cut -f3-)
if [ "${PROBE_SCHEMA:-}" != keep ] && [ -f "$schema" ] && [ -d node_modules ] \
  && printf '%s\n' "$patched" | grep -q '^src/engine/' && ! printf '%s\n' "$patched" | grep -qxF "$schema"; then
  bash -c "${PROBE_GENERATE:-npm run generate:schema}" > "$log.schema" 2>&1 || {
    echo "probe-patch: REFUSED: the database schema could not be written from src/ with $name (see $log.schema; PROBE_SCHEMA=keep goes on with the head's) (exit 3)"; exit 3; }
  git diff --quiet -- "$schema" || echo "probe-patch: $name changes the database schema: $schema written again from it"
fi
built=1
bash -c "$build" > "$log" 2>&1 || { echo "probe-patch: dist/ with $name did not build (see $log) (exit 3)"; exit 3; }
"$@"
