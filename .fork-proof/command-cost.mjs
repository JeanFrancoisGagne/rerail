import { readFile, writeFile } from "node:fs/promises";
import { join, resolve, sep } from "node:path";
import { performance } from "node:perf_hooks";
import { pathToFileURL } from "node:url";

const [dist, side, main, w, files, changed, round, where] = process.argv.slice(2);
const folder = where === "own" ? w : main;
const load = async path => await import(pathToFileURL(resolve(dist, path)).href);
const { CheckoutReaders } = await load("engine/code-rule/attribution/checkout-reader.js");
const { RepositoryClaims } = await load("engine/code-rule/attribution/claims.js");
const { ownCheckouts } = await load("engine/code-rule/attribution/registrations.js");
const { CodeRuleBridge } = await load("engine/code-rule/code-rule-bridge.js");
const { WorktreeWalks } = await load("engine/code-rule/worktree-walks.js");

const checkouts = [main, w];
const checkoutOf = path => {
  const absolute = resolve(folder, path);
  return checkouts.filter(checkout => absolute === checkout || absolute.startsWith(`${checkout}${sep}`)).sort((a, b) => b.length - a.length)[0];
};
const attributions = new Map();
const auditor = {
  openWorkspace: async () => undefined,
  acceptsPath: () => true,
  refreshCodeRules: () => undefined,
  auditGeneratedEdits: async (_session, batch) => {
    const key = batch.attributed?.attribution ?? "none";
    attributions.set(key, (attributions.get(key) ?? 0) + batch.edits.length);
    return { revision: batch.revision, disposition: "continue", violations: [], failures: [] };
  },
  close: async () => undefined,
  sourceRoot: checkoutOf,
  workingCheckout: checkoutOf,
};
const registered = ownCheckouts();
for (const checkout of checkouts) registered.register(checkout);
const walks = new WorktreeWalks({ gapMs: 0 });
const bridge = new CodeRuleBridge(folder, auditor, { worktreeWalks: walks, checkouts: registered, readers: new CheckoutReaders(), claims: new RepositoryClaims() });

async function turn() {
  await bridge.checkpoint("turn");
  await bridge.settleWorktreeWalk();
}

const paths = (await readFile(files, "utf8")).split("\n").filter(Boolean);
await bridge.openWorkspace(`cost-${side}-${where}-${changed}-${round}`);
await turn();
const command = { kind: "command", command: "./run.sh", shell: "posix", background: false };
await bridge.begin("command-1", command, { command: "./run.sh" }, undefined, w);
for (const path of paths.slice(0, Number(changed))) await writeFile(join(w, path), `value = "${side}-${round}"\n`);
const start = performance.now();
await bridge.finish("command-1");
await bridge.settleWorktreeWalk();
const elapsed = performance.now() - start;
await bridge.close();
const audited = [...attributions].map(([key, count]) => `${key}:${count}`).sort().join(",");
console.log(`COST side=${side} where=${where} changed=${changed} round=${round} ms=${elapsed.toFixed(2)} audited=${audited}`);
process.exit(0);
