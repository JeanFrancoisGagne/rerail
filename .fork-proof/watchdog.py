"""Stops this probe's own Rerail daemons before they pass the probe's memory cap.

    python3 -B watchdog.py <probe home folder> <cap MiB> <log file>

Every 100 ms it looks for processes running Rerail's daemon entry (`daemon-entry.js` in their command line) whose
working folder is under the probe's home folder, the only daemons this probe starts, and SIGKILLs one whose resident
memory reaches the cap, writing one line to the log: epoch ms, pid, resident MiB. It ends when its parent does."""
import os
import signal
import sys
import time


def rss_mib(pid: str) -> int:
    with open(f"/proc/{pid}/status", encoding="utf8") as handle:
        for line in handle:
            if line.startswith("VmRSS:"):
                return int(line.split()[1]) // 1024
    return 0


def ours(pid: str, home: str) -> bool:
    try:
        with open(f"/proc/{pid}/cmdline", "rb") as handle:
            if b"daemon-entry" not in handle.read():
                return False
        cwd = os.path.realpath(os.readlink(f"/proc/{pid}/cwd"))
        return os.path.commonpath((home, cwd)) == home
    except OSError:
        return False


def main() -> int:
    home = os.path.realpath(sys.argv[1])
    cap = int(sys.argv[2])
    log = sys.argv[3]
    if cap == 0:
        # On interruption, stop only a daemon still running in this fixture, before its home goes away.
        left = [pid for pid in os.listdir('/proc') if pid.isdigit() and ours(pid, home)]
        for pid in left:
            if ours(pid, home):
                try:
                    os.kill(int(pid), signal.SIGKILL)
                except ProcessLookupError:
                    pass
        if left:
            print('Forced cleanup of fixture daemon:', *left, file=sys.stderr)
            return 1
        return 0
    parent = os.getppid()
    known: set[str] = set()
    last_scan = 0.0
    while os.getppid() == parent:
        now = time.time()
        if now - last_scan >= 1.0:
            known = {pid for pid in os.listdir("/proc") if pid.isdigit() and ours(pid, home)}
            last_scan = now
        for pid in list(known):
            try:
                rss = rss_mib(pid)
            except OSError:
                known.discard(pid)
                continue
            if rss >= cap and ours(pid, home):
                try:
                    os.kill(int(pid), signal.SIGKILL)
                except ProcessLookupError:
                    known.discard(pid)
                    continue
                with open(log, "a", encoding="utf8") as handle:
                    handle.write(f"{round(time.time() * 1000)}\t{pid}\t{rss}\n")
                known.discard(pid)
        time.sleep(0.1)
    return 0


if __name__ == "__main__":
    sys.exit(main())
