#!/usr/bin/env bash
# Runs the rules review (rr-review.sh, beside this file) on a GitHub runner, as fork-ci.py's Linux proof script. It
# lays out what the review reads on its usual host: a bare clone of the public repository with the change's commit, the
# engine the proof job restored under the tree it is asked for by, the Git LFS objects and Node. list.tsv names the
# change (label, commit, base, 0, -) and main.txt the commit Rerail is built from.
# Exit: the review's (0 no new finding, 1 a new finding, 3 no verdict); 3 also when a part of the layout is missing.
set -uo pipefail
here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
R=$HOME/rerail-ci J=$HOME/rerail-ci/jobs/rules kept=${RUNNER_TEMP:?}/fork-ci/rules
lost() { echo "NO VERDICT: $*"; exit 3; }
mkdir -p "$R/native" "$J/results" "$R/w/rules" "$kept"
cp "$here"/{rr-review.sh,rr-classify.py,rr-pack-version.mjs,run.ts,list.tsv,main.txt} "$J/" || lost "a file of the review was not shipped"
read -r main < "$J/main.txt"
IFS=$'\t' read -r label ref _ < "$J/list.tsv"
ln -sfn "$(dirname "$(dirname "$(readlink -f "$(command -v node)")")")" "$R/node"

public=${RERAIL_PUBLIC:-https://github.com/neralabs/rerail.git}
fork=${RERAIL_FORK:-$GITHUB_SERVER_URL/$GITHUB_REPOSITORY.git}
git clone -q --bare --single-branch --branch main "$public" "$R/rerail.git" || lost "the public repository did not clone"
git -C "$R/rerail.git" cat-file -e "$main^{commit}" || lost "main holds no commit $main"
git -C "$R/rerail.git" fetch -q "$fork" "$ref" || lost "the fork did not give $ref"

# The proof job restored the engine of the tree checked out here, which holds the change: it is main's own engine only
# while the change leaves native/ as main has it.
tree=$(git -C "$R/rerail.git" rev-parse "$main:native")
[ "$(git -C "$R/rerail.git" rev-parse "$ref:native")" = "$tree" ] || lost "the change edits native/, so main's engine is not here"
mkdir -p "$R/native/$tree"
cp native/*.node native/index.js native/index.d.ts "$R/native/$tree/" || lost "the engine is not in native/"
[ ! -d .git/lfs/objects ] || { mkdir -p "$R/rerail.git/lfs" && cp -r .git/lfs/objects "$R/rerail.git/lfs/"; }

JOB_DIR=$J bash "$J/rr-review.sh"
code=$?
cp -r "$J/results/." "$kept/"
[ -s "$kept/$label/$label.json" ] || [ "$code" = 3 ] || lost "the review ended with $code and left no record"
echo "rules review of ${ref:0:12}: exit $code"
exit "$code"
