"""Each test file's time in vitest JSON reports (endTime - startTime of the file), one column a report, and the median.

usage: cost-table.py <report.json>...
"""
import json
import os
import statistics
import sys


def file_times(report_path: str) -> dict[str, int]:
    with open(report_path, encoding="utf-8") as report:
        data = json.load(report)
    return {os.path.basename(result["name"]): int(result["endTime"] - result["startTime"]) for result in data.get("testResults", [])}


def main() -> int:
    reports = [file_times(path) for path in sys.argv[1:]]
    names = sorted({name for report in reports for name in report})
    print("file\t" + "\t".join(f"run{index + 1}_ms" for index in range(len(reports))) + "\tmedian_ms")
    for name in names:
        times = [report[name] for report in reports if name in report]
        print(f"{name}\t" + "\t".join(str(time) for time in times) + f"\t{round(statistics.median(times))}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
