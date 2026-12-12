import { mkdtemp } from "node:fs/promises";
import { join } from "node:path";
import type Database from "better-sqlite3";
import { afterEach, expect, it, vi } from "vitest";
import { CheckoutCatalogs } from "../../../src/engine/index.js";
import { ingestEngineEvent, startEngineService } from "../../../src/runtime/engine-service.js";
import { RerailRuntime } from "../../../src/runtime/runtime.js";
import * as stores from "../../../src/runtime/session-store.js";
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
  vi.restoreAllMocks();
  for (const client of clients) if (client.open) client.close();
  clients.clear();
});

function live(databasePath: string): number {
  return [...clients].filter(client => client.name === databasePath && client.open).length;
}

function failCatalogClose() {
  return vi.spyOn(CheckoutCatalogs.prototype, "close").mockImplementationOnce(() => { throw new Error("catalog close failed"); });
}

it("releases the database when runtime construction fails even if a store close throws", async () => {
  const root = await temporaryDirectory({ started: false });
  const databasePath = join(root, "rerail.sqlite");
  failCatalogClose();
  expect(() => new RerailRuntime({
    databasePath, workspaceRoot: root, storageRoot: join(root, "sessions"), embedder: testEmbedder,
    get startGate(): boolean { throw new Error("start gate unavailable"); },
  })).toThrow("start gate unavailable");
  expect(live(databasePath)).toBe(0);
});

it("releases the database after the stores close when a session rejects during disposal", async () => {
  const root = await temporaryDirectory();
  const databasePath = join(root, "rerail.sqlite");
  const options = { databasePath, workspaceRoot: root, storageRoot: join(root, "sessions"), embedder: testEmbedder };
  const other = new RerailRuntime(options);
  const loan = stores.openRuntimeDatabase(databasePath);
  // The loan ignores a second close, so the driver's open flag alone cannot show a double release.
  const release = vi.spyOn(loan, "close");
  vi.spyOn(stores, "openRuntimeDatabase").mockReturnValueOnce(loan);
  const failure = new Error("auditor close failed");
  const runtime = new RerailRuntime({ ...options, createAuditor: () => ({
    openWorkspace: async () => undefined,
    acceptsPath: () => true,
    auditGeneratedEdits: async () => { throw new Error("unexpected edit"); },
    close: async () => { throw failure; },
  }) });
  await other.dispose();
  expect(loan.database.$client.open).toBe(true);
  await runtime.openSession({ host: "claude-code", sessionId: "a", cwd: root });
  await runtime.codeRulesOpened("a");
  const closeStore = failCatalogClose();
  await expect(runtime.dispose()).rejects.toBe(failure);
  expect(live(databasePath)).toBe(0);
  expect(closeStore).toHaveBeenCalledBefore(release);
  expect(release).toHaveBeenCalledTimes(1);
});

it("keeps the other borrower's connection open after a duplicate release", async () => {
  const path = join(await temporaryDirectory({ started: false }), "rerail.sqlite");
  const first = stores.openRuntimeDatabase(path);
  const second = stores.openRuntimeDatabase(path);
  try {
    first.close();
    first.close();
    expect(second.database.$client.open).toBe(true);
  } finally {
    second.close();
  }
});

it("keeps databases with the same filename in different folders separate", async () => {
  const first = stores.openRuntimeDatabase(join(await temporaryDirectory({ started: false }), "rerail.sqlite"));
  const otherPath = join(await temporaryDirectory({ started: false }), "rerail.sqlite");
  const second = stores.openRuntimeDatabase(otherPath);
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
