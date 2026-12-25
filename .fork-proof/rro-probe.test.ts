/**
 * PROBE, not for the repository: a repository with W checkouts (the main one and W-1 linked worktrees) of F Python
 * files each, S sessions of the built hook in the first S checkouts, and another process (a factory's landing) moving
 * M files in one more worktree with Git every 40 s: `git merge --ff-only next`, then `git reset --hard main`. Two
 * worktrees get a file written each second, as test runs write them, so the shared walk runs all the time. Layout
 * `cmd`: each session runs a 30 s shell command (PreToolUse Bash, then PostToolUse 30 s later) and makes one Write call
 * a second for 6 s between commands, the sessions 8 s apart; `free`: no command, a Write call a second. A preload
 * (rro-preload.cjs) reads the daemon's CPU time, event-loop delay and profile from the first tick to the last and,
 * with count on, counts the reread's work. One PROBE line of JSON per case.
 */
import { execFile, execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync, copyFileSync } from "node:fs";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { text } from "node:stream/consumers";
import { promisify } from "node:util";
import { describe, it } from "vitest";
import { setUpTestRepository } from "../test/support/repository-rules.js";

const PACKAGE_ROOT = resolve(".");
const DIST = join(PACKAGE_ROOT, process.env.RRO_DIST ?? "dist");
const CLI = join(DIST, "cli", "cli.js");
const HOOK = [join(DIST, "harness", "hook-launcher.js"), process.execPath, join(DIST, "hosts", "claude", "claude-hook.js")];
const PRELOAD = join(PACKAGE_ROOT, "integration", "rro-preload.cjs");
const GIT = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
const OUT = process.env.RRO_OUT;
const OWN = process.env.RRO_OWN === "1";
const base = realpathSync(mkdtempSync(join(tmpdir(), "rro-")));

interface Case { name: string; worktrees: number; files: number; moved: number; sessions: number; count: boolean; layout: string; seconds: number }
interface Place { root: string; repo: string; env: NodeJS.ProcessEnv }

async function run(env: NodeJS.ProcessEnv, file: string, args: readonly string[], cwd: string): Promise<{ code: number; stdout: string }> {
  try {
    const { stdout } = await promisify(execFile)(file, [...args], { cwd, env, maxBuffer: 1 << 26 });
    return { code: 0, stdout };
  } catch (error) {
    const failed = error as { code?: number; stdout?: string };
    return { code: typeof failed.code === "number" ? failed.code : -1, stdout: failed.stdout ?? "" };
  }
}
const git = (p: Place, args: readonly string[], cwd = p.repo) => run(p.env, GIT, ["-c", "user.name=R", "-c", "user.email=r@example.invalid", ...args], cwd);
const rerail = (p: Place, args: readonly string[], cwd: string, env = p.env) => run(env, process.execPath, [CLI, ...args], cwd);

async function hook(p: Place, folder: string, input: Record<string, unknown>): Promise<number> {
  const began = Date.now();
  const child = spawn(process.execPath, HOOK, { cwd: folder, env: { ...p.env, CLAUDE_PROJECT_DIR: folder }, stdio: ["pipe", "pipe", "pipe"] });
  child.stdin.end(JSON.stringify({ cwd: folder, ...input }));
  await Promise.all([text(child.stdout), text(child.stderr), once(child, "close")]);
  return Date.now() - began;
}

interface Session { folder: string; id: string; index: number }

async function writeCall(p: Place, s: Session, tick: number): Promise<number[]> {
  const file = join(s.folder, "src", "notes", `note_${tick}.py`);
  const content = `def note_${tick}():\n    return ${tick}\n`;
  const common = { session_id: s.id, tool_name: "Write", tool_use_id: `toolu_${s.id}_${tick}`, tool_input: { file_path: file, content } };
  const pre = await hook(p, s.folder, { ...common, hook_event_name: "PreToolUse" });
  writeFileSync(file, content);
  const post = await hook(p, s.folder, { ...common, hook_event_name: "PostToolUse", tool_response: { type: "create", filePath: file, content } });
  return [pre, post];
}

function shell(s: Session, round: number, event: "PreToolUse" | "PostToolUse"): Record<string, unknown> {
  const common = { session_id: s.id, tool_name: "Bash", tool_use_id: `toolu_${s.id}_cmd${round}`, tool_input: { command: "npm test" } };
  return event === "PreToolUse" ? { ...common, hook_event_name: event } : { ...common, hook_event_name: event, tool_response: { stdout: "", stderr: "", interrupted: false } };
}

/** Layout `laptop`: each session's commands last these seconds in turn, from its own place in the list, 6 s of Write calls between. */
const LAPTOP_COMMANDS = [1, 20, 60, 5, 40, 10, 30, 3];
/** Layout `laptop`: the files each landing moves in turn, its merge and its reset 30 s apart: 20, 200 and 80 files a minute. */
const LAPTOP_MOVES = [10, 100, 40];

/** Layout `laptop`: whether session `index` runs a command at each tick, the sessions 7 s apart. */
function laptopSchedule(index: number, ticks: number): boolean[] {
  const schedule: boolean[] = Array<boolean>(index * 7).fill(false);
  for (let at = index; schedule.length < ticks; at += 1) {
    schedule.push(...Array<boolean>(LAPTOP_COMMANDS[at % LAPTOP_COMMANDS.length]!).fill(true), ...Array<boolean>(6).fill(false));
  }
  return schedule;
}
const LAPTOP = Array.from({ length: 8 }, (_, index) => laptopSchedule(index, 600));

/** Whether session `index` runs a command at `tick`: layout cmd, 30 s of every 36, the sessions 8 s apart; layout laptop, `LAPTOP`. */
const inCommand = (c: Case, index: number, tick: number): boolean =>
  c.layout === "laptop" ? LAPTOP[index]?.[tick] === true : c.layout === "cmd" && (tick + 8 * index) % 36 < 30;

/** The Git step of the landing at `tick`, if one falls there: layout laptop every 30 s (`LAPTOP_MOVES`), else every 40 s. */
function landingStep(c: Case, tick: number, moves: number): string[] | undefined {
  const every = c.layout === "laptop" ? 30 : 40;
  if (tick % every !== 10) return undefined;
  if (moves % 2 === 1) return ["reset", "-q", "--hard", "main"];
  const branch = c.layout === "laptop" ? `next${LAPTOP_MOVES[(moves / 2) % LAPTOP_MOVES.length]}` : "next";
  return ["merge", "-q", "--ff-only", branch];
}

function writeFiles(folder: string, files: number, line: string): void {
  for (let index = 0; index < files; index += 1) {
    const sub = join(folder, `p${String(Math.floor(index / 100)).padStart(2, "0")}`);
    if (index % 100 === 0) mkdirSync(sub, { recursive: true });
    writeFileSync(join(sub, `m${index}.py`), `def f${index}(v):\n    return v + ${index}\n${line}`);
  }
}

/** Busy, idle and named functions' inclusive time of the profile (each sample counted once per name on its stack). */
function readProfile(file: string): Record<string, number> {
  const profile = JSON.parse(readFileSync(file, "utf8")) as { nodes: Array<{ id: number; callFrame: { functionName: string }; children?: number[] }>; samples: number[]; timeDeltas: number[] };
  const names = new Map<number, string>();
  const parent = new Map<number, number>();
  for (const node of profile.nodes) {
    names.set(node.id, node.callFrame.functionName);
    for (const child of node.children ?? []) parent.set(child, node.id);
  }
  const wanted = ["#rereadMissingTexts", "#readLocatedSource", "#realPathInPlace", "acceptsPath", "physicalPath", "#worktreeTake", "#applyTake", "#scanWorktree", "(garbage collector)"];
  const ms: Record<string, number> = { total: 0, idle: 0, reread: 0 };
  for (const name of wanted) ms[name] = 0;
  const stacks = new Map<number, Set<string>>();
  profile.samples.forEach((id, index) => {
    const dt = (profile.timeDeltas[index] ?? 0) / 1000;
    let on = stacks.get(id);
    if (on === undefined) {
      on = new Set();
      for (let at: number | undefined = id; at !== undefined; at = parent.get(at)) on.add(names.get(at)!);
      stacks.set(id, on);
    }
    ms.total! += dt;
    if (names.get(id) === "(idle)") ms.idle! += dt;
    for (const name of wanted) if (on.has(name)) ms[name]! += dt;
    // The reread and the reads it starts, each sample once (a read of a source outside a reread counts too).
    if (on.has("#rereadMissingTexts") || on.has("#readLocatedSource")) ms.reread! += dt;
  });
  return Object.fromEntries(Object.entries(ms).map(([key, value]) => [key, Math.round(value)]));
}

function waitFile(path: string, seconds: number): boolean {
  const until = Date.now() + seconds * 1000;
  while (!existsSync(path) && Date.now() < until) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 250);
  return existsSync(path);
}

const stats = (values: number[]) => {
  const sorted = [...values].sort((a, b) => a - b);
  const at = (q: number) => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * q))] ?? 0;
  return { n: sorted.length, p50: at(0.5), p95: at(0.95), max: sorted.at(-1) ?? 0, over1s: sorted.filter(v => v > 1000).length, over2s: sorted.filter(v => v > 2000).length };
};

async function setUp(c: Case, p: Place, home: string): Promise<{ folders: string[]; mover: string; pulses: string[] }> {
  mkdirSync(p.repo, { recursive: true });
  writeFileSync(join(p.repo, "pyproject.toml"), "[project]\nname = \"app\"\nversion = \"0.1.0\"\n");
  writeFileSync(join(p.repo, ".gitignore"), "work/\n");
  writeFiles(join(p.repo, "src"), c.files, "");
  await git(p, ["init", "-q", "-b", "main"]);
  await git(p, ["add", "."]);
  await git(p, ["commit", "-q", "-m", "base"]);
  for (const moved of c.layout === "laptop" ? LAPTOP_MOVES : [c.moved]) {
    await git(p, ["switch", "-q", "-c", c.layout === "laptop" ? `next${moved}` : "next", "main"]);
    writeFiles(join(p.repo, "src"), moved, "# landed\n");
    await git(p, ["commit", "-q", "-am", "next"]);
    await git(p, ["switch", "-q", "main"]);
  }
  const folders = [p.repo];
  for (let index = 1; index < c.worktrees; index += 1) {
    const folder = join(p.root, `w${index}`);
    await git(p, ["worktree", "add", "-q", "--detach", folder, "main"]);
    folders.push(folder);
  }
  process.env.RERAIL_HOME = home;
  setUpTestRepository(p.repo, { packs: ["complexity"] }, join(home, "rerail.sqlite"));
  // RRO_OWN: Git moves the files in the folder the first two sessions share.
  const mover = OWN ? folders[1]! : folders[c.sessions]!;
  return { folders, mover, pulses: [join(folders[c.sessions + 1]!, "src", "pulse_a.py"), join(folders[c.sessions + 2]!, "src", "pulse_b.py")] };
}

async function probe(c: Case): Promise<void> {
  const root = join(base, c.name);
  const home = join(root, "home");
  const probeDir = join(root, "probe");
  for (const folder of [home, probeDir]) mkdirSync(folder, { recursive: true });
  const env = { ...process.env, BROWSER: "none", RERAIL_HOME: home };
  const p: Place = { root, repo: join(root, "app"), env };
  const out: Record<string, unknown> = { probe: c.name, dist: process.env.RRO_DIST ?? "dist", ...c };
  try {
    const { folders, mover, pulses } = await setUp(c, p, home);
    out.packsAdd = (await rerail(p, ["packs", "add", join(PACKAGE_ROOT, "packs", "complexity")], root)).code;
    const daemonEnv = { ...env, NODE_OPTIONS: `--require ${PRELOAD}`, RRO_DIR: probeDir, RRO_COUNT: c.count ? "1" : "0", RRO_MOVER: `${mover}/` };
    out.daemonStart = (await rerail(p, ["daemon", "start", "--port", "0"], root, daemonEnv)).code;
    const sessions: Session[] = folders.slice(0, c.sessions).map((place, index) => ({ folder: OWN && index < 2 ? folders[1]! : place, id: `${c.name}-s${index}`, index }));
    for (const s of sessions) mkdirSync(join(s.folder, "src", "notes"), { recursive: true });
    for (const s of sessions) await hook(p, s.folder, { session_id: s.id, hook_event_name: "SessionStart", source: "startup" });
    // A session walks another worktree once a call of its reached it (a leading `git -C` registers its checkout), as a
    // factory's sessions reach the worktrees they land and test in: here the moved one and the two written each second.
    const reached = [mover, folders[c.sessions + 1]!, folders[c.sessions + 2]!];
    for (const s of sessions) {
      for (const [index, folder] of reached.entries()) {
        const call = { session_id: s.id, tool_name: "Bash", tool_use_id: `toolu_${s.id}_reach${index}`, tool_input: { command: `git -C ${folder} status` } };
        await hook(p, s.folder, { ...call, hook_event_name: "PreToolUse" });
        await hook(p, s.folder, { ...call, hook_event_name: "PostToolUse", tool_response: { stdout: "", stderr: "", interrupted: false } });
      }
    }
    // Warm up: every session takes the first walks of every worktree before the measured stretch.
    for (let round = 0; round < 5; round += 1) {
      await Promise.all(sessions.map(s => writeCall(p, s, -1 - round)));
      await new Promise(done => setTimeout(done, 5000));
    }
    writeFileSync(join(probeDir, "mark"), "");
    const writes: number[] = [];
    const shells: number[] = [];
    const moves: string[] = [];
    // The tick each session's running command began at: its result names the same call.
    const begun = new Map<number, number>();
    const until = Date.now() + c.seconds * 1000;
    for (let tick = 0; Date.now() < until; tick += 1) {
      const began = Date.now();
      pulses.forEach((file, index) => writeFileSync(file, `PULSE_${index} = ${tick}\n`));
      const step = landingStep(c, tick, moves.length);
      if (step !== undefined) {
        const result = await git(p, step, mover);
        moves.push(`${tick}:${step.at(-1)}:${result.code}:${Date.now() - began}`);
      }
      const calls = sessions.map(async s => {
        const now = inCommand(c, s.index, tick);
        const before = tick > 0 && inCommand(c, s.index, tick - 1);
        if (now && !before) {
          begun.set(s.index, tick);
          shells.push(await hook(p, s.folder, shell(s, tick, "PreToolUse")));
        } else if (!now && before) shells.push(await hook(p, s.folder, shell(s, begun.get(s.index) ?? tick - 1, "PostToolUse")));
        if (!now) writes.push(...await writeCall(p, s, tick));
      });
      await Promise.all(calls);
      const rest = 1000 - (Date.now() - began);
      if (rest > 0) await new Promise(done => setTimeout(done, rest));
    }
    out.moves = moves.join(" ");
    out.writeHooks = stats(writes);
    out.shellHooks = stats(shells);
    writeFileSync(join(probeDir, "stop"), "");
    out.read = waitFile(join(probeDir, "done"), 180);
    if (out.read === true) {
      const counts = JSON.parse(readFileSync(join(probeDir, "counts.json"), "utf8")) as Record<string, unknown>;
      out.cpuMs = counts.cpuMs;
      out.loopMs = counts.loopMs;
      out.profile = readProfile(join(probeDir, "daemon.cpuprofile"));
      if (c.count) Object.assign(out, { tally: counts.tally, owners: counts.owners, errors: counts.errors, bySession: counts.bySession, takes: counts.takes, busyTakes: counts.busyTakes });
      // A file named after the step's output prefix (STEP_OUT) is collected with the run's results.
      if (OUT !== undefined) copyFileSync(join(probeDir, "daemon.cpuprofile"), `${OUT}.${c.name}.cpuprofile`);
    }
  } catch (error) {
    out.error = String(error).split("\n")[0];
  } finally {
    out.daemonStop = (await rerail(p, ["daemon", "stop"], root)).stdout.trim().slice(0, 80);
    process.stdout.write(`PROBE ${JSON.stringify(out)}\n`);
    rmSync(root, { recursive: true, force: true });
  }
}

const CASES: Case[] = (process.env.RRO_CASES ?? "c:30:1200:1000:5:1:cmd:150").split(",").map(spec => {
  const [name, worktrees, files, moved, sessions, count, layout, seconds] = spec.split(":");
  return { name: name!, worktrees: Number(worktrees), files: Number(files), moved: Number(moved), sessions: Number(sessions), count: count === "1", layout: layout!, seconds: Number(seconds) };
});

describe("PROBE sessions in a repository's worktrees while Git moves files in another", () => {
  for (const c of CASES) it(`${c.name}: ${c.worktrees} checkouts, ${c.moved} files moved, ${c.sessions} sessions, ${c.layout}`, async () => probe(c), 1_200_000);
  it("removes what it made", () => {
    rmSync(base, { recursive: true, force: true });
  });
});
