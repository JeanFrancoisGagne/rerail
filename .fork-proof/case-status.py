"""Read a Vitest JSON report: print the status of each named case ('CASE <status>, want <want>: <name>'), then every
failed case of the report ('FAILED <name>'). Exit 0 when each named case has the status it wants (passed, failed or
any), 1 otherwise or when the report cannot be read.

Usage: python3 -I -B case-status.py <report> <want> <name> [<want> <name>]...
"""
import json
import sys


def main(report: str, pairs: list[str]) -> int:
    try:
        with open(report, encoding="utf-8") as handle:
            data = json.load(handle)
    except (OSError, ValueError) as error:
        print(f"CASE no report: {error}")
        return 1
    cases = [case for result in data.get("testResults", []) for case in result.get("assertionResults", [])]
    ok = True
    for want, name in zip(pairs[::2], pairs[1::2]):
        found = [case.get("status", "none") for case in cases if case.get("title") == name]
        status = found[0] if len(found) == 1 else f"found-{len(found)}"
        print(f"CASE {status}, want {want}: {name}")
        ok = ok and (status == want or (want == "any" and len(found) == 1))
    for case in cases:
        if case.get("status") == "failed":
            print(f"FAILED {case.get('fullName', case.get('title'))}")
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main(sys.argv[1], sys.argv[2:]))
