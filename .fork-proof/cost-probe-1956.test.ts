// A throwaway count, never committed: the Git processes and the blobs a shell call's walk asks for in each scene of a
// branch move, written as JSON lines to COST_OUT. Run at the head and over the base's source (probe-patch.sh red.patch).
import { appendFileSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, it, vi } from "vitest";
import { asyncGitCalls, batchWrites } from "./bridge/support/bridge-mocks.js";
import { git, opened, registerBridgeCleanup, shell, twoBranches } from "./bridge/support/bridge-harness.js";

vi.mock("../../../src/engine/git-head-reader.js", async importOriginal => (await import("./bridge/support/bridge-mocks.js")).mockGitHeadReader(await importOriginal()));
vi.mock("../../../src/engine/git-crlf-reader.js", async importOriginal => (await import("./bridge/support/bridge-mocks.js")).mockGitCrlfReader(await importOriginal()));
vi.mock("node:child_process", async importOriginal => (await import("./bridge/support/bridge-mocks.js")).mockChildProcess(await importOriginal()));
vi.mock("node:fs/promises", async importOriginal => (await import("./bridge/support/bridge-mocks.js")).mockFsPromises(await importOriginal()));
vi.mock("../../../src/engine/code-rule/walk-read-buffers.js", async importOriginal => (await import("./bridge/support/bridge-mocks.js")).mockWalkReadBuffers(await importOriginal()));
vi.mock("../../../src/engine/git.js", async importOriginal => (await import("./bridge/support/bridge-mocks.js")).mockGit(await importOriginal()));

registerBridgeCleanup();

const OUT = process.env.COST_OUT ?? "cost.jsonl";

function blobLines(): number {
  return batchWrites().filter(({ form }) => form === "--batch").flatMap(({ writes }) => writes.flat()).filter(line => !line.endsWith(":./")).length;
}

const SCENES: ReadonlyArray<readonly [string, (root: string) => void | Promise<void>]> = [
  ["edit, no move", root => writeFile(join(root, "src", "a.py"), "old\nmine\n")],
  ["switch alone", root => git(root, "switch", "--quiet", "other")],
  ["pull alone", root => git(root, "pull", "--quiet", "--ff-only", ".", "other")],
  ["rebase alone", root => git(root, "rebase", "--quiet", "other")],
  ["write and commit, no move", async root => { await writeFile(join(root, "src", "a.py"), "old\nmine\n"); git(root, "commit", "--quiet", "-am", "mine"); }],
  ["switch, then a commit of no file", root => { git(root, "switch", "--quiet", "other"); git(root, "commit", "--quiet", "--allow-empty", "-m", "e"); }],
  ["switch, write a new file, commit", async root => {
    git(root, "switch", "--quiet", "other");
    await writeFile(join(root, "src", "mine.py"), "violation\nmine\n");
    git(root, "add", "src/mine.py");
    git(root, "commit", "--quiet", "-m", "mine");
  }],
  ["switch, edit what it wrote, commit", async root => {
    git(root, "switch", "--quiet", "other");
    await writeFile(join(root, "src", "a.py"), "old\nviolation\nmine\n");
    git(root, "commit", "--quiet", "-am", "mine");
  }],
];

describe("cost of a shell call's walk after a branch move", () => {
  it.each(SCENES)("%s", async (scene, run) => {
    const root = await twoBranches();
    const { bridge, auditGeneratedEdits } = await opened(root);
    asyncGitCalls.args.length = 0;
    const blobsBefore = blobLines();
    await shell(bridge, () => run(root));
    const kinds: Record<string, number> = {};
    for (const args of asyncGitCalls.args) {
      const at = args.indexOf("-C");
      const verb = args.slice(at < 0 ? 0 : at + 2).find(arg => !arg.startsWith("-")) ?? "?";
      kinds[verb] = (kinds[verb] ?? 0) + 1;
    }
    const audited = auditGeneratedEdits.mock.calls.flatMap(([, batch]) => batch.edits.map(edit => edit.path));
    appendFileSync(OUT, `${JSON.stringify({ scene, processes: asyncGitCalls.args.length, blobs: blobLines() - blobsBefore, kinds, audited })}\n`);
  });
});
