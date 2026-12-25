/**
 * The agent that made a change is the one steered for it (docs/attribution-registry.md, "Agents and provenance").
 * Claims belong to agents, not sessions: a subagent's calls carry its `agent_id`, and its steers go to the subagent, at
 * its next call or its `SubagentStop`, never to the agent that dispatched it. A session started by another agent knows
 * that agent (its lineage), and an orchestrator is never steered for what its workers write in their checkouts. What
 * hooks cannot see, a program registers: a command left running in the background, or `rerail provenance claim`.
 */
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { type Answer, BREAKS, CLEAN, type Scene, type SceneSession, scene } from "./support/attribution-scene.js";
import { after } from "./support/slices.js";

let open: Scene | undefined;
afterEach(async () => {
  await open?.close();
  open = undefined;
});

async function opened(): Promise<Scene> {
  open = await scene();
  return open;
}

describe("a subagent's change", () => {
  it("made with its edit tool steers the subagent at the write's result, not the agent that dispatched it", { timeout: 60_000 }, async () => {
    const s = await opened();
    const o = await s.session("o", s.main);
    const { subagent, done } = await o.dispatch("sub");
    expect((await subagent.write(join(s.main, "src", "sub.py"), BREAKS)).steers).toHaveLength(1);
    expect([...(await done()).steers, ...(await o.next()).steers, ...(await o.turnEnd()).steers]).toEqual([]);
  });

  after("agents")("made by its command in the worktree it is isolated in steers the subagent, never the dispatching agent", { timeout: 60_000 }, async () => {
    const s = await opened();
    const o = await s.session("o", s.main);
    const { subagent, done } = await o.dispatch("sub", { cwd: s.worktrees[0] });
    const file = join(s.worktrees[0], "src", "sub.py");
    const told = await subagent.run("python3 gen.py", () => writeFile(file, BREAKS), { touches: file });
    // The dispatching agent's own calls come first: none of them carries the subagent's steer.
    expect([...(await o.next()).steers, ...(await o.next()).steers]).toEqual([]);
    expect([...told.steers, ...(await subagent.next()).steers]).toHaveLength(1);
    expect([...(await done()).steers, ...(await o.turnEnd()).steers]).toEqual([]);
  });

  after("agents")("found after its last call reaches it at its SubagentStop, which keeps it working", { timeout: 60_000 }, async () => {
    const s = await opened();
    const o = await s.session("o", s.main);
    const { subagent, done } = await o.dispatch("sub", { cwd: s.worktrees[0] });
    const file = join(s.worktrees[0], "src", "sub.py");
    await subagent.run("python3 gen.py", () => writeFile(file, BREAKS), { touches: file });
    await s.settle();
    expect((await subagent.stop()).steers).toHaveLength(1);
    expect([...(await done()).steers, ...(await o.next()).steers]).toEqual([]);
  });

  after("claims", "agents")("is told only to the subagent whose command wrote it, though another subagent's command ran too", { timeout: 60_000 }, async () => {
    const s = await opened();
    const o = await s.session("o", s.main);
    const first = (await o.dispatch("first")).subagent;
    const second = (await o.dispatch("second")).subagent;
    const file = join(s.main, "src", "out.py");
    const writer = await first.shell("python3 gen.py > src/out.py");
    const other = await second.shell("make lint");
    await s.writes(file, BREAKS);
    expect([...(await other.end()).steers, ...(await second.next()).steers, ...(await o.next()).steers]).toEqual([]);
    expect([...(await writer.end()).steers, ...(await first.next()).steers]).toHaveLength(1);
  });
});

// OMP's and Pi's subagents are sessions of their own (`provenance.agents: "sessions"`), started by the session that
// spawns them (OMP's `task`, a `pi` run from Pi's shell), and their calls name no folder.
describe.each(["omp", "pi"] as const)("a %s subagent session's change", host => {
  after("claims")("steers the subagent session, never the session whose dispatch call ran then", { timeout: 60_000 }, async () => {
    const s = await opened();
    const parent = await s.session("parent", s.main, { host });
    const { child, done } = await parent.spawn("child");
    const file = join(s.main, "src", "child.py");
    const told = await child.run("python3 gen.py", () => writeFile(file, BREAKS), { touches: file });
    expect([...told.steers, ...(await child.next()).steers]).toHaveLength(1);
    expect([...(await done()).steers, ...(await parent.next()).steers, ...(await parent.turnEnd()).steers]).toEqual([]);
    expect(s.auditsOf(file)).toEqual([expect.objectContaining({ sessionId: "child" })]);
  });

  it("in the worktree it is isolated in steers the subagent session alone", { timeout: 60_000 }, async () => {
    const s = await opened();
    const parent = await s.session("parent", s.main, { host });
    const { child, done } = await parent.spawn("child", { cwd: s.worktrees[0] });
    const file = join(s.worktrees[0], "src", "child.py");
    const told = await child.run("python3 gen.py", () => writeFile(file, BREAKS), { touches: file });
    expect([...told.steers, ...(await child.next()).steers]).toHaveLength(1);
    expect([...(await done()).steers, ...(await parent.next()).steers, ...(await parent.turnEnd()).steers]).toEqual([]);
  });

  after("provenance")("is recorded with the session that spawned it", { timeout: 60_000 }, async () => {
    const s = await opened();
    const parent = await s.session("parent", s.main, { host });
    await parent.spawn("child", { cwd: s.worktrees[0] });
    expect(s.lineage("child")).toEqual({ sessionId: "parent" });
  });

  // Found live: the parent's own command that started the child (Pi), or its `wait` on it (OMP), ran across the
  // child's write, which only presence in the checkout claims.
  it("is never steered to the session whose command ran while its child wrote", { timeout: 60_000 }, async () => {
    const s = await opened();
    const parent = await s.session("parent", s.main, { host });
    const starting = await parent.shell("sh tools/child.sh");
    const { child, done } = await parent.spawn("child");
    const file = join(s.main, "src", "child.py");
    const told = await child.run("python3 tools/write_marker.py", () => writeFile(file, BREAKS), { touches: file });
    expect([...told.steers, ...(await child.next()).steers]).toHaveLength(1);
    expect([...(await done()).steers, ...(await starting.end()).steers, ...(await parent.next()).steers, ...(await parent.turnEnd()).steers]).toEqual([]);
    expect(s.auditsOf(file)).toEqual([expect.objectContaining({ sessionId: "child", attribution: "writer" })]);
  });
});

describe("an orchestrator", () => {
  it("whose command `cd`s into its worker's checkout does not take the worker's write there", { timeout: 60_000 }, async () => {
    const s = await opened();
    const o = await s.session("o", s.main);
    const w = await s.session("w", s.worktrees[0], { dispatchedBy: "o" });
    const file = join(s.worktrees[0], "src", "work.py");
    const watching = await o.shell(`cd ${s.worktrees[0]} && git status && sleep 30`);
    const told = await w.run("python3 gen.py", () => writeFile(file, BREAKS), { touches: file });
    expect([...told.steers, ...(await w.next()).steers]).toHaveLength(1);
    expect([...(await watching.end()).steers, ...(await o.next()).steers, ...(await o.turnEnd()).steers]).toEqual([]);
  });

  after("provenance")("is never steered for what its worker's background process writes; the worker is", { timeout: 60_000 }, async () => {
    const s = await opened();
    const o = await s.session("o", s.main);
    const w = await s.session("w", s.worktrees[0], { dispatchedBy: "o" });
    const waiting = await o.shell("orca wait --all");
    // The command goes on after its result: a dev server, a watcher regenerating code.
    await (await w.shell("npm run dev", { background: true })).end();
    await s.personWrites(join(s.worktrees[0], "src", "generated.py"), BREAKS);
    expect([...(await waiting.end()).steers, ...(await o.next()).steers, ...(await o.turnEnd()).steers]).toEqual([]);
    expect([...(await w.turnEnd()).steers, ...(await w.next()).steers]).toHaveLength(1);
  });
});

describe("provenance a program registers", () => {
  after("provenance")("attributes a file nothing else claims to the session it names", { timeout: 60_000 }, async () => {
    const s = await opened();
    const a = await s.session("a", s.main);
    const file = join(s.main, "src", "generated.py");
    await s.personWrites(file, BREAKS);
    await s.declare({ sessionId: "a", paths: [file] });
    expect([...(await a.turnEnd()).steers, ...(await a.next()).steers]).toHaveLength(1);
    expect(s.auditsOf(file)).toEqual([expect.objectContaining({ sessionId: "a" })]);
  });

  after("provenance")("adds a claimant and never takes one away", { timeout: 60_000 }, async () => {
    const s = await opened();
    const a = await s.session("a", s.main);
    await s.session("b", s.main);
    const file = join(s.main, "src", "made.py");
    const told = await a.run("python3 gen.py > src/made.py", async () => {
      await writeFile(file, BREAKS);
      await s.declare({ sessionId: "b", paths: [file] });
    }, { touches: file });
    expect([...told.steers, ...(await a.next()).steers]).toHaveLength(1);
  });
});

describe("a change to a file the sessions saw, made while a command left running in the background runs", () => {
  const changed = `${CLEAN}print(2)\n`;
  const steer = "- `src/app.py:2:1` — No print [test:print]";
  /** A writer of `file` while a's server runs, and what its own session's calls answered meanwhile, by session. */
  type Writer = (s: Scene, a: SceneSession, file: string) => Promise<Array<readonly [string, Answer]>>;
  const writers: ReadonlyArray<readonly [string, Writer, readonly string[]]> = [
    ["the command itself", async (s, _a, file) => { await s.writes(file, changed); return []; }, ["a"]],
    ["another session's command", async (s, _a, file) => {
      const b = await s.session("b", s.main);
      return [["b", await b.run("python3 gen.py", () => writeFile(file, changed), { touches: file })], ["b", await b.next()]];
    }, ["a", "b"]],
    ["the agent's shell edit", async (s, a, file) => {
      const told = await a.run("sed -i '$a print(2)' src/app.py", () => writeFile(file, changed), { touches: file });
      // Checked at the command's own result: the one check is there before the turn's end.
      await s.settle();
      expect(s.auditsOf(file)).toHaveLength(1);
      return [["a", told]];
    }, ["a"]],
  ];

  it.each(writers)("is checked at the walk that finds it when %s makes it", { timeout: 60_000 }, async (_name, write, claimants) => {
    const s = await opened();
    const a = await s.session("a", s.main);
    const file = join(s.main, "src", "app.py");
    // A dev server: its result comes at once, and its claim on the checkout lasts until a Stop lists no shell task.
    await (await a.shell("npm run dev", { background: true })).end();
    const answers = await write(s, a, file);
    answers.push(["a", await a.turnEnd()], ["a", await a.next()]);
    const heard: Record<string, string[]> = {};
    for (const [id, answer] of answers) heard[id] = [...heard[id] ?? [], ...answer.steers];
    // Each claimant hears the change once, from the one audit that checked it.
    expect(heard).toEqual(Object.fromEntries(claimants.map(id => [id, [steer]])));
    expect(s.auditsOf(file).map(audit => [s.claimants(audit.auditId), audit.ruleIds.length])).toEqual([[claimants, 1]]);
  });
});

describe("a change to a file the sessions saw, made while another session's command waits for its result", () => {
  const changed = `${CLEAN}print(2)\n`;
  const steer = "- `src/app.py:2:1` — No print [test:print]";
  /** A writer of `file` while a's command waits, and what b's calls answered meanwhile. */
  type Writer = (s: Scene, b: SceneSession, file: string) => Promise<readonly Answer[]>;
  const writers: ReadonlyArray<readonly [string, Writer, string]> = [
    ["b's sed -i", async (_s, b, file) => [await b.run("sed -i '$a print(2)' src/app.py", () => writeFile(file, changed), { touches: file })], "b"],
    ["a person's editor", async (s, _b, file) => { await s.personWrites(file, changed); return []; }, "a"],
  ];

  // Claude Code sends a Bash call's PreToolUse before it asks the person to allow the command, and nothing until its
  // result: a's call may wait there for a day. Whose the change is stays as the claims say (C8, C9).
  it.each(writers)("is checked before that command's result when %s makes it", { timeout: 60_000 }, async (_name, write, claimant) => {
    const s = await opened();
    const a = await s.session("a", s.main);
    const b = await s.session("b", s.main);
    const file = join(s.main, "src", "app.py");
    const waiting = await a.shell("npm test");
    const told = [...await write(s, b, file), await b.turnEnd(), await (await b.shell("ls")).end(), await b.next()];
    await s.settle();
    const checked = () => s.auditsOf(file).map(audit => [s.claimants(audit.auditId), audit.ruleIds.length]);
    expect(checked()).toEqual([[[claimant], 1]]);
    const heard = { a: (await waiting.end()).steers, b: told.flatMap(answer => answer.steers) };
    expect(heard).toEqual({ a: [], b: [], [claimant]: [steer] });
    expect(checked()).toEqual([[[claimant], 1]]);
  });

  // In a worktree no session starts in, the walk of the other worktrees reads the change. a's call runs in the main
  // checkout, so a person's saves in w1 and w2 are no session's (docs/reference.md). They come as b's sed -i changes
  // the file of the same name in the main checkout: all three are checked as a walk of the tree finds them. Those in w1
  // and w2 wait at once under one path within their checkouts, each on a stamp of its own.
  it("is checked before that command's result when a person saves it in two other worktrees as b's sed -i changes it here", { timeout: 60_000 }, async () => {
    const s = await opened();
    const a = await s.session("a", s.main);
    const b = await s.session("b", s.main);
    const [here, there, beside] = [join(s.main, "src", "seen.py"), join(s.worktrees[0], "src", "seen.py"), join(s.worktrees[1], "src", "seen.py")];
    const files = [here, there, beside];
    for (const file of files) await b.write(file, CLEAN);
    const waiting = await a.shell("npm test");
    const sed = await b.shell("sed -i '$a print(2)' src/seen.py");
    await s.writes(here, changed);
    await s.personWrites(there, changed);
    await s.personWrites(beside, changed);
    await sed.end();
    await b.turnEnd();
    await s.settle();
    const checked = () => files.map(file => s.auditsOf(file).map(audit => [audit.attribution, audit.ruleIds.length]));
    const saved = [["writer", 0], ["unattributed", 1]];
    const found = [[["writer", 0], ["writer", 1]], saved, saved];
    expect(checked()).toEqual(found);
    await waiting.end();
    await s.settle();
    expect(checked()).toEqual(found);
  });
});
