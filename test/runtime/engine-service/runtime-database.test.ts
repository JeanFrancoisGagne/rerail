import { mkdtemp } from "node:fs/promises";
import { join } from "node:path";
import type Database from "better-sqlite3";
import { afterEach, expect, it, vi } from "vitest";
import { ingestEngineEvent, startEngineService } from "../../../src/runtime/engine-service.js";
import { RerailRuntime } from "../../../src/runtime/runtime.js";
import { openRuntimeDatabase } from "../../../src/runtime/session-store.js";
import { temporaryDirectories, testEmbedder } from "../../support/hook-events.js";
import { testEngineEndpoint } from "../../support/platform/engine-endpoint.js";
import { startTestRepository } from "../../support/started-repository.js";

// Track real clients from open, including readers that never start a transaction.
const clients = vi.hoisted(() => new Set<Database.Database>());
vi.mock("better-sqlite3", async importOriginal => {
  const actual = await importOriginal<{ default: typeof Database }>();
  return { ...actual, default: new Proxy(actual.default, {
    construct(target, args) {
      const client = Reflect.construct(target, args);
      clients.add(client);
      return client;
    },
  }) };
});

const temporaryDirectory = temporaryDirectories("rerail-runtime-db-");

afterEach(() => {
  for (const client of clients) if (client.open) client.close();
  clients.clear();
});

function live(databasePath: string): number {
  return [...clients].filter(client => client.name === databasePath && client.open).length;
}

it("releases the database when runtime construction fails", async () => {
  const root = await temporaryDirectory({ started: false });
  const databasePath = join(root, "rerail.sqlite");
  expect(() => new RerailRuntime({
    databasePath, workspaceRoot: root, storageRoot: join(root, "sessions"), embedder: testEmbedder,
    get startGate(): boolean { throw new Error("start gate unavailable"); },
  })).toThrow("start gate unavailable");
  expect(live(databasePath)).toBe(0);
});

it("keeps the other borrower's connection open after a duplicate release", async () => {
  const path = join(await temporaryDirectory({ started: false }), "rerail.sqlite");
  const first = openRuntimeDatabase(path);
  const second = openRuntimeDatabase(path);
  try {
    first.close();
    first.close();
    expect(second.database.$client.open).toBe(true);
  } finally {
    second.close();
  }
});

it("keeps databases with the same filename in different folders separate", async () => {
  const first = openRuntimeDatabase(join(await temporaryDirectory({ started: false }), "rerail.sqlite"));
  const otherPath = join(await temporaryDirectory({ started: false }), "rerail.sqlite");
  const second = openRuntimeDatabase(otherPath);
  try {
    expect(second.database.$client.name).toBe(otherPath);
  } finally {
    second.close();
    first.close();
  }
});

it("shares one SQLite connection across six runtimes alongside the queued writer until the last closes", async () => {
  const root = await temporaryDirectory({ started: false });
  const databasePath = join(root, "rerail.sqlite");
  const socketPath = testEngineEndpoint(root);
  const service = await startEngineService({
    socketPath, databasePath, storageRoot: join(root, "sessions"), embedder: testEmbedder, needsRoom: () => false,
  });
  async function start(sessionId: string) {
    const cwd = await mkdtemp(join(root, "checkout-"));
    startTestRepository(cwd, databasePath);
    const session = { host: "claude-code" as const, sessionId, cwd };
    await ingestEngineEvent({ socketPath }, { kind: "session-start", eventId: `start-${sessionId}`, session });
    return () => ingestEngineEvent({ socketPath }, { kind: "session-end", eventId: `end-${sessionId}`, sessionId, session });
  }
  try {
    const endFirst = await start("first");
    const others = [];
    for (let i = 0; i < 5; i += 1) others.push(await start(String(i)));
    expect(service.openRuntimes()).toBe(6);
    expect(live(databasePath)).toBe(2);
    for (const end of others) await end();
    await service.closeUnusedRuntimes();
    expect(service.openRuntimes()).toBe(1);
    expect(live(databasePath)).toBe(2);
    await endFirst();
    await service.closeUnusedRuntimes();
    expect(service.openRuntimes()).toBe(0);
    expect(live(databasePath)).toBe(0);
  } finally {
    await service.close();
  }
});
