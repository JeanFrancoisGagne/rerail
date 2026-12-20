import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Worker } from "node:worker_threads";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RerailDaemon } from "../../src/daemon/index.js";
import { events, historyLimits, openRerailDatabase, sessions } from "../../src/engine/index.js";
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

    database.insert(historyLimits).values({ id: 1, keepDays: 30, keepMegabytes: 1, updatedAt: ended }).run();
    database.insert(sessions).values({ sessionId: "open", host: "claude-code", cwd: home, startedAt: ended }).run();
    database.insert(events).values({ sessionId: "open", eventId: "e", kind: "tool-call", observedAt: ended, payloadJson: JSON.stringify("x".repeat(1_048_576)) }).run();

    // Leave worker I/O and startup deadlines real. Advance only the hourly check.
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    cleanups.push(() => { vi.useRealTimers(); });
    const log = vi.spyOn(process.stderr, "write");
    cleanups.push(() => { log.mockRestore(); });
    const reports = vi.fn();
    const watch = (worker: Worker): void => {
      worker.on("message", message => worker.once("exit", () => reports(message)));
    };
    process.on("worker", watch);
    cleanups.push(() => { process.off("worker", watch); });
    const daemon = await RerailDaemon.start({
      version: "test", databasePath, workspaceRoot: home, port: 0, remoteSink: false, checkoutPruning: false, historyUpkeep: { intervalMs: 60_000 },
    });
    cleanups.push(() => daemon.close());

    await vi.waitFor(() => expect(reports).toHaveBeenCalledWith(expect.objectContaining({ sessions: 1, audits: 0 })), { timeout: 20_000, interval: 50 });
    expect(database.select({ id: sessions.sessionId }).from(sessions).all()).toEqual([{ id: "open" }]);
    const history = () => log.mock.calls.map(([line]) => String(line)).filter(line => line.includes("history limit") || line.includes("history kept"));
    await vi.waitFor(() => expect(history()).not.toEqual([]), { timeout: 5_000 });
    expect(history()[0]).toContain("over the 1 MB history limit");
    await vi.advanceTimersByTimeAsync(60_000);
    await vi.waitFor(() => expect(reports).toHaveBeenCalledWith(expect.objectContaining({ sessions: 0, overLimit: true })), { timeout: 10_000 });
    expect(history()).toEqual([
      "rerail daemon: Rerail database: over the 1 MB history limit. End open sessions so their history can expire, or run rerail reset in a repository to erase its history and Since install counts.\n",
    ]);
  }, 30_000);
});
