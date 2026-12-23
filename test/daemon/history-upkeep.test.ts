import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Worker } from "node:worker_threads";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RerailDaemon } from "../../src/daemon/index.js";
import { upkeepReporter } from "../../src/daemon/history-upkeep.js";
import { events, historyLimits, openRerailDatabase, sessions } from "../../src/engine/index.js";
import { removeFolder } from "../support/platform/remove-folder.js";

const cleanups: Array<() => Promise<void> | void> = [];
const WARNING = "rerail daemon: Rerail database: over the 1 MB history limit. The last 7 days of events and the audits within the day "
  + "limit in Settings stay. To free space now, run rerail reset in a repository to erase its history and Since install counts.\n";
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
    // The open session's own event is recent: one older than the day limit would go by its age.
    database.insert(events).values({ sessionId: "open", eventId: "e", kind: "tool-call", observedAt: Date.now(), payloadJson: JSON.stringify("x".repeat(1_048_576)) }).run();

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
    expect(history()).toEqual([WARNING]);
    await vi.advanceTimersByTimeAsync(60_000);
    await vi.waitFor(() => expect(reports).toHaveBeenCalledWith(expect.objectContaining({ sessions: 0, overLimit: true })), { timeout: 10_000 });
    expect(history()).toEqual([WARNING]);
  }, 30_000);

  const fits = { sessions: 0, events: 0, audits: 0, bytesBefore: 1, bytesAfter: 1, overLimit: false, keepMegabytes: 1 };
  it.each([
    { what: "the database exceeds its size limit", over: { ...fits, overLimit: true }, line: WARNING },
    {
      what: "a disk lacks the room for the rebuild",
      over: { ...fits, roomShort: { folder: "/home/me/.rerail", needed: 3 * 1_048_576, free: 1_048_576 } },
      line: "rerail daemon: giving back the database's free pages needs a rebuild, which needs 3.0 MB free on the disk that holds "
        + "/home/me/.rerail; it has 1.0 MB. The daemon looks again at each hourly upkeep and when it starts\n",
    },
  ])("says once that $what, and again only after a pass that found it no longer so", ({ over, line }) => {
    const lines: string[] = [];
    const report = upkeepReporter(text => lines.push(text));

    for (const kept of [over, over, fits, over]) report(kept);

    expect(lines).toEqual([line, line]);
  });

  it("says how many events a pass removed by their age, though the file kept its size", () => {
    const lines: string[] = [];

    upkeepReporter(line => lines.push(line))({ sessions: 0, events: 2, audits: 0, bytesBefore: 1_048_576, bytesAfter: 1_048_576, overLimit: false, keepMegabytes: 1 });

    expect(lines).toEqual(["rerail daemon: history kept within its limits: ended sessions removed 0, older events removed 2, finished audits removed 0; "
      + "the database went from 1.0 MB to 1.0 MB\n"]);
  });
});
