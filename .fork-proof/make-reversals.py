"""Writes one patch per reversal of a line the change adds, each alone, into the steps folder: the file is edited in the
worktree, `git diff` of it is the patch, and the file is put back with `git checkout`. Usage: mutants.py <worktree> <out>"""
import subprocess
import sys

WORKTREE, OUT = sys.argv[1], sys.argv[2]
GIT = "src/engine/git.ts"
BRIDGE = "src/engine/code-rule/code-rule-bridge.ts"
ASK_HEAD = ("  if (written !== undefined) revisions.push(written);\n",
            "  if (written !== undefined) revisions.push(written, `HEAD:./${path}`);\n")

MUTANTS = {
    "m1": [(GIT, '  return written?.slice(0, written.indexOf(" "));\n', '  return written === undefined ? undefined : "HEAD";\n')],
    "m2": [(GIT, 'reflog === undefined || reflog === "" ? [] : reflog.split("\\n")', 'reflog === undefined ? [] : reflog.split("\\n")')],
    "m3": [(GIT, '  if (moves <= 0) return "HEAD";\n', "")],
    "m4": [(GIT, "Math.min(entries.length, 1)", "1")],
    "b1": [(BRIDGE, *ASK_HEAD), (BRIDGE, "holdsBlob(view, path, written, after)", "holdsBlob(view, path, `HEAD:./${path}`, after)")],
    "b2": [(BRIDGE, *ASK_HEAD), (BRIDGE, "!view.blobs.has(written)", "!view.blobs.has(`HEAD:./${path}`)")],
    "b3": [(BRIDGE, *ASK_HEAD), (BRIDGE, "view.blobs.get(written)", "view.blobs.get(`HEAD:./${path}`)")],
    "b4": [(BRIDGE, '  const since = written ?? before;\n  if (since === "HEAD" || since === head) return [];\n',
            "  if (written !== undefined) return [];\n  const since = before;\n")],
    "b5": [(BRIDGE, 'commitGitWroteSince(checkout, from, { signal })) : "HEAD";', "commitGitWroteSince(checkout, from, { signal })) : undefined;")],
    "b6": [(BRIDGE, ASK_HEAD[0], "")],
}


def run(*args):
    return subprocess.run(["git", *args], cwd=WORKTREE, check=True, capture_output=True, text=True).stdout


for name, edits in MUTANTS.items():
    touched = sorted({path for path, _, _ in edits})
    try:
        for path, old, new in edits:
            full = f"{WORKTREE}/{path}"
            text = open(full).read()
            if text.count(old) != 1:
                raise SystemExit(f"{name}: {old!r} found {text.count(old)} times in {path}")
            open(full, "w").write(text.replace(old, new))
        patch = run("diff", "--", *touched)
        open(f"{OUT}/{name}.patch", "w").write(patch)
        print(name, len(patch.splitlines()), "lines")
    finally:
        run("checkout", "--", *touched)
