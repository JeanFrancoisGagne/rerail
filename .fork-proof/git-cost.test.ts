// Copy beside bridge/ before building. Count actual Git children and batch requests, not the fixture's Git calls.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { asyncGitCalls, batchWrites } from "./bridge/support/bridge-mocks.js";
import { awaitClockAfter, conflictingBranches, git, opened, registerBridgeCleanup, shell, twoBranches } from "./bridge/support/bridge-harness.js";

vi.mock("../../../src/engine/git-head-reader.js", async importOriginal => (await import("./bridge/support/bridge-mocks.js")).mockGitHeadReader(await importOriginal()));
vi.mock("../../../src/engine/git-crlf-reader.js", async importOriginal => (await import("./bridge/support/bridge-mocks.js")).mockGitCrlfReader(await importOriginal()));
vi.mock("node:child_process", async importOriginal => (await import("./bridge/support/bridge-mocks.js")).mockChildProcess(await importOriginal()));
vi.mock("node:fs/promises", async importOriginal => (await import("./bridge/support/bridge-mocks.js")).mockFsPromises(await importOriginal()));
vi.mock("../../../src/engine/code-rule/walk-read-buffers.js", async importOriginal => (await import("./bridge/support/bridge-mocks.js")).mockWalkReadBuffers(await importOriginal()));
vi.mock("../../../src/engine/git.js", async importOriginal => (await import("./bridge/support/bridge-mocks.js")).mockGit(await importOriginal()));
registerBridgeCleanup();

function asks() {
  return batchWrites().filter(b => b.form === "--batch").flatMap(b => b.writes.flat()).filter(line => line.includes(":./") && !line.endsWith(":./"));
}
const scenes = ["commit", "switch", "switch-new", "switch-delete", "merge", "pull", "merge-two", "cherry-pick", "squash", "rebase", "rebase-two", "rebase-both", "rebase-both-two", "rebase-clean", "wip-merge", "wip-rebase", "pull-rebase-one", "pull-rebase-two", "abort-two", "side-two", "combined", "merge-5000"];
const clean = new Map([
  ["clean-merge", ["merge", "--no-edit", "other"]], ["clean-pull", ["pull", "--no-rebase", "--no-edit", ".", "other"]],
  ["clean-pull-rebase", ["pull", "--rebase", ".", "other"]], ["clean-rebase", ["rebase", "other"]],
]);
it.each([...scenes, ...clean.keys()])("count %s", async scene => {
  const move = clean.get(scene);
  const root = scene === "combined" ? await conflictingBranches() : await twoBranches();
  const g = (...args: string[]) => git(root, "-c", "core.editor=true", ...args);
  const write = (name: string, value: string) => writeFileSync(join(root, "src", name + ".py"), value);
  const commit = (name: string) => { g("add", "."); g("commit", "-qm", name); };
  const large = scene === "merge-5000";
  const twice = scene.startsWith("rebase-both");
  if (large) {
    g("switch", "-q", "other");
    for (let i = 1; i < 5000; i++) write(`b${i}`, `value = ${i}\n`);
    commit("4999 more"); g("switch", "-q", "main");
  }
  if (move === undefined && scene !== "combined" && !scene.startsWith("switch")) {
    write(scene === "rebase-clean" ? "clean" : "a", "old\nours\n"); commit("ours");
    if (twice) { write("new", "mine\n"); commit("second"); }
  }
  if (scene !== "combined") await awaitClockAfter(join(root, "src", "a.py"));
  const { bridge, auditGeneratedEdits } = await opened(root);
  asyncGitCalls.args.length = 0;
  let offset = asks().length;
  let calls = 0;
  let reports = 0;
  const run = async (action: () => void) => {
    await shell(bridge, action);
    const lines = asks().slice(offset);
    offset += lines.length;
    const byPath: Record<string, number> = {};
    for (const line of lines) {
      const path = line.split(":./").at(-1)!;
      byPath[path] = (byPath[path] ?? 0) + 1;
    }
    const kinds = asyncGitCalls.args.slice(calls).map(args => args.slice(args.indexOf("-C") + 2).find(arg => !arg.startsWith("-")));
    calls += kinds.length;
    const edits = auditGeneratedEdits.mock.calls.slice(reports).flatMap(([, b]) => b.edits.map(e => ({ ...e, mode: b.mode, owner: b.attributed })));
    reports = auditGeneratedEdits.mock.calls.length;
    const histogram: Record<string, number> = {};
    for (const count of Object.values(byPath)) histogram[count] = (histogram[count] ?? 0) + 1;
    const record = { side: process.env.SIDE, scene, processes: kinds.length, kinds, blobs: lines.length, histogram, paths: large ? undefined : byPath, audits: edits.length, edits: edits.slice(0, 4) };
    // A quiet test reporter can discard console output from passing cases.
    writeFileSync(1, `COST ${JSON.stringify(record)}\n`);
    if (large && process.env.SIDE === "head") expect(edits.map(e => e.path)).toEqual(["src/a.py"]);
    if (scene === "commit") expect(edits.map(e => e.path)).toEqual(["src/mine.py"]);
    if (move) expect(edits.map(e => e.path)).toEqual(process.env.SIDE === "base" ? [] : ["src/mine.py"]);
  };
  if (scene === "commit") return run(() => { write("mine", "mine\n"); commit("mine"); });
  if (move) return run(() => {
    write("a", "ours\nold\n"); write("mine", "mine\n"); commit("wip"); g(...move);
  });
  if (scene.startsWith("switch")) return run(() => {
    g("switch", "other");
    if (scene === "switch-delete") g("rm", "src/a.py");
    else write(scene === "switch-new" ? "mine" : "a", "old\nresolved\n");
    commit("ours");
  });
  if (scene === "rebase-clean") return run(() => g("rebase", "other"));
  const pullRebase = scene.startsWith("pull-rebase");
  const start = pullRebase ? ["pull", "--rebase", "."] : scene === "wip-rebase" ? ["rebase"] : scene === "squash" ? ["merge", "--squash"] : scene === "pull" ? ["pull", "--no-rebase", "."] : scene.startsWith("rebase") ? ["rebase"] : scene === "cherry-pick" ? [scene] : ["merge"];
  const stop = () => {
    if (scene.startsWith("wip-")) { write("mine", "mine\n"); commit("wip"); }
    expect(() => g(...start, "other")).toThrow();
  };
  const settle = () => {
    if (scene === "abort-two") { g("merge", "--abort"); g("switch", "other"); write("mine", "mine\n"); return commit("done"); }
    if (scene === "side-two") g("checkout", "--theirs", "src/a.py");
    else if (scene === "combined") g("checkout", "--ours", "src/c.py");
    else write("a", "old\nresolved\n");
    g("add", ".");
    if (pullRebase) g("rebase", "--continue");
    else if (start[0] === "rebase" || start[0] === "cherry-pick") g(start[0], "--continue");
    else g("commit", "-qm", "done");
  };
  const first = () => { stop(); expect(settle).toThrow(); };
  const last = () => { write("new", "second resolution\n"); g("add", "."); g("rebase", "--continue"); };
  const begin = twice ? first : stop;
  const end = twice ? last : settle;
  if (scene.endsWith("-two")) { await run(begin); await run(end); }
  else await run(() => { begin(); end(); });
}, 180_000);
