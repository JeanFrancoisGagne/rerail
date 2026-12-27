#!/usr/bin/env bash
set -uo pipefail
J=$JOB_DIR; R=$HOME/rerail-ci; W=$R/w/$(basename "$J"); O=$J/results
read -r MAIN < "$J/main.txt"
NODE_BIN=$R/node/bin
export PATH=$NODE_BIN:/usr/local/bin:/usr/bin:/bin
export HOME=$W/home TMPDIR=$W/tmp CI=true GIT_LFS_SKIP_SMUDGE=1 GIT_TERMINAL_PROMPT=0 BROWSER=none RERAIL_MODIFY_PATH=0
export XDG_CONFIG_HOME=$W/home/.config XDG_CACHE_HOME=$W/home/.cache XDG_DATA_HOME=$W/home/.local/share
export XDG_STATE_HOME=$W/home/.local/state
export RERAIL_EXPERIMENTAL_HEADLESS_SCAN=1
export npm_config_cache=$R/npm-cache npm_config_update_notifier=false npm_config_fund=false npm_config_audit=false
npm_config_nodedir=$(cd "$NODE_BIN/.." && pwd); export npm_config_nodedir
ORIGIN=https://github.com/neralabs/rerail.git
PUB_BIN=$W/pub/bin MAIN_BIN=$W/main-bin

say() { printf '%s %s\n' "$(date +%T)" "$*"; }
wt() { git -C "$W/repo" worktree add -q -f --detach "$1" "$2" 2>> "$W/logs/git.log"; }

setup_repo() {
  git clone -q --shared --no-checkout "$R/rerail.git" "$W/repo" && git -C "$W/repo" remote set-url origin "$ORIGIN" || return 1
  if [ -f "$J/refs.bundle" ]; then
    git -C "$W/repo" fetch -q "$J/refs.bundle" '+refs/rules-review/*:refs/shipped/*' || return 1
  fi
  local sha missing=0
  for sha in "$MAIN" $(cut -f2,3 "$J/list.tsv"); do
    git -C "$W/repo" cat-file -e "$sha^{commit}" 2>/dev/null || { say "missing commit $sha"; missing=1; }
  done
  [ $missing = 0 ]
}

workflow_input() {  # <input> <default>
  local v
  v=$(git -C "$W/repo" show "$MAIN:.github/workflows/reviewer.yml" 2>/dev/null | sed -n "s/^ *$1: *//p" | head -1 | sed 's/ *#.*//; s/"//g')
  echo "${v:-$2}"
}

setup_published() {
  mkdir -p "$W/pub/npm" "$PUB_BIN" && printf '{"private": true}\n' > "$W/pub/npm/package.json"
  (cd "$W/pub/npm" && npm install "$PUBLISHED" > "$W/logs/pub-npm.log" 2>&1) || { tail -5 "$W/logs/pub-npm.log"; return 1; }
  ln -s "$W/pub/npm/node_modules/.bin/rerail" "$PUB_BIN/rerail" || return 1
  PUB_VERSION=$(node -p 'require(process.argv[1]).version' "$W/pub/npm/node_modules/@neralabs/rerail/package.json") || return 1
  say "published Rerail: $PUBLISHED, rerail --version $("$PUB_BIN/rerail" --version 2>&1 | head -1)"
}

pub_pack() {  # <pack id>: prints <id>@<version>; a package name, path or spec goes as it is
  local listing=$W/pub/$1.versions.json version
  case $1 in */*|*@*) echo "$1"; return 0;; esac
  npm view "@neralabs/rerail-pack-$1@>=0.0.0" version peerDependencies --json > "$listing" 2>> "$W/logs/pub-packs.log" || return 1
  version=$(node "$J/rr-pack-version.mjs" "$(npm root -g)/npm/node_modules/semver" "$PUB_VERSION" "$listing" 2>> "$W/logs/pub-packs.log") || return 1
  echo "$1@$version"
}

setup_pub_packs() {
  local p spec
  PUB_PACKS="" LOCATOR_PACK=""
  for p in $PACKS complexity; do
    [ "$p" = complexity ] && [ -n "$LOCATOR_PACK" ] && continue
    spec=$(pub_pack "$p") || return 1
    say "pack for the published Rerail $PUB_VERSION: $spec"
    [ "$p" = complexity ] && LOCATOR_PACK=$spec
    case " $PACKS " in *" $p "*) PUB_PACKS="$PUB_PACKS $spec";; esac
  done
}

lfs_fill() {  # <checkout>
  local f oid obj
  while IFS= read -r -d '' f; do
    [ "$(stat -c %s "$1/$f")" -lt 1024 ] || continue
    oid=$(sed -n 's/^oid sha256:\([0-9a-f]\{64\}\)$/\1/p' "$1/$f")
    obj=$R/rerail.git/lfs/objects/${oid:0:2}/${oid:2:2}/$oid
    if [ -n "$oid" ] && [ -f "$obj" ]; then cp "$obj" "$1/$f"; else say "Git LFS object for $f is not on this host: left as its pointer"; fi
  done < <(git -C "$1" ls-files -z -- ':(attr:filter=lfs)')
}

setup_main() {
  local key
  wt "$W/main" "$MAIN" || return 1
  lfs_fill "$W/main"
  key=$(git -C "$W/repo" rev-parse "$MAIN:native")
  [ -f "$R/native/$key/index.js" ] || { say "no engine cached on this host for main's native tree $key"; return 1; }
  cp "$R/native/$key/"*.node "$R/native/$key/index.js" "$R/native/$key/index.d.ts" "$W/main/native/" || return 1
  (cd "$W/main" && npm ci --no-audit --no-fund > "$W/logs/main-npm.log" 2>&1) || { tail -5 "$W/logs/main-npm.log"; return 1; }
  (cd "$W/main" && npm run build:js > "$W/logs/main-build.log" 2>&1) || { tail -8 "$W/logs/main-build.log"; return 1; }
  mkdir -p "$MAIN_BIN" && printf '#!/bin/sh\nexec node %s/dist/cli/cli.js "$@"\n' "$W/main" > "$MAIN_BIN/rerail" && chmod +x "$MAIN_BIN/rerail"
  say "Rerail built from main ${MAIN:0:9}: rerail --version $("$MAIN_BIN/rerail" --version 2>&1 | head -1)"
}

setup_locator() {
  RERAIL_HOME=$W/loc-src "$PUB_BIN/rerail" packs add "$LOCATOR_PACK" > "$W/logs/locator.log" 2>&1 || return 1
  python3 -I "$J/rr-classify.py" locator-pack "$W/loc-src/packs/node_modules/@neralabs/rerail-pack-complexity" \
    "$W/pack-loc" "$W/scope.json" || return 1
  RERAIL_HOME=$W/loc-home "$PUB_BIN/rerail" packs add "$W/pack-loc" >> "$W/logs/locator.log" 2>&1
}

scan_status() { python3 -I -c 'import json, sys; print(json.load(open(sys.argv[1])).get("status"))' "$1" 2>/dev/null; }

LIST_FILES=(.rerail/packs.json .rerail/rerail.json)

probe_dir() {  # <list file>
  case $1 in .rerail/packs.json) echo "$W/packs-probe/with";; *) echo "$W/packs-probe/with-${1##*/}";; esac
}

probe_scan() {  # <bin dir> <which> <repository> <name> [scan arguments...]
  local bin=$1 which=$2 repo=$3 out=$W/packs-probe/$2-$4.json st
  shift 4
  (cd "$repo" && RERAIL_HOME=$W/packs-probe/$which.home timeout -k 30 300 "$bin/rerail" scan --scope repository "$@" \
    --no-send --json > "$out" 2>> "$W/logs/packs-probe-$which.log")
  st=$(scan_status "$out"); echo "${st:-none}"
}

probe_pack() {  # <bin dir> <which>
  local dir
  for dir in "$W/pack-loc" "$W/main/packs/complexity"; do
    [ -f "$dir/pack.json" ] || continue
    RERAIL_HOME=$W/packs-probe/$2.home "$1/rerail" packs add "$dir" >> "$W/logs/packs-probe-$2.log" 2>&1 || continue
    python3 -I -c 'import json, sys; print(json.load(open(sys.argv[1]))["id"])' "$dir/pack.json"; return
  done
  return 1
}

packs_file_probe() {  # <bin dir> <which>
  local bin=$1 which=$2 log=$W/logs/packs-probe-$2.log f st reads=() id
  st=$(probe_scan "$bin" "$which" "$W/packs-probe/without" without)
  echo "$which: with no list $st" >> "$log"
  for f in "${LIST_FILES[@]}"; do
    [ "$st" = completed ] || break
    [ "$(probe_scan "$bin" "$which" "$(probe_dir "$f")" "with-${f##*/}")" = completed ] || reads+=("$f")
  done
  echo "$which: refuses a list naming a missing folder in: ${reads[*]:-neither file}" >> "$log"
  [ ${#reads[@]} -gt 0 ] || { echo 0; return; }
  id=$(probe_pack "$bin" "$which") || { echo "3 ${reads[*]}"; return; }
  st=$(probe_scan "$bin" "$which" "$(probe_dir "${reads[0]}")" override --pack "$id")
  echo "$which: --pack $id beside ${reads[0]}: $st" >> "$log"
  if [ "$st" = completed ]; then echo "2 ${reads[*]}"; else echo "1 ${reads[*]}"; fi
}

probe_repo() {  # <folder> [list file]
  mkdir -p "$1" && git init -q "$1" || return 1
  printf 'export function probe(a: number): number {\n  return a > 0 ? a : -a;\n}\n' > "$1/probe.ts"
  mkdir -p "$1/.rerail"
  case ${2:-} in
    .rerail/packs.json) printf '{"schema": "rerail.packs/1", "packs": [{"path":"packs/missing"}]}\n' > "$1/$2";;
    .rerail/rerail.json) printf '{"core": ">=0.0.0-0", "packs": [{"path":"packs/missing"}]}\n' > "$1/$2";;
  esac
  git -C "$1" add -A && git -C "$1" -c user.name=rules-review -c user.email=rules-review@invalid commit -q -m probe
}

setup_packs_file() {
  local f g=(git -c user.name=rules-review -c user.email=rules-review@invalid)
  NO_RULES=$("${g[@]}" -C "$W/repo" commit-tree "$(git -C "$W/repo" mktree < /dev/null)" -m "no rules and no packs file") || return 1
  probe_repo "$W/packs-probe/without" || return 1
  for f in "${LIST_FILES[@]}"; do probe_repo "$(probe_dir "$f")" "$f" || return 1; done
  read -r PUB_LISTS PUB_FILES <<< "$(packs_file_probe "$PUB_BIN" pub)"
  MAIN_LISTS=0 MAIN_FILES=
  [ -x "$MAIN_BIN/rerail" ] && read -r MAIN_LISTS MAIN_FILES <<< "$(packs_file_probe "$MAIN_BIN" main)"
  say "the published Rerail $(probe_said "$PUB_LISTS" "$PUB_FILES")"
  [ -x "$MAIN_BIN/rerail" ] && say "Rerail built from main $(probe_said "$MAIN_LISTS" "$MAIN_FILES")"
  rm -rf "$W/packs-probe"
}

probe_said() {  # <answer> <files>: what the probe found, for the job's log
  local files=${2// / and }
  case $1 in
    0) echo "names packs with --pack wherever a tree lists its packs";;
    1) echo "reads $files: where the rules' tree has it, its scans name no pack";;
    2) echo "reads $files: omit --pack so it does not replace the list";;
    *) echo "reads $files: where the rules' tree has it, its scans name no pack (it installs no probe pack, so what --pack does there is not known)";;
  esac
}

bin_lists() {  # <bin dir> <list files>: that Rerail reads one of the files (setup_packs_file)
  local f reads=$PUB_FILES
  [ "$1" = "$MAIN_BIN" ] && reads=$MAIN_FILES
  for f in $2; do case " $reads " in *" $f "*) return 0;; esac; done
  return 1
}

manifest_lists() { python3 -I -c 'import json, sys; sys.exit(0 if "packs" in json.load(sys.stdin) else 1)' 2>/dev/null; }

commit_lists() {  # <commit>
  [ -n "$(git -C "$W/repo" ls-tree "$1" -- .rerail/packs.json 2>/dev/null)" ] && echo .rerail/packs.json
  [ -n "$(git -C "$W/repo" ls-tree "$1" -- .rerail/rerail.json 2>/dev/null)" ] &&
    git -C "$W/repo" show "$1:.rerail/rerail.json" 2>/dev/null | manifest_lists && echo .rerail/rerail.json
  return 0
}

checkout_lists() {  # <checkout>
  [ -f "$1/.rerail/packs.json" ] && echo .rerail/packs.json
  [ -f "$1/.rerail/rerail.json" ] && manifest_lists < "$1/.rerail/rerail.json" && echo .rerail/rerail.json
  return 0
}

approve_listed() {  # <bin dir> <out dir> <home> <mode>
  local p names=()
  for p in $REPO_PACKS; do
    names+=("$(package_name "$RULESC/$p")") \
      || { module_failure "$2" "$4" "approving $p from the base's checkout failed: $p/package.json has no name"; return; }
  done
  approve_names "$@" "$RULESC" ${names[@]+"${names[@]}"}
}

package_name() { python3 -I -c 'import json, sys; print(json.load(open(sys.argv[1]))["name"])' "$1/package.json" 2>/dev/null; }

approve_names() {  # <bin dir> <out dir> <home> <mode> <checkout> <package name...>
  local bin=$1 out=$2 home=$3 mode=$4 repo=$5 p said own left=() where="the base's checkout"
  shift 5
  local names=("$@")
  [ "$repo" = "$RULESC" ] || where="main's checkout"
  while [ ${#names[@]} -gt 0 ]; do
    said=$(
      (cd "$repo" && RERAIL_HOME=$home/rerail-home "$bin/rerail" rules approve "${names[@]}" --repo "$repo") 2>&1 |
        tee -a "$out/install.log"
    ) && return 0
    if grep -Fxq 'rerail: Unknown rules action: approve' <<< "$said"; then
      echo "this Rerail has no rules approve (neralabs/rerail #1298): the packs run as they are set, nothing approved" >> "$out/install.log"
      return 0
    fi
    own=$(sed -nE "s/^rerail: (.+) is no rule or pack waiting for approval here: Rerail's own rules and packs need none([.].*)?$/\1/p" <<< "$said" | tail -1)
    left=(); for p in "${names[@]}"; do [ "$p" = "$own" ] || left+=("$p"); done
    [ -n "$own" ] && [ ${#left[@]} -lt ${#names[@]} ] ||
      { module_failure "$out" "$mode" "rerail rules approve ${names[*]} --repo <$where> failed: $(tr '\n' ' ' <<< "$said")"; return; }
    echo "$own is one of Rerail's own packs, which need no approval: it runs as it is set" >> "$out/install.log"
    names=(${left[@]+"${left[@]}"})
  done
}

main_pack() {  # <pack id> <out dir> <home> <mode>
  local dir=$W/main/packs/$1 name
  [ -f "$dir/pack.json" ] && name=$(package_name "$dir") || return 1
  if ! "$MAIN_BIN/rerail" packs add "$dir" >> "$2/install.log" 2>&1; then
    echo "Rerail built from main cannot install its own packs/$1: the published package instead" >> "$2/install.log"
    return 1
  fi
  approve_names "$MAIN_BIN" "$2" "$3" "$4" "$W/main" "$name" || return 2
}

module_failure() {  # <out dir> <mode> <why>
  python3 -I -c 'import json, sys; json.dump({"schema": "reviewer.module-results/1", "module": "rerail", "version": "", "mode": sys.argv[2], "status": "failed", "error": sys.argv[3][:500], "checks": [], "findings": []}, open(sys.argv[1], "w"), indent=2)' \
    "$1/results.json" "$2" "$3"
  return 1
}

module_run() {  # <bin dir> <out dir> <diff|repository>
  local bin=$1 out=$2 mode=$3 home=$2.home p packs=$PACKS names=$PACKS repo=$REPO_PACKS lists
  [ "$bin" = "$PUB_BIN" ] && packs=$PUB_PACKS
  mkdir -p "$out" "$home"
  [ "$mode" = diff ] && ln -s "$MBC" "$home/merge-base"
  lists=$(commit_lists "$RULES")
  if bin_lists "$bin" "$lists"; then
    echo "${RULES:0:9}:$(tr '\n' ' ' <<< "$lists")lists the packs: none added or named; the base's own approved from its checkout" >> "$out/install.log"
    packs= names= repo=
    approve_listed "$bin" "$out" "$home" "$mode" || { rm -rf "$home"; return 0; }
  fi
  ( cd "$REFC" || exit 1
    export PATH=$bin:$PATH RERAIL_BIN=$bin/rerail RERAIL_HOME=$home/rerail-home
    export MODULE_MODE=$mode MODULE_CHECKOUT=$REFC MODULE_BASE_CHECKOUT=$RULESC MODULE_BASE_SHA=$RULES
    export MODULE_MERGE_BASE=$MB MODULE_HOME=$home MODULE_OUT=$out RERAIL_PACKS=$names RERAIL_REPO_PACKS=$repo
    for p in $packs; do
      if [ "$bin" = "$MAIN_BIN" ]; then
        main_pack "$p" "$out" "$home" "$mode"; case $? in 0) continue;; 2) exit 1;; esac
      fi
      rerail packs add "$p" >> "$out/install.log" 2>&1 || {
        module_failure "$out" "$mode" "rerail packs add $p failed: $(tail -1 "$out/install.log")"
        exit 1
      }
    done
    timeout -k 30 2400 node "$J/run.ts" > "$out/module.log" 2>&1 )
  rm -rf "$home"
}

loc_scan() {  # <checkout> <paths file> <out json>: every function's span and number in those files
  local rules=()
  if [ ! -s "$2" ]; then echo '{"violations": []}' > "$3"; return 0; fi
  bin_lists "$PUB_BIN" "$(checkout_lists "$1")" && rules=(--rules-ref "$NO_RULES")
  (cd "$1" && RERAIL_HOME=$W/loc-home timeout -k 30 900 "$PUB_BIN/rerail" scan --scope repository --paths-from "$2" \
    "${rules[@]}" --pack complexity-all --no-send --json > "$3" 2>> "$D/loc.log")
}

seed_probe() {
  python3 -I - "$REFC" "$D/probe" $REPO_PACKS > "$D/probe-seeded.txt" <<'EOF'
import json, os, sys
ref, probe, packs = sys.argv[1], sys.argv[2], sys.argv[3:]
for pack in packs:
    for rule in json.load(open(os.path.join(ref, pack, "pack.json"), encoding="utf-8"))["rules"]:
        caught = (rule.get("examples") or {}).get("caught") or {}
        if (caught.get("path") or "").startswith(".github/"):
            target = os.path.join(probe, caught["path"])
            os.makedirs(os.path.dirname(target), exist_ok=True)
            with open(target, "a", encoding="utf-8") as fh:
                fh.write("\n" + caught["text"])
            print(rule["id"], caught["path"], sep="\t")
EOF
}

github_probes() {  # <bin dir> <which>
  local bin=$1 which=$2 home=$D/probe-$2.home p ids=()
  ( export RERAIL_HOME=$home PATH=$bin:$PATH
    if bin_lists "$bin" "$(checkout_lists "$D/probe")"; then
      echo "the probe checkout lists its packs in $(checkout_lists "$D/probe" | tr '\n' ' ')and this Rerail reads it: the scans name none" >> "$D/probe-$which.log"
    else
      for p in $REPO_PACKS; do rerail packs add "$REFC/$p" >> "$D/probe-$which.log" 2>&1; ids+=(--pack "$(python3 -I -c 'import json,sys; print(json.load(open(sys.argv[1]))["id"])' "$REFC/$p/pack.json")"); done
    fi
    cd "$D/probe" && rerail scan --scope repository --paths-from "$D/github-paths.txt" "${ids[@]}" --no-send --json > "$D/probe-paths-$which.json" 2>> "$D/probe-$which.log"
    rerail scan --scope git-diff --base "$REF" "${ids[@]}" --no-send --json > "$D/probe-diff-$which.json" 2>> "$D/probe-$which.log"
    rerail scan --scope repository "${ids[@]}" --no-send --json > "$D/probe-whole-$which.json" 2>> "$D/probe-$which.log" )
  rm -rf "$home"
}

full_run() {  # the whole repository at the ref, rules from the ref, with both Rerails, and the .github probes
  local saved_rc=$RULESC saved_r=$RULES saved_mb=$MB
  RULESC=$REFC RULES=$REF MB=$REF
  module_run "$PUB_BIN" "$D/full-pub" repository
  [ -x "$MAIN_BIN/rerail" ] && module_run "$MAIN_BIN" "$D/full-main" repository
  RULESC=$saved_rc RULES=$saved_r MB=$saved_mb
  wt "$D/probe" "$REF" && seed_probe && git -C "$D/probe" add -A &&
    git -C "$D/probe" -c user.name=rules-review -c user.email=rules-review@invalid commit -q -m probe || return 0
  git -C "$D/probe" ls-files -- '.github/*.yml' '.github/*.yaml' > "$D/github-paths.txt"
  github_probes "$PUB_BIN" pub
  [ -x "$MAIN_BIN/rerail" ] && github_probes "$MAIN_BIN" main
  return 0
}

branch_inputs() {  # the merge base, the checkouts, the diff, the changed paths and the pack's rule ids
  MB=$(git -C "$W/repo" merge-base "$REF" "$BASE") || { say "NO VERDICT $LABEL: no merge base of $REF and $BASE"; return 1; }
  REFC=$D/ref BASEC=$D/base MBC=$D/base RULESC=$D/base RULES=$BASE
  wt "$REFC" "$REF" && wt "$BASEC" "$BASE" || { say "NO VERDICT $LABEL: checkout failed"; return 1; }
  if [ "$MB" != "$BASE" ]; then MBC=$D/mb; wt "$MBC" "$MB" || { say "NO VERDICT $LABEL: checkout of the merge base failed"; return 1; }; fi
  printf 'label=%s\nref=%s\nbase=%s\nmerge_base=%s\nmain=%s\npublished=%s\npacks=%s\nrepo_packs=%s\nown=%s\n' \
    "$LABEL" "$REF" "$BASE" "$MB" "$MAIN" "$PUBLISHED" "$PACKS" "$REPO_PACKS" "${OWN#-}" > "$D/meta.txt"
  git -C "$W/repo" -c core.quotepath=off diff --name-status -M "$MB" "$REF" > "$D/names.txt" || return 1
  if [ "$OWN" != - ]; then
    git -C "$W/repo" -c core.quotepath=off diff --name-only --no-renames "$OWN" "$REF" > "$D/own-paths.txt" \
      || { say "NO VERDICT $LABEL: no diff from the change's own base $OWN"; return 1; }
  else awk -F'\t' '{ print $2; if (NF > 2) print $3 }' "$D/names.txt" > "$D/own-paths.txt"; fi
  git -C "$W/repo" -c core.quotepath=off diff -U0 -M --no-color --no-ext-diff --src-prefix=a/ --dst-prefix=b/ "$MB" "$REF" > "$D/diff.txt" || return 1
  awk -F'\t' '$1 !~ /^D/ { print $NF }' "$D/names.txt" > "$D/ref-paths.txt"
  awk -F'\t' '$1 ~ /^[MTR]/ { print $2 }' "$D/names.txt" > "$D/base-paths.txt"
  local p
  for p in $REPO_PACKS; do
    python3 -I -c 'import json,sys; print("\n".join(r["id"] for r in json.load(open(sys.argv[1]))["rules"]))' "$RULESC/$p/pack.json"
  done > "$D/pack-ids.txt"
}

skip_ref() {
  local idx=$D/skip.index p line tree commit
  if [ -d "$D/pubref" ]; then git -C "$W/repo" worktree remove --force "$D/pubref" 2>/dev/null; rm -rf "$D/pubref"; fi
  GIT_INDEX_FILE=$idx git -C "$W/repo" read-tree "$REF" || return 1
  while IFS= read -r p; do
    line=$(git -C "$W/repo" ls-tree "$MB" -- "$p")
    if [ -n "$line" ]; then
      GIT_INDEX_FILE=$idx git -C "$W/repo" update-index --cacheinfo "$(awk '{ print $1 "," $3 }' <<< "$line"),$p" || return 1
    else GIT_INDEX_FILE=$idx git -C "$W/repo" update-index --force-remove -- "$p" || return 1; fi
  done < <(cut -f1 "$D/skipped.tsv" | sort -u)
  tree=$(GIT_INDEX_FILE=$idx git -C "$W/repo" write-tree) || return 1
  rm -f "$idx"
  commit=$(git -C "$W/repo" -c user.name=rules-review -c user.email=rules-review@invalid commit-tree "$tree" -p "$REF" \
    -m "the ref without the files the published Rerail cannot parse") || return 1
  wt "$D/pubref" "$commit"
}

pub_run() {
  local try n st c=$REFC
  for try in 1 2; do
    if [ -s "$D/skipped.tsv" ]; then
      skip_ref || { say "NO VERDICT $LABEL: the commit without the files the published Rerail cannot parse could not be made"; return 1; }
      REFC=$D/pubref
    fi
    rm -rf "$D/pub"; module_run "$PUB_BIN" "$D/pub" diff; REFC=$c
    st=$(python3 -I -c 'import json, sys; print(json.load(open(sys.argv[1])).get("status"))' "$D/pub/results.json" 2>/dev/null)
    [ "$st" = completed ] || [ $try = 2 ] && return 0
    n=$(python3 -I "$J/rr-classify.py" unparsed "$D/skipped.tsv" "in the published scan=$D/pub/raw/scan.json" \
      "in the published scan of the merge base=$D/pub/raw/base-scan.json")
    [ "${n:-0}" -gt 0 ] || return 0
    say "$LABEL: the published Rerail could not parse $n more file(s); scanning again without them"
  done
}

review_one() {  # <label> <ref> <base> <full> <own base or ->
  LABEL=$1 REF=$2 BASE=$3 FULL=$4 OWN=${5:--} D=$W/b/$1
  local code=3 c t0=$SECONDS n lists
  rm -rf "$D"; mkdir -p "$D" "$O/$LABEL/raw"
  if branch_inputs; then
    lists=$(commit_lists "$RULES")
    [ -n "$lists" ] && say "$LABEL: the rules' commit ${RULES:0:9} lists its packs in ${lists//$'\n'/ and }"
    loc_scan "$REFC" "$D/ref-paths.txt" "$D/loc-ref.json"
    loc_scan "$MBC" "$D/base-paths.txt" "$D/loc-base.json"
    : > "$D/skipped.tsv"
    n=$(python3 -I "$J/rr-classify.py" unparsed "$D/skipped.tsv" "at the ref=$D/loc-ref.json" "at the merge base=$D/loc-base.json")
    [ "${n:-0}" -gt 0 ] && say "$LABEL: the published Rerail cannot parse $(cut -f1 "$D/skipped.tsv" | sort -u | wc -l) changed file(s); its scans leave them out"
    pub_run
    [ -x "$MAIN_BIN/rerail" ] && module_run "$MAIN_BIN" "$D/main" diff
    [ "$FULL" = 1 ] && full_run
    python3 -I "$J/rr-classify.py" branch "$D" "$O/$LABEL" "$W/scope.json"; code=$?
    if [ ! -s "$O/$LABEL/$LABEL.json" ] || { [ $code != 0 ] && [ $code != 1 ]; }; then
      say "NO VERDICT $LABEL: the classifier gave exit $code$([ -s "$O/$LABEL/$LABEL.json" ] || echo ' and no record')"; code=3
    fi
  fi
  for c in pub main full-pub full-main; do [ -d "$D/$c" ] && cp -r "$D/$c" "$O/$LABEL/raw/$c" && rm -f "$O/$LABEL/raw/$c/sink.json"; done
  cp "$D"/*.json "$D"/*.txt "$D"/*.tsv "$D"/*.log "$O/$LABEL/raw/" 2>/dev/null
  for c in "$D/ref" "$D/base" "$D/mb" "$D/probe" "$D/pubref"; do [ -d "$c" ] && git -C "$W/repo" worktree remove --force "$c" 2>/dev/null; done
  rm -rf "$D"; git -C "$W/repo" worktree prune
  say "$LABEL: exit $code in $((SECONDS - t0)) s"
  return $code
}

main() {
  mkdir -p "$W/home/.config" "$W/home/.cache" "$W/home/.local/share" "$W/home/.local/state" "$W/tmp" "$W/logs" "$W/b" "$O"
  say "rules review on $(hostname), load $(cut -d' ' -f1 /proc/loadavg), main ${MAIN:0:9}, $(grep -c . "$J/list.tsv") branches"
  setup_repo || { say "SET-UP FAILED: the commits"; return 3; }
  PUBLISHED=$(workflow_input rerail_package @neralabs/rerail@0.1.1)
  PACKS=$(workflow_input rerail_packs complexity)
  REPO_PACKS=$(workflow_input rerail_repo_packs packs/rerail)
  say "the reviewer workflow at main: rerail_package $PUBLISHED, rerail_packs $PACKS, rerail_repo_packs $REPO_PACKS"
  say "every scan runs with RERAIL_EXPERIMENTAL_HEADLESS_SCAN=$RERAIL_EXPERIMENTAL_HEADLESS_SCAN"
  setup_published || { say "SET-UP FAILED: the published Rerail"; return 3; }
  setup_pub_packs || { say "SET-UP FAILED: the packs for the published Rerail: $(tail -3 "$W/logs/pub-packs.log" 2>/dev/null | tr '\n' ' ')"; return 3; }
  setup_locator || { say "SET-UP FAILED: the locator pack: $(tail -3 "$W/logs/locator.log" 2>/dev/null | tr '\n' ' ')"; return 3; }
  cp "$W/scope.json" "$O/scope.json"
  setup_main || { say "NO VERDICT: Rerail built from main ${MAIN:0:9} could not be set up on $(hostname) (above; logs/main-*.log), so no branch gets its scan; a verdict needs it beside the published one"
    say "SET-UP FAILED: Rerail built from main"; return 3; }
  setup_packs_file || { say "SET-UP FAILED: the repositories that ask each Rerail whether it reads a pack list file"; return 3; }
  local worst=0 label ref base full own c
  while IFS=$'\t' read -r -u 9 label ref base full own; do
    [ -n "$label" ] || continue
    review_one "$label" "$ref" "$base" "${full:-0}" "${own:--}"; c=$?
    echo "$label $c" >> "$O/exits.txt"
    [ $c -gt $worst ] && worst=$c
  done 9< "$J/list.tsv"
  cp "$W"/logs/*.log "$O/" 2>/dev/null
  return $worst
}

main
exit $?
