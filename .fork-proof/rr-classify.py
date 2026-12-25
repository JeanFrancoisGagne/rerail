"""One branch's rules-pack findings, classed, for rules-review.sh. Runs on the lab host (python3 -I), or anywhere.

Usage:
  rr-classify.py locator-pack <complexity pack dir> <out pack dir> <scope json>
      A copy of the published complexity pack with no ceiling and no test excludes: every function in every file of
      its languages is a violation whose span is the function and whose message carries its number. <scope json> gets
      the original include and exclude globs per rule, so the complexity table keeps to the files the reviewer counts.
  rr-classify.py branch <branch dir> <out dir> <scope json>
      Reads, in <branch dir>: meta.txt; names.txt (git diff --name-status -M base ref); diff.txt (git diff -U0 -M);
      pub/ and main/, the reviewer's module run with the published Rerail and with Rerail built from main
      (results.json, raw/scan.json); loc-ref.json and loc-base.json, the locator pack's scans of the changed files at
      the ref and at the merge base, of the paths in ref-paths.txt and base-paths.txt; pack-ids.txt, the rule ids of
      packs/rerail at the base; full-*/ and probe-*.json when the whole repository was scanned; skipped.tsv, the files
      the published Rerail cannot parse, which its scans left out (path, where, why), and own-paths.txt, the files the
      change touches (all of the diff, or the diff from the change's own base when the launcher was given one). Writes
      <out dir>/<label>.json and <label>.md.
      Exit 0: every scan that ran completed and none has a new finding; 1: a new finding; 3: no verdict, with one line
      "NO VERDICT <label>: <scan>: <why>" on stdout for each reason: the published scan, or the main-built scan when
      the host built that Rerail, failed, was refused or left no result; a locator scan is missing, failed, has
      failures or holds a message in neither wording of the complexity pack; a file the change touches is one the
      published Rerail cannot parse; with the whole repository scanned, a whole-repository scan or a `.github/` probe
      did not complete; or the classifier crashed. A locator failure on a skipped file the change does not touch is no
      gap: the record names that file and why under "Files the published Rerail skipped".
  rr-classify.py unparsed <out tsv> <where>=<scan json>...
      The files each scan could not parse (a failure with a path whose code starts "source-"), as lines "path TAB
      where TAB why", one per file and scan, appended to <out tsv>; prints how many files it added. A scan that is
      missing or has no such failure adds none.
"""

import json
import math
import os
import re
import shutil
import sys
import traceback

MODE = {"error": "block", "warning": "steer", "note": "log"}
NAMED = re.compile(r"^(?:`(?P<name>.*?)`|This function) has (?:cyclomatic complexity (?P<n>\d+)|(?P<paths>\d+) paths? through it)")
ANONYMOUS = "(anonymous)"
HUNK = re.compile(r"^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@")
CEILING = 6
BLOCK_MARGIN = 3
RERAILS = ("pub", "main")
RERAIL_NAME = {"pub": "the published Rerail", "main": "Rerail built from main"}
PROBES = {"paths": "a repository scan of the probe checkout given every `.github/` YAML file by --paths-from",
          "diff": "a git-diff scan of the probe commit against the ref",
          "whole": "a repository scan of the probe checkout with no paths"}


def load(path, default=None):
    try:
        with open(path, encoding="utf-8") as fh:
            return json.load(fh)
    except (OSError, ValueError):
        return default


def read_lines(path):
    try:
        with open(path, encoding="utf-8") as fh:
            return [line.rstrip("\n") for line in fh]
    except OSError:
        return []


def meta(folder):
    out = {}
    for line in read_lines(os.path.join(folder, "meta.txt")):
        key, _, value = line.partition("=")
        out[key] = value
    return out



def lift_ceiling(node):
    """Turns each CCN count's min into a max no function reaches; returns how many it changed."""
    n = 0
    if isinstance(node, dict):
        if node.get("as") == "CCN" and "min" in node:
            del node["min"]
            node["max"] = 100000
            n += 1
        for value in node.values():
            n += lift_ceiling(value)
    elif isinstance(node, list):
        for value in node:
            n += lift_ceiling(value)
    return n


def is_test_glob(pattern):
    return "test" in pattern or "spec" in pattern


def edit_rule(path, scope):
    doc = load(path)
    scope[doc["id"]] = {"include": doc["scope"]["include"], "exclude": doc["scope"]["exclude"]}
    doc["scope"]["exclude"] = [p for p in doc["scope"]["exclude"] if not is_test_glob(p)]
    if lift_ceiling(doc) != 1:
        raise SystemExit(f"{path}: expected one CCN count")
    with open(path, "w", encoding="utf-8") as fh:
        json.dump(doc, fh, indent=2)


def locator_pack(src, dest, scope_out):
    shutil.rmtree(dest, ignore_errors=True)
    shutil.copytree(src, dest)
    scope = {}
    rules = os.path.join(dest, "rules")
    for name in sorted(os.listdir(rules)):
        if name.endswith(".json"):
            edit_rule(os.path.join(rules, name), scope)
    for name, edit in (("pack.json", ("id", "complexity-all")), ("package.json", ("name", "@local/rerail-pack-complexity-all"))):
        doc = load(os.path.join(dest, name))
        doc[edit[0]] = edit[1]
        with open(os.path.join(dest, name), "w", encoding="utf-8") as fh:
            json.dump(doc, fh, indent=2)
    with open(scope_out, "w", encoding="utf-8") as fh:
        json.dump(scope, fh, indent=1)
    print(f"locator pack: {len(scope)} rules, no ceiling, test files read")



def glob_re(pattern):
    out, i = "", 0
    while i < len(pattern):
        if pattern.startswith("**/", i):
            out, i = out + "(?:.*/)?", i + 3
        elif pattern.startswith("**", i):
            out, i = out + ".*", i + 2
        elif pattern[i] == "*":
            out, i = out + "[^/]*", i + 1
        elif pattern[i] == "?":
            out, i = out + "[^/]", i + 1
        else:
            out, i = out + re.escape(pattern[i]), i + 1
    return re.compile("^" + out + "$")


def counted_by_reviewer(path, scope):
    """Whether the published complexity pack, with its own excludes, reads this file."""
    for rule in scope.values():
        if any(glob_re(p).match(path) for p in rule["include"]) and not any(glob_re(p).match(path) for p in rule["exclude"]):
            return True
    return False


def parse_names(lines):
    """path at the ref -> {status, basePath}; deleted files under their base path with status D."""
    files = {}
    for line in lines:
        parts = line.split("\t")
        if len(parts) < 2:
            continue
        status = parts[0][0]
        if status in "RC" and len(parts) >= 3:
            files[parts[2]] = {"status": status, "basePath": parts[1] if status == "R" else None}
        elif status == "A":
            files[parts[1]] = {"status": "A", "basePath": None}
        else:
            files[parts[1]] = {"status": status, "basePath": parts[1]}
    return files


def parse_hunks(text):
    """path at the ref -> [(old start, old count, new start, new count)], from git diff -U0 with a/ and b/ prefixes."""
    hunks, current = {}, None
    for line in text.splitlines():
        if line.startswith("+++ "):
            current = hunks.setdefault(line[6:], []) if line[4:] != "/dev/null" else None
        elif line.startswith("@@") and current is not None:
            m = HUNK.match(line)
            if m:
                current.append((int(m[1]), int(m[2] or 1), int(m[3]), int(m[4] or 1)))
    return hunks


def touches(hunks, lo, hi):
    """Whether the ref's lines lo..hi hold an added line, or text deleted between two of them."""
    for _, _, c, d in hunks:
        if d > 0 and c <= hi and c + d - 1 >= lo:
            return True
        if d == 0 and lo <= c < hi:
            return True
    return False


def to_base(hunks, line):
    """The merge base's line for a ref line (the hunk's old start for an added line), to pair a function."""
    mapped = line
    for a, b, c, d in hunks:
        if d > 0 and c <= line <= c + d - 1:
            return a
        new_next, old_next = (c + d if d > 0 else c + 1), (a + b if b > 0 else a + 1)
        if line < new_next:
            break
        mapped = line - new_next + old_next
    return mapped



def functions(scan):
    """path -> [{name, line, endLine, number}] from a locator scan. A message NAMED cannot read is left out here;
    unreadable() counts it, and the branch gets no verdict."""
    out = {}
    for v in (scan or {}).get("violations", []):
        m = NAMED.match(v.get("message") or "")
        if not m:
            continue
        out.setdefault(v["path"], []).append({"name": m["name"] or ANONYMOUS, "line": (v.get("start") or {}).get("line"),
                                             "endLine": (v.get("end") or {}).get("line"), "number": int(m["n"] or m["paths"])})
    return out


def unreadable(scan):
    """How many of a locator scan's messages NAMED cannot read, of how many, and the first of them. The scan loads
    only the locator pack, so every violation in it is a function and its message must give a name and a number."""
    messages = [v.get("message") or "" for v in scan.get("violations") or []]
    bad = [m for m in messages if not NAMED.match(m)]
    return {"count": len(bad), "of": len(messages), "first": bad[0] if bad else None}


def enclosing(fns, line, end):
    """The functions holding lines line..end, innermost first. A complexity finding spans its whole function, so that
    function comes first even when a shorter one (a one-line callback) starts on its first line."""
    inside = [f for f in fns if f["line"] is not None and f["endLine"] is not None and f["line"] <= line and end <= f["endLine"]]
    return sorted(inside, key=lambda f: f["endLine"] - f["line"])


def all_added(hunks, lo, hi):
    added = set()
    for _, _, c, d in hunks:
        added.update(range(c, c + d))
    return all(line in added for line in range(lo, hi + 1))


def base_twin(fn, base_fns, hunks):
    """The merge base's function of that name whose first line maps onto this one's; for a named function whose first
    line changed, the nearest of that name. None for a function every line of which is new."""
    same = [f for f in base_fns if f["name"] == fn["name"]]
    if not same or all_added(hunks, fn["line"], fn["endLine"]):
        return None
    at = to_base(hunks, fn["line"])
    exact = [f for f in same if f["line"] == at]
    if exact or fn["name"] == ANONYMOUS:
        return exact[0] if exact else None
    return min(same, key=lambda f: abs(f["line"] - at))


def complexity_rows(files, hunks, ref_fns, base_fns, scope):
    """Every function the ref adds or edits in a file the reviewer's complexity pack reads, with both numbers."""
    rows = []
    for path, info in sorted(files.items()):
        if info["status"] == "D" or not counted_by_reviewer(path, scope):
            continue
        h = hunks.get(path, [])
        for fn in ref_fns.get(path, []):
            added_file = info["status"] in "AC"
            if not added_file and not touches(h, fn["line"], fn["endLine"]):
                continue
            before = [] if added_file else base_fns.get(info["basePath"], [])
            twin = base_twin(fn, before, h) if before else None
            new = added_file or all_added(h, fn["line"], fn["endLine"]) or not any(f["name"] == fn["name"] for f in before)
            change = "added" if new else ("edited" if twin else "edited; unnamed, its first line changed, so no base number")
            rows.append({"file": path, "function": fn["name"], "line": fn["line"], "endLine": fn["endLine"],
                         "base": twin and twin["number"], "baseLine": twin and twin["line"], "ref": fn["number"],
                         "change": change, "overCeiling": fn["number"] > CEILING})
    return rows



def rule_packs(*scans):
    out = {}
    for scan in scans:
        for r in (scan or {}).get("rules", []):
            out.setdefault(r["ruleId"], (r.get("source") or {}).get("packId") or (r.get("source") or {}).get("id"))
    return out


def union(results):
    """(rule, path, fingerprint) -> finding with the state each Rerail gave it."""
    out = {}
    for which in RERAILS:
        for f in (results[which] or {}).get("findings", []):
            key = (f["checkId"], f["path"], f["fingerprint"])
            entry = out.setdefault(key, {"f": f, "state": {}})
            entry["state"][which] = f.get("state")
    return out


def place(f, files, hunks, ref_fns):
    """Where a finding sits: its own function (the innermost holding its whole span), the innermost enclosing function
    the ref edits, and one of three places. "touched": its own function holds an edit, or the file is new, or, outside
    every function, an edit lies within BLOCK_MARGIN lines. "inside": only an enclosing function holds an edit (a
    callback the ref leaves alone inside a function it edits). "elsewhere": neither."""
    line = (f.get("start") or {}).get("line") or 0
    end = (f.get("end") or {}).get("line") or line
    chain = enclosing(ref_fns.get(f["path"], []), line, end)
    own = chain[0] if chain else None
    h = hunks.get(f["path"], [])
    if (files.get(f["path"]) or {}).get("status") in ("A", "C"):
        return own, own, "touched"
    if own is None:
        return None, None, "touched" if touches(h, line - BLOCK_MARGIN, end + BLOCK_MARGIN) else "elsewhere"
    edited = next((fn for fn in chain if touches(h, fn["line"], fn["endLine"])), None)
    if edited is None:
        return own, None, "elsewhere"
    return own, edited, "touched" if edited is own else "inside"


def edit_distance(hunks, lo, hi, within):
    """Lines between lo..hi and the nearest added line or deletion inside the function `within`. A deletion sits
    between two lines, so it counts half a line past the line before it, rounded up."""
    best = None
    for _, _, c, d in hunks:
        a, b = (c, c + d - 1) if d > 0 else (c + 0.5, c + 0.5)
        a, b = max(a, within["line"]), min(b, within["endLine"])
        if a > b:
            continue
        gap = lo - b if b < lo else (a - hi if a > hi else 0)
        best = gap if best is None else min(best, gap)
    return None if best is None else math.ceil(best)


def span(fn):
    return fn and {"name": fn["name"], "line": fn["line"], "endLine": fn["endLine"]}


PLACE_CLASS = {"touched": "EXISTING_TOUCHED", "inside": "EXISTING_INSIDE_EDITED", "elsewhere": "EXISTING_ELSEWHERE"}


def classed(state, where_):
    return "NEW" if state == "new" else PLACE_CLASS[where_]


def finding_rows(results, files, hunks, ref_fns, packs):
    rows = []
    for (rule, path, fingerprint), entry in sorted(union(results).items(), key=lambda kv: (kv[0][1], kv[0][0])):
        f = entry["f"]
        fn, edited, where_ = place(f, files, hunks, ref_fns)
        primary = "pub" if "pub" in entry["state"] else "main"
        line, end = (f.get("start") or {}).get("line"), (f.get("end") or {}).get("line")
        row = {"rule": rule, "pack": packs.get(rule), "mode": MODE.get(f.get("level"), f.get("level")), "file": path,
               "line": line, "endLine": end, "function": span(fn), "editedFunction": span(edited),
               "message": f.get("message"), "fingerprint": fingerprint, "seenBy": sorted(entry["state"]),
               "class": classed(entry["state"][primary], where_),
               "classByRerail": {w: classed(s, where_) for w, s in entry["state"].items()}}
        if where_ == "inside":
            row["editDistance"] = edit_distance(hunks.get(path, []), line or 0, end or line or 0, edited)
        if (files.get(path) or {}).get("status") == "R":
            row["renamedFrom"] = files[path]["basePath"]
        rows.append(row)
    return rows


COUNT_KEY = {"EXISTING_TOUCHED": "existingTouched", "EXISTING_INSIDE_EDITED": "existingInsideEdited",
             "EXISTING_ELSEWHERE": "existingElsewhere"}


def counts(rows, which):
    c = {"newSteer": 0, "newLog": 0, "newComplexity": 0, "existingTouched": 0, "existingInsideEdited": 0, "existingElsewhere": 0}
    for r in rows:
        cls = r["classByRerail"].get(which)
        if cls == "NEW":
            key = "newComplexity" if (r["pack"] or "").startswith("complexity") else ("newLog" if r["mode"] == "log" else "newSteer")
            c[key] += 1
        elif cls in COUNT_KEY:
            c[COUNT_KEY[cls]] += 1
    return c


def parse_failures(scan):
    """path -> the first message of each failure of a scan that names a file it could not parse."""
    out = {}
    for x in (scan or {}).get("failures") or []:
        if x.get("path") and str(x.get("code") or "").startswith("source-"):
            out.setdefault(x["path"], x.get("message") or x["code"])
    return out


def unparsed(out_tsv, pairs):
    """Appends each scan's unparsable files to out_tsv; returns how many lines it added."""
    lines = []
    for pair in pairs:
        where_, _, path = pair.partition("=")
        for p, why in sorted(parse_failures(load(path)).items()):
            lines.append(f"{p}\t{where_}\t{one_line(why)}\n")
    with open(out_tsv, "a", encoding="utf-8") as fh:
        fh.writelines(lines)
    return len(lines)


def skipped_files(folder):
    """The files the published Rerail's scans left out, from skipped.tsv: path -> [{where, why}], and whether the
    change touches each (own-paths.txt, or every changed file when there is none)."""
    by_path = {}
    for line in read_lines(os.path.join(folder, "skipped.tsv")):
        parts = line.split("\t")
        if len(parts) >= 3 and parts[0]:
            by_path.setdefault(parts[0], []).append({"where": parts[1], "why": parts[2]})
    own_file = os.path.join(folder, "own-paths.txt")
    own = set(p for p in read_lines(own_file) if p) if os.path.exists(own_file) else None
    return {p: {"path": p, "at": at, "touchedByChange": own is None or p in own} for p, at in sorted(by_path.items())}


def locator_info(folder, which, skipped=None):
    """The locator scan of the changed files at the ref or at the merge base. Without a completed one whose every
    message gives a function's name and number, findings fall to the wrong function or to none and the complexity
    table loses functions, so anything else is no verdict. A failure on a file the published Rerail skipped is
    counted there (skipped_gaps), not here; a scan whose only failures are such files reads as completed."""
    skipped = skipped or {}
    paths = [p for p in read_lines(os.path.join(folder, f"{which}-paths.txt")) if p]
    if not paths:
        return {"status": "no files to scan", "failures": [], "unreadable": None, "complete": True}
    scan = load(os.path.join(folder, f"loc-{which}.json"))
    if not isinstance(scan, dict):
        return {"status": "missing or unreadable", "failures": [], "unreadable": None, "complete": False}
    all_failures = scan.get("failures") or []
    kept = [x for x in all_failures if x.get("path") not in skipped]
    failures = [x.get("message") for x in kept][:20]
    status, bad = scan.get("status", "no status"), unreadable(scan)
    if status == "failed" and all_failures and not kept:
        status = "completed"
    return {"status": status, "failures": failures, "unreadable": bad,
            "complete": status == "completed" and not failures and not bad["count"]}


def mark_scanned_by_main(folder, skipped, cannot_load):
    """Sets each skipped file's scannedByMain: true when the published side gave no verdict at all because it cannot
    load main's pack (PACK_TOO_NEW, Rerail built from main completed) and Rerail built from main parsed the file, so the
    verdict on it is that side's. The published side's skips then decide nothing for it (fl-take-main-1296, 1 December
    2026: windows-acl.test.ts made every review of a branch exit 3 though main's side scanned it)."""
    failed = parse_failures(load(os.path.join(folder, "main", "raw", "scan.json"))) if cannot_load else {}
    for path, s in skipped.items():
        s["scannedByMain"] = bool(cannot_load) and path not in failed


def skipped_gaps(skipped):
    """One gap per skipped file the change touches: the published Rerail cannot read it, so its verdict is not known,
    unless Rerail built from main scanned it while the published side could not load main's pack."""
    return [f"the published Rerail cannot parse `{s['path']}`, which the change touches "
            f"({'; '.join(a['where'] + ': ' + a['why'] for a in s['at'])})" for s in skipped.values()
            if s["touchedByChange"] and not s.get("scannedByMain")]


def skipped_verdict(s):
    """What one skipped file decides, in the record's words."""
    if not s["touchedByChange"]:
        return "the change does not touch it"
    return "the change touches it; Rerail built from main scanned it: decides nothing" if s.get("scannedByMain") \
        else "the change touches it: no verdict"


def locator_gap(where_, info):
    """One line on why a locator scan is incomplete: its status, its failures, its messages that cannot be read."""
    parts = [] if info["status"] == "completed" else [info["status"]]
    if info["failures"]:
        parts.append(f"failures: {'; '.join(map(str, info['failures']))}")
    bad = info["unreadable"] or {}
    if bad.get("count"):
        parts.append(f"{bad['count']} of {bad['of']} function messages cannot be read, the first: {bad['first']!r}; "
                     "the complexity pack's message has a wording rr-classify.py does not read")
    return f"the locator scan {where_}: {', '.join(parts)}"


def incomplete(locator):
    where_ = {"ref": "at the ref", "base": "at the merge base"}
    return [locator_gap(where_[w], i) for w, i in locator.items() if not i["complete"]]


def scan_gaps(info):
    """The diff-mode scans that did not complete. The published Rerail's always runs; the main-built one runs when the
    host built that Rerail, and its status is "not run" when it did not."""
    gaps = []
    for which, i in info.items():
        if i["status"] == "completed" or (which == "main" and i["status"] == "not run"):
            continue
        gaps.append(f"the scan with {RERAIL_NAME[which]}: {i['status']}" + (f": {one_line(i['error'])}" if i["error"] else ""))
    return gaps


PACK_TOO_NEW = re.compile(r"cannot be used: pack\.json: |lists packs that do not run: ")
PUBLISHED_SIDE = ("PUBLISHED SIDE: cannot load main's pack (the published package is older than the pack's schema): "
                  "no verdict from it")


def published_cannot_load(info):
    """The published Rerail's error, in one line, when its diff scan failed only because it cannot load main's pack
    and Rerail built from main completed its own; else None."""
    pub, main = info["pub"], info["main"]
    if pub["status"] != "failed" or main["status"] != "completed" or not PACK_TOO_NEW.search(pub["error"] or ""):
        return None
    return one_line(pub["error"])


def without_pack_gaps(gaps, cannot_load):
    """The gaps less the published side's scans that failed on main's pack, once that side is known to fail on it."""
    if not cannot_load:
        return gaps
    return [g for g in gaps if not (f"with {RERAIL_NAME['pub']}: failed: " in g and PACK_TOO_NEW.search(g))]


def whole_gaps(folder, which, seeded):
    """One Rerail's whole-repository scan and, when the probe commit seeded a rule, its three `.github/` probes:
    each that did not complete. A refused scan prints nothing, so its probe file is empty."""
    res = load(os.path.join(folder, f"full-{which}", "results.json"), {}) or {}
    gaps = []
    if res.get("status") != "completed":
        gaps.append(f"the whole-repository scan with {RERAIL_NAME[which]}: {res.get('status', 'missing')}"
                    + (f": {one_line(res['error'])}" if res.get("error") else ""))
    for name in PROBES if seeded else ():
        scan = load(os.path.join(folder, f"probe-{name}-{which}.json"))
        status = scan.get("status") if isinstance(scan, dict) else "missing or unreadable"
        if status != "completed":
            gaps.append(f"the `.github/` probe ({name}) with {RERAIL_NAME[which]}: {status}")
    return gaps


def full_gaps(folder):
    """With the whole repository scanned (full-pub/ exists), the gaps of each Rerail that ran there: full-main/ exists
    only when the host built Rerail from main."""
    if not os.path.isdir(os.path.join(folder, "full-pub")):
        return []
    seeded = any(read_lines(os.path.join(folder, "probe-seeded.txt")))
    return [gap for which in RERAILS if os.path.isdir(os.path.join(folder, f"full-{which}"))
            for gap in whole_gaps(folder, which, seeded)]


def rerail_info(which, folder, pack_ids):
    """One Rerail's diff-mode scan: "not run" when rr-review.sh never started it (no <which>/ folder: the host built no
    Rerail from main), "missing" when it started and left no result."""
    started = os.path.isdir(os.path.join(folder, which))
    res = load(os.path.join(folder, which, "results.json"), {}) or {}
    scan = load(os.path.join(folder, which, "raw", "scan.json"), {}) or {}
    ran = [r for r in scan.get("rules", [])]
    ran_ids = {r["ruleId"] for r in ran}
    status = res.get("status", "missing") if started else "not run"
    return {"status": status, "error": res.get("error"), "version": res.get("version") or (scan.get("tool") or {}).get("version"),
            "rulesRun": len(ran), "rulesByMode": tally(r["mode"] for r in ran),
            "packRulesNotRun": sorted(set(pack_ids) - ran_ids),
            "failures": [x.get("message") for x in scan.get("failures", [])][:20]}


def tally(values):
    out = {}
    for v in values:
        out[v] = out.get(v, 0) + 1
    return out


def differences(rows, info):
    out = []
    for r in rows:
        if len(r["seenBy"]) == 1:
            out.append({"only": r["seenBy"][0], "rule": r["rule"], "file": r["file"], "line": r["line"], "class": r["class"]})
        elif len(set(r["classByRerail"].values())) > 1:
            out.append({"classes": r["classByRerail"], "rule": r["rule"], "file": r["file"], "line": r["line"]})
    for which, other in (("pub", "main"), ("main", "pub")):
        missing = set(info[other]["packRulesNotRun"]) - set(info[which]["packRulesNotRun"])
        if missing:
            out.append({"rulesRunOnlyBy": which, "rules": sorted(missing)})
    return out



def per_rule(results, packs):
    """Matches and files per rule; the places too for a rule outside the complexity packs (they are few)."""
    out = {}
    for f in (results or {}).get("findings", []):
        e = out.setdefault(f["checkId"], {"pack": packs.get(f["checkId"]), "mode": MODE.get(f.get("level")), "matches": 0, "files": set(), "at": []})
        e["matches"] += 1
        e["files"].add(f["path"])
        if not (e["pack"] or "").startswith("complexity"):
            e["at"].append(f"{f['path']}:{(f.get('start') or {}).get('line')}")
    return {k: {**v, "files": len(v["files"])} for k, v in out.items()}


def probe(folder, name, seeded):
    scan = load(os.path.join(folder, f"probe-{name}.json"))
    if scan is None:
        return None
    hidden = [v for v in scan.get("violations", []) if v["path"].startswith(".github/")]
    found = tally(v["ruleId"] for v in hidden)
    return {"status": scan.get("status"), "pathsScanned": len(scan.get("paths") or []), "rulesLoaded": len(scan.get("rules", [])),
            "underGithub": len(hidden), "byRule": found, "seededNotFound": sorted(set(seeded) - set(found))}


def whole_repository(folder, packs):
    if not os.path.isdir(os.path.join(folder, "full-pub")):
        return None
    seeded = [line.split("\t")[0] for line in read_lines(os.path.join(folder, "probe-seeded.txt")) if line]
    out = {"githubProbeSeeded": seeded}
    for which in RERAILS:
        res = load(os.path.join(folder, f"full-{which}", "results.json"), {}) or {}
        out[which] = {"status": res.get("status", "missing"), "error": res.get("error"), "byRule": per_rule(res, packs)}
        for name in PROBES:
            out[which][f"githubProbe_{name}"] = probe(folder, f"{name}-{which}", seeded)
    return out



def one_line(text):
    return re.sub(r"\s+", " ", text or "").strip()


def where(r):
    fn, edited = r["function"], r.get("editedFunction")
    text = f"`{r['file']}:{r['line']}`" + (f" in `{fn['name']}` (lines {fn['line']}-{fn['endLine']})" if fn else " (outside any function)")
    if edited and edited != fn:
        text += f", inside `{edited['name']}` (lines {edited['line']}-{edited['endLine']}), which the ref edits"
        if r.get("editDistance") is not None:
            text += f", {r['editDistance']} lines from its nearest edit"
    return text


def finding_line(r):
    extra = f"; seen only by the {'published' if r['seenBy'] == ['pub'] else 'main-built'} Rerail" if len(r["seenBy"]) == 1 else ""
    renamed = f"; file renamed from `{r['renamedFrom']}`, so the reviewer counts it new" if r.get("renamedFrom") else ""
    return f"- `{r['rule']}` ({r['mode']}) {where(r)}: {one_line(r['message'])}{renamed}{extra}"


def grouped(rows):
    out = []
    by_rule = {}
    for r in rows:
        by_rule.setdefault((r["rule"], r["mode"]), []).append(r)
    for (rule, mode), items in sorted(by_rule.items()):
        out.append(f"- `{rule}` ({mode}), {len(items)}:")
        out.extend(f"  - {where(r)}: {one_line(r['message'])}" for r in items)
    return out


def md_counts(doc):
    lines = ["| Rerail | status | new Steer | new Log | new complexity | existing in touched code | existing inside an edited function | existing elsewhere |",
             "|---|---|---|---|---|---|---|---|"]
    for which, name in (("pub", f"published {doc['rerail']['pub']['version'] or '?'}"), ("main", f"built from main {doc['main'][:9]}")):
        c, info = doc["counts"][which], doc["rerail"][which]
        lines.append(f"| {name} | {info['status']} | {c['newSteer']} | {c['newLog']} | {c['newComplexity']} | {c['existingTouched']} | "
                     f"{c['existingInsideEdited']} | {c['existingElsewhere']} |")
    return lines


def md_complexity(rows):
    if not rows:
        return ["No function added or edited in a file the reviewer's complexity pack reads."]
    lines = ["| file | function | line | at base | at ref | change |", "|---|---|---|---|---|---|"]
    for r in rows:
        mark = " **over 6**" if r["overCeiling"] else ""
        lines.append(f"| `{r['file']}` | `{r['function']}` | {r['line']} | {'' if r['base'] is None else r['base']} | {r['ref']}{mark} | {r['change']} |")
    return lines


def md_whole(whole):
    lines = ["## The whole repository at the ref", "",
             "Every rule's matches over every file a repository scan reads (the probes below show that it reads `.github/`).", "",
             "| rule | pack | mode | published: matches (files) | built from main: matches (files) |", "|---|---|---|---|---|"]
    rules = sorted(set(whole["pub"]["byRule"]) | set(whole["main"]["byRule"]))
    for rule in rules:
        p, m = whole["pub"]["byRule"].get(rule), whole["main"]["byRule"].get(rule)
        any_ = p or m
        cell = lambda e: f"{e['matches']} ({e['files']})" if e else "0"
        lines.append(f"| `{rule}` | {any_['pack']} | {any_['mode']} | {cell(p)} | {cell(m)} |")
    lines += ["", f"Probe commit: the ref plus, for {', '.join(f'`{r}`' for r in whole['githubProbeSeeded']) or 'no rule'}, "
              "the rule's own caught example appended to the file it names under `.github/`.", ""]
    for which in RERAILS:
        for name, what in PROBES.items():
            pr = whole[which].get(f"githubProbe_{name}")
            lines.append(f"- {which}: {what}: " + ("not run" if pr is None else
                         f"status {pr['status']}, {pr['pathsScanned']} paths, {pr['rulesLoaded']} rules, {pr['underGithub']} matches under "
                         f"`.github/` {json.dumps(pr['byRule'])}; seeded and not found: {', '.join(pr['seededNotFound']) or 'none'}"))
    return lines + [""]


def md_skipped(doc):
    change = (f"the change from its own base `{doc['ownBase'][:12]}`" if doc.get("ownBase")
              else "the change (every file of the diff)")
    other = ("Rerail built from main scanned them" if doc["rerail"]["main"]["status"] == "completed"
             else "no other Rerail scanned them here")
    lines = ["## Files the published Rerail skipped", "",
             f"It cannot parse these, so its scans left them out; {other}. Each one that {change} touches gives no "
             "verdict, unless the published side could not load main's pack and Rerail built from main scanned it.", ""]
    for s in doc["skipped"]:
        where_ = "; ".join(f"{a['where']}: {one_line(a['why'])}" for a in s["at"])
        lines.append(f"- `{s['path']}` ({where_}): {skipped_verdict(s)}")
    return lines + [""]


def md_differences(diffs):
    if not diffs:
        return ["None: the published Rerail and Rerail built from main report the same findings, classed the same."]
    return ["- " + json.dumps(d) for d in diffs]


def markdown(doc):
    out = [f"# Rules review: {doc['label']}", "",
           f"Ref `{doc['ref'][:12]}`, base `{doc['base'][:12]}` (merge base `{doc['mergeBase'][:12]}`); rules of packs/rerail and the "
           f"complexity pack read at the base, {len(doc['files'])} changed files against the merge base. Published Rerail "
           f"{doc['rerail']['pub']['version']}, Rerail built from main `{doc['main'][:9]}` ({doc['rerail']['main']['version']}).", ""]
    if doc.get("publishedCannotLoad"):
        out += ["**Published side:** cannot load main's pack (the published package is older than the pack's schema), so "
                f"it gives no verdict; the verdict is that of Rerail built from main. Its error: {doc['publishedCannotLoad']}", ""]
    if doc["incomplete"]:
        out += [f"**Incomplete, no verdict:** {'; '.join(doc['incomplete'])}. What follows can miss findings and functions; "
                "the run exits 3.", ""]
    out += md_counts(doc) + [""]
    out += md_skipped(doc) if doc.get("skipped") else []
    for which in RERAILS:
        info = doc["rerail"][which]
        if info["status"] != "completed":
            out.append(f"- {which} scan {info['status']}: {one_line(info['error'])}")
        out.append(f"- {which}: {info['rulesRun']} rules ran {json.dumps(info['rulesByMode'])}; packs/rerail rules that did not run: {', '.join(info['packRulesNotRun']) or 'none'}")
    rows = doc["findings"]
    out += ["", "## New findings", ""] + ([finding_line(r) for r in rows if r["class"] == "NEW"] or ["None."])
    out += ["", "## Existing findings in code the ref edits, by rule", ""] + (grouped([r for r in rows if r["class"] == "EXISTING_TOUCHED"]) or ["None."])
    out += ["", "## Existing findings in a function nested inside one the ref edits (the function itself has no edit), by rule", ""]
    out += grouped([r for r in rows if r["class"] == "EXISTING_INSIDE_EDITED"]) or ["None."]
    out += ["", "## Existing findings elsewhere in the changed files, by rule", ""] + (grouped([r for r in rows if r["class"] == "EXISTING_ELSEWHERE"]) or ["None."])
    out += ["", "## Complexity of each function the ref adds or edits (as the reviewer's complexity pack counts)", ""] + md_complexity(doc["complexity"])
    out += ["", "## Where the two Rerails differ", ""] + md_differences(doc["differences"]) + [""]
    if doc.get("wholeRepository"):
        out += md_whole(doc["wholeRepository"])
    return "\n".join(out) + "\n"



def branch(folder, out_dir, scope_path):
    m = meta(folder)
    files = parse_names(read_lines(os.path.join(folder, "names.txt")))
    with open(os.path.join(folder, "diff.txt"), encoding="utf-8", errors="replace") as fh:
        hunks = parse_hunks(fh.read())
    ref_fns = functions(load(os.path.join(folder, "loc-ref.json")))
    base_fns = functions(load(os.path.join(folder, "loc-base.json")))
    results = {w: load(os.path.join(folder, w, "results.json")) for w in RERAILS}
    packs = rule_packs(*(load(os.path.join(folder, d, "raw", "scan.json")) for d in RERAILS + ("full-pub", "full-main")))
    pack_ids = read_lines(os.path.join(folder, "pack-ids.txt"))
    rows = finding_rows(results, files, hunks, ref_fns, packs)
    info = {w: rerail_info(w, folder, pack_ids) for w in RERAILS}
    skipped = skipped_files(folder)
    locator = {w: locator_info(folder, w, skipped) for w in ("ref", "base")}
    cannot_load = published_cannot_load(info)
    mark_scanned_by_main(folder, skipped, cannot_load)
    gaps = scan_gaps(info) + incomplete(locator) + skipped_gaps(skipped) + full_gaps(folder)
    doc = {"label": m.get("label"), "ref": m.get("ref"), "base": m.get("base"), "mergeBase": m.get("merge_base"),
           "rulesFrom": m.get("base"), "main": m.get("main", ""), "published": m.get("published"),
           "packs": m.get("packs"), "repoPacks": m.get("repo_packs"), "ownBase": m.get("own") or None,
           "files": [{"path": p, **i} for p, i in sorted(files.items())], "rerail": info,
           "skipped": list(skipped.values()),
           "locator": locator, "incomplete": without_pack_gaps(gaps, cannot_load), "publishedCannotLoad": cannot_load,
           "counts": {w: counts(rows, w) for w in RERAILS}, "findings": rows,
           "complexity": complexity_rows(files, hunks, ref_fns, base_fns, load(scope_path, {})),
           "differences": differences(rows, info), "wholeRepository": whole_repository(folder, packs)}
    os.makedirs(out_dir, exist_ok=True)
    with open(os.path.join(out_dir, f"{doc['label']}.json"), "w", encoding="utf-8") as fh:
        json.dump(doc, fh, indent=1)
        fh.write("\n")
    with open(os.path.join(out_dir, f"{doc['label']}.md"), "w", encoding="utf-8") as fh:
        fh.write(markdown(doc))
    report(doc)
    if doc["incomplete"]:
        return 3
    return 1 if any(r["classByRerail"].get("pub") == "NEW" or r["class"] == "NEW" for r in rows) else 0


def report(doc):
    """The branch's line in the host job's log, then one NO VERDICT line per reason it has none: rules-review.sh prints
    those lines when the job ends with 3."""
    c, info = doc["counts"]["pub"], doc["rerail"]
    print(f"{doc['label']}: published {info['pub']['status']}, new {c['newSteer']} steer {c['newLog']} log {c['newComplexity']} complexity, "
          f"existing {c['existingTouched']} touched {c['existingInsideEdited']} inside an edited function {c['existingElsewhere']} elsewhere; "
          f"main-built {info['main']['status']}, {len(doc['differences'])} differences")
    for s in doc.get("skipped") or []:
        by_main = ("; Rerail built from main scanned it and the published side cannot load main's pack: it decides nothing"
                   if s.get("scannedByMain") and s["touchedByChange"] else "")
        print(f"{doc['label']}: the published Rerail skipped {s['path']}, which the change "
              f"{'touches' if s['touchedByChange'] else 'does not touch'}{by_main}: {'; '.join(a['where'] + ': ' + a['why'] for a in s['at'])}")
    if doc.get("publishedCannotLoad"):
        print(PUBLISHED_SIDE)
    for gap in doc["incomplete"]:
        print(f"NO VERDICT {doc['label']}: {gap}")


def main(argv):
    if argv[:1] == ["locator-pack"] and len(argv) == 4:
        locator_pack(*argv[1:])
        return 0
    if argv[:1] == ["unparsed"] and len(argv) >= 3:
        print(unparsed(argv[1], argv[2:]))
        return 0
    if argv[:1] == ["branch"] and len(argv) == 4:
        return branch(*argv[1:])
    print(__doc__, file=sys.stderr)
    return 2


if __name__ == "__main__":
    try:
        code = main(sys.argv[1:])
    except Exception:  # a crash is no verdict: 3, never 1 (a new finding) or 0
        traceback.print_exc()
        code = 3
    sys.exit(code)
