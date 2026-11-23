import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import type * as FileSystem from "node:fs/promises";
import { mkdir, mkdtemp, realpath, unlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, describe, expect, it, vi } from "vitest";

const fsCounts = vi.hoisted(() => ({
  watchPrefix: undefined as string | undefined,
  opendirs: 0,
  lstats: 0,
  /** Whole reads of a checkout's `.git/index`, wherever it is. */
  indexReads: 0,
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
    readFile: (async (path: Parameters<typeof actual.readFile>[0], ...rest: never[]) => {
      if (/[\\/]\.git[\\/]index$/u.test(String(path))) fsCounts.indexReads += 1;
      return await actual.readFile(path, ...rest);
    }) as typeof actual.readFile,
  };
});

/** With `oldGit`, every `git var` Rerail starts asks a variable Git does not know, as before Git 2.42 (exit 129). */
const gitVars = vi.hoisted(() => ({ oldGit: false }));
vi.mock("node:child_process", async importOriginal => {
  const original = await importOriginal<typeof import("node:child_process")>();
  const spawn = ((file: string, args: readonly string[], ...rest: never[]) => {
    const unknown = gitVars.oldGit && /(^|[\\/])git(\.exe)?$/iu.test(file) && args.at(-2) === "var";
    return original.spawn(file, unknown ? [...args.slice(0, -1), "GIT_RERAIL_NO_SUCH_VARIABLE"] : args, ...rest);
  }) as typeof original.spawn;
  return { ...original, spawn };
});

import { CodeRuleBridge } from "../../../../src/engine/code-rule/code-rule-bridge.js";
import { codeRuleSchema } from "../../../../src/engine/code-rule/code-rule-schema.js";
import { SessionWatch, type SessionWatchChange } from "../../../../src/engine/code-rule/session-walk/session-watch.js";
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
  fsCounts.indexReads = 0;
  gitVars.oldGit = false;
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

/** A session folder under a fake watch, and how often each root was watched and let go. */
interface FakeWatchFixture {
  readonly root: string;
  readonly queued: TreeNotice[];
  /** `TreeWatch.watch` calls less `unwatch` calls, by root. */
  readonly held: Map<string, number>;
  readonly bridge: CodeRuleBridge;
  /** Queues a notice of `path` when the watch covers it now: its root watched, and on Linux its folder too. */
  readonly notify: (path: string) => void;
}

/**
 * A Git checkout holding `src/a.py` (and `src/u.py`, untracked) as the session folder, under a fake watch that queues
 * only what it covers (`notify`), or every notice pushed on `queued`. `gitIndex`: the rules follow Git's ignore rules,
 * so the first walk reads the index; `folders`: that many more folders of one file each; `onIgnores` runs as the walk
 * asks about a path; `config`: one setting of the repository's, set before its first commit; `attributes`: the text of
 * a tracked `.gitattributes`.
 */
async function fakeWatchFixture(options: {
  gitIndex?: boolean;
  folders?: number;
  onIgnores?: (path: string) => void;
  config?: readonly [string, string];
  attributes?: string;
} = {}): Promise<FakeWatchFixture> {
  const root = await realpath(await mkdtemp(join(tmpdir(), "rerail-sw-fake-")));
  cleanups.push(() => removeFolder(root));
  await mkdir(join(root, "src"), { recursive: true });
  await writeFile(join(root, "src", "a.py"), "x = 1\n");
  for (let i = 0; i < (options.folders ?? 0); i += 1) {
    const folder = join(root, `folder_with_a_long_name_${String(i).padStart(4, "0")}`);
    await mkdir(folder);
    await writeFile(join(folder, "a.py"), "y = 2\n");
  }
  if (options.attributes !== undefined) await writeFile(join(root, ".gitattributes"), options.attributes);
  git(root, "init", "--quiet", "-b", "main");
  if (options.config !== undefined) git(root, "config", ...options.config);
  git(root, "add", "-A");
  git(root, "commit", "--quiet", "-m", "init");
  await writeFile(join(root, "src", "u.py"), "u = 0\n");
  const queued: TreeNotice[] = [];
  const held = new Map<string, number>();
  const watching = new Map<string, ReadonlySet<string>>();
  const fakeWatch: TreeWatch = {
    watch: (watched, folders) => {
      held.set(watched, (held.get(watched) ?? 0) + (watching.has(watched) ? 0 : 1));
      watching.set(watched, new Set(folders));
      return true;
    },
    unwatch: watched => {
      if (watching.delete(watched)) held.set(watched, (held.get(watched) ?? 0) - 1);
    },
    take: () => queued.splice(0),
    close: () => undefined,
  };
  const notify = (path: string): void => {
    const folders = watching.get(root);
    const slash = path.lastIndexOf("/");
    if (folders === undefined || (process.platform === "linux" && !folders.has(slash < 0 ? "" : path.slice(0, slash)))) return;
    queued.push({ root, changed: [], renamed: [path], lost: false, ended: false });
  };
  const view = {
    acceptsPath: (path: string) => path.endsWith(".py"),
    readsPath: (path: string) => path.endsWith(".py"),
    ignoresPath: (path: string) => {
      options.onIgnores?.(path);
      return false;
    },
    sourceRoot: () => root,
    followsGitignore: options.gitIndex === true,
  };
  const auditor: CodeRuleAuditor = {
    openWorkspace: async () => undefined,
    acceptsPath: path => path.endsWith(".py"),
    walkView: () => view,
    auditGeneratedEdits: async (_sid, batch): Promise<CodeRuleResponse> => ({ revision: batch.revision, disposition: "continue", violations: [], failures: [] }),
    settleGeneratedEdits: async () => undefined,
    settle: async () => undefined,
    close: async () => undefined,
  };
  const bridge = new CodeRuleBridge(root, auditor, { discoveryWaitMs: Infinity, treeWatch: fakeWatch });
  cleanups.push(() => bridge.close());
  return { root, queued, held, bridge, notify };
}

/**
 * Writes `path` in `root` as the next full walk ends, after the walk read its folder, and has `noticeOf` queue its
 * notice (by default, whatever the watch covers).
 */
function writeAsNextWalkEnds(root: string, path: string, noticeOf: (path: string) => void): void {
  const original = SessionWatch.prototype.endFullWalk;
  let armed = true;
  vi.spyOn(SessionWatch.prototype, "endFullWalk").mockImplementation(async function (this: SessionWatch, ...args: unknown[]) {
    if (armed) {
      armed = false;
      writeFileSync(join(root, path), "z = 3\n");
      noticeOf(path);
    }
    return await (original as (...given: unknown[]) => Promise<boolean>).apply(this, args);
  });
}

/** Queues a change notice of `path` whatever the watch covers. */
function queueChange(root: string, queued: TreeNotice[]): (path: string) => void {
  return path => {
    queued.push({ root, changed: [path], renamed: [], lost: false, ended: false });
  };
}

/** What each take of a session watch answered so far, in order. */
async function takenSoFar(takes: { readonly mock: { readonly results: ReadonlyArray<{ readonly value: unknown }> } }): Promise<SessionWatchChange[]> {
  return await Promise.all(takes.mock.results.map(result => result.value as Promise<SessionWatchChange>));
}

/** Whether a take handed `path` on to its walk. */
function tookPath(changes: readonly SessionWatchChange[], path: string): boolean {
  return changes.some(change => change.kind === "incremental" && change.paths.includes(path));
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
    await watch.beginFullWalk(gitReads, root);
    await watch.endFullWalk(new Set([""]));

    const runSpy = vi.spyOn(gitReads, "run");
    const view = { acceptsPath: () => true, ignoresPath: () => false };
    expect(await watch.take(gitReads, root, new Set(), view)).toEqual({ kind: "none" });
    // No git process should be spawned on take() when .git/index and exclude files did not change.
    expect(runSpy).toHaveBeenCalledTimes(0);

    // Force-adding an ignored file rewrites .git/index; take() must detect it and request a full walk.
    git(root, "add", "-f", "ignored_dir/hidden.py");
    expect(await watch.take(gitReads, root, new Set(), view)).toEqual({ kind: "full" });
  });

  it.skipIf(process.platform === "darwin")("hands a write noticed while a forced full walk ran to the next take", async () => {
    const { root, queued, bridge } = await fakeWatchFixture();
    await bridge.openWorkspace("held-full");
    await bridge.settleWalk();
    const takes = vi.spyOn(SessionWatch.prototype, "take");
    writeAsNextWalkEnds(root, "src/c.py", queueChange(root, queued));
    // A lost notice makes the next walk a full one.
    queued.push({ root, changed: [], renamed: [], lost: true, ended: false });
    await bridge.begin("c1", "Bash", { command: "first" });
    await bridge.finish("c1");
    await bridge.begin("c2", "Bash", { command: "second" });
    await bridge.finish("c2");
    await bridge.settleWalk();
    const taken = await takenSoFar(takes);
    expect(taken.map(change => change.kind)).toContain("full");
    expect(tookPath(taken, "src/c.py")).toBe(true);
  });

  it.skipIf(process.platform === "darwin")("hands a write noticed while the baseline walk ran to the next take", async () => {
    const { root, queued, bridge } = await fakeWatchFixture();
    const takes = vi.spyOn(SessionWatch.prototype, "take");
    writeAsNextWalkEnds(root, "src/b.py", queueChange(root, queued));
    await bridge.openWorkspace("held-baseline");
    await bridge.settleWalk();
    await bridge.begin("c1", "Bash", { command: "next" });
    await bridge.finish("c1");
    await bridge.settleWalk();
    expect(tookPath(await takenSoFar(takes), "src/b.py")).toBe(true);
  });

  it.skipIf(process.platform === "darwin")("takes a full walk next when Git's index moved while the last full walk ran", async () => {
    const { root, bridge } = await fakeWatchFixture({ gitIndex: true });
    // As the baseline walk ends, a path is staged: what Git tracks moved after the walk read the index.
    writeAsNextWalkEnds(root, "src/staged.py", path => git(root, "add", path));
    const takes = vi.spyOn(SessionWatch.prototype, "take");
    await bridge.openWorkspace("index-moved");
    await bridge.settleWalk();
    await bridge.begin("c1", "Bash", { command: "next" });
    await bridge.finish("c1");
    await bridge.settleWalk();
    const taken = await takenSoFar(takes);
    expect(taken.length).toBeGreaterThan(0);
    expect(taken[0]?.kind).toBe("full");
  });

  it.skipIf(process.platform === "darwin")("watches the session folder before the first walk lists its folders, so a file written meanwhile reaches a take", async () => {
    let fixture: FakeWatchFixture | undefined;
    fixture = await fakeWatchFixture({
      gitIndex: true,
      onIgnores: path => {
        if (path !== "src/u.py" || fixture === undefined) return;
        writeFileSync(join(fixture.root, "src", "late.py"), "late = 1\n");
        fixture.notify("src/late.py");
        fixture = undefined;
      },
    });
    const { bridge } = fixture;
    const takes = vi.spyOn(SessionWatch.prototype, "take");
    await bridge.openWorkspace("watch-first");
    await bridge.settleWalk();
    expect(fixture).toBeUndefined(); // the folder listing wrote the file
    await bridge.begin("c1", "Bash", { command: "next" });
    await bridge.finish("c1");
    await bridge.settleWalk();
    expect(tookPath(await takenSoFar(takes), "src/late.py")).toBe(true);
  });

  it.runIf(process.platform === "linux")("reads again at the next take a folder the watch followed only after a walk read it", async () => {
    const { root, bridge, notify } = await fakeWatchFixture();
    // The baseline walk read src while the watch followed only the session folder: no notice tells of this file.
    writeAsNextWalkEnds(root, "src/late.py", notify);
    const takes = vi.spyOn(SessionWatch.prototype, "take");
    await bridge.openWorkspace("unread-folder");
    await bridge.settleWalk();
    await bridge.begin("c1", "Bash", { command: "next" });
    await bridge.finish("c1");
    await bridge.settleWalk();
    expect(tookPath(await takenSoFar(takes), "src")).toBe(true);
  });

  it.runIf(process.platform === "linux")("reads again at the next take a folder an incremental walk found before the watch followed it", async () => {
    const { root, bridge, notify } = await fakeWatchFixture();
    await bridge.openWorkspace("unread-found");
    await bridge.settleWalk();
    // As the walk that found src/new ends, a file is written there: the watch does not follow src/new yet.
    const original = SessionWatch.prototype.followAddedFolders;
    vi.spyOn(SessionWatch.prototype, "followAddedFolders").mockImplementationOnce(function (this: SessionWatch, added: ReadonlySet<string>) {
      writeFileSync(join(root, "src", "new", "late.py"), "late = 1\n");
      notify("src/new/late.py");
      return original.call(this, added);
    });
    await bridge.begin("c1", "Bash", { command: "mkdir" });
    await mkdir(join(root, "src", "new"));
    await writeFile(join(root, "src", "new", "b.py"), "b = 1\n");
    notify("src/new");
    await bridge.finish("c1");
    await bridge.settleWalk();
    const takes = vi.spyOn(SessionWatch.prototype, "take");
    await bridge.begin("c2", "Bash", { command: "next" });
    await bridge.finish("c2");
    await bridge.settleWalk();
    expect(tookPath(await takenSoFar(takes), "src/new")).toBe(true);
  });

  it.runIf(process.platform === "linux")("lists no folder again right after a full walk in a checkout whose attributes set a filter", async () => {
    const { root, bridge } = await fakeWatchFixture({ gitIndex: true, folders: 8, attributes: "*.bin filter=lfs diff=lfs merge=lfs -text\n" });
    // From the first walk's end on, count the folders a walk lists.
    const original = SessionWatch.prototype.endFullWalk;
    vi.spyOn(SessionWatch.prototype, "endFullWalk").mockImplementation(async function (this: SessionWatch, ...args: unknown[]) {
      const answer = await (original as (...given: unknown[]) => Promise<boolean>).apply(this, args);
      fsCounts.watchPrefix ??= `${root}${sep}`;
      return answer;
    });
    await bridge.openWorkspace("filtered");
    await bridge.settleWalk();
    expect(fsCounts.watchPrefix).toBeDefined();
    expect(fsCounts.opendirs).toBe(0);
  });

  it.skipIf(process.platform === "darwin")("lets go of the session folder's watch when the session closes during its first walk", async () => {
    let closing: Promise<void> | undefined;
    let bridgeOf: CodeRuleBridge | undefined;
    const { root, held, bridge } = await fakeWatchFixture({
      gitIndex: true,
      onIgnores: path => {
        if (path === "src/u.py" && closing === undefined) closing = bridgeOf?.close();
      },
    });
    bridgeOf = bridge;
    await bridge.openWorkspace("close-first");
    await bridge.settleWalk();
    await closing;
    expect(closing).toBeDefined();
    expect(held.get(root) ?? 0).toBe(0);
  });

  it.skipIf(process.platform === "darwin").each([
    ["its own read of the index", false],
    ["the first walk's read of the index", true],
  ])("finds the index tree past its last 64 KiB, so a stat refresh moves no walk to a full one (%s)", { timeout: 120_000 }, async (_name, gitIndex) => {
    const { root, bridge } = await fakeWatchFixture({ gitIndex, folders: 1_600 });
    const index = readFileSync(join(root, ".git", "index"));
    expect(index.length - index.lastIndexOf("TREE")).toBeGreaterThan(65_536);
    await bridge.openWorkspace("tree-far");
    await bridge.settleWalk();
    const takes = vi.spyOn(SessionWatch.prototype, "take");
    const past = new Date(Date.now() - 120_000);
    await utimes(join(root, "src", "a.py"), past, past);
    git(root, "update-index", "--refresh");
    expect(readFileSync(join(root, ".git", "index")).equals(index)).toBe(false);
    await bridge.begin("c1", "Bash", { command: "git status" });
    await bridge.finish("c1");
    await bridge.settleWalk();
    const taken = await takenSoFar(takes);
    expect(taken.length).toBeGreaterThan(0);
    expect(taken.map(change => change.kind)).not.toContain("full");
  });

  it.skipIf(process.platform === "darwin").each([
    // IEOT keeps TREE where it was, so the take reads the few bytes there; `link` may grow, so it may read the index again.
    ["index.threads set to a number, which writes IEOT before TREE", ["index.threads", "4"], "IEOT", 0],
    ["a split index, which keeps TREE after its link", ["core.splitIndex", "true"], "link", 1],
  ] as const)("finds the index tree with %s, so a stat refresh moves no walk to a full one", async (_name, config, first, wholeReads) => {
    const { root, bridge } = await fakeWatchFixture({ gitIndex: true, folders: 8, config });
    const index = readFileSync(join(root, ".git", "index"));
    expect(index.indexOf(first)).toBeGreaterThan(0);
    expect(index.indexOf(first)).toBeLessThan(index.indexOf("TREE"));
    await bridge.openWorkspace("tree-after");
    await bridge.settleWalk();
    const takes = vi.spyOn(SessionWatch.prototype, "take");
    fsCounts.indexReads = 0;
    const past = new Date(Date.now() - 120_000);
    await utimes(join(root, "src", "a.py"), past, past);
    git(root, "update-index", "--refresh");
    expect(readFileSync(join(root, ".git", "index")).equals(index)).toBe(false);
    await bridge.begin("c1", "Bash", { command: "git status" });
    await bridge.finish("c1");
    await bridge.settleWalk();
    const taken = await takenSoFar(takes);
    expect(taken.length).toBeGreaterThan(0);
    expect(taken.map(change => change.kind)).not.toContain("full");
    expect(fsCounts.indexReads).toBeLessThanOrEqual(wholeReads);
  });

  it.skipIf(process.platform === "darwin")("moves no walk to a full one when Git refreshes the stats of an index with work staged", async () => {
    const { root, bridge } = await fakeWatchFixture({ gitIndex: true });
    await writeFile(join(root, "src", "a.py"), "x = 2\n");
    git(root, "add", "src/a.py");
    await bridge.openWorkspace("staged-refresh");
    await bridge.settleWalk();
    const takes = vi.spyOn(SessionWatch.prototype, "take");
    const index = readFileSync(join(root, ".git", "index"));
    const past = new Date(Date.now() - 120_000);
    await utimes(join(root, "src", "a.py"), past, past);
    git(root, "update-index", "--refresh");
    expect(readFileSync(join(root, ".git", "index")).equals(index)).toBe(false);
    await bridge.begin("c1", "Bash", { command: "git status" });
    await bridge.finish("c1");
    await bridge.settleWalk();
    const taken = await takenSoFar(takes);
    expect(taken.length).toBeGreaterThan(0);
    expect(taken.map(change => change.kind)).not.toContain("full");
  });

  it.skipIf(process.platform === "darwin")("finds the index after a full walk on a Git before 2.42, whose git var names no configuration file", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "rerail-sw-old-git-")));
    cleanups.push(() => removeFolder(root));
    await writeFile(join(root, "a.py"), "y = 2\n");
    git(root, "init", "--quiet", "-b", "main");
    git(root, "add", "a.py");
    git(root, "commit", "--quiet", "-m", "init");
    // Modules of their own: the configuration reader keeps for the process what Git named, or that it named nothing.
    gitVars.oldGit = true;
    vi.resetModules();
    const { SessionWatch: OwnWatch } = await import("../../../../src/engine/code-rule/session-walk/session-watch.js");
    const { GitReads: OwnReads } = await import("../../../../src/engine/git.js");
    const fakeWatch: TreeWatch = { watch: () => true, unwatch: () => undefined, take: () => [], close: () => undefined };
    const watch = new OwnWatch({ root, treeWatch: fakeWatch });
    const gitReads = new OwnReads();
    cleanups.push(async () => {
      watch.close();
      await gitReads.stop();
    });
    watch.start(new Set([""]));
    await watch.beginFullWalk(gitReads, root);
    await watch.endFullWalk(new Set([""]));
    expect(await watch.take(gitReads, root, new Set(), { acceptsPath: () => true, ignoresPath: () => false })).toEqual({ kind: "none" });
  });
});
