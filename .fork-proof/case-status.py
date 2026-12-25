"""Print the status of the one case whose title is <name> in a Vitest JSON report, and how many failure messages it
holds (one a failed round, with --repeats): "passed 0", "failed 5", or "none 0" when the report lacks it.

Usage: python3 -I -B case-status.py <report> <name>
"""
import json
import sys


def main(report: str, name: str) -> str:
    try:
        with open(report, encoding="utf-8") as handle:
            data = json.load(handle)
    except (OSError, ValueError):
        return "no-report 0"
    found = [case for result in data.get("testResults", []) for case in result.get("assertionResults", []) if case.get("title") == name]
    if len(found) != 1:
        return f"found-{len(found)} 0"
    return f"{found[0].get('status', 'none')} {len(found[0].get('failureMessages') or [])}"


if __name__ == "__main__":
    print(main(sys.argv[1], sys.argv[2]))
