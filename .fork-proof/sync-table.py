"""Reads a shim log (S lines between B and E case marks) and vitest's JSON report; prints one row per case: its file,
its name, its status, its time in ms, its syncs with what each synced, and its time with each sync <late> ms later.

usage: sync-table.py <sync log> <json report> <late ms> [--over <ms>]
With --over, prints only the rows whose time with the late syncs is past <ms>, as file TAB name.
"""
import json
import os
import sys
from collections import Counter, defaultdict


def kind(path: str) -> str:
    for suffix, name in (("-wal", "wal"), ("-journal", "journal"), ("-shm", "shm")):
        if path.endswith(suffix):
            return name
    if os.path.splitext(path)[1] in (".sqlite", ".db", ".sqlite3"):
        return "db"
    if os.path.isdir(path) or os.path.splitext(path)[1] == "":
        return "dir"
    return "other"


def read_syncs(log_path: str) -> tuple[dict, Counter]:
    per_case: dict = defaultdict(Counter)
    outside: Counter = Counter()
    current = None
    with open(log_path, encoding="utf-8", errors="replace") as log:
        for line in log:
            parts = line.rstrip("\n").split("\t")
            if parts[0] == "B" and len(parts) == 3:
                current = (parts[1], parts[2])
                per_case[current]  # a case with no sync still has a row
            elif parts[0] == "E":
                current = None
            elif parts[0] == "S":
                (per_case[current] if current else outside)[kind(parts[1] if len(parts) > 1 else "")] += 1
    return per_case, outside


def read_report(report_path: str) -> dict:
    with open(report_path, encoding="utf-8") as report:
        data = json.load(report)
    cases = {}
    for result in data.get("testResults", []):
        for case in result.get("assertionResults", []):
            name = " > ".join([*case.get("ancestorTitles", []), case["title"]])
            cases[(result["name"], name)] = (case.get("status", "?"), case.get("duration") or 0)
    return cases


def main() -> int:
    log_path, report_path, late = sys.argv[1], sys.argv[2], int(sys.argv[3])
    over = int(sys.argv[5]) if len(sys.argv) > 5 and sys.argv[4] == "--over" else None
    per_case, outside = read_syncs(log_path)
    report = read_report(report_path)
    rows = []
    def same(case: str, name: str) -> bool:  # a mark names the case's suites as the report does, or one fewer or more
        return case == name or case.endswith(" > " + name) or name.endswith(" > " + case)

    for (path, name), (status, duration) in report.items():
        syncs = next((counts for (file, case), counts in per_case.items() if same(case, name) and path.endswith(file)), Counter())
        total = sum(syncs.values())
        rows.append((path, name, status, round(duration), total, syncs, round(duration) + total * late))
    rows.sort(key=lambda row: -row[6])
    if over is not None:
        for path, name, *_rest, with_late in rows:
            if with_late > over:
                print(f"{path}\t{name}")
        return 0
    print(f"# syncs outside any case: {sum(outside.values())} {dict(outside)}")
    print(f"file\tcase\tstatus\tms\tsyncs\twhat\tms_with_{late}_late")
    for path, name, status, duration, total, syncs, with_late in rows:
        what = " ".join(f"{key}={value}" for key, value in sorted(syncs.items()))
        print(f"{os.path.relpath(path)}\t{name}\t{status}\t{duration}\t{total}\t{what}\t{with_late}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
