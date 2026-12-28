"""Reads one process's memory from /proc while it lives, for the scene (scene.mjs starts it with the daemon's pid).

    python3 -I -B sampler.py <pid> <out file>

Lines, tab-separated, epoch ms second:
  S  every 250 ms: VmRSS RssAnon RssFile RssShmem VmSwap Threads (kB)
  R  every 1 s:    smaps_rollup as JSON (kB): Rss Pss Private_Clean Private_Dirty Shared_Clean Shared_Dirty Anonymous Swap
  T  every 1 s:    CPU ticks of the process's threads summed by thread name, and each child's name, rss (kB) and ticks
  P  every 2 s:    the 14 mappings that hold most resident memory, by path ([anon] for unnamed), as JSON [path, rss, anon]
It ends when the process does, or on SIGTERM."""
import json
import os
import re
import signal
import sys
import time

STOP = False


def stop(_sig, _frame):
    global STOP
    STOP = True


def status(pid):
    out = {}
    with open(f"/proc/{pid}/status", encoding="utf8") as handle:
        for line in handle:
            key, _, rest = line.partition(":")
            if key in ("VmRSS", "RssAnon", "RssFile", "RssShmem", "VmSwap", "Threads"):
                out[key] = int(rest.split()[0])
    return out


def rollup(pid):
    out = {}
    with open(f"/proc/{pid}/smaps_rollup", encoding="utf8") as handle:
        for line in handle:
            m = re.match(r"^(\w+):\s+(\d+) kB", line)
            if m and m.group(1) in ("Rss", "Pss", "Private_Clean", "Private_Dirty", "Shared_Clean", "Shared_Dirty", "Anonymous", "Swap"):
                out[m.group(1)] = int(m.group(2))
    return out


def ticks_of(stat_text):
    fields = stat_text[stat_text.rfind(")") + 2:].split(" ")
    return int(fields[11]) + int(fields[12])


def threads(pid):
    by_name = {}
    for task in os.listdir(f"/proc/{pid}/task"):
        try:
            with open(f"/proc/{pid}/task/{task}/comm", encoding="utf8") as handle:
                name = re.sub(r"\d+", "#", handle.read().strip())
            with open(f"/proc/{pid}/task/{task}/stat", encoding="utf8") as handle:
                by_name[name] = by_name.get(name, 0) + ticks_of(handle.read())
        except OSError:
            continue
    return by_name


def children(pid):
    kids = []
    for task in os.listdir(f"/proc/{pid}/task"):
        try:
            with open(f"/proc/{pid}/task/{task}/children", encoding="utf8") as handle:
                kids.extend(handle.read().split())
        except OSError:
            continue
    out = {}
    for kid in kids:
        try:
            with open(f"/proc/{kid}/comm", encoding="utf8") as handle:
                comm = handle.read().strip()
            with open(f"/proc/{kid}/stat", encoding="utf8") as handle:
                ticks = ticks_of(handle.read())
            out[kid] = [comm, status(kid).get("VmRSS", 0), ticks]
        except OSError:
            continue
    return out


def mappings(pid):
    sizes = {}
    name = None
    with open(f"/proc/{pid}/smaps", encoding="utf8") as handle:
        for line in handle:
            if re.match(r"^[0-9a-f]+-[0-9a-f]+ ", line):
                parts = line.split(None, 5)
                name = parts[5].strip() if len(parts) > 5 else "[anon]"
                name = re.sub(r"^\[stack:\d+\]$", "[stack]", name)
                sizes.setdefault(name, [0, 0])
            elif line.startswith("Rss:") and name is not None:
                sizes[name][0] += int(line.split()[1])
            elif line.startswith("Anonymous:") and name is not None:
                sizes[name][1] += int(line.split()[1])
    top = sorted(sizes.items(), key=lambda kv: -kv[1][0])[:14]
    return [[path[-90:], rss, anon] for path, (rss, anon) in top]


def main():
    pid = int(sys.argv[1])
    out = open(sys.argv[2], "a", encoding="utf8", buffering=1)
    signal.signal(signal.SIGTERM, stop)
    n = 0
    while not STOP:
        now = round(time.time() * 1000)
        try:
            s = status(pid)
            out.write(f"S\t{now}\t{s.get('VmRSS', 0)}\t{s.get('RssAnon', 0)}\t{s.get('RssFile', 0)}\t{s.get('RssShmem', 0)}\t{s.get('VmSwap', 0)}\t{s.get('Threads', 0)}\n")
            if n % 4 == 0:
                out.write(f"R\t{now}\t{json.dumps(rollup(pid))}\n")
                out.write(f"T\t{now}\t{json.dumps({'threads': threads(pid), 'children': children(pid)})}\n")
            if n % 8 == 0:
                out.write(f"P\t{now}\t{json.dumps(mappings(pid))}\n")
        except (OSError, ValueError, IndexError):
            if not os.path.exists(f"/proc/{pid}"):
                break
        n += 1
        time.sleep(max(0.0, 0.25 - (time.time() * 1000 - now) / 1000))
    out.close()
    return 0


if __name__ == "__main__":
    sys.exit(main())
