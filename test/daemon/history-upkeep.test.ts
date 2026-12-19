import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Worker } from "node:worker_threads";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RerailDaemon } from "../../src/daemon/index.js";
import { events, openRerailDatabase, sessions } from "../../src/engine/index.js";
import { removeFolder } from "../support/platform/remove-folder.js";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

describe("the daemon's history upkeep", () => {
  it("removes, as the daemon starts, a session that ended before the window, off the thread that answers hooks", async () => {
    const home = await mkdtemp(join(tmpdir(), "rerail-upkeep-"));
    cleanups.push(() => removeFolder(home));
    const databasePath = join(home, "rerail.sqlite");
    const database = openRerailDatabase(databasePath);
    cleanups.push(() => { database.$client.close(); });
    const ended = Date.now() - 40 * 86_400_000;
    database.insert(sessions).values({ sessionId: "old", host: "claude-code", cwd: home, startedAt: ended - 1, endedAt: ended }).run();
    database.insert(events).values({ sessionId: "old", eventId: "e", kind: "tool-call", observedAt: ended, payloadJson: "{}" }).run();

    const reports = vi.fn();
    const watch = (worker: Worker): void => { worker.on("message", reports); };
    process.on("worker", watch);
    cleanups.push(() => { process.off("worker", watch); });
    const daemon = await RerailDaemon.start({ version: "test", databasePath, workspaceRoot: home, port: 0, remoteSink: false, checkoutPruning: false });
    cleanups.push(() => daemon.close());

    await vi.waitFor(() => expect(reports).toHaveBeenCalledWith(expect.objectContaining({ sessions: 1, audits: 0 })), { timeout: 20_000, interval: 50 });
    expect(database.select().from(sessions).all()).toEqual([]);
  }, 30_000);
});
