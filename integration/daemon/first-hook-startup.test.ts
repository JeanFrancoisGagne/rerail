import { execFile, spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { expect, test } from "vitest";
import { ENTRY_POINTS, openRerailDatabase, RR_CHILDREN_FOLDER, setUpRepository } from "../../src/engine/index.js";
import { removeFolder } from "../../test/support/platform/remove-folder.js";
import { DEAD_PID, until } from "../../test/support/processes/daemon-home.js";
import { startTestRepository } from "../../test/support/started-repository.js";

const run = promisify(execFile);
const cli = resolve(ENTRY_POINTS.cli);
const daemon = resolve(ENTRY_POINTS.daemon);

/** Records the SQLite probe child and the separate modules Node resolves when it loads the daemon entry. */
async function traceStartup(root: string): Promise<{ nodeOptions: string; trace: string }> {
  const trace = join(root, "daemon-imports.txt");
  const preload = join(root, "trace-imports.mjs");
  await writeFile(preload, `
    import { appendFileSync } from "node:fs";
    import { registerHooks } from "node:module";
    import { pathToFileURL } from "node:url";
    const entry = ${JSON.stringify(pathToFileURL(daemon).href)};
    const trace = ${JSON.stringify(trace)};
    const daemonStart = process.argv[1] && pathToFileURL(process.argv[1]).href === entry;
    if (daemonStart) appendFileSync(trace, "daemon entry\\n");
    registerHooks({ resolve(specifier, context, next) {
      if (daemonStart && context.parentURL === entry && specifier.startsWith(".")) appendFileSync(trace, specifier + "\\n");
      if (process.argv.length === 1 && specifier === "better-sqlite3") appendFileSync(trace, "SQLite probe child\\n");
      return next(specifier, context);
    } });
  `);
  return { nodeOptions: `--import=${pathToFileURL(preload).href}`, trace };
}

async function prepareRepository(repo: string, home: string): Promise<void> {
  await mkdir(repo);
  await mkdir(home);
  await run("git", ["init", "-q"], { cwd: repo });
  const path = join(home, "rerail.sqlite");
  const key = startTestRepository(repo, path);
  const database = openRerailDatabase(path);
  try {
    setUpRepository(database, key, { packs: [] });
  } finally {
    database.$client.close();
  }
}

function sessionStart(repo: string, env: NodeJS.ProcessEnv): string {
  const args = [resolve(ENTRY_POINTS.hookLauncher), process.execPath, resolve(ENTRY_POINTS.claudeHook)];
  const input = JSON.stringify({ session_id: "cold-start", cwd: repo, hook_event_name: "SessionStart", source: "startup" });
  const hook = spawnSync(process.execPath, args, { cwd: repo, env, input, encoding: "utf8", timeout: 40_000 });
  const log = join(env.RERAIL_HOME ?? repo, "daemon.log");
  const startup = existsSync(log) ? readFileSync(log, "utf8").slice(-4_000) : "no daemon log";
  expect(hook.status, hook.error?.message ?? hook.stderr).toBe(0);
  expect(hook.stdout.trim(), startup).not.toBe("{}");
  return hook.stdout;
}

interface ColdRepository {
  root: string;
  home: string;
  repo: string;
  env: NodeJS.ProcessEnv;
}

async function coldRepository(check: (fixture: ColdRepository) => Promise<void>): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "rr-hook-"));
  const home = join(root, ".rerail");
  const repo = join(root, "repo");
  const env = {
    ...process.env, HOME: root, USERPROFILE: root, RERAIL_HOME: home, CLAUDE_PROJECT_DIR: repo,
    CLAUDE_ENV_FILE: join(root, "session.env"),
    RERAIL_AUTOSTART: "1", RERAIL_ENGINE_SOCKET: undefined,
  };
  try {
    await prepareRepository(repo, home);
    await check({ root, home, repo, env });
  } finally {
    try {
      await run(process.execPath, [cli, "daemon", "stop"], { env, timeout: 15_000 });
    } finally {
      await removeFolder(root);
    }
  }
}

/** Holds the scan on a worker, or records that it still runs on the daemon's own thread. */
async function watchCleanup(root: string, parent: string) {
  const preload = join(root, "cleanup.cjs");
  const report = join(root, "scan.txt");
  const release = join(root, "release");
  await writeFile(preload, `
    const fs = require("node:fs");
    const { isMainThread } = require("node:worker_threads");
    const scan = fs.readdirSync;
    fs.readdirSync = function (path, ...options) {
      if (path === ${JSON.stringify(parent)}) {
        fs.writeFileSync(${JSON.stringify(report)}, isMainThread ? "daemon main thread" : "worker thread");
        if (!isMainThread) {
          const pause = new Int32Array(new SharedArrayBuffer(4));
          const deadline = Date.now() + 50_000;
          while (!fs.existsSync(${JSON.stringify(release)})) {
            if (Date.now() > deadline) throw new Error("the test did not release the cleanup scan");
            Atomics.wait(pause, 0, 0, 20);
          }
        }
      }
      return scan.call(this, path, ...options);
    };
    require("node:module").syncBuiltinESMExports();
  `);
  return { report, release, nodeOptions: `--require=${JSON.stringify(preload.replaceAll("\\", "/"))}` };
}

test("a cold Claude Code hook answers while abandoned child folders are still being scanned", { timeout: 90_000 }, async () => {
  await coldRepository(async ({ root, home, repo, env }) => {
    const parent = join(home, RR_CHILDREN_FOLDER);
    const abandoned = join(parent, `run-${DEAD_PID}-${Math.round(performance.timeOrigin)}-test`);
    await mkdir(abandoned, { recursive: true });
    const { report, release, nodeOptions } = await watchCleanup(root, parent);
    try {
      expect(sessionStart(repo, { ...env, NODE_OPTIONS: nodeOptions })).toContain("Rerail is on in this repo");
      await until(() => existsSync(report), 15_000, "the child folder scan to start");
      expect(await readFile(report, "utf8")).toBe("worker thread");
      expect(existsSync(abandoned)).toBe(true);
    } finally {
      await writeFile(release, "");
    }
    await until(() => !existsSync(abandoned), 15_000, "the abandoned child folder to go away");
  });
});

test("a cold Claude Code hook gets session context with one SQLite probe and a bundled daemon", { timeout: 60_000 }, async () => {
  await coldRepository(async ({ root, repo, env }) => {
    const { nodeOptions, trace } = await traceStartup(root);
    expect(JSON.parse(sessionStart(repo, { ...env, NODE_OPTIONS: nodeOptions }))).toMatchObject({
      hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: expect.stringContaining("Rerail") },
    });
    expect((await readFile(trace, "utf8")).trim().split("\n")).toEqual(["SQLite probe child", "daemon entry"]);
  });
});
