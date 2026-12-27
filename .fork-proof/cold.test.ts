import { performance } from "node:perf_hooks";
import { expect, it } from "vitest";
import { GitReads } from "../../../src/engine/git.js";
import { WorktreeLooks } from "../../../src/engine/code-rule/worktree-look.js";
import { git, registerBridgeCleanup, workspace } from "./bridge/support/bridge-harness.js";

registerBridgeCleanup();
it("measures 200 cold ignore lookups in one checkout", async () => {
  const root = await workspace();
  git(root, "init", "--quiet");
  const reads = new GitReads();
  const ms: number[] = [];
  for (let n = 0; n < 200; n++) {
    const look = new WorktreeLooks();
    const start = performance.now();
    const answer = await look.ignoresOf(reads, root);
    ms.push(performance.now() - start);
    expect(answer).toContain("info/exclude");
  }
  ms.sort((a, b) => a - b);
  console.log(`COLD ${process.env.SIDE} n=${ms.length} median_ms=${(ms[99]! + ms[100]!) / 2} p10=${ms[19]} p90=${ms[179]}`);
}, 90_000);
