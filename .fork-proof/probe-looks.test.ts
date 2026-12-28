// Probe (never committed): how many times the walks read each file's time (lstat calls naming it) for a first walk of
// 40 tracked files, a branch switch no session made and one a session's command made (40 files each), and a session's
// command that changes 1 file and one that changes 40, in another worktree watched as on macOS and Windows. Run at the
// head and over main's source; the difference is the looks before a change is called an agent's. Prints PROBE lines:
// each scenario's lstat counts per file (the distinct counts, joined by '/') and how the changes were attributed.
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, it, vi } from "vitest";
import { WorktreeNotices } from "../../../../src/engine/code-rule/worktree-notices.js";
import { WorktreeWalks } from "../../../../src/engine/code-rule/worktree-walks.js";
import { StampTreeWatch } from "./support/stamp-tree-watch.js";
import { attributed, commanded, git, registerWorktreeWalksCleanup, repository, session, stats, turn, type Session } from "./support/worktree-walks-harness.js";

vi.mock("../../../../src/engine/code-rule/walk-read-buffers.js", async importOriginal => (await import("./support/worktree-walks-mocks.js")).mockWalkReadBuffers(await importOriginal()));
vi.mock("node:fs/promises", async importOriginal => (await import("./support/worktree-walks-mocks.js")).mockFsPromises(await importOriginal()));
vi.mock("../../../../src/engine/git.js", async importOriginal => (await import("./support/worktree-walks-mocks.js")).mockGit(await importOriginal()));
vi.setConfig({ testTimeout: 120_000 });
registerWorktreeWalksCleanup();

/** Runs `run` as one command of `watching` in `root`, with the notices of `root` held until it ended. */
async function inCommand(watching: Session, watch: StampTreeWatch, walks: WorktreeWalks, root: string, run: () => Promise<void>): Promise<void> {
  watch.hold(root);
  try {
    await commanded([watching], root, async () => {
      await walks.idle();
      await run();
    });
  } finally {
    watch.release(root);
  }
}

describe("probe looks", () => {
  it("counts each file's lstat calls in each scenario", async () => {
    const { worktrees, checkouts } = await repository();
    const w3 = worktrees[2]!;
    const files = Array.from({ length: 40 }, (_, index) => join(w3, "src", `m${index}.py`));
    const counts = (of: readonly string[]): string => [...new Set(of.map(file => stats.filter(path => path === file).length))].join("/");
    git(w3, "switch", "--quiet", "-c", "files");
    for (const file of files) await writeFile(file, "m = 1\n");
    git(w3, "add", ".");
    git(w3, "commit", "--quiet", "-m", "files");
    git(w3, "switch", "--quiet", "-c", "alt");
    for (const file of files) await writeFile(file, "m = 3\n");
    git(w3, "commit", "--quiet", "-am", "alt");
    git(w3, "switch", "--quiet", "files");
    const watch = new StampTreeWatch();
    const walks = new WorktreeWalks({ gapMs: 0, notices: new WorktreeNotices({ treeWatch: watch, platform: "darwin" }) });
    stats.length = 0;
    const watching = await session(worktrees[0]!, checkouts, walks);
    await turn(watching);
    console.log("PROBE first-walk", `lstat=${counts(files)}`);
    stats.length = 0;
    git(w3, "switch", "--quiet", "alt");
    await turn(watching);
    console.log("PROBE switch-by-none", `lstat=${counts(files)}`, `attributed=${JSON.stringify(attributed(watching).length)}`);
    stats.length = 0;
    await inCommand(watching, watch, walks, w3, async () => { git(w3, "switch", "--quiet", "files"); });
    await turn(watching);
    console.log("PROBE switch-in-command", `lstat=${counts(files)}`, `attributed=${JSON.stringify(attributed(watching).length)}`);
    const before = attributed(watching).length;
    stats.length = 0;
    await inCommand(watching, watch, walks, w3, async () => { await writeFile(files[0]!, "m = 10\n"); });
    await turn(watching);
    console.log("PROBE command-1", `lstat=${counts(files.slice(0, 1))}`, `others=${counts(files.slice(1))}`, `attributed=${JSON.stringify(attributed(watching).slice(before))}`);
    const before40 = attributed(watching).length;
    stats.length = 0;
    await inCommand(watching, watch, walks, w3, async () => { for (const file of files) await writeFile(file, "m = 20\n"); });
    await turn(watching);
    const writers = attributed(watching).slice(before40).map(([paths, , how]) => `${how ?? "none"}:${paths.length}`);
    console.log("PROBE command-40", `lstat=${counts(files)}`, `attributed=${writers.join(",")}`);
  });
});
