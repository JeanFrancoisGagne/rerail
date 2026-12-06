import { execFile, spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { expect, test } from "vitest";
import { ENTRY_POINTS, openRerailDatabase, setUpRepository } from "../../src/engine/index.js";
import { removeFolder } from "../../test/support/platform/remove-folder.js";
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
  expect(hook.status, hook.error?.message ?? hook.stderr).toBe(0);
  return hook.stdout;
}

test("a cold Claude Code hook gets session context with one SQLite probe and a bundled daemon", { timeout: 60_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), "rerail-first-hook-"));
  const home = join(root, ".rerail");
  const repo = join(root, "repo");
  const env = {
    ...process.env, HOME: root, USERPROFILE: root, RERAIL_HOME: home, CLAUDE_PROJECT_DIR: repo,
    RERAIL_AUTOSTART: "1", RERAIL_ENGINE_SOCKET: undefined,
  };
  try {
    await prepareRepository(repo, home);
    const { nodeOptions, trace } = await traceStartup(root);
    expect(JSON.parse(sessionStart(repo, { ...env, NODE_OPTIONS: nodeOptions }))).toMatchObject({
      hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: expect.stringContaining("Rerail") },
    });
    expect((await readFile(trace, "utf8")).trim().split("\n")).toEqual(["SQLite probe child", "daemon entry"]);
  } finally {
    try {
      await run(process.execPath, [cli, "daemon", "stop"], { env, timeout: 15_000 });
    } finally {
      await removeFolder(root);
    }
  }
});
