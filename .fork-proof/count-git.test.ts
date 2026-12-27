// Run in test/engine/code-rule. Only Git on the session's PATH writes the log.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { awaitClockAfter, git, opened, registerBridgeCleanup, shell, workspace } from "./bridge/support/bridge-harness.js";

registerBridgeCleanup();
it.each(["folder", "checkout", "unborn"])("counts Git in a %s", async kind => {
  const root = await workspace();
  const file = join(root, "src", "a.py");
  writeFileSync(file, "old\n");
  if (kind !== "folder") git(root, "init", "-q");
  if (kind === "checkout") {
    git(root, "add", ".");
    git(root, "commit", "-qm", "start");
  }
  await awaitClockAfter(file);
  const log = process.env.GIT_CALLS_FILE!;
  writeFileSync(log, "");
  const count = (phase: string) => {
    const calls = readFileSync(log, "utf8").split("\n").filter(Boolean).map(call => call.replaceAll(root, "ROOT"));
    writeFileSync(1, `COUNT ${process.env.SIDE} ${kind} ${phase} ${calls.length} ${JSON.stringify(calls)}\n`);
    writeFileSync(log, "");
  };
  const { bridge, auditGeneratedEdits } = await opened(root);
  count("setup");
  await shell(bridge, () => {
    count("begin");
    writeFileSync(file, "old\nmine\n");
  });
  await bridge.settleWorktreeWalk();
  count("result");
  await bridge.checkpoint("turn");
  await bridge.settleWorktreeWalk();
  count("end");
  expect(auditGeneratedEdits.mock.calls.flatMap(([, batch]) => batch.edits.map(edit => edit.path))).toContain("src/a.py");
});
