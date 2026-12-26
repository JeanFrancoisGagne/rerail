"""Runs the real Git for one `cat-file --batch*` call and appends one JSON line to JUMPS_GIT_LOG: when it began and
ended (epoch ms), the batch form, how many questions (input lines) and bytes went in, how many bytes came out, Git's
exit code, the folder it ran in, and the shape of its questions: whether the first one reads `<commit>:./<path>`, and
how many distinct commits and paths the first 4 MiB of questions name. Input and output pass through unchanged,
streamed and flushed chunk by chunk: the stand-in holds one chunk at a time, never the whole input."""
import json
import os
import re
import signal
import subprocess
import sys
import threading
import time

REAL = os.environ.get("JUMPS_REAL_GIT", "/usr/bin/git")
LOG = os.environ["JUMPS_GIT_LOG"]
SHAPE_BYTES = 4 << 20
ROOT_TREE = re.compile(rb"^([0-9a-f]{40}|[0-9a-f]{64}):\./$")
TIP_PATH = re.compile(rb"^([0-9a-f]{40}|[0-9a-f]{64}):\./(.*)$")


def main() -> int:
    args = sys.argv[1:]
    began = time.time()
    child = subprocess.Popen([REAL, *args], stdin=subprocess.PIPE, stdout=subprocess.PIPE)
    counted = {"in": 0, "lines": 0, "out": 0, "first": None, "tips": set(), "paths": set(), "shaped": 0, "inEnded": None}
    form = next((a for a in args if a.startswith("--batch")), "")
    folder = args[args.index("-C") + 1] if "-C" in args else os.getcwd()

    def shape(chunk: bytes) -> None:
        if counted["shaped"] >= SHAPE_BYTES:
            return
        counted["shaped"] += len(chunk)
        for line in chunk.split(b"\n"):
            if counted["first"] is None and line:
                counted["first"] = "commit:./path" if TIP_PATH.match(line) else "tree:./" if ROOT_TREE.match(line) else ("blob id" if re.match(rb"^[0-9a-f]{40,64}$", line) else "other")
            m = TIP_PATH.match(line)
            if m:
                counted["tips"].add(m.group(1))
                counted["paths"].add(m.group(2))

    def feed() -> None:
        stdin = sys.stdin.buffer
        try:
            while True:
                chunk = stdin.read1(1 << 16) if hasattr(stdin, "read1") else stdin.read(1 << 16)
                if not chunk:
                    break
                counted["in"] += len(chunk)
                counted["lines"] += chunk.count(b"\n")
                shape(chunk)
                # Flushed at once: a caller that writes its next questions only once Git answered these (one part
                # at a time) would otherwise wait on questions left in this buffer until its time limit.
                child.stdin.write(chunk)
                child.stdin.flush()
        except BrokenPipeError:
            pass
        finally:
            counted["inEnded"] = round(time.time() * 1000)
            try:
                child.stdin.close()
            except BrokenPipeError:
                pass

    def record(code: int) -> None:
        line = {
            "began": round(began * 1000), "ended": round(time.time() * 1000), "inEnded": counted["inEnded"], "form": form.split("=")[0],
            "questions": counted["lines"], "inBytes": counted["in"], "outBytes": counted["out"], "code": code, "cwd": folder,
            "first": counted["first"], "tipsSeen": len(counted["tips"]), "pathsSeen": len(counted["paths"]), "ppid": os.getppid(),
        }
        with open(LOG, "a", encoding="utf8") as handle:
            handle.write(json.dumps(line) + "\n")

    def ended(signum: int, _frame: object) -> None:
        child.kill()
        record(-signum)
        os._exit(128 + signum)

    signal.signal(signal.SIGTERM, ended)
    signal.signal(signal.SIGINT, ended)
    writer = threading.Thread(target=feed, daemon=True)
    writer.start()
    out = sys.stdout.buffer
    while True:
        chunk = child.stdout.read1(1 << 16)
        if not chunk:
            break
        counted["out"] += len(chunk)
        try:
            out.write(chunk)
            out.flush()
        except BrokenPipeError:
            break
    code = child.wait()
    writer.join(timeout=5)
    record(code)
    return code


if __name__ == "__main__":
    sys.exit(main())
