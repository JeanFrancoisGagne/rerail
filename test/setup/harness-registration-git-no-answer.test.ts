/**
 * Set-up in a linked worktree writes Claude Code's local settings into the main checkout, which Git names. When the Git
 * asked for it gives no answer (one that could not start, the loader's exit 127, or one killed), set-up read that as no
 * main checkout and wrote them into the worktree, where each later set-up kept them. It now stops before it writes
 * anything, naming the ask and how Git ended, and the next set-up, with Git answering, writes them where it should.
 * Windows keeps local settings in the folder set-up runs in, and asks Git nothing for them.
 */
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, realpath, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import { registerHarnesses } from "../../src/setup/harness-registration.js";
import { removeFolder } from "../support/platform/remove-folder.js";
import { noAnswerEndings, SAID, type GitStandIn } from "../support/processes/git-stand-in.js";

const standIn = vi.hoisted((): GitStandIn => ({ ending: undefined, ask: [], after: 0 }));

vi.mock("../../src/engine/child-process.js", async () => {
  const actual = await vi.importActual<typeof import("../../src/engine/child-process.js")>("../../src/engine/child-process.js");
  const { standInStarts } = await import("../support/processes/git-stand-in.js");
  return { ...actual, ...standInStarts(actual, standIn) };
});

const temporaryDirectories: string[] = [];
afterEach(async () => {
  Object.assign(standIn, { ending: undefined, ask: [], after: 0 });
  await Promise.all(temporaryDirectories.splice(0).map(path => removeFolder(path)));
});

const git = promisify(execFile);

/** A main checkout whose committed `.claude/settings.json` holds a status line, its linked worktree, and a new home. */
async function worktree() {
  const base = await realpath(await mkdtemp(join(tmpdir(), "rerail-registration-git-")));
  temporaryDirectories.push(base);
  const root = join(base, "node_modules", "@neralabs", "rerail");
  await mkdir(join(root, "dist"), { recursive: true });
  await writeFile(join(root, "package.json"), JSON.stringify({ name: "@neralabs/rerail", version: "1.0.0" }));
  const home = join(base, "home");
  const main = join(base, "main");
  const workspaceDir = join(base, "worktree");
  await mkdir(home);
  await mkdir(join(main, ".claude"), { recursive: true });
  await git("git", ["init", "-q", main]);
  await writeFile(join(main, ".claude", "settings.json"), JSON.stringify({ statusLine: { type: "command", command: "echo mine" } }));
  await git("git", ["add", "."], { cwd: main });
  await git("git", ["-c", "user.name=Rerail Test", "-c", "user.email=rerail@example.invalid", "commit", "-qm", "initial"], { cwd: main });
  await git("git", ["worktree", "add", "-q", "--detach", workspaceDir], { cwd: main });
  return {
    options: { home, root, nodePath: "/opt/node/bin/node", harnesses: ["claude-code"] as const, workspaceDir },
    mainLocal: join(main, ".claude", "settings.local.json"),
    worktreeLocal: join(workspaceDir, ".claude", "settings.local.json"),
  };
}

const ASKS = [["rev-parse", "--show-toplevel"], ["worktree", "list", "--porcelain", "-z"]];

describe.skipIf(process.platform === "win32")("set-up in a linked worktree, when Git gives no answer about the main checkout", () => {
  for (const ask of ASKS) {
    for (const ending of noAnswerEndings([128])) {
      it(`stops naming \`git ${ask.join(" ")}\` when its Git ends so (${ending}), and writes no local settings in the worktree`, async () => {
        const { options, mainLocal, worktreeLocal } = await worktree();
        Object.assign(standIn, { ending, ask });
        const failed = await registerHarnesses(options).then(() => undefined, (error: unknown) => error);
        expect(standIn.ending).toBeUndefined();
        expect(failed).toBeInstanceOf(Error);
        expect((failed as Error).message).toContain(`Git could not say what \`git ${ask.join(" ")}\` answers in `);
        expect((failed as Error).message).toMatch(SAID[ending]);
        expect(existsSync(worktreeLocal)).toBe(false);
        expect(existsSync(mainLocal)).toBe(false);
        // Set-up again, with Git answering: the main checkout's local settings, as Claude Code reads them.
        await registerHarnesses(options);
        expect(existsSync(mainLocal)).toBe(true);
        expect(existsSync(worktreeLocal)).toBe(false);
      }, 30_000);
    }
  }
});
