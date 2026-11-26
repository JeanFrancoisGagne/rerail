/**
 * A Git that gives no answer, for the cases of the places that ask Git and must tell its answers from none: a real
 * process, this Node running a script, started in place of the one Git ask a case arms ({@link GitStandIn}); every
 * other Git is the machine's. A case file mocks `src/engine/child-process.js` with {@link standInStarts}.
 */
import type { spawn as Spawn, spawnSync as SpawnSync } from "node:child_process";

/** The two starts of a process the stand-in takes the place of, as `src/engine/child-process.ts` gives them. */
interface Starts {
  readonly spawn: typeof Spawn;
  readonly spawnSync: typeof SpawnSync;
}

/**
 * How the stand-in ends: `never-ran` as a Git that could not start (Windows' status 0xC0000142; on Linux the loader's
 * exit 127, with its line); `killed` ended by a signal (on Windows, which has no signals, its kill ends a process with
 * exit status 1).
 */
export type StandInEnding = "never-ran" | "killed";

/**
 * The ask the stand-in takes the place of: the Git whose arguments end with `ask` once `after` such asks have run as
 * themselves, and how it ends.
 */
export interface GitStandIn {
  ending: StandInEnding | undefined;
  ask: readonly string[];
  after: number;
}

const SCRIPT = String.raw`
const ending = process.argv[1];
if (ending === "never-ran" && process.platform === "win32") process.exit(3221225794);
if (ending === "never-ran") {
  process.stderr.write("git: error while loading shared libraries: libpcre2-8.so.0: cannot open shared object file: No such file or directory\n");
  process.exit(127);
}
if (ending === "killed") process.kill(process.pid, "SIGKILL");
`;

/** What the failure of an ask that ended so says, after the question: the status in decimal and hex, or none. */
export const SAID: Readonly<Record<StandInEnding, RegExp>> = {
  "never-ran": process.platform === "win32"
    ? /: exit status 3221225794 \(0xC0000142\), signal none, stderr: nothing$/u
    : /: exit status 127 \(0x0000007F\), signal none, stderr: git: error while loading shared libraries: /u,
  killed: process.platform === "win32" ? /: exit status 1 \(0x00000001\), signal none, stderr: nothing$/u : /: no exit status \(.*\), signal SIGKILL, stderr: nothing$/u,
};

/**
 * The endings that are no answer to an ask whose own answers are `answers`: on Windows a kill's exit status 1 is one
 * of them where Git gives 1 for an answer, as for `rev-parse --verify --quiet`.
 */
export function noAnswerEndings(answers: readonly number[] = []): StandInEnding[] {
  return process.platform === "win32" && answers.includes(1) ? ["never-ran"] : ["never-ran", "killed"];
}

function endsWith(args: readonly string[], ask: readonly string[]): boolean {
  return ask.length > 0 && args.length >= ask.length && ask.every((word, index) => args[args.length - ask.length + index] === word);
}

/** `spawn` and `spawnSync` of `actual` that start the stand-in in place of the one ask `standIn` arms, once. */
export function standInStarts(actual: Starts, standIn: GitStandIn): Starts {
  const started = (file: string, args: readonly string[]): [string, string[]] => {
    const ending = standIn.ending;
    if (ending === undefined || !endsWith(args, standIn.ask)) return [file, [...args]];
    standIn.after -= 1;
    if (standIn.after >= 0) return [file, [...args]];
    standIn.ending = undefined;
    return [process.execPath, ["-e", SCRIPT, "--", ending]];
  };
  const spawn = ((file: string, args: readonly string[], options: object) => actual.spawn(...started(file, args), options)) as typeof actual.spawn;
  const spawnSync = ((file: string, args: readonly string[], options: object) => actual.spawnSync(...started(file, args), options)) as typeof actual.spawnSync;
  return { spawn, spawnSync };
}
