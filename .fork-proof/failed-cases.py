"""Prints the full name of each failed case in a Vitest JSON report, one a line.

Usage: python3 -I -B failed-cases.py <report>
"""
import json
import sys


def main(path):
    with open(path, encoding="utf-8") as handle:
        report = json.load(handle)
    for result in report.get("testResults", []):
        for case in result.get("assertionResults", []):
            if case.get("status") == "failed":
                print(case.get("fullName") or case.get("title"))


if __name__ == "__main__":
    main(sys.argv[1])
