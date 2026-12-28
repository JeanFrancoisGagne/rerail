import { rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import { gitStartCounts } from "../../../src/engine/git-start.js";
import { awaitClockAfter, opened, registerBridgeCleanup, workspace } from "./bridge/support/bridge-harness.js";
import { effectOf } from "../../support/engine/tool-effects.js";

registerBridgeCleanup();
it.each(["changes", "creates", "deletes", "renames"])("counts Git's starts for a command that %s a file outside a repository", async what => {
  const root = await workspace();
  const [a, b] = [join(root, "src", "a.py"), join(root, "src", "b.py")];
  await writeFile(a, "old\n");
  await awaitClockAfter(a);
  const { total } = gitStartCounts();
  const { bridge } = await opened(root);
  const open = gitStartCounts().total - total;
  const act = { changes: () => writeFile(a, "old\nmine\n"), creates: () => writeFile(b, "new\n"), deletes: () => rm(a), renames: () => rename(a, b) }[what]!;
  const input = { command: "./run.sh" };
  await bridge.begin("one", effectOf("shell", input), input);
  await act();
  await bridge.finish("one");
  const result = gitStartCounts().total - total - open;
  await bridge.checkpoint("turn");
  await bridge.settleWorktreeWalk();
  console.log(`COUNT ${process.env.SIDE} ${what} open ${open} result ${result} end ${gitStartCounts().total - total - open - result}`);
  expect(open).toBeGreaterThanOrEqual(0);
});
