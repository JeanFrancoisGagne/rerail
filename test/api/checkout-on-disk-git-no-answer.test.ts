/**
 * The checkout a repository's request reads when it names none (`checkoutOnDisk`: the pack recommendations, the
 * published packs, Merge Assist's choice): the first recorded checkout Git places as a main checkout. A checkout whose
 * Git gave no answer (one that could not start, the loader's exit 127, or one killed) read as a folder outside Git,
 * which counts as a main checkout, so a linked worktree first in path order was read in the main checkout's place. It
 * is now passed over; when that leaves Git placing no main checkout, the request fails saying Git gave no answer.
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "../../src/api/operation.js";
import { checkoutOnDisk, type Target } from "../../src/api/repository-operations.js";
import { removeFolderSync } from "../support/platform/remove-folder.js";
import { noAnswerEndings, SAID, type GitStandIn } from "../support/processes/git-stand-in.js";

const standIn = vi.hoisted((): GitStandIn => ({ ending: undefined, ask: [], after: 0 }));

vi.mock("../../src/engine/child-process.js", async () => {
  const actual = await vi.importActual<typeof import("../../src/engine/child-process.js")>("../../src/engine/child-process.js");
  const { standInStarts } = await import("../support/processes/git-stand-in.js");
  return { ...actual, ...standInStarts(actual, standIn) };
});

/** What Rerail asks Git for a folder's repository (`LOCATE_ARGS`). */
const LOCATE_ARGS = ["rev-parse", "--show-toplevel", "--path-format=absolute", "--git-common-dir", "--git-dir"];

const roots: string[] = [];
afterEach(() => {
  Object.assign(standIn, { ending: undefined, ask: [], after: 0 });
  for (const root of roots.splice(0)) removeFolderSync(root);
});

function git(cwd: string, ...args: string[]): void {
  execFileSync("git", ["-c", "user.email=test@example.com", "-c", "user.name=Test", ...args], { cwd, encoding: "utf8" });
}

/**
 * A repository's main checkout `app` and its linked worktree `a-wt`, which sorts first, both recorded, the worktree
 * seen last: what `checkoutOnDisk` reads of the repository's target.
 */
function repository(): { target: Target; app: string; worktree: string } {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "rerail-checkout-pick-")));
  roots.push(base);
  const app = join(base, "app");
  const worktree = join(base, "a-wt");
  git(base, "init", "--quiet", "--initial-branch=main", app);
  writeFileSync(join(app, "pyproject.toml"), "[project]\nname = \"app\"\n");
  git(app, "add", ".");
  git(app, "commit", "--quiet", "-m", "seed");
  git(app, "worktree", "add", "--quiet", "-b", "web", worktree);
  const checkouts = [{ checkoutPath: worktree, lastSeenAt: 2 }, { checkoutPath: app, lastSeenAt: 1 }];
  // Only the repository's key and checkouts are read for a target that names no checkout.
  const target = { repository: { repositoryKey: "clone:app", checkouts }, checkout: undefined, folder: app } as unknown as Target;
  return { target, app, worktree };
}

describe("the checkout a repository's request reads, when Git gives no answer about one", () => {
  it("reads the main checkout while Git answers", async () => {
    const { target, app } = repository();
    await expect(checkoutOnDisk(target)).resolves.toBe(app);
  });

  for (const ending of noAnswerEndings([128])) {
    it(`passes over the linked worktree whose Git ended so (${ending}) and reads the main checkout`, async () => {
      const { target, app, worktree } = repository();
      Object.assign(standIn, { ending, ask: ["-C", worktree, ...LOCATE_ARGS] });
      await expect(checkoutOnDisk(target)).resolves.toBe(app);
      expect(standIn.ending).toBeUndefined();
    });

    it(`fails saying Git gave no answer when that leaves no main checkout (${ending})`, async () => {
      const { target, app } = repository();
      Object.assign(standIn, { ending, ask: ["-C", app, ...LOCATE_ARGS] });
      const failed = await checkoutOnDisk(target).then(() => undefined, (error: unknown) => error);
      expect(standIn.ending).toBeUndefined();
      expect(failed).toBeInstanceOf(ApiError);
      expect(failed).toMatchObject({ status: 503, code: "git-no-answer" });
      expect((failed as Error).message).toContain(`Git could not say where the repository of ${app} is: `);
      expect((failed as Error).message).toMatch(SAID[ending]);
    });
  }
});
