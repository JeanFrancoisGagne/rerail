import { execFileSync } from "node:child_process";
import type { Dirent, Stats } from "node:fs";
import type * as FileSystem from "node:fs/promises";
import { mkdir, mkdtemp, realpath, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { afterEach, describe, expect, it, vi } from "vitest";
import type * as StableJson from "../../../../src/engine/stable-json.js";
import type * as Git from "../../../../src/engine/git.js";

const sortCounts = vi.hoisted(() => ({ calls: 0 }));
vi.mock("../../../../src/engine/stable-json.js", async importOriginal => {
  const actual = await importOriginal<typeof StableJson>();
  return {
    ...actual,
    compareDeterministicStrings: (left: string, right: string): number => {
      sortCounts.calls += 1;
      return actual.compareDeterministicStrings(left, right);
    },
  };
});

const virtualTree = vi.hoisted(() => ({
  root: undefined as string | undefined,
  files: [] as string[],
}));
vi.mock("node:fs/promises", async importOriginal => {
  const actual = await importOriginal<typeof FileSystem>();
  const fakeStats = (isDir: boolean): Stats => ({
    isDirectory: () => isDir,
    isFile: () => !isDir,
    isSymbolicLink: () => false,
    size: 32,
    mtimeMs: 1_000_000,
    ctimeMs: 1_000_000,
    ino: 1,
    dev: 1,
  }) as unknown as Stats;
  return {
    ...actual,
    opendir: async (...args: Parameters<typeof actual.opendir>) => {
      const target = String(args[0]);
      if (virtualTree.root !== undefined && target === virtualTree.root) {
        const entries: Dirent[] = virtualTree.files.map(name => ({
          name,
          isDirectory: () => false,
          isFile: () => true,
          isSymbolicLink: () => false,
        }) as unknown as Dirent);
        return {
          async *[Symbol.asyncIterator]() {
            for (const entry of entries) yield entry;
          },
          close: async () => undefined,
        } as unknown as Awaited<ReturnType<typeof actual.opendir>>;
      }
      return await actual.opendir(...args);
    },
    lstat: async (...args: Parameters<typeof actual.lstat>) => {
      const target = String(args[0]);
      if (virtualTree.root !== undefined && target.startsWith(virtualTree.root) && target !== virtualTree.root) {
        return fakeStats(false) as Awaited<ReturnType<typeof actual.lstat>>;
      }
      return await actual.lstat(...args);
    },
  };
});

vi.mock("../../../../src/engine/git.js", async importOriginal => {
  const actual = await importOriginal<typeof Git>();
  return {
    ...actual,
    gitModifiedOrUntrackedPaths: async (...args: Parameters<typeof actual.gitModifiedOrUntrackedPaths>) => {
      if (virtualTree.root !== undefined && args[0] === virtualTree.root) return [];
      return await actual.gitModifiedOrUntrackedPaths(...args);
    },
  };
});

import { CheckoutOwners } from "../../../../src/engine/catalog/checkout-owner.js";
import { CheckoutCodeRuleRouter } from "../../../../src/engine/code-rule/checkout-code-rule-router.js";
import { CodeRuleBridge, type ObservedSource, type SourceObservationCache } from "../../../../src/engine/code-rule/code-rule-bridge.js";
import { CheckoutCatalogs, startingCheckout } from "../../../../src/engine/code-rule/code-rule-dsl-catalog.js";
import { NativeCodeRuleEnforcer } from "../../../../src/engine/code-rule/code-rule-enforcer.js";
import { codeRuleSchema } from "../../../../src/engine/code-rule/code-rule-schema.js";
import type { CodeRuleAuditor, CodeRuleEditBatch, CodeRuleResponse } from "../../../../src/engine/code-rule/code-rule.js";
import { fileStamp } from "../../../../src/engine/file-stamp.js";
import { removeFolder } from "../../../support/platform/remove-folder.js";
import { setUpTestRepository } from "../../../support/repository-rules.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  virtualTree.root = undefined;
  virtualTree.files = [];
  vi.restoreAllMocks();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function git(cwd: string, ...args: string[]): void {
  execFileSync("git", ["-c", "user.name=Rerail", "-c", "user.email=rerail@local", ...args], { cwd, stdio: "ignore" });
}

const PRINT_RULE = codeRuleSchema.parse({
  format: "rerail.policy/v1", id: "test:print", revision: 1, mode: "steer",
  scope: { include: ["**/*.py"], exclude: [] },
  clauses: [{ id: "print", violation: { code: "P", anchor: "witness.span", message: "No print" }, forbid: { ast: { language: "python", rule: { pattern: "print($ARG)" } } } }],
});

function simpleAuditor(onAudit: (batch: CodeRuleEditBatch) => void): CodeRuleAuditor {
  return {
    openWorkspace: async () => undefined,
    acceptsPath: path => path.endsWith(".py"),
    auditGeneratedEdits: async (_sessionId, batch): Promise<CodeRuleResponse> => {
      onAudit(batch);
      return { revision: batch.revision, disposition: "continue", violations: [], failures: [] };
    },
    settleGeneratedEdits: async () => undefined,
    settle: async () => undefined,
    close: async () => undefined,
  };
}

async function seedPlainFiles(root: string, count: number): Promise<void> {
  await mkdir(join(root, "src"), { recursive: true });
  for (let i = 0; i < count; i += 1) await writeFile(join(root, "src", `f_${i}.py`), `x = ${i}\n`);
}

async function seedGitRepo(count: number): Promise<{ base: string; repo: string; databasePath: string }> {
  const base = await realpath(await mkdtemp(join(tmpdir(), "rerail-lc-cost-")));
  cleanups.push(() => removeFolder(base));
  const repo = join(base, "repo");
  await mkdir(repo, { recursive: true });
  for (let d = 0; d < 4; d += 1) await mkdir(join(repo, "src", `d${d}`), { recursive: true });
  for (let i = 0; i < count; i += 1) await writeFile(join(repo, "src", `d${i % 4}`, `mod_${i}.py`), `def f_${i}():\n    return ${i}\n`);
  await writeFile(join(repo, ".gitignore"), "node_modules/\n");
  git(repo, "init", "--quiet", "-b", "main");
  git(repo, "add", "-A");
  git(repo, "commit", "--quiet", "-m", "init");
  const databasePath = join(base, "rerail.sqlite");
  setUpTestRepository(repo, { library: [{ kind: "code", rule: PRINT_RULE }] }, databasePath);
  return { base, repo, databasePath };
}

describe("large checkout cost: super-linear steps and per-file lookups", () => {
  it("does not sort unchanged files on later walks", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "rerail-lc-sort-")));
    cleanups.push(() => removeFolder(root));
    await seedPlainFiles(root, 200);
    const bridge = new CodeRuleBridge(root, simpleAuditor(() => undefined), { discoveryWaitMs: Infinity });
    cleanups.push(() => bridge.close());
    await bridge.openWorkspace("sort-session");
    await bridge.settleWalk();

    sortCounts.calls = 0;
    await bridge.checkpoint("turn");
    expect(sortCounts.calls).toBe(0);
  });

  it("looks up checkout ownership per folder and checks ignoresPath at most once per file on first walk", async () => {
    const { repo, databasePath } = await seedGitRepo(120);
    const catalogs = new CheckoutCatalogs(databasePath);
    const owners = new CheckoutOwners(() => catalogs.recordedCheckoutsVersion());
    const router = new CheckoutCodeRuleRouter({
      sessionRoot: repo,
      startingCheckout: startingCheckout(owners, repo).checkoutRoot,
      owners,
      catalogs,
      followGitignore: true,
      steerDelivery: { requestSteer: async () => undefined },
      audits: { start: () => "a1", finish: () => undefined, progress: () => undefined, interrupt: () => undefined },
    });
    const bridge = new CodeRuleBridge(repo, router, { discoveryWaitMs: Infinity });
    cleanups.push(async () => {
      await bridge.close();
      catalogs.close();
    });

    const ownerSpy = vi.spyOn(owners, "ownerOf");
    const ignoreSpy = vi.spyOn(NativeCodeRuleEnforcer.prototype, "ignoresPath");
    await bridge.openWorkspace("owner-session");
    await bridge.settleWalk();

    // 120 files in 4 subfolders: ownership is per folder, not per file; ignore is checked at most once per file per walk
    // (at main, baseline + immediate follow-up walk called ignoresPath ~375 times because Walk #1 checked every file twice).
    expect(ownerSpy.mock.calls.length).toBeLessThan(30);
    expect(ignoreSpy.mock.calls.length).toBeLessThanOrEqual(260);
  });

  it("groups 20,000 first-seen files by owning checkout without quadratic event-loop stall", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "rerail-lc-group-")));
    cleanups.push(() => removeFolder(root));
    const count = 20_000;
    const names = Array.from({ length: count }, (_, i) => `mod_${i}.py`);
    const stamp = fileStamp({ dev: 1, ino: 1, size: 32, mtimeMs: 1_000_000, ctimeMs: 1_000_000 });
    const seed = new Map<string, ObservedSource>();
    for (const name of names) {
      seed.set(name, { path: name, language: "python", stamp, observedAt: 2_000_000, modifiedAt: 1_000_000, digest: "aa" });
    }
    const observations: SourceObservationCache = new Map([[root, seed]]);
    virtualTree.root = root;
    virtualTree.files = names;

    const sourceRootCalls = vi.fn(() => root);
    const bridge = new CodeRuleBridge(root, { ...simpleAuditor(() => undefined), sourceRoot: sourceRootCalls }, { observations, discoveryWaitMs: Infinity });
    cleanups.push(() => bridge.close());

    const delay = monitorEventLoopDelay({ resolution: 10 });
    delay.enable();
    await bridge.openWorkspace("group-session");
    await bridge.settleWalk();
    delay.disable();

    expect(sourceRootCalls.mock.calls.length).toBeGreaterThanOrEqual(count);
    const maxPauseMs = delay.max / 1e6;
    expect(maxPauseMs).toBeLessThan(600);
  });
});
