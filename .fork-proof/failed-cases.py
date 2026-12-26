"""Prints each failed case of a vitest JSON report, one line a case: its file and its full name. Usage: failed-cases.py <report>"""
import json
import sys

with open(sys.argv[1], encoding="utf8") as handle:
    report = json.load(handle)
for result in report.get("testResults", []):
    name = result.get("name", "?").split("/test/", 1)[-1]
    if result.get("status") == "failed" and not result.get("assertionResults"):
        print(f"test/{name}: the file failed: {result.get('message', '')[:300]}")
    for case in result.get("assertionResults", []):
        if case.get("status") == "failed":
            print(f"test/{name}: {case.get('fullName')}")
