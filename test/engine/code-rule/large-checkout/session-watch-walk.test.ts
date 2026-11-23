import { execFileSync } from "node:child_process";
import type * as FileSystem from "node:fs/promises";
import { mkdir, mkdtemp, realpath, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, describe, expect, it, vi } from "vitest";

const fsCounts = vi.hoisted(() => ({
  watchPrefix: undefined as string | undefined,
  opendirs: 0,
  lstats: 0,
}));
vi.mock("node:fs/promises", async importOriginal => {
  const actual = await importOriginal<typeof FileSystem>();
  const underWatch = (target: unknown): boolean => {
    const prefix = fsCounts.watchPrefix;
    return prefix !== undefined && String(target).startsWith(prefix);
  };
  return {
    ...actual,
    opendir: async (...args: Parameters<typeof actual.opendir>) => {
      if (underWatch(args[0])) fsCounts.opendirs += 1;
      return await actual.opendir(...args);
    },
    lstat: async (...args: Parameters<typeof actual.lstat>) => {
      if (underWatch(args[0])) fsCounts.lstats += 1;
      return await actual.lstat(...args);
    },
  };
});

import { CodeRuleBridge } from "../../../../src/engine/code-rule/code-rule-bridge.js";
import { codeRuleSchema } from "../../../../src/engine/code-rule/code-rule-schema.js";
import { SessionWatch } from "../../../../src/engine/code-rule/session-walk/session-watch.js";
import { nativeTreeWatch, type TreeNotice, type TreeWatch } from "../../../../src/engine/code-rule/tree-watch.js";
import type { CodeRuleAuditor, CodeRuleEditBatch, CodeRuleResponse } from "../../../../src/engine/code-rule/code-rule.js";
import { RepositoryWorktreeWalks } from "../../../../src/engine/code-rule/worktree-walks.js";
import { GitReads } from "../../../../src/engine/git.js";
import { startEngineService, type EngineService } from "../../../../src/runtime/index.js";
import { testEmbedder } from "../../../support/hook-events.js";
import { removeFolder } from "../../../support/platform/remove-folder.js";
import { setUpTestRepository } from "../../../support/repository-rules.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  fsCounts.watchPrefix = undefined;
  fsCounts.opendirs = 0;
  fsCounts.lstats = 0;
  vi.restoreAllMocks();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function git(cwd: string, ...args: string[]): void {
  execFileSync("git", ["-c", "user.name=Rerail", "-c", "user.email=rerail@local", "-c", "core.autocrlf=false", ...args], { cwd, stdio: "ignore" });
}

const PRINT_RULE = codeRuleSchema.parse({
  format: "rerail.policy/v1", id: "test:print", revision: 1, mode: "steer",
  scope: { include: ["**/*.py"], exclude: [] },
  clauses: [{ id: "print", violation: { code: "P", anchor: "witness.span", message: "No print" }, forbid: { ast: { language: "python", rule: { pattern: "print($ARG)" } } } }],
});

interface ServiceFixture {
  readonly root: string;
  readonly repo: string;
  readonly service: EngineService;
  readonly bridge: CodeRuleBridge;
  readonly sessionId: string;
}

async function openServiceFixture(count: number): Promise<ServiceFixture> {
  const root = await realpath(await mkdtemp(join(tmpdir(), "rerail-sw-walk-")));
  cleanups.push(() => removeFolder(root));
  const repo = join(root, "repo");
  await mkdir(repo, { recursive: true });
  for (let d = 0; d < 4; d += 1) await mkdir(join(repo, "src", `d${d}`), { recursive: true });
  for (let i = 0; i < count; i += 1) {
    const body = i === 0 ? 'print("old")\nx = 0\n' : `def f_${i}():\n    return ${i}\n`;
    await writeFile(join(repo, "src", `d${i % 4}`, `mod_${i}.py`), body);
  }
  await writeFile(join(repo, ".gitignore"), "node_modules/\nignored_dir/\n");
  await mkdir(join(repo, "ignored_dir"), { recursive: true });
  await writeFile(join(repo, "ignored_dir", "hidden.py"), 'print("hidden")\n');
  git(repo, "init", "--quiet", "-b", "main");
  git(repo, "add", "-A");
  git(repo, "commit", "--quiet", "-m", "init");

  const databasePath = join(root, "rerail.sqlite");
  setUpTestRepository(repo, { library: [{ kind: "code", rule: PRINT_RULE }] }, databasePath);
  const opens = vi.spyOn(CodeRuleBridge.prototype, "openWorkspace");
  const socketPath = process.platform === "win32" ? `\\\\.\\pipe\\rerail-sw-walk-${process.pid}-${Date.now()}` : join(root, "engine.sock");
  const worktreeWalks = new RepositoryWorktreeWalks({ treeWatch: nativeTreeWatch() });
  const service = await startEngineService({ socketPath, storageRoot: join(root, "sessions"), databasePath, embedder: testEmbedder, worktreeWalks });
  cleanups.push(async () => {
    await service.close();
    worktreeWalks.close();
  });

  const sessionId = "sw-session";
  await service.ingest({ kind: "session-start", eventId: "e:start", session: { host: "claude-code", sessionId, cwd: repo } });
  await vi.waitFor(() => expect(opens.mock.results).toHaveLength(1), { timeout: 60_000, interval: 50 });
  await opens.mock.results[0]!.value;
  const bridge = opens.mock.contexts[0] as CodeRuleBridge;
  await bridge.settleWalk();
  return { root, repo, service, bridge, sessionId };
}

describe("watched session folder walks", () => {
  it.runIf(nativeTreeWatch() !== undefined && process.platform !== "darwin")(
    "does zero file walks on unchanged shell commands and checks only changed files on writes, nested folders, deletes, and .gitignore changes",
    { timeout: 120_000 },
    async () => {
      const { repo, service, sessionId } = await openServiceFixture(120);
      fsCounts.watchPrefix = `${join(repo, "src")}${sep}`;
      let seq = 0;
      const runShell = async (command: string, effect: () => Promise<void>) => {
        seq += 1;
        const callId = `call-${seq}`;
        await service.ingest({ kind: "call", eventId: `e:call:${seq}`, sessionId, toolCallId: callId, toolName: "Bash", input: { command } });
        await effect();
        const deliveries = await service.ingest({ kind: "result", eventId: `e:res:${seq}`, sessionId, toolCallId: callId, toolName: "Bash", output: { stdout: "" } });
        return deliveries;
      };

      // 1. Unchanged command (git status): zero opendir and zero lstat under src/.
      fsCounts.opendirs = 0;
      fsCounts.lstats = 0;
      await runShell("git status --short", async () => {
        git(repo, "status", "--short");
      });
      await service.ingest({ kind: "turn-end", eventId: "e:stop:1", sessionId, text: "" });
      expect(fsCounts.opendirs).toBe(0);
      expect(fsCounts.lstats).toBe(0);

      // 2. Shell writes one new rule-breaking file: inspects only that file and steers immediately.
      fsCounts.opendirs = 0;
      fsCounts.lstats = 0;
      const writeDeliveries = await runShell("write bad", async () => {
        await writeFile(join(repo, "src", "d0", "steer_bad.py"), 'print("bad")\n');
        await sleep(50);
      });
      expect(fsCounts.opendirs).toBe(0);
      expect(fsCounts.lstats).toBeLessThanOrEqual(8);
      expect(writeDeliveries.some(d => d.content.includes("steer_bad.py"))).toBe(true);

      // 3. Shell creates a new nested directory and writes a rule-breaking file inside it.
      const nestedDeliveries = await runShell("mkdir and write", async () => {
        await mkdir(join(repo, "src", "brand_new", "sub"), { recursive: true });
        await writeFile(join(repo, "src", "brand_new", "sub", "deep_bad.py"), 'print("deep")\n');
        await sleep(50);
      });
      expect(nestedDeliveries.some(d => d.content.includes("deep_bad.py"))).toBe(true);

      // 4. Shell edits a clean tracked file: only newly added violation steers.
      const editDeliveries = await runShell("edit tracked", async () => {
        await writeFile(join(repo, "src", "d0", "mod_0.py"), 'print("old")\nx = 0\nprint("new")\n');
        await sleep(50);
      });
      expect(editDeliveries.some(d => d.content.includes("mod_0.py"))).toBe(true);

      // 5. Shell deletes a clean tracked file and un-ignores ignored_dir via .gitignore, then writes inside it.
      await runShell("delete tracked", async () => {
        await unlink(join(repo, "src", "d2", "mod_2.py"));
        await sleep(50);
      });
      await runShell("unignore", async () => {
        await writeFile(join(repo, ".gitignore"), "node_modules/\n");
        git(repo, "add", ".gitignore");
        await sleep(50);
      });
      const unignoreDeliveries = await runShell("write in unignored dir", async () => {
        await writeFile(join(repo, "ignored_dir", "now_visible.py"), 'print("visible")\n');
        await sleep(50);
      });
      expect(unignoreDeliveries.some(d => d.content.includes("now_visible.py"))).toBe(true);
    },
  );

  it.skipIf(process.platform === "darwin")("falls back to a full scan when the tree watch overflows or ends", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "rerail-sw-overflow-")));
    cleanups.push(() => removeFolder(root));
    await mkdir(join(root, "src"), { recursive: true });
    await writeFile(join(root, "src", "a.py"), "x = 1\n");

    const queued: TreeNotice[] = [];
    const fakeWatch: TreeWatch = {
      watch: () => true,
      unwatch: () => undefined,
      take: () => queued.splice(0),
      close: () => undefined,
    };
    const batches: CodeRuleEditBatch[] = [];
    const fakeAuditor: CodeRuleAuditor = {
      openWorkspace: async () => undefined,
      acceptsPath: path => path.endsWith(".py"),
      auditGeneratedEdits: async (_sid, batch): Promise<CodeRuleResponse> => {
        batches.push(batch);
        return { revision: batch.revision, disposition: "continue", violations: [], failures: [] };
      },
      settleGeneratedEdits: async () => undefined,
      settle: async () => undefined,
      close: async () => undefined,
    };
    const bridge = new CodeRuleBridge(root, fakeAuditor, { discoveryWaitMs: Infinity, treeWatch: fakeWatch });
    cleanups.push(() => bridge.close());
    await bridge.openWorkspace("overflow-session");
    await bridge.settleWalk();

    // Overflow notice (`lost: true`) must fall back to full walk and detect write to src/b.py.
    await bridge.begin("c1", "Bash", { command: "write b" });
    await writeFile(join(root, "src", "b.py"), "y = 2\n");
    queued.push({ root, changed: [], renamed: [], lost: true, ended: false });
    await bridge.finish("c1");
    expect(batches.some(b => b.edits.some(e => e.path === "src/b.py"))).toBe(true);

    // Watch ended notice (`ended: true`) must fall back to full walk and detect write to src/c.py.
    await bridge.begin("c2", "Bash", { command: "write c" });
    await writeFile(join(root, "src", "c.py"), "z = 3\n");
    queued.push({ root, changed: [], renamed: [], lost: false, ended: true });
    await bridge.finish("c2");
    expect(batches.some(b => b.edits.some(e => e.path === "src/c.py"))).toBe(true);
  });

  it.skipIf(process.platform === "darwin")("detects index changes via .git/index stat without spawning git ls-files on every take", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "rerail-sw-idx-")));
    cleanups.push(() => removeFolder(root));
    await writeFile(join(root, ".gitignore"), "ignored_dir/\n");
    await mkdir(join(root, "ignored_dir"), { recursive: true });
    await writeFile(join(root, "ignored_dir", "hidden.py"), "x = 1\n");
    await writeFile(join(root, "a.py"), "y = 2\n");
    git(root, "init", "--quiet", "-b", "main");
    git(root, "add", ".gitignore", "a.py");
    git(root, "commit", "--quiet", "-m", "init");

    const fakeWatch: TreeWatch = {
      watch: () => true,
      unwatch: () => undefined,
      take: () => [],
      close: () => undefined,
    };
    const watch = new SessionWatch({ root, treeWatch: fakeWatch });
    const gitReads = new GitReads();
    cleanups.push(async () => {
      watch.close();
      await gitReads.stop();
    });
    watch.start(new Set([""]));
    await watch.endFullWalk(gitReads, root, new Set([""]));

    const runSpy = vi.spyOn(gitReads, "run");
    const view = { acceptsPath: () => true, ignoresPath: () => false };
    expect(await watch.take(gitReads, root, new Set(), view)).toEqual({ kind: "none" });
    // No git process should be spawned on take() when .git/index and exclude files did not change.
    expect(runSpy).toHaveBeenCalledTimes(0);

    // Force-adding an ignored file rewrites .git/index; take() must detect it and request a full walk.
    git(root, "add", "-f", "ignored_dir/hidden.py");
    expect(await watch.take(gitReads, root, new Set(), view)).toEqual({ kind: "full" });
  });
});
