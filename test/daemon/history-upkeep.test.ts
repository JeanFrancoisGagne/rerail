import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import type { Worker } from "node:worker_threads";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RerailDaemon } from "../../src/daemon/index.js";
import { startHistoryUpkeep, upkeepReporter, type UpkeepPass } from "../../src/daemon/history-upkeep.js";
import { events, historyLimits, ledgerFolders, openRerailDatabase, repositories, resetRepositoryHistoryIn, sessions } from "../../src/engine/index.js";
import { keepLedgersWithinFile } from "../../src/daemon/ledger-retention.js";
import { sessionDirectory } from "../../src/runtime/index.js";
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
    // The ended session ran alone in a folder of its own, which only its row names until the database pass removes it.
    const own = join(home, "packages", "web");
    database.insert(sessions).values({ sessionId: "old", host: "claude-code", cwd: own, startedAt: ended - 1, endedAt: ended }).run();
    database.insert(events).values({ sessionId: "old", eventId: "e", kind: "tool-call", observedAt: ended, payloadJson: "{}" }).run();

    database.insert(historyLimits).values({ id: 1, keepDays: 30, keepMegabytes: 1, updatedAt: ended }).run();
    database.insert(sessions).values({ sessionId: "open", host: "claude-code", cwd: home, startedAt: ended }).run();
    // The open session's own event is recent: one older than the day limit would go by its age.
    database.insert(events).values({ sessionId: "open", eventId: "e", kind: "tool-call", observedAt: Date.now(), payloadJson: JSON.stringify("x".repeat(1_048_576)) }).run();
    // Each session's ledger in the folder it ran in, last written when the old one ended.
    const records = join(home, ".rerail", "sessions");
    for (const [session, root] of [["old", join(own, ".rerail", "sessions")], ["open", records]] as const) {
      await mkdir(sessionDirectory(root, session), { recursive: true });
      await writeFile(join(sessionDirectory(root, session), "events.jsonl"), "{\"type\":\"event\",\"eventId\":\"e\"}\n");
      await utimes(join(sessionDirectory(root, session), "events.jsonl"), ended / 1000, ended / 1000);
    }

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
    expect(await readdir(join(own, ".rerail", "sessions"))).toEqual([]);
    expect(await readdir(records)).toEqual([basename(sessionDirectory(records, "open"))]);
    // Every line the upkeep writes, by the start each kind of them has, whatever follows it.
    const starts = ["Rerail database:", "history kept", "giving back", "session ledgers", "could not remove the session ledger", "keeping history"]
      .map(words => `rerail daemon: ${words}`);
    const history = () => log.mock.calls.map(([line]) => String(line)).filter(line => starts.some(start => line.startsWith(start)));
    const said = ["rerail daemon: session ledgers past the day limit removed 1, 0.0 MB\n", WARNING];
    await vi.waitFor(() => expect(history()).not.toEqual([]), { timeout: 5_000 });
    expect(history()).toEqual(said);
    await vi.advanceTimersByTimeAsync(60_000);
    await vi.waitFor(() => expect(reports).toHaveBeenCalledWith(expect.objectContaining({ sessions: 0, overLimit: true })), { timeout: 10_000 });
    expect(history()).toEqual(said);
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
    {
      what: "a session's ledger could not be removed",
      over: { ...fits, ledgers: { removed: 0, bytes: 0, failed: [{ folder: "/home/me/w/.rerail/sessions/ab", code: "EBUSY" }], dueAt: 1 } },
      line: "rerail daemon: could not remove the session ledger in /home/me/w/.rerail/sessions/ab (EBUSY); the daemon tries again at its next hourly upkeep\n",
    },
  ])("says once that $what, and again only after a pass that found it no longer so", ({ over, line }) => {
    const lines: string[] = [];
    const report = upkeepReporter(text => lines.push(text));

    for (const kept of [over, over, fits, over]) report(kept);

    expect(lines).toEqual([line, line]);
  });

  it("says how many session ledgers a pass removed", () => {
    const lines: string[] = [];

    upkeepReporter(line => lines.push(line))({ ...fits, ledgers: { removed: 2, bytes: 2_097_152, failed: [] } });

    expect(lines).toEqual(["rerail daemon: session ledgers past the day limit removed 2, 2.0 MB\n"]);
  });

  it("starts a pass at the next hour for a ledger the last pass could not remove, though the database has nothing due", async () => {
    const home = await mkdtemp(join(tmpdir(), "rerail-upkeep-"));
    cleanups.push(() => removeFolder(home));
    const databasePath = join(home, "rerail.sqlite");
    const database = openRerailDatabase(databasePath);
    const ended = Date.now() - 40 * 86_400_000;
    database.insert(sessions).values({ sessionId: "old", host: "claude-code", cwd: home, startedAt: ended - 1, endedAt: ended }).run();
    database.$client.close();
    const failed = { folder: join(home, ".rerail", "sessions", "ab"), code: "EBUSY" };
    const answers: UpkeepPass[] = [
      { ...fits, ledgers: { removed: 0, bytes: 0, failed: [failed], dueAt: Date.now() } },
      { ...fits, ledgers: { removed: 1, bytes: 1, failed: [] } },
    ];
    const pass = vi.fn(async () => {
      // The first pass removes the one session the database had due, as the thread's would.
      const writer = openRerailDatabase(databasePath);
      writer.delete(sessions).run();
      writer.$client.close();
      return answers.shift();
    });
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    cleanups.push(() => { vi.useRealTimers(); });
    const lines: string[] = [];

    const upkeep = startHistoryUpkeep(databasePath, { intervalMs: 60_000, log: line => lines.push(line), pass });
    await vi.waitFor(() => expect(lines).toHaveLength(1));
    await vi.advanceTimersByTimeAsync(60_000);
    await vi.waitFor(() => expect(lines).toHaveLength(2));
    await vi.advanceTimersByTimeAsync(60_000);
    await upkeep.stop();

    expect(pass).toHaveBeenCalledTimes(2);
    expect(lines).toEqual([
      `rerail daemon: could not remove the session ledger in ${failed.folder} (EBUSY); the daemon tries again at its next hourly upkeep\n`,
      "rerail daemon: session ledgers past the day limit removed 1, 0.0 MB\n",
    ]);
  });

  // `rerail reset` removed the session's row and the daemon stopped before its ledger fell due. Started again after the
  // day limit with nothing due in the database, no pass's due time is kept: the start starts no pass, and the first
  // hourly one reads the ledgers.
  it("removes at the first hourly pass after a start the ledger of a session rerail reset removed, though the database has nothing due", async () => {
    const home = await mkdtemp(join(tmpdir(), "rerail-upkeep-"));
    cleanups.push(() => removeFolder(home));
    const databasePath = join(home, "rerail.sqlite");
    const database = openRerailDatabase(databasePath);
    const ended = Date.now() - 40 * 86_400_000;
    const folder = sessionDirectory(join(home, "packages", "web", ".rerail", "sessions"), "old");
    database.insert(repositories).values({ repositoryKey: "repo", displayName: "repo", createdAt: 1, updatedAt: 1 }).run();
    database.insert(sessions).values({ sessionId: "old", host: "claude-code", cwd: dirname(dirname(dirname(folder))), repositoryId: "repo", startedAt: ended - 1, endedAt: ended }).run();
    database.insert(ledgerFolders).values({ folder }).run();
    resetRepositoryHistoryIn(database, ["repo"]);
    database.$client.close();
    await mkdir(folder, { recursive: true });
    await writeFile(join(folder, "events.jsonl"), "{\"type\":\"event\",\"eventId\":\"e\"}\n");
    await utimes(join(folder, "events.jsonl"), ended / 1000, ended / 1000);
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    cleanups.push(() => { vi.useRealTimers(); });
    const lines: string[] = [];

    const upkeep = startHistoryUpkeep(databasePath, { intervalMs: 60_000, log: line => lines.push(line), sweep: async path => keepLedgersWithinFile(path) });
    cleanups.push(() => upkeep.stop());
    // The sweep runs in this thread: a pass at the start would have removed the ledger before the start returned.
    expect([existsSync(folder), lines]).toEqual([true, []]);
    await vi.advanceTimersByTimeAsync(60_000);
    await vi.waitFor(() => expect(lines.filter(line => line.startsWith("rerail daemon: session ledgers"))).toEqual([
      "rerail daemon: session ledgers past the day limit removed 1, 0.0 MB\n",
    ]), { timeout: 20_000, interval: 50 });
    expect(existsSync(folder)).toBe(false);
  }, 60_000);

  /** A database in a folder of its own with an ended session's event past the day limit, so a pass is due; its path. */
  async function withOldEvent(): Promise<{ databasePath: string; old: (sessionId: string) => void; left: () => unknown[] }> {
    const home = await mkdtemp(join(tmpdir(), "rerail-upkeep-"));
    cleanups.push(() => removeFolder(home));
    const databasePath = join(home, "rerail.sqlite");
    const database = openRerailDatabase(databasePath);
    cleanups.push(() => { database.$client.close(); });
    const ended = Date.now() - 40 * 86_400_000;
    const old = (sessionId: string): void => {
      database.insert(sessions).values({ sessionId, host: "claude-code", cwd: home, startedAt: ended - 1, endedAt: ended }).run();
      database.insert(events).values({ sessionId, eventId: "e", kind: "tool-call", observedAt: ended, payloadJson: "{}" }).run();
    };
    old("first");
    return { databasePath, old, left: () => database.select({ sessionId: events.sessionId }).from(events).all() };
  }

  // The sweep's thread waits on a stat that a share whose server is down never answers.
  const unanswered = () => new Promise<undefined>(() => {});

  it("removes the database's old events at each pass though a place the ledger sweep reads never answers, which it reads once", async () => {
    const { databasePath, old, left } = await withOldEvent();
    const sweep = vi.fn(unanswered);
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    cleanups.push(() => { vi.useRealTimers(); });
    const lines: string[] = [];
    // A pass that removed something says so once it has ended.
    const passes = (): number => lines.filter(line => line.startsWith("rerail daemon: history kept")).length;

    const upkeep = startHistoryUpkeep(databasePath, { intervalMs: 60_000, log: line => lines.push(line), sweep, sweepLimitMs: 0 });
    await vi.waitFor(() => expect(passes()).toBe(1), { timeout: 20_000, interval: 50 });
    old("second");
    await vi.advanceTimersByTimeAsync(60_000);
    await vi.waitFor(() => expect(passes()).toBe(2), { timeout: 20_000, interval: 50 });
    await upkeep.stop();

    expect(left()).toEqual([]);
    expect(sweep).toHaveBeenCalledTimes(1);
    expect(lines.filter(line => line.startsWith("rerail daemon: session ledgers"))).toEqual([
      "rerail daemon: session ledgers: gave up on a sweep the filesystem had not answered after 0 s; later passes read no ledger until it answers\n",
    ]);
  }, 60_000);

  it("removes the database's old events in a pass whose ledger sweep fails, and says the sweep failed", async () => {
    const { databasePath, left } = await withOldEvent();
    const busy = Object.assign(new Error("database is locked"), { code: "SQLITE_BUSY" });
    const lines: string[] = [];
    const upkeep = startHistoryUpkeep(databasePath, { log: line => lines.push(line), sweep: () => Promise.reject(busy) });
    await vi.waitFor(() => expect(left()).toEqual([]), { timeout: 20_000, interval: 50 });
    await upkeep.stop();

    expect(lines.filter(line => line.startsWith("rerail daemon: session ledgers"))).toEqual([
      "rerail daemon: session ledgers: the sweep failed: database is locked; the next hourly upkeep sweeps again\n",
    ]);
  }, 60_000);

  it("sweeps the ledgers again at the next hour after a sweep that failed, though the database has nothing due", async () => {
    const { databasePath, left } = await withOldEvent();
    const nothingLeft = { removed: 0, bytes: 0, failed: [] };
    const sweep = vi.fn(async () => nothingLeft).mockRejectedValueOnce(new Error("database is locked"));
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    cleanups.push(() => { vi.useRealTimers(); });
    const lines: string[] = [];

    const upkeep = startHistoryUpkeep(databasePath, { intervalMs: 60_000, log: line => lines.push(line), sweep });
    cleanups.push(() => upkeep.stop());
    // The pass says what it removed once it has ended, and leaves the database with nothing due.
    await vi.waitFor(() => expect(lines.some(line => line.startsWith("rerail daemon: history kept"))).toBe(true), { timeout: 20_000, interval: 50 });
    expect([left(), sweep.mock.calls.length]).toEqual([[], 1]);
    await vi.advanceTimersByTimeAsync(60_000);
    await vi.waitFor(() => expect(sweep).toHaveBeenCalledTimes(2), { timeout: 20_000, interval: 50 });
    await upkeep.stop();
  }, 60_000);

  it("stops at once while a pass waits for a ledger sweep that never answers", async () => {
    const { databasePath, left } = await withOldEvent();
    const sweep = vi.fn(unanswered);
    const upkeep = startHistoryUpkeep(databasePath, { log: () => {}, sweep });
    await vi.waitFor(() => expect(sweep).toHaveBeenCalledTimes(1));

    await upkeep.stop();

    expect(left()).toEqual([{ sessionId: "first" }]);
  });

  it("says how many events a pass removed by their age, though the file kept its size", () => {
    const lines: string[] = [];

    upkeepReporter(line => lines.push(line))({ sessions: 0, events: 2, audits: 0, bytesBefore: 1_048_576, bytesAfter: 1_048_576, overLimit: false, keepMegabytes: 1 });

    expect(lines).toEqual(["rerail daemon: history kept within its limits: ended sessions removed 0, older events removed 2, finished audits removed 0; "
      + "the database went from 1.0 MB to 1.0 MB\n"]);
  });
});
