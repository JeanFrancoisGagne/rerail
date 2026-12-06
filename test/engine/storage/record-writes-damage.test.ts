/**
 * A record write that waited behind another process's write lock and then met a page SQLite reports damaged. Its caller
 * moved on long before, so no event's refusal carries the damage: the service hears it from the record writer, and its
 * health then names the database as an event's refusal makes it do (`databaseDamageObserved`).
 */
import { closeSync, openSync, writeSync } from "node:fs";
import { mkdir, mkdtemp, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, expect, it, vi } from "vitest";
import type { AdapterEvent, CodeRuleAuditor } from "../../../src/engine/index.js";
import { openRecordWriter } from "../../../src/engine/storage/record-writes.js";
import { SqliteSessionStore, startEngineService, type EngineService } from "../../../src/runtime/index.js";
import { testEmbedder } from "../../support/hook-events.js";
import { removeFolder } from "../../support/platform/remove-folder.js";
import { startTestRepository } from "../../support/started-repository.js";

const DAMAGED = "SQLite reported damage";
const roots: string[] = [];
const closers: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close();
  vi.restoreAllMocks();
  await Promise.all(roots.splice(0).map(root => removeFolder(root)));
});

const quietAuditor = (): CodeRuleAuditor => ({
  openWorkspace: async () => undefined,
  acceptsPath: () => true,
  auditGeneratedEdits: async (_sessionId, batch) => ({ revision: batch.revision, disposition: "continue" as const, violations: [], failures: [] }),
  close: async () => undefined,
});

/**
 * A table of the test's own beside Rerail's, whose index root page is then given a page type SQLite does not have: a
 * write to the table fails for damage and nothing Rerail reads touches it, whatever Rerail's own tables look like.
 */
function damageProbeIndex(databasePath: string): void {
  const database = new Database(databasePath);
  let offset: number;
  try {
    database.exec("CREATE TABLE damage_probe (value TEXT); CREATE INDEX damage_probe_value ON damage_probe (value)");
    database.pragma("wal_checkpoint(TRUNCATE)");
    const root = database.prepare("SELECT rootpage FROM sqlite_master WHERE name = 'damage_probe_value'").pluck().get();
    const size = database.pragma("page_size", { simple: true });
    if (typeof root !== "number" || typeof size !== "number") throw new Error("The probe index has no root page");
    offset = (root - 1) * size;
  } finally {
    database.close();
  }
  const fd = openSync(databasePath, "r+");
  try {
    writeSync(fd, Buffer.from([7]), 0, 1, offset);
  } finally {
    closeSync(fd);
  }
}

async function damagedService(): Promise<{ service: EngineService; databasePath: string; checkout: string }> {
  const root = await realpath(await mkdtemp(join(tmpdir(), "rerail-damaged-writes-")));
  roots.push(root);
  const databasePath = join(root, "rerail.sqlite");
  const checkout = join(root, "repo");
  await mkdir(checkout);
  startTestRepository(checkout, databasePath);
  damageProbeIndex(databasePath);
  const socketPath = process.platform === "win32" ? `\\\\.\\pipe\\rerail-damaged-writes-${process.pid}-${Date.now()}` : join(root, "engine.sock");
  const service = await startEngineService({ socketPath, storageRoot: join(root, "state"), databasePath, embedder: testEmbedder, createAuditor: quietAuditor });
  closers.push(() => service.close());
  return { service, databasePath, checkout };
}

it("names its database as damaged once a record write that waited for the lock fails for damage, and still takes events", { timeout: 60_000 }, async () => {
  const { service, databasePath, checkout } = await damagedService();
  const logged: string[] = [];
  vi.spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array) => { logged.push(String(chunk)); return true; });
  const holder = new Database(databasePath);
  closers.push(() => { holder.close(); });
  const writer = openRecordWriter(databasePath);
  closers.push(() => { writer.close(); });

  const waited = async (sql: string): Promise<void> => {
    holder.exec("BEGIN IMMEDIATE");
    writer.write(database => { database.$client.prepare(sql).run(); });
    holder.exec("ROLLBACK");
    await writer.settled();
  };

  // A waiting write that fails for another cause says nothing of damage.
  await waited("INSERT INTO damage_probe_missing (value) VALUES ('waited')");
  expect(service.databaseDamageObserved()).toBe(false);
  await waited("INSERT INTO damage_probe (value) VALUES ('waited')");
  expect(service.databaseDamageObserved()).toBe(true);
  expect(logged.filter(line => line.includes(DAMAGED))).toEqual([expect.stringContaining(`${DAMAGED} in ${databasePath}`)]);
  // The damage stops no event whose reads and writes still work.
  const start: AdapterEvent = { kind: "session-start", eventId: "after:start", session: { host: "claude-code", sessionId: "after", cwd: checkout } };
  await service.ingest(start);
  const sessions = new SqliteSessionStore(databasePath);
  closers.push(() => sessions.close());
  expect(sessions.session("after")).toMatchObject({ sessionId: "after", cwd: checkout });
});
