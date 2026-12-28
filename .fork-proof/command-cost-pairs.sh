#!/usr/bin/env bash
set -euo pipefail
pairs=$1; count=$2; shift 2
mkdir -p "$HOME/.cache"; root=$(mktemp -d "$HOME/.cache/cost-XXXXXX")
trap 'rm -rf "$root"' EXIT
main=$root/main; w=$root/w
mkdir -p "$main/src"
printf 'old\n' > "$main/src/a.py"
git -C "$main" init -q -b main
git -C "$main" config core.autocrlf false
git -C "$main" add -A
git -C "$main" -c user.name=cost -c user.email=cost@local commit -qm seed
git -C "$main" switch -qc big
: > "$root/files"
for n in $(seq 0 $((count - 1))); do
  d=src/d$((n / 100)); mkdir -p "$main/$d"
  printf 'def value%s(a):\n    return a + %s\n' "$n" "$n" > "$main/$d/m$n.py"
  printf '%s\n' "$d/m$n.py" >> "$root/files"
done
git -C "$main" add -A
git -C "$main" -c user.name=cost -c user.email=cost@local commit -qm big
git -C "$main" switch -q main
git -C "$main" worktree add -q "$w" big
echo "files in w: $(git -C "$w" ls-files | wc -l)"
uptime
one() { git -C "$w" checkout -q -- . && node "$STEP_FILES/command-cost.mjs" "dist-$1" "$1" "$main" "$w" "$root/files" "$2" "$3" "$where"; }
for where in other own; do for size in "$@"; do
  one main "$size" warm; one head "$size" warm
  for round in $(seq 1 "$pairs"); do
    if [ $((round % 2)) = 1 ]; then one main "$size" "$round"; one head "$size" "$round"; else one head "$size" "$round"; one main "$size" "$round"; fi
  done
done; done
uptime
