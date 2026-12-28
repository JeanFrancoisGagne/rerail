"""Reads a process and every process under it from /proc once a second, while it lives.

    python3 -I -B tree.py <pid> <out file>

One line a second, tab-separated: C, epoch ms, then JSON {"daemon": [rss kB, CPU ticks], "kids": {pid: [name, rss kB,
CPU ticks, the program's file name]}} for every process under <pid>, children's children included. It ends when the
process does, or on SIGTERM."""
import json
import os
import signal
import sys
import time

STOP = False


def stop(_sig, _frame):
    global STOP
    STOP = True


def stat_of(pid):
    with open(f"/proc/{pid}/stat", encoding="utf8") as handle:
        text = handle.read()
    fields = text[text.rfind(")") + 2:].split(" ")
    return int(fields[1]), int(fields[11]) + int(fields[12])


def rss_of(pid):
    with open(f"/proc/{pid}/status", encoding="utf8") as handle:
        for line in handle:
            if line.startswith("VmRSS:"):
                return int(line.split()[1])
    return 0


def tag_of(pid):
    with open(f"/proc/{pid}/cmdline", "rb") as handle:
        args = handle.read().split(b"\0")
    pick = args[1] if len(args) > 1 and args[1] and not args[1].startswith(b"-") else args[0]
    return os.path.basename(pick.decode("utf8", "replace"))[:48]


def sample(root):
    parents = {}
    for name in os.listdir("/proc"):
        if name.isdigit():
            try:
                parents[name] = stat_of(name)[0]
            except (OSError, ValueError, IndexError):
                continue
    under = {str(root)}
    grew = True
    while grew:
        grew = False
        for pid, ppid in parents.items():
            if pid not in under and str(ppid) in under:
                under.add(pid)
                grew = True
    kids = {}
    for pid in under - {str(root)}:
        try:
            with open(f"/proc/{pid}/comm", encoding="utf8") as handle:
                comm = handle.read().strip()
            kids[pid] = [comm, rss_of(pid), stat_of(pid)[1], tag_of(pid)]
        except (OSError, ValueError, IndexError):
            continue
    return {"daemon": [rss_of(root), stat_of(root)[1]], "kids": kids}


def main():
    pid = int(sys.argv[1])
    out = open(sys.argv[2], "a", encoding="utf8", buffering=1)
    signal.signal(signal.SIGTERM, stop)
    while not STOP and os.path.exists(f"/proc/{pid}"):
        now = round(time.time() * 1000)
        try:
            out.write(f"C\t{now}\t{json.dumps(sample(pid))}\n")
        except (OSError, ValueError, IndexError):
            pass
        time.sleep(max(0.0, 1.0 - (time.time() * 1000 - now) / 1000))
    out.close()
    return 0


if __name__ == "__main__":
    sys.exit(main())
