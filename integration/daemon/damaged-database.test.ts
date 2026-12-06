import { spawn } from "node:child_process";
import { once } from "node:events";
import { closeSync, openSync, readFileSync, writeSync } from "node:fs";
import { join } from "node:path";
import { text } from "node:stream/consumers";
import Database from "better-sqlite3";
import { afterEach, expect, test } from "vitest";
import type { DaemonState } from "../../src/runtime/index.js";
import { setUpTestRepository } from "../../test/support/repository-rules.js";
import { makePlace, PACKAGE_ROOT, removePlaces, rerail, type Place } from "../support/rerail-place.js";

const HOOK = [join(PACKAGE_ROOT, "dist", "harness", "hook-launcher.js"), process.execPath, join(PACKAGE_ROOT, "dist", "hosts", "claude", "claude-hook.js")];
const DAMAGED = "SQLite reported damage";
const start = { hook_event_name: "SessionStart", source: "startup" };

/** Change the type byte of one table's root page, with the daemon and SQLite connections closed. */
function damageSettingsPage(path: string): void {
  const database = new Database(path);
  let offset: number;
  try {
    database.pragma("wal_checkpoint(TRUNCATE)");
    const root = database.prepare("SELECT rootpage FROM sqlite_master WHERE name = 'audit_settings'").pluck().get();
    const size = database.pragma("page_size", { simple: true });
    if (typeof root !== "number" || typeof size !== "number") throw new Error("Missing settings page");
    offset = (root - 1) * size;
  } finally {
    database.close();
  }
  const fd = openSync(path, "r+");
  try {
    writeSync(fd, Buffer.from([7]), 0, 1, offset);
  } finally {
    closeSync(fd);
  }
}

async function hook(place: Place, sessionId: string, event: Record<string, string>) {
  const child = spawn(process.execPath, HOOK, {
    cwd: place.repo, env: { ...place.env, CLAUDE_PROJECT_DIR: place.repo }, stdio: ["pipe", "pipe", "pipe"], windowsHide: true,
  });
  child.stdin.end(JSON.stringify({ cwd: place.repo, session_id: sessionId, ...event }));
  const [stdout, stderr, [code]] = await Promise.all([text(child.stdout), text(child.stderr), once(child, "close")]);
  expect(code, stderr).toBe(0);
  return { stdout, stderr };
}

function prompt(place: Place, sessionId: string, id: string) {
  return hook(place, sessionId, { hook_event_name: "UserPromptSubmit", prompt: `turn ${id}`, prompt_id: id });
}

async function expectEvent(place: Place, session: string, id: string): Promise<void> {
  const { url, accessToken } = JSON.parse(readFileSync(join(place.home, "daemon.json"), "utf8")) as DaemonState;
  const response = await fetch(new URL(`/api/sessions/${session}/events`, url), { headers: { "x-rerail-access": accessToken! } });
  expect(response.status).toBe(200);
  expect(await response.text()).toContain(`turn ${id}`);
}

/** What Claude Code shows the person under a session's start: the reply's `systemMessage`. */
function shownAtStart(reply: { stdout: string }): string | undefined {
  return (JSON.parse(reply.stdout) as { systemMessage?: string }).systemMessage;
}

/**
 * A hook in the checkout with no settings row: whether its reads meet the damaged page depends on how SQLite lays out the
 * settings table, so it is judged by what it did. It either went through, or the person was told the damaged file.
 */
function wentThroughOrNamed(reply: { stdout: string; stderr: string }, named: string): boolean {
  return reply.stderr === "" || (shownAtStart(reply) ?? reply.stderr).includes(named);
}

afterEach(removePlaces);

test("reports the damaged database without stopping recording in a readable checkout", async () => {
  const place = makePlace({ autostart: "0" });
  const other = makePlace({ autostart: "0" });
  const database = join(place.home, "rerail.sqlite");
  setUpTestRepository(other.repo, {}, database);
  const cli = (args: string[]) => rerail(PACKAGE_ROOT, place, args);
  const begin = ["daemon", "start", "--port", "0"];
  expect((await cli(begin)).code).toBe(0);
  expect((await hook(place, "before-damage", start)).stderr).toBe("");
  expect((await cli(["settings", "--session", "before-damage", "--mode", "steer"])).code).toBe(0);
  expect((await cli(["daemon", "stop"])).code).toBe(0);
  damageSettingsPage(database);
  expect((await cli(begin)).code).toBe(0);

  const named = `${DAMAGED} in ${database}`;
  const failed = await prompt(place, "before-damage", "lost");
  expect(failed.stdout.trim()).toBe("{}");
  expect(failed.stderr).toContain(named);
  const second = await hook(place, "after-damage", start);
  const readable = { ...place, repo: other.repo };
  const readableStart = await hook(readable, "readable", start);
  expect(wentThroughOrNamed(readableStart, named), readableStart.stdout + readableStart.stderr).toBe(true);
  const kept = await prompt(readable, "readable", "kept");
  expect(wentThroughOrNamed(kept, named), kept.stderr).toBe(true);
  if (kept.stderr === "") await expectEvent(readable, "readable", "kept");

  const status = await cli(["status"]);
  const warning = status.stdout.split("\n").find(line => line.startsWith(DAMAGED));
  expect(warning, status.stdout).toContain(`${named}. `);
  expect(warning).toContain("rerail daemon stop");
  expect(warning).toContain("-wal and -shm");
  expect(status.code).toBe(5);
  const shown = shownAtStart(second);
  expect(shown, second.stdout).toContain(named);
  expect(shown).toContain("rerail daemon stop");
  const log = readFileSync(join(place.home, "daemon.log"), "utf8");
  expect(log.split("\n").filter(line => line.includes(DAMAGED))).toEqual([expect.stringContaining(named)]);
}, 90_000);
