import { execFileSync } from "node:child_process";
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

import { CheckoutOwners } from "../../../../src/engine/catalog/checkout-owner.js";
import { CheckoutCodeRuleRouter } from "../../../../src/engine/code-rule/checkout-code-rule-router.js";
import { CodeRuleBridge, type DiscoveryGap } from "../../../../src/engine/code-rule/code-rule-bridge.js";
import { CheckoutCatalogs, startingCheckout } from "../../../../src/engine/code-rule/code-rule-dsl-catalog.js";
import { codeRuleSchema } from "../../../../src/engine/code-rule/code-rule-schema.js";
import type { CodeRuleEditBatch } from "../../../../src/engine/code-rule/code-rule.js";
import { removeFolder } from "../../../support/platform/remove-folder.js";
import { setUpTestRepository } from "../../../support/repository-rules.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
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
