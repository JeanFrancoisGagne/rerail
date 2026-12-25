"""Write a copy of the bridge test file in which the parity case's other writer makes b.py shorter than the session saw
it, so a walk holds b.py's change and c.py's removal both to the waiting command's result and takes them in one walk.

Usage: python3 -I -B make-shorter.py <test file> <copy>
"""
import sys

REPLACEMENTS = (
    ('"src/b.py": "x = 1\\n", "src/c.py": "print(1)\\n"', '"src/b.py": "x = 1\\n# a line the change takes out\\n", "src/c.py": "print(1)\\n"'),
    ('await writeFile(b, "x = 1\\ny = helper()\\n");', 'await writeFile(b, "y = helper()\\n");'),
)


def main(source: str, copy: str) -> int:
    with open(source, encoding="utf-8") as handle:
        text = handle.read()
    for old, new in REPLACEMENTS:
        if text.count(old) != 1:
            print(f"make-shorter: {old!r} found {text.count(old)} times, not once")
            return 2
        text = text.replace(old, new)
    with open(copy, "w", encoding="utf-8") as handle:
        handle.write(text)
    print(f"make-shorter: wrote {copy}")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1], sys.argv[2]))
