import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { expect, it } from "vitest";
import { gitStartCounts } from "../../../src/engine/git-start.js";
import { awaitClockAfter, git, opened, registerBridgeCleanup, workspace } from "./bridge/support/bridge-harness.js";

registerBridgeCleanup();
it("times a new session through its first checkpoint in a checkout", async () => {
  const root = await workspace();
  const file = join(root, "src", "a.py");
  await writeFile(file, "old\n");
  git(root, "init", "-q");
  git(root, "add", ".");
  git(root, "commit", "-qm", "start");
  await awaitClockAfter(file);
  const { total } = gitStartCounts();
  const start = performance.now();
  const { auditGeneratedEdits } = await opened(root);
  const ms = performance.now() - start;
  const counts = gitStartCounts();
  console.log(`OPEN ${process.env.SIDE} ${ms.toFixed(3)} ${counts.total - total} ${JSON.stringify(counts.byQuestion)}`);
  expect(auditGeneratedEdits).not.toHaveBeenCalled();
  expect(counts.byQuestion["list-changed-files"]?.total).toBe(2);
});
