#!/usr/bin/env bash
set -euo pipefail
root=$(mktemp -d "$HOME/reading-XXXX"); trap 'rm -rf "$root"' EXIT
python3 - "$root" <<'P'
import pathlib, subprocess, sys
root = pathlib.Path(sys.argv[1]); repo = root / "repo"; repo.mkdir()
git = lambda *a: subprocess.run(["git", "-c", "user.name=cost", "-c", "user.email=cost@local", *a], cwd=repo, check=True, stdout=subprocess.PIPE, text=True).stdout.strip()
paths = [f"src/area{n // 100}/module{n}.py" for n in range(11000)]
def write(side):
    for n, p in enumerate(paths):
        f = repo / p; f.parent.mkdir(parents=True, exist_ok=True); line = f"    value = value {side} {n}\n"
        f.write_text(f"def f{n}(value):\n" + line * (40960 // len(line)) + "    return value\n")
git("init", "-q", "-b", "main"); write("+"); git("add", "-A"); git("commit", "-qm", "base"); before = git("rev-parse", "HEAD")
git("switch", "-qc", "alt"); write("-"); git("commit", "-qam", "alt")
(root / "paths").write_text("\n".join(paths)); (root / "before").write_text(before)
P
before=$(cat "$root/before")
for files in 10 1000 11000; do for round in 0 1 2 3 4 5; do
  ways="main head arena"; [ $((round % 2)) = 0 ] || ways="arena head main"
  for way in $ways; do out=$(node --expose-gc "$STEP_FILES/one.mjs" "$PWD" "$root/repo" "$before" "$root/paths" "$files" "$way"); [ "$round" = 0 ] || echo "$out"; done
done; done
for way in main head; do
  node --expose-gc --cpu-prof --cpu-prof-dir="$root/prof-$way" "$STEP_FILES/one.mjs" "$PWD" "$root/repo" "$before" "$root/paths" 11000 $way
  node -e '
    const fs=require("fs"),d=process.argv[1],p=JSON.parse(fs.readFileSync(d+"/"+fs.readdirSync(d)[0]));
    const by=new Map(p.nodes.map(n=>[n.id,n])),self=new Map();
    p.samples.forEach((id,i)=>{const f=by.get(id).callFrame,k=f.functionName+" "+f.url.split("/").slice(-1)+":"+f.lineNumber;self.set(k,(self.get(k)||0)+p.timeDeltas[i])});
    console.log("profile '"$way"': "+[...self].sort((a,b)=>b[1]-a[1]).slice(0,14).map(([k,v])=>k+" "+Math.round(v/1000)+" ms").join("; "))' "$root/prof-$way"
done
