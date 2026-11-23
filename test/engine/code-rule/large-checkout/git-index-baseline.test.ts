import { type ChildProcess, execFileSync } from "node:child_process";
import { readFileSync, utimesSync } from "node:fs";
import type * as FileSystem from "node:fs/promises";
import { chmod, mkdir, mkdtemp, opendir, realpath, unlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const fsCounts = vi.hoisted(() => ({
  watchPrefix: undefined as string | undefined,
  opens: 0,
  lstats: 0,
  opendirs: 0,
}));
vi.mock("node:fs/promises", async importOriginal => {
  const actual = await importOriginal<typeof FileSystem>();
  const underWatch = (target: unknown): boolean => {
    const prefix = fsCounts.watchPrefix;
    return prefix !== undefined && String(target).startsWith(prefix);
  };
  return {
    ...actual,
    open: async (...args: Parameters<typeof actual.open>) => {
      if (underWatch(args[0])) fsCounts.opens += 1;
      return await actual.open(...args);
    },
    lstat: async (...args: Parameters<typeof actual.lstat>) => {
      if (underWatch(args[0])) fsCounts.lstats += 1;
      return await actual.lstat(...args);
    },
    opendir: async (...args: Parameters<typeof actual.opendir>) => {
      if (underWatch(args[0])) fsCounts.opendirs += 1;
      return await actual.opendir(...args);
    },
  };
});
/**
 * With `oldGit`, every `git var` Rerail starts asks a variable Git does not know, as before Git 2.42 (exit 129). With
 * `slow`, each one is a process that runs 20 s, kept in `started`, and `slow` is called as it starts.
 */
const gitVars = vi.hoisted(() => ({ oldGit: false, slow: undefined as (() => void) | undefined, started: [] as ChildProcess[] }));
vi.mock("node:child_process", async importOriginal => {
  const original = await importOriginal<typeof import("node:child_process")>();
  const spawn = ((file: string, args: readonly string[], ...rest: never[]) => {
    const gitVar = /(^|[\\/])git(\.exe)?$/iu.test(file) && args.at(-2) === "var";
    if (gitVar && gitVars.slow !== undefined) {
      const child = original.spawn(process.execPath, ["-e", "setTimeout(() => {}, 20000)"], ...rest);
      gitVars.started.push(child);
      gitVars.slow();
      return child;
    }
    return original.spawn(file, gitVar && gitVars.oldGit ? [...args.slice(0, -1), "GIT_RERAIL_NO_SUCH_VARIABLE"] : args, ...rest);
  }) as typeof original.spawn;
  return { ...original, spawn };
});
/** Runs once just before the first walk's `git diff-files`, then clears itself. */
const listingHook = vi.hoisted(() => ({ before: undefined as (() => void) | undefined }));
vi.mock("../../../../src/engine/git.js", async importOriginal => {
  const actual = await importOriginal<typeof GitModule>();
  return {
    ...actual,
    gitBaselineStatusListing: async (...args: Parameters<typeof actual.gitBaselineStatusListing>) => {
      const before = listingHook.before;
      listingHook.before = undefined;
      before?.();
      return await actual.gitBaselineStatusListing(...args);
    },
  };
});

import { CheckoutOwners } from "../../../../src/engine/catalog/checkout-owner.js";
import { CheckoutCodeRuleRouter } from "../../../../src/engine/code-rule/checkout-code-rule-router.js";
import { CodeRuleBridge, type DiscoveryGap } from "../../../../src/engine/code-rule/code-rule-bridge.js";
import { readGitIndexBaseline } from "../../../../src/engine/code-rule/session-walk/git-index-baseline.js";
import type { TreeNotice, TreeWatch } from "../../../../src/engine/code-rule/tree-watch.js";
import type * as GitModule from "../../../../src/engine/git.js";
import { CheckoutCatalogs, startingCheckout } from "../../../../src/engine/code-rule/code-rule-dsl-catalog.js";
import { codeRuleSchema } from "../../../../src/engine/code-rule/code-rule-schema.js";
import type { CodeRuleAuditor, CodeRuleEditBatch, CodeRuleResponse } from "../../../../src/engine/code-rule/code-rule.js";
import { removeFolder } from "../../../support/platform/remove-folder.js";
import { setUpTestRepository } from "../../../support/repository-rules.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  gitVars.oldGit = false;
  gitVars.slow = undefined;
  for (const child of gitVars.started.splice(0)) child.kill();
  listingHook.before = undefined;
  fsCounts.watchPrefix = undefined;
  fsCounts.opens = 0;
  fsCounts.lstats = 0;
  fsCounts.opendirs = 0;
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

interface RepoFixture {
  readonly base: string;
  readonly repo: string;
  readonly databasePath: string;
  readonly router: CheckoutCodeRuleRouter;
  readonly bridge: CodeRuleBridge;
  readonly audits: CodeRuleEditBatch[];
  readonly steers: Array<{ scope: readonly string[]; content: string }>;
  readonly gaps: DiscoveryGap[];
}

async function createRepoFixture(
  count: number,
  beforeOpen?: (repo: string) => Promise<void>,
): Promise<RepoFixture> {
  const base = await realpath(await mkdtemp(join(tmpdir(), "rerail-git-base-")));
  cleanups.push(() => removeFolder(base));
  const repo = join(base, "repo");
  await mkdir(repo, { recursive: true });
  for (let d = 0; d < 4; d += 1) await mkdir(join(repo, "src", `d${d}`), { recursive: true });
  for (let i = 0; i < count; i += 1) {
    const body = i === 0 ? 'print("old")\nx = 0\n' : `def f_${i}():\n    return ${i}\n`;
    await writeFile(join(repo, "src", `d${i % 4}`, `mod_${i}.py`), body);
  }
  await writeFile(join(repo, ".gitignore"), "node_modules/\n");
  git(repo, "init", "--quiet", "-b", "main");
  git(repo, "add", "-A");
  git(repo, "commit", "--quiet", "-m", "init");
  if (beforeOpen !== undefined) await beforeOpen(repo);
  const databasePath = join(base, "rerail.sqlite");
  setUpTestRepository(repo, { library: [{ kind: "code", rule: PRINT_RULE }] }, databasePath);

  const catalogs = new CheckoutCatalogs(databasePath);
  const owners = new CheckoutOwners(() => catalogs.recordedCheckoutsVersion());
  const steers: Array<{ scope: readonly string[]; content: string }> = [];
  const gaps: DiscoveryGap[] = [];
  const router = new CheckoutCodeRuleRouter({
    sessionRoot: repo,
    startingCheckout: startingCheckout(owners, repo).checkoutRoot,
    owners,
    catalogs,
    followGitignore: true,
    steerDelivery: {
      requestSteer: async (_sessionId, _delivery, content, metadata) => {
        steers.push({ scope: metadata?.scope ?? [], content });
        return undefined;
      },
    },
    audits: { start: () => "a1", finish: () => undefined, progress: () => undefined, interrupt: () => undefined },
  });
  const audits: CodeRuleEditBatch[] = [];
  const origAudit = router.auditGeneratedEdits.bind(router);
  vi.spyOn(router, "auditGeneratedEdits").mockImplementation(async (sid, batch) => {
    audits.push(batch);
    return await origAudit(sid, batch);
  });
  const bridge = new CodeRuleBridge(repo, router, {
    discoveryWaitMs: Infinity,
    onDiscoveryGaps: batch => { gaps.push(...batch); },
  });
  cleanups.push(async () => {
    await bridge.close();
    catalogs.close();
  });
  return { base, repo, databasePath, router, bridge, audits, steers, gaps };
}

describe("Git-index-vouched first walk", () => {
  it("skips opening and lstatting clean tracked files on the first walk while still reading dirty and untracked files", async () => {
    const fix = await createRepoFixture(120, async repo => {
      await writeFile(join(repo, "src", "d1", "mod_1.py"), "x = 1\n# dirty\n");
      await writeFile(join(repo, "src", "d2", "untracked.py"), "y = 2\n");
    });

    fsCounts.watchPrefix = `${join(fix.repo, "src")}${sep}`;
    fsCounts.opens = 0;
    fsCounts.lstats = 0;
    fsCounts.opendirs = 0;
    await fix.bridge.openWorkspace("git-base-counts");
    await fix.bridge.settleWalk();

    // Only the 1 dirty file and 1 untracked file under src/ should be opened and lstat'd (0 of the 119 clean tracked files),
    // and the directory scan uses bulk readdir rather than per-entry async opendir iteration.
    expect(fsCounts.opens).toBeLessThanOrEqual(6);
    expect(fsCounts.lstats).toBeLessThanOrEqual(12);
    expect(fsCounts.opendirs).toBe(0);
  });

  it("vouches clean tracked files with work staged when Git refreshes the index's stats before it lists what differs", async () => {
    const fix = await createRepoFixture(120, async repo => {
      await writeFile(join(repo, "src", "d1", "mod_1.py"), "x = 1\n# staged\n");
      git(repo, "add", "src/d1/mod_1.py");
    });
    const index = join(fix.repo, ".git", "index");
    const before = readFileSync(index);
    listingHook.before = () => {
      const past = new Date(Date.now() - 120_000);
      utimesSync(join(fix.repo, "src", "d2", "mod_2.py"), past, past);
      git(fix.repo, "update-index", "--refresh");
    };

    fsCounts.watchPrefix = `${join(fix.repo, "src")}${sep}`;
    await fix.bridge.openWorkspace("git-base-staged-refresh");
    await fix.bridge.settleWalk();

    expect(listingHook.before).toBeUndefined(); // the first walk read the index and listed with Git
    expect(readFileSync(index).equals(before)).toBe(false);
    expect(fsCounts.opens).toBeLessThanOrEqual(6);
  });

  it("recovers exact preimage from Git index blob when a shell command edits a clean tracked file and steers only on new lines", async () => {
    const fix = await createRepoFixture(20);
    await fix.bridge.openWorkspace("git-base-edit");
    await fix.bridge.settleWalk();

    // Clean tracked src/d0/mod_0.py has pre-existing `print("old")` on line 1.
    // A shell edit appending a clean line must NOT steer on line 1; appending `print("new")` MUST steer.
    const target = join(fix.repo, "src", "d0", "mod_0.py");
    await fix.bridge.begin("c1", "Bash", { command: "edit mod_0" });
    await writeFile(target, 'print("old")\nx = 0\n# clean addition\n');
    await fix.bridge.finish("c1");
    await fix.bridge.settleGeneratedEdits();
    expect(fix.steers).toHaveLength(0);
    expect(fix.audits.at(-1)?.edits[0]?.previousText).toBe('print("old")\nx = 0\n');

    await fix.bridge.begin("c2", "Bash", { command: "add violation" });
    await writeFile(target, 'print("old")\nx = 0\n# clean addition\nprint("new")\n');
    await fix.bridge.finish("c2");
    await fix.bridge.settleGeneratedEdits();
    expect(fix.steers.some(s => s.scope.includes("src/d0/mod_0.py"))).toBe(true);
  });

  it("emits no edit when a clean tracked file is touched or rewritten with identical bytes, and reports deletions", async () => {
    const fix = await createRepoFixture(16);
    await fix.bridge.openWorkspace("git-base-touch-del");
    await fix.bridge.settleWalk();

    const touched = join(fix.repo, "src", "d1", "mod_1.py");
    const now = new Date(Date.now() + 5_000);
    await fix.bridge.begin("c1", "Bash", { command: "touch mod_1" });
    await utimes(touched, now, now);
    await fix.bridge.finish("c1");
    expect(fix.audits).toHaveLength(0);

    const deleted = join(fix.repo, "src", "d2", "mod_2.py");
    await fix.bridge.begin("c2", "Bash", { command: "rm mod_2" });
    await unlink(deleted);
    await fix.bridge.finish("c2");
    expect(fix.audits.some(b => b.edits.some(e => e.path === "src/d2/mod_2.py" && e.deleted === true))).toBe(true);
  });

  it("keeps first-sight text of a dirty tracked file and tracks external edits made outside the session", async () => {
    const fix = await createRepoFixture(16, async repo => {
      await writeFile(join(repo, "src", "d3", "mod_3.py"), "x = 3\n# dirty before session\n");
    });
    await fix.bridge.openWorkspace("git-base-ext");
    await fix.bridge.settleWalk();

    // Shell edits the pre-dirty file: preimage must be the dirty first-sight text, not HEAD.
    const dirtyPath = join(fix.repo, "src", "d3", "mod_3.py");
    await fix.bridge.begin("c1", "Bash", { command: "append dirty" });
    await writeFile(dirtyPath, "x = 3\n# dirty before session\nprint('added')\n");
    await fix.bridge.finish("c1");
    await fix.bridge.settleGeneratedEdits();
    expect(fix.audits.at(-1)?.edits[0]?.previousText).toBe("x = 3\n# dirty before session\n");

    // External writer modifies clean tracked mod_4.py outside any tool call: no steer, text remembered as other-writer.
    const extPath = join(fix.repo, "src", "d0", "mod_4.py");
    await writeFile(extPath, "x = 99\n# external edit\n");
    await fix.bridge.checkpoint("turn");
    await fix.bridge.settleGeneratedEdits();
    expect(fix.steers.some(s => s.scope.includes("src/d0/mod_4.py"))).toBe(false);

    // Later shell edit on mod_4.py must measure from the external writer's text.
    await fix.bridge.begin("c2", "Bash", { command: "append ext" });
    await writeFile(extPath, "x = 99\n# external edit\nprint('shell')\n");
    await fix.bridge.finish("c2");
    await fix.bridge.settleGeneratedEdits();
    expect(fix.audits.at(-1)?.edits[0]?.previousText).toBe("x = 99\n# external edit\n");
  });

  it("reads assume-unchanged files on first walk and falls back cleanly on unreadable directories", async () => {
    const fix = await createRepoFixture(12, async repo => {
      git(repo, "update-index", "--assume-unchanged", "src/d1/mod_5.py");
      await writeFile(join(repo, "src", "d1", "mod_5.py"), "x = 5\n# assume-unchanged edit\n");
    });
    await fix.bridge.openWorkspace("git-base-assume");
    await fix.bridge.settleWalk();

    // Since mod_5.py was assume-unchanged, it was read on Walk #1; a shell edit sees its real baseline or triggers an edit.
    await fix.bridge.begin("c1", "Bash", { command: "append assume" });
    await writeFile(join(fix.repo, "src", "d1", "mod_5.py"), "x = 5\n# assume-unchanged edit\nprint('x')\n");
    await fix.bridge.finish("c1");
    await fix.bridge.settleGeneratedEdits();
    expect(fix.steers.some(s => s.scope.includes("src/d1/mod_5.py"))).toBe(true);
  });

  it.skipIf(process.platform === "win32")("records a discovery gap when a subfolder is unreadable", async () => {
    let lockedDir = "";
    const fix = await createRepoFixture(12, async repo => {
      lockedDir = join(repo, "src", "locked");
      await mkdir(lockedDir, { recursive: true });
      await writeFile(join(lockedDir, "secret.py"), "x = 1\n");
      await chmod(lockedDir, 0o000);
    });
    cleanups.push(async () => {
      if (lockedDir) await chmod(lockedDir, 0o755).catch(() => undefined);
    });
    // Verify the test process itself cannot open the locked folder (skip if running as root).
    const unreadable = await opendir(lockedDir).then(async d => { await d.close(); return false; }, () => true);
    if (!unreadable) return;

    await fix.bridge.openWorkspace("git-base-locked");
    await fix.bridge.settleWalk();
    await fix.bridge.checkpoint("turn");
    expect(fix.gaps.some(g => g.path === "src/locked")).toBe(true);
  });
});

describe("Git-index baseline against an index Git rewrites meanwhile", () => {
  it.each([
    ["", false],
    [" with other work staged, so the index holds no valid tree", true],
  ])("reads every file when a path is staged before Git lists what differs%s, so a later write's preimage is what the disk held", async (_name, staged) => {
    const A = "x = 1\n";
    const B = "x = 1\nprint('before the session')\n";
    const root = await realpath(await mkdtemp(join(tmpdir(), "rerail-git-base-moved-")));
    cleanups.push(() => removeFolder(root));
    await writeFile(join(root, "foo.py"), A);
    git(root, "init", "--quiet", "-b", "main");
    git(root, "add", "foo.py");
    git(root, "commit", "--quiet", "-m", "init");
    if (staged) {
      await writeFile(join(root, "other.py"), "y = 2\n");
      git(root, "add", "other.py");
    }
    // Changed before the session and not staged; stamped well before the session starts.
    await writeFile(join(root, "foo.py"), B);
    const past = new Date(Date.now() - 60_000);
    await utimes(join(root, "foo.py"), past, past);
    listingHook.before = () => git(root, "add", "foo.py");

    const queued: TreeNotice[] = [];
    const fakeWatch: TreeWatch = { watch: () => true, unwatch: () => undefined, take: () => queued.splice(0), close: () => undefined };
    const batches: CodeRuleEditBatch[] = [];
    const auditor: CodeRuleAuditor = {
      openWorkspace: async () => undefined,
      acceptsPath: path => path.endsWith(".py"),
      walkView: () => ({
        acceptsPath: path => path.endsWith(".py"), readsPath: path => path.endsWith(".py"), ignoresPath: () => false,
        sourceRoot: () => root, followsGitignore: true,
      }),
      auditGeneratedEdits: async (_sid, batch): Promise<CodeRuleResponse> => {
        batches.push(batch);
        return { revision: batch.revision, disposition: "continue", violations: [], failures: [] };
      },
      settleGeneratedEdits: async () => undefined,
      settle: async () => undefined,
      close: async () => undefined,
    };
    const bridge = new CodeRuleBridge(root, auditor, { discoveryWaitMs: Infinity, treeWatch: fakeWatch });
    cleanups.push(() => bridge.close());
    await bridge.openWorkspace(staged ? "git-base-moved-staged" : "git-base-moved");
    await bridge.settleWalk();
    expect(listingHook.before).toBeUndefined(); // the first walk read the index and listed with Git

    await bridge.begin("c1", "Bash", { command: "echo >> foo.py" });
    await writeFile(join(root, "foo.py"), `${B}print('agent')\n`);
    queued.push({ root, changed: ["foo.py"], renamed: [], lost: false, ended: false });
    await bridge.finish("c1");
    await bridge.settleWalk();
    const edits = batches.flatMap(batch => batch.edits).filter(edit => edit.path === "foo.py");
    expect(edits.length).toBeGreaterThan(0);
    // The file held B as the session began: A, the index's blob before the `git add`, is no preimage of the write.
    expect(edits.some(edit => edit.previousText === A)).toBe(false);
  });
});

describe("Git-index baseline attribute files", () => {
  async function attributesRepo(): Promise<{ base: string; repo: string }> {
    const base = await realpath(await mkdtemp(join(tmpdir(), "rerail-git-base-attrs-")));
    cleanups.push(() => removeFolder(base));
    const repo = join(base, "repo");
    await mkdir(join(repo, "src", "sub"), { recursive: true });
    await writeFile(join(repo, "src", "a.py"), "a = 1\n");
    await writeFile(join(repo, "src", "sub", "b.py"), "b = 2\n");
    git(repo, "init", "--quiet", "-b", "main");
    git(repo, "add", "-A");
    git(repo, "commit", "--quiet", "-m", "init");
    return { base, repo };
  }

  async function baselineOf(repo: string, sessionRoot: string): Promise<unknown> {
    const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo, encoding: "utf8" }).trim();
    const later = Date.now() + 60_000;
    return await readGitIndexBaseline({
      checkout: repo, sessionRoot, head, startedAt: later, observedAt: later, maxSourceBytes: 1024 * 1024, worktrees: new Set(),
      view: { acceptsPath: () => true, ignoresPath: () => false },
    });
  }

  it("vouches the tracked files when no attribute file sets a filter", async () => {
    const { repo } = await attributesRepo();
    expect(await baselineOf(repo, repo)).toBeDefined();
  });

  it.each([
    ["the file core.attributesFile names", "", async (base: string, repo: string) => {
      await writeFile(join(base, "attributes"), "*.py filter=crypt\n");
      git(repo, "config", "core.attributesFile", join(base, "attributes"));
    }],
    ["an untracked .gitattributes in the session folder", "", async (_base: string, repo: string) => {
      await writeFile(join(repo, "src", ".gitattributes"), "*.py ident\n");
    }],
    ["an untracked .gitattributes above the session folder", "src/sub", async (_base: string, repo: string) => {
      await writeFile(join(repo, "src", ".gitattributes"), "*.py filter=crypt\n");
    }],
    ["a tracked .gitattributes that sets an encoding", "", async (_base: string, repo: string) => {
      await writeFile(join(repo, "src", ".gitattributes"), "*.py working-tree-encoding=UTF-16LE\n");
      git(repo, "add", "src/.gitattributes");
      git(repo, "commit", "--quiet", "-m", "attributes");
    }],
  ])("reads every file when %s changes what the disk holds against the blob", async (_name, session, setUp) => {
    const { base, repo } = await attributesRepo();
    await setUp(base, repo);
    expect(await baselineOf(repo, join(repo, session))).toBeUndefined();
  });

  it("vouches the tracked files on a Git before 2.42, whose git var names no attribute file", async () => {
    const { repo } = await attributesRepo();
    gitVars.oldGit = true;
    expect(await baselineOf(repo, repo)).toBeDefined();
  });

  it("reads every file on a Git before 2.42 when the file core.attributesFile names sets a filter", async () => {
    const { base, repo } = await attributesRepo();
    await writeFile(join(base, "attributes"), "*.py filter=crypt\n");
    git(repo, "config", "core.attributesFile", join(base, "attributes"));
    gitVars.oldGit = true;
    expect(await baselineOf(repo, repo)).toBeUndefined();
  });
});

describe("Git-index baseline and the session's close", () => {
  it("leaves no Git running once a session closed while its first walk asked Git for the attribute files", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "rerail-git-base-close-")));
    cleanups.push(() => removeFolder(root));
    await writeFile(join(root, "a.py"), "x = 1\n");
    git(root, "init", "--quiet", "-b", "main");
    git(root, "add", "a.py");
    git(root, "commit", "--quiet", "-m", "init");
    const auditor: CodeRuleAuditor = {
      openWorkspace: async () => undefined,
      acceptsPath: path => path.endsWith(".py"),
      walkView: () => ({
        acceptsPath: path => path.endsWith(".py"), readsPath: path => path.endsWith(".py"), ignoresPath: () => false,
        sourceRoot: () => root, followsGitignore: true,
      }),
      auditGeneratedEdits: async (_sid, batch): Promise<CodeRuleResponse> => ({ revision: batch.revision, disposition: "continue", violations: [], failures: [] }),
      settleGeneratedEdits: async () => undefined,
      settle: async () => undefined,
      close: async () => undefined,
    };
    const bridge = new CodeRuleBridge(root, auditor, { discoveryWaitMs: Infinity });
    let closing: Promise<void> | undefined;
    gitVars.slow = () => {
      setImmediate(() => { closing ??= bridge.close(); });
    };
    await bridge.openWorkspace("git-base-close");
    await vi.waitFor(() => expect(closing).toBeDefined(), { timeout: 30_000, interval: 20 });
    await closing;
    expect(gitVars.started.length).toBeGreaterThan(0);
    expect(gitVars.started.filter(child => child.exitCode === null && child.signalCode === null)).toHaveLength(0);
  });
});
