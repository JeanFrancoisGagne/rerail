"""Compares the cases two `vitest list --json` reports name, by full name, and how many times each.

Usage: python3 -I -B cases-compare.py <base.json> <head.json> <expected.txt>
expected.txt: lines `- <name>` (a name only the base lists) and `+ <name>` (only the head). Prints each side's count,
each file's count, and every name whose count differs; exit 0 when the differences are exactly the expected ones.
"""
import json
import sys
from collections import Counter


def load(path):
    rows = json.load(open(path, encoding="utf8"))
    names = Counter(row["name"] for row in rows)
    files = Counter(row["file"].split("/test/", 1)[-1] for row in rows)
    return names, files


base, base_files = load(sys.argv[1])
head, head_files = load(sys.argv[2])
expected = {"-": set(), "+": set()}
for line in open(sys.argv[3], encoding="utf8"):
    if line.strip():
        expected[line[0]].add(line[2:].rstrip("\n"))

print(f"base: {sum(base.values())} cases in {len(base_files)} files; head: {sum(head.values())} cases in {len(head_files)} files")
for side, files in (("base", base_files), ("head", head_files)):
    for file, count in sorted(files.items()):
        print(f"  {side} test/{file}: {count}")
only_base = {name for name in base if base[name] > head[name]}
only_head = {name for name in head if head[name] > base[name]}
for name in sorted(only_base):
    print(f"- {name} (base {base[name]}, head {head[name]})")
for name in sorted(only_head):
    print(f"+ {name} (base {base[name]}, head {head[name]})")
twice = [name for name, count in head.items() if count > 1 and count != base[name]]
ok = only_base == expected["-"] and only_head == expected["+"] and not twice
print("SAME SET but the expected names" if ok else "DIFFERENT: see the names above")
sys.exit(0 if ok else 1)
