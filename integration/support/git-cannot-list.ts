/**
 * A Git that cannot start for one ask of a daemon's: its listing of the files changed in one checkout
 * (`git ls-files -z --modified --others --exclude-standard`), while a test arms it for that checkout. Every other Git the
 * daemon starts is the machine's. The listing ends as a Git that could not start does: on Windows with status
 * 0xC0000142, elsewhere with the loader's line and exit 127.
 *
 * On Linux the daemon starts Git through the engine's `posix_spawn` (`src/engine/git-start.ts`), which no module of
 * the test can reach, so there, as on macOS, the stand-in is a script named `git` first on the daemon's `PATH`, which
 * Rerail finds as its Git and which runs the machine's for every other ask. On Windows Rerail runs only a `git.exe`,
 * and the daemon starts Git through `node:child_process`, so a module the daemon loads before its entry (`--import`)
 * starts the failing process in place of that one ask.
 */
import { execFileSync } from "node:child_process";
import { chmod, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";

const LISTING = "ls-files -z --modified --others --exclude-standard";
const LOADER_LINE = "git: error while loading shared libraries: libpcre2-8.so.0: cannot open shared object file: No such file or directory";

/** The stand-in elsewhere than Windows: `__STATE__` and `__GIT__` are put in when it is written. */
const SCRIPT = String.raw`#!/bin/sh
state='__STATE__'
if [ -s "$state/arm" ]; then
  case " $* " in
    *" ${LISTING} ")
      folder=""
      previous=""
      for word in "$@"; do
        if [ "$previous" = "-C" ]; then folder=$word; fi
        previous=$word
      done
      if [ "${"$"}{folder##*/}" = "$(cat "$state/arm")" ]; then
        echo failed >> "$state/log"
        echo "${LOADER_LINE}" >&2
        exit 127
      fi
      ;;
  esac
fi
exec '__GIT__' "$@"
`;

/** The stand-in on Windows, loaded into the daemon with `--import`: it reads its folder from `GIT_CANNOT_LIST_STATE`. */
const PRELOAD = String.raw`
import childProcess from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
const state = process.env.GIT_CANNOT_LIST_STATE;
const armed = () => { try { return readFileSync(join(state, "arm"), "utf8"); } catch { return ""; } };
function cannotStart(args) {
  if (!Array.isArray(args) || !args.join(" ").endsWith(" ${LISTING}")) return false;
  const at = args.indexOf("-C");
  const name = armed();
  return name !== "" && at >= 0 && String(args[at + 1]).split(/[\\/]/).filter(Boolean).at(-1) === name;
}
if (state !== undefined) {
  const spawn = childProcess.spawn;
  childProcess.spawn = function (...call) {
    if (!cannotStart(call[1])) return spawn.apply(this, call);
    appendFileSync(join(state, "log"), "failed\n");
    return spawn.call(this, process.execPath, ["-e", "process.exit(3221225794)"], call[2]);
  };
  syncBuiltinESMExports();
}
`;

/** How a test starts its daemon with the stand-in, arms it for a checkout, and counts the listings it failed. */
export interface GitCannotList {
  /** What goes before the daemon's entry on its command line. */
  readonly daemonArgs: readonly string[];
  /** What the daemon's environment adds. */
  readonly daemonEnv: NodeJS.ProcessEnv;
  /** From now on the daemon's listings of `checkout` cannot start Git. */
  arm(checkout: string): Promise<void>;
  /** From now on every listing runs the machine's Git. */
  disarm(): Promise<void>;
  /** How many listings the stand-in has failed. */
  failed(): Promise<number>;
}

/** The stand-in, with its files in a new folder `git-cannot-list` under `folder`; unarmed. */
export async function gitCannotList(folder: string): Promise<GitCannotList> {
  const state = join(folder, "git-cannot-list");
  await mkdir(state, { recursive: true });
  const arm = join(state, "arm");
  const common = {
    arm: async (checkout: string) => { await writeFile(arm, basename(checkout)); },
    disarm: async () => { await rm(arm, { force: true }); },
    failed: async () => (await readFile(join(state, "log"), "utf8").catch(() => "")).split("\n").filter(Boolean).length,
  };
  if (process.platform === "win32") {
    return { ...common, daemonArgs: ["--import", `data:text/javascript,${encodeURIComponent(PRELOAD)}`], daemonEnv: { GIT_CANNOT_LIST_STATE: state } };
  }
  const bin = join(state, "bin");
  await mkdir(bin);
  const git = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
  if ([state, git].some(path => path.includes("'"))) throw new Error(`the Git stand-in cannot quote ${state} or ${git}`);
  await writeFile(join(bin, "git"), SCRIPT.replace("__GIT__", git).replace("__STATE__", state));
  await chmod(join(bin, "git"), 0o755);
  return { ...common, daemonArgs: [], daemonEnv: { PATH: `${bin}:${process.env.PATH ?? ""}` } };
}
