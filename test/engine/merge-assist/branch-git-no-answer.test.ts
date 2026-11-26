/**
 * Merge Assist's read of the branch checked out (`currentBranchAsync`) when the Git asked gives no answer: one that
 * could not start (Windows' 0xC0000142, on Linux the loader's exit 127) or one killed. It read every ending but exit 0
 * as a detached HEAD, which the status showed and the conflict check took for the checkout's own work. It now fails
 * naming the ask and how Git ended. Git's own answer for a detached HEAD, exit 1, still reads as one.
 */
import { realpathSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { currentBranchAsync } from "../../../src/engine/merge-assist/branch-git.js";
import { commit, git } from "../../support/merge-assist/git.js";
import { removeFolder } from "../../support/platform/remove-folder.js";
import { noAnswerEndings, SAID, type GitStandIn } from "../../support/processes/git-stand-in.js";

const standIn = vi.hoisted((): GitStandIn => ({ ending: undefined, ask: [], after: 0 }));

vi.mock("../../../src/engine/child-process.js", async importOriginal => {
  const actual = await importOriginal<typeof import("../../../src/engine/child-process.js")>();
  const { standInStarts } = await import("../../support/processes/git-stand-in.js");
  return { ...actual, ...standInStarts(actual, standIn) };
});

const roots: string[] = [];
afterEach(async () => {
  Object.assign(standIn, { ending: undefined, ask: [], after: 0 });
  await Promise.all(roots.splice(0).map(root => removeFolder(root)));
});

/** A repository on the branch `feature`. */
async function repository(): Promise<string> {
  const root = realpathSync(await mkdtemp(join(tmpdir(), "rerail-branch-git-no-answer-")));
  roots.push(root);
  git(root, "init", "--quiet", "-b", "main");
  commit(root, { "README.md": "seed\n" }, "seed");
  git(root, "checkout", "--quiet", "-b", "feature");
  return root;
}

const ASK = ["symbolic-ref", "--quiet", "HEAD"];

describe("the branch checked out, when Git gives no answer", () => {
  for (const ending of noAnswerEndings([1, 128])) {
    it(`fails naming the ask when its Git ends so (${ending}), rather than say HEAD is detached`, async () => {
      const root = await repository();
      Object.assign(standIn, { ending, ask: ASK });
      const failed = await currentBranchAsync(root).then(() => undefined, (error: unknown) => error);
      expect(standIn.ending).toBeUndefined();
      expect(failed).toBeInstanceOf(Error);
      expect((failed as Error).message).toContain(`Git could not say what \`git ${ASK.join(" ")}\` answers in ${root}: `);
      expect((failed as Error).message).toMatch(SAID[ending]);
      await expect(currentBranchAsync(root)).resolves.toBe("feature");
    });
  }

  it("still reads Git's answer for a detached HEAD", async () => {
    const root = await repository();
    git(root, "checkout", "--quiet", "--detach");
    await expect(currentBranchAsync(root)).resolves.toBeNull();
  });
});
