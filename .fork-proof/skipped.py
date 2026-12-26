"""A Windows-only selection on Linux must name one skipped case, not an empty selection."""
import json
import re
import sys
from pathlib import Path

report = json.loads(Path(sys.argv[1]).read_text(encoding="utf-8"))
rows = [row for suite in report["testResults"] for row in suite["assertionResults"]]
selected = [row for row in rows if re.search(sys.argv[2], row["fullName"])]
if len(selected) != 1 or any(row["status"] not in ("pending", "skipped") for row in rows):
    raise SystemExit("Expected exactly one Windows-only name and no executed case")
print("Skipped on Linux, not a Windows result:", selected[0]["fullName"])
