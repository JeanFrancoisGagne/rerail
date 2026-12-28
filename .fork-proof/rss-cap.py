"""Stops one process at a resident-memory cap: python3 -I -B rss-cap.py <pid> <cap MiB>.

Reads /proc/<pid>/status every 100 ms and SIGKILLs the process once VmRSS reaches the cap, printing one line. Ends when
the process does."""
import os
import signal
import sys
import time


def main() -> int:
    pid = int(sys.argv[1])
    cap = int(sys.argv[2])
    while True:
        try:
            with open(f"/proc/{pid}/status", encoding="utf8") as handle:
                rss = next((int(line.split()[1]) // 1024 for line in handle if line.startswith("VmRSS:")), 0)
        except OSError:
            return 0
        if rss >= cap:
            os.kill(pid, signal.SIGKILL)
            print(f"rss-cap: killed {pid} at {rss} MiB", file=sys.stderr)
            return 1
        time.sleep(0.1)


if __name__ == "__main__":
    sys.exit(main())
