"""Reads names on stdin, one a line; prints each as a regular expression that matches it literally."""
import re
import sys

for line in sys.stdin:
    name = line.rstrip("\n")
    if name:
        print(re.escape(name))
