import { mkdir, mkdtemp, realpath, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type Database from "better-sqlite3";
import type { NpmOptions, NpmRunner } from "../../src/runtime/npm.js";
import { ensureSqlite, sqliteInstallPrefix } from "../../src/runtime/sqlite-repair.js";
import { linkFolder } from "../support/platform/links.js";
import { removeFolder } from "../support/platform/remove-folder.js";
import { literal } from "../support/platform/text-patterns.js";

const WORKING_BINDING = "module.exports = function Database() { this.close = () => {}; };";
const ABI_MISMATCH =
  "The module '/nowhere/build/Release/better_sqlite3.node' was compiled against a different Node.js version using " +
  "NODE_MODULE_VERSION 137. This version of Node.js requires NODE_MODULE_VERSION 141. " +
  "Please try re-compiling or re-installing the module (for instance, using `npm rebuild` or `npm install`).";
const BROKEN_BINDING = `throw new Error(${JSON.stringify(ABI_MISMATCH)});`;

interface NpmCall {
  args: readonly string[];
  cwd: string | undefined;
  node: string | undefined;
}

async function installBinding(prefix: string, binding: string): Promise<void> {
  const bindingRoot = join(prefix, "node_modules", "better-sqlite3");
  await mkdir(bindingRoot, { recursive: true });
  await writeFile(join(bindingRoot, "package.json"), JSON.stringify({ name: "better-sqlite3", main: "index.js" }));
  await writeFile(join(bindingRoot, "index.js"), binding);
}

/** A managed-install layout: the binding is hoisted to the prefix, the package sits two directories below it. */
async function managedInstall(root: string, binding: string): Promise<{ prefix: string; packageRoot: string }> {
  const prefix = join(root, "versions", "0.1.0");
  const packageRoot = join(prefix, "node_modules", "@neralabs", "rerail");
  await mkdir(packageRoot, { recursive: true });
  await writeFile(join(prefix, "package.json"), JSON.stringify({ dependencies: { "@neralabs/rerail": "^0.1.0" } }));
  await writeFile(join(packageRoot, "package.json"), JSON.stringify({ name: "@neralabs/rerail", version: "0.1.0" }));
  await installBinding(prefix, binding);
  return { prefix, packageRoot };
}

function recordingNpm(calls: NpmCall[], effect: (cwd: string | undefined) => Promise<void>): NpmRunner {
  return async (args: readonly string[], options: NpmOptions = {}) => {
    calls.push({ args, cwd: options.cwd, node: options.node });
    await effect(options.cwd);
    return { stdout: "", stderr: "" };
  };
}

describe("SQLite binding repair", () => {
  let root: string;

  beforeEach(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), "rerail-sqlite-repair-")));
  });

  afterEach(async () => {
    await removeFolder(root);
  });

  it("resolves the npm prefix that hoists the binding, for a checkout and for a managed install", async () => {
    // The runner's own checkout may share node_modules with other checkouts. Give this one its own installation.
    const checkout = join(root, "checkout");
    await installBinding(checkout, WORKING_BINDING);
    expect(sqliteInstallPrefix(checkout)).toBe(checkout);
    const { prefix, packageRoot } = await managedInstall(root, WORKING_BINDING);
    expect(sqliteInstallPrefix(packageRoot)).toBe(prefix);
    expect(sqliteInstallPrefix(join(root, "nowhere"))).toBeUndefined();
  });

  it("resolves through a symlinked package root whose own parents hold no node_modules", async () => {
    // ~/.rerail/current -> ~/.rerail/versions/<v>/node_modules/@neralabs/rerail: resolution must start from the target.
    const { prefix, packageRoot } = await managedInstall(root, WORKING_BINDING);
    const current = join(root, "current");
    linkFolder(packageRoot, current);
    expect(sqliteInstallPrefix(current)).toBe(prefix);
    await expect(ensureSqlite(current, { npm: recordingNpm([], async () => {}) })).resolves.toEqual({ prefix, rebuilt: false });
  });

  it("leaves a binding that loads alone", async () => {
    const { prefix, packageRoot } = await managedInstall(root, WORKING_BINDING);
    const calls: NpmCall[] = [];
    const lines: string[] = [];
    const result = await ensureSqlite(packageRoot, { npm: recordingNpm(calls, async () => {}), log: line => lines.push(line) });
    expect(result).toEqual({ prefix, rebuilt: false });
    expect(calls).toEqual([]);
    expect(lines).toEqual([]);
  });

  it("uses a separate probe if the launcher cannot prove the cached binding works", async () => {
    const { prefix, packageRoot } = await managedInstall(root, WORKING_BINDING);
    const binding: unknown = createRequire(join(prefix, "package.json"))("better-sqlite3");
    const probeOpenedBinding = vi.fn(() => false);
    const file = join(prefix, "node_modules", "better-sqlite3", "index.js");
    // Only a fresh process sees the unloadable binding on disk. The launcher still holds the old constructor.
    await writeFile(file, BROKEN_BINDING);
    const calls: NpmCall[] = [];
    const npm = recordingNpm(calls, async () => await writeFile(file, WORKING_BINDING));

    await expect(ensureSqlite(packageRoot, { probeOpenedBinding, npm })).resolves.toEqual({ prefix, rebuilt: true });
    expect(probeOpenedBinding).toHaveBeenCalledExactlyOnceWith(binding);
    expect(calls).toHaveLength(1);
  });

  it("repairs a broken binding on disk even when the launcher can still open SQLite", async () => {
    const installedBinding = createRequire(import.meta.url).resolve("better-sqlite3");
    const working = `module.exports = require(${JSON.stringify(installedBinding)});`;
    const { prefix, packageRoot } = await managedInstall(root, working);
    const load = createRequire(join(prefix, "package.json"));
    const CachedDatabase: typeof Database = load("better-sqlite3");
    new CachedDatabase(":memory:").close();
    const file = join(prefix, "node_modules", "better-sqlite3", "index.js");
    // Replace the entry on disk without trying to overwrite a DLL that Windows has mapped.
    await writeFile(file, BROKEN_BINDING);
    new CachedDatabase(":memory:").close();
    const calls: NpmCall[] = [];
    const npm = recordingNpm(calls, async () => await writeFile(file, working));

    const probeOpenedBinding = (binding: unknown): boolean => binding === CachedDatabase;
    await expect(ensureSqlite(packageRoot, { npm, probeOpenedBinding })).resolves.toEqual({ prefix, rebuilt: true });
    expect(calls).toEqual([{ args: ["rebuild", "better-sqlite3"], cwd: prefix, node: process.execPath }]);
  });

  it("uses a separate probe for another executable even if the launcher opened the binding", async () => {
    const { prefix, packageRoot } = await managedInstall(root, WORKING_BINDING);
    createRequire(join(prefix, "package.json"))("better-sqlite3");
    const probeOpenedBinding = vi.fn(() => true);
    const executable = join(root, "other-node", "node");
    const npm = recordingNpm([], async () => {});

    await expect(ensureSqlite(packageRoot, { executable, probeOpenedBinding, npm })).rejects.toThrow("npm rebuild did not fix it");
    expect(probeOpenedBinding).not.toHaveBeenCalled();
  });

  it("rebuilds in the prefix when the binding was built for another Node ABI, then passes the re-probe", async () => {
    const { prefix, packageRoot } = await managedInstall(root, BROKEN_BINDING);
    const calls: NpmCall[] = [];
    const lines: string[] = [];
    const npm = recordingNpm(calls, async cwd => {
      if (cwd === undefined) throw new Error("rebuild ran without a prefix");
      await writeFile(join(cwd, "node_modules", "better-sqlite3", "index.js"), WORKING_BINDING);
    });
    const result = await ensureSqlite(packageRoot, { npm, log: line => lines.push(line) });
    expect(result).toEqual({ prefix, rebuilt: true });
    expect(calls).toEqual([{ args: ["rebuild", "better-sqlite3"], cwd: prefix, node: process.execPath }]);
    expect(lines).toEqual([
      `Rebuilding better-sqlite3 in ${prefix} for Node ${process.versions.node} (ABI ${process.versions.modules})`,
    ]);
  });

  it("hands npm the Node the daemon will run under, so the rebuild targets that ABI", async () => {
    const { packageRoot } = await managedInstall(root, BROKEN_BINDING);
    const calls: NpmCall[] = [];
    const executable = join(root, "other-node", "bin", "node");
    await expect(ensureSqlite(packageRoot, { executable, npm: recordingNpm(calls, async () => {}) })).rejects.toThrow(
      "npm rebuild did not fix it",
    );
    expect(calls.map(call => call.node)).toEqual([executable]);
  });

  it("fails with an actionable message when the rebuild does not fix the binding", async () => {
    const { prefix, packageRoot } = await managedInstall(root, BROKEN_BINDING);
    const calls: NpmCall[] = [];
    await expect(ensureSqlite(packageRoot, { npm: recordingNpm(calls, async () => {}) })).rejects.toThrow(
      new RegExp(
        `^better-sqlite3 in ${literal(prefix)} cannot load under Node ${process.versions.node} \\(ABI ${process.versions.modules}\\) ` +
        "and npm rebuild did not fix it\\.\\nProbe still fails: [\\s\\S]*NODE_MODULE_VERSION 141[\\s\\S]*run rerail daemon start again[\\s\\S]*" +
        "npx @neralabs/rerail setup",
        "u",
      ),
    );
    expect(calls).toHaveLength(1);
  });

  it("fails with an actionable message when npm rebuild itself fails", async () => {
    const { prefix, packageRoot } = await managedInstall(root, BROKEN_BINDING);
    const npm: NpmRunner = async () => {
      throw new Error("npm failed (1): gyp ERR! build error");
    };
    await expect(ensureSqlite(packageRoot, { npm })).rejects.toThrow(
      new RegExp(`better-sqlite3 in ${literal(prefix)} cannot load[\\s\\S]*Rebuild failed: npm failed \\(1\\): gyp ERR! build error`, "u"),
    );
  });

  it("names the package root when no binding is installed at all", async () => {
    const packageRoot = join(root, "empty");
    await mkdir(packageRoot, { recursive: true });
    await expect(ensureSqlite(packageRoot)).rejects.toThrow(`better-sqlite3 is not installed below ${packageRoot}`);
  });
});
