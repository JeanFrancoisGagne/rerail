import { existsSync, mkdirSync, readdirSync, utimesSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { describe, expect, it } from "vitest";
import { keepLedgersWithin, NODE_LEDGER_FILES, type LedgerFiles, type LedgerUpkeep } from "../../src/daemon/ledger-retention.js";
import { checkouts, ledgerFolders, openRerailDatabase, repositories, resetRepositoryHistoryIn, sessions, type RerailDatabase } from "../../src/engine/index.js";
import { sessionDirectory, SqliteSessionStore } from "../../src/runtime/index.js";
import { temporaryDirectories } from "../support/hook-events.js";
import { linkFolder } from "../support/platform/links.js";
import { removeFolderSync } from "../support/platform/remove-folder.js";

const temporaryDirectory = temporaryDirectories("rerail-ledger-retention-");
const DAY = 86_400_000;
const NOW = Date.UTC(2026, 11, 23, 12);
const LINE = `${JSON.stringify({ type: "event", eventId: "e", kind: "tool-call", observedAt: NOW })}\n`;
const NONE: LedgerUpkeep = { removed: 0, bytes: 0, failed: [] };
const REMOVED_ONE: LedgerUpkeep = { removed: 1, bytes: Buffer.byteLength(LINE), failed: [] };

/** A checkout's own records folder, where its sessions keep their ledgers. */
const recordsOf = (checkout: string): string => join(checkout, ".rerail", "sessions");

/** Writes the files of a session's ledger in `root`, each last written the days before `NOW` it names: its folder. */
function ledger(root: string, sessionId: string, files: Record<string, number> = { "events.jsonl": 40 }): string {
  const folder = sessionDirectory(root, sessionId);
  mkdirSync(folder, { recursive: true });
  for (const [name, days] of Object.entries(files)) {
    writeFileSync(join(folder, name), name === "watermarks.jsonl" ? "{}\n" : LINE);
    utimesSync(join(folder, name), (NOW - days * DAY) / 1000, (NOW - days * DAY) / 1000);
  }
  return folder;
}

/** A temporary folder with a database that records a checkout in it, and one that is gone. */
async function recording(): Promise<{ folder: string; checkout: string; database: RerailDatabase }> {
  const folder = await temporaryDirectory({ started: false });
  const checkout = join(folder, "checkout");
  mkdirSync(checkout);
  const database = openRerailDatabase(join(folder, "rerail.sqlite"));
  database.insert(repositories).values({ repositoryKey: "repo", displayName: "repo", createdAt: 1, updatedAt: 1 }).run();
  for (const checkoutPath of [checkout, join(folder, "removed")]) {
    database.insert(checkouts).values({ checkoutPath, repositoryKey: "repo", cloneId: checkoutPath, started: null, createdAt: 1, lastSeenAt: 1, accepted: true }).run();
  }
  return { folder, checkout, database };
}

/** One pass at `NOW`, with no environment unless given one, the database closed after. */
function sweptOnce(database: RerailDatabase, options: { env?: NodeJS.ProcessEnv; files?: LedgerFiles } = {}): LedgerUpkeep {
  try {
    return keepLedgersWithin(database, { now: NOW, env: options.env ?? {}, ...(options.files === undefined ? {} : { files: options.files }) });
  } finally {
    database.$client.close();
  }
}

describe("how long a session's ledger stays", () => {
  it.each([
    { what: "open in the database, however old its ledger", endedDays: null, files: { "events.jsonl": 40 }, swept: NONE },
    { what: "ended within the day limit in the database", endedDays: 29, files: { "events.jsonl": 40 }, swept: NONE },
    {
      what: "gone from the database and written within the day limit, resumed on day 29", endedDays: undefined,
      files: { "events.jsonl": 29, "watermarks.jsonl": 40 }, swept: { ...NONE, dueAt: NOW + DAY },
    },
    { what: "ended before the day limit", endedDays: 31, files: { "events.jsonl": 31 }, swept: REMOVED_ONE },
    { what: "gone from the database and unwritten for the day limit", endedDays: undefined, files: { "events.jsonl": 31 }, swept: REMOVED_ONE },
  ])("keeps or removes a ledger by its session: $what", async ({ endedDays, files, swept }) => {
    const { checkout, database } = await recording();
    if (endedDays !== undefined) {
      const endedAt = endedDays === null ? null : NOW - endedDays * DAY;
      database.insert(sessions).values({ sessionId: "s", host: "claude-code", cwd: checkout, startedAt: NOW - 50 * DAY, endedAt }).run();
    }
    const folder = ledger(recordsOf(checkout), "s", files);

    expect(keepLedgersWithin(database, { now: NOW, env: {} })).toEqual(swept);
    expect(existsSync(folder)).toBe(swept.removed === 0);
    // The pass records the folder it leaves, so it finds it after the session's row is gone, and none it removed.
    expect(database.select().from(ledgerFolders).all()).toEqual(swept.removed === 0 ? [{ folder }] : []);
    database.$client.close();
  });

  /** Removes the session's row whole, as the size limit's pass does (`deleteEndedSessions`). */
  const sizeLimit = (database: RerailDatabase): void => {
    database.$client.prepare("DELETE FROM sessions WHERE session_id = 's'").run();
  };
  const reset = (database: RerailDatabase): void => {
    resetRepositoryHistoryIn(database, ["repo"]);
  };
  it.each([
    { what: "its open recorded its folder, and the size limit removed its row on day 5", recordedBy: "open", forget: sizeLimit },
    { what: "its open recorded its folder, and rerail reset removed its row on day 5", recordedBy: "open", forget: reset },
    { what: "a pass on day 5 recorded its folder, then the size limit removed its row", recordedBy: "pass", forget: sizeLimit },
  ])("removes, after the day limit, the ledger of a session that ran alone in a folder of its own: $what", async ({ recordedBy, forget }) => {
    const { folder, checkout, database } = await recording();
    const own = join(checkout, "packages", "web");
    database.insert(sessions).values({ sessionId: "s", host: "claude-code", cwd: own, repositoryId: "repo", startedAt: NOW - 32 * DAY, endedAt: NOW - 31 * DAY }).run();
    const old = ledger(recordsOf(own), "s", { "events.jsonl": 31 });
    if (recordedBy === "open") {
      const store = new SqliteSessionStore(join(folder, "rerail.sqlite"));
      store.recordLedgerFolder(old);
      store.close();
    } else {
      expect(keepLedgersWithin(database, { now: NOW - 26 * DAY, env: {} })).toEqual(NONE);
    }
    forget(database);

    expect(keepLedgersWithin(database, { now: NOW - 21 * DAY, env: {} })).toEqual({ ...NONE, dueAt: NOW - DAY });
    expect(keepLedgersWithin(database, { now: NOW, env: {} })).toEqual(REMOVED_ONE);
    expect(existsSync(old)).toBe(false);
    expect(database.select().from(ledgerFolders).all()).toEqual([]);
    database.$client.close();
  });

  it.each([
    { link: ".rerail", at: (checkout: string) => join(checkout, ".rerail"), target: (elsewhere: string) => elsewhere },
    {
      link: "a session's folder", at: (checkout: string) => sessionDirectory(recordsOf(checkout), "s"),
      target: (elsewhere: string) => sessionDirectory(join(elsewhere, "sessions"), "s"),
    },
  ])("follows no link at $link, which a repository can commit", async ({ at, target }) => {
    const { folder, checkout, database } = await recording();
    const elsewhere = join(folder, "elsewhere");
    const old = ledger(join(elsewhere, "sessions"), "s");
    mkdirSync(join(at(checkout), ".."), { recursive: true });
    linkFolder(target(elsewhere), at(checkout));
    // As the session's open recorded its folder before the link came.
    database.insert(ledgerFolders).values({ folder: sessionDirectory(recordsOf(checkout), "s") }).run();

    expect(sweptOnce(database)).toEqual(NONE);
    expect(readdirSync(old)).toEqual(["events.jsonl"]);
  });

  it("removes the ledgers of a checkout and of RERAIL_STORAGE_ROOT, and leaves every other file there", async () => {
    const { folder, checkout, database } = await recording();
    const root = join(folder, "records");
    // With the preimages file of a call whose result never came.
    const own = ledger(root, "s", { "events.jsonl": 40, "watermarks.jsonl": 40, [`${basename(sessionDirectory(root, "call"))}.preimages.json`]: 40 });
    writeFileSync(join(own, "copy.jsonl"), LINE);
    const before = ledger(recordsOf(checkout), "s");
    // A session that opens makes its folder just before its first line.
    const opening = sessionDirectory(root, "opening");
    mkdirSync(opening);
    // A folder of the person's own, though it holds a file named as a ledger is.
    mkdirSync(join(root, "mine"));
    writeFileSync(join(root, "mine", "events.jsonl"), LINE);
    utimesSync(join(root, "mine", "events.jsonl"), (NOW - 40 * DAY) / 1000, (NOW - 40 * DAY) / 1000);
    writeFileSync(join(root, "notes.txt"), "mine");

    const swept = sweptOnce(database, { env: { RERAIL_STORAGE_ROOT: root } });

    expect(swept).toEqual({ removed: 2, bytes: 3 * Buffer.byteLength(LINE) + 3, failed: [] });
    expect(existsSync(before)).toBe(false);
    expect(readdirSync(own)).toEqual(["copy.jsonl"]);
    expect(readdirSync(root).sort()).toEqual([basename(own), basename(opening), "mine", "notes.txt"].sort());
    expect(readdirSync(join(root, "mine"))).toEqual(["events.jsonl"]);
  });

  // Codex sends no end, so nothing else removes the steers its hook held at the session's last stop, nor its patch calls.
  it("removes the files a hook holds for a session not kept once unwritten for the day limit, its folder gone, and keeps the others", async () => {
    const { checkout, database } = await recording();
    database.insert(sessions).values({ sessionId: "open", host: "codex", cwd: checkout, startedAt: NOW - 50 * DAY, endedAt: null }).run();
    const pending = join(recordsOf(checkout), "codex-pending");
    mkdirSync(pending, { recursive: true });
    const held = (sessionId: string): string[] => [".json", ".patches"].map(file => `${basename(sessionDirectory(pending, sessionId))}${file}`);
    for (const [sessionId, days] of [["s", 40], ["within", 10], ["open", 40]] as const) {
      for (const name of held(sessionId)) {
        writeFileSync(join(pending, name), "[]");
        utimesSync(join(pending, name), (NOW - days * DAY) / 1000, (NOW - days * DAY) / 1000);
      }
    }

    expect(sweptOnce(database)).toEqual({ removed: 1, bytes: 4, failed: [], dueAt: NOW + 20 * DAY });
    expect(readdirSync(pending).sort()).toEqual([...held("within"), ...held("open")].sort());
  });

  it("follows no link at cursor-pending, which a repository can commit", async () => {
    const { folder, checkout, database } = await recording();
    const elsewhere = join(folder, "elsewhere");
    mkdirSync(elsewhere);
    const mark = join(elsewhere, `${basename(sessionDirectory(elsewhere, "s"))}.json.transcript`);
    writeFileSync(mark, "{}");
    ledger(recordsOf(checkout), "s");
    linkFolder(elsewhere, join(recordsOf(checkout), "cursor-pending"));

    expect(sweptOnce(database)).toEqual(REMOVED_ONE);
    expect(existsSync(mark)).toBe(true);
  });

  it.each<{ code: string; held: Partial<LedgerFiles>; letGo?: (old: string) => void; then: LedgerUpkeep }>([
    // As Windows answers while another program holds the file open without sharing its deletion: the file stays.
    { code: "EBUSY", held: { unlink: () => { throw Object.assign(new Error("resource busy or locked"), { code: "EBUSY" }); } }, then: REMOVED_ONE },
    // As Windows answers where that program shares the file's deletion: the folder lists the removed file until the
    // program lets go, then holds nothing, here for the day limit.
    {
      code: "ENOTEMPTY",
      held: { unlink: () => undefined, rmdir: () => { throw Object.assign(new Error("directory not empty"), { code: "ENOTEMPTY" }); } },
      letGo: old => {
        NODE_LEDGER_FILES.unlink(join(old, "events.jsonl"));
        utimesSync(old, (NOW - 31 * DAY) / 1000, (NOW - 31 * DAY) / 1000);
      },
      then: NONE,
    },
  ])("says a ledger it cannot remove ($code) and leaves it for the next pass", async ({ code, held, letGo, then }) => {
    const { checkout, database } = await recording();
    const old = ledger(recordsOf(checkout), "s");

    const failed = keepLedgersWithin(database, { now: NOW, env: {}, files: { ...NODE_LEDGER_FILES, ...held } });

    expect(failed).toEqual({ ...NONE, failed: [{ folder: old, code }], dueAt: NOW });
    letGo?.(old);
    expect(sweptOnce(database)).toEqual(then);
    expect(existsSync(old)).toBe(false);
  });

  it("keeps the listed folder of a session that opens again as the pass removes its old ledger", async () => {
    const { folder, checkout, database } = await recording();
    const old = ledger(recordsOf(checkout), "s");
    database.insert(ledgerFolders).values({ folder: old }).run();
    const store = new SqliteSessionStore(join(folder, "rerail.sqlite"));
    // The session's open makes its folder again just after the pass found it gone, and lists it once it is there.
    let removed = false;
    const reopened: LedgerFiles = {
      ...NODE_LEDGER_FILES,
      rmdir: path => {
        NODE_LEDGER_FILES.rmdir(path);
        removed = true;
      },
      lstat: path => {
        try {
          return NODE_LEDGER_FILES.lstat(path);
        } finally {
          if (path === old && removed) {
            removed = false;
            mkdirSync(old);
            store.recordLedgerFolder(old);
          }
        }
      },
    };

    expect(keepLedgersWithin(database, { now: NOW, env: {}, files: reopened })).toEqual(REMOVED_ONE);
    store.close();
    expect(database.select().from(ledgerFolders).all()).toEqual([{ folder: old }]);
    database.$client.close();
  });

  it.each<{ what: string; away: (checkout: string, old: string) => string; answers?: string; listed: boolean }>([
    { what: "its folder is gone from its records folder", away: (_checkout, old) => old, listed: false },
    // The folder above the one removed holds the database.
    { what: "its checkout is gone from a disk that answers", away: checkout => join(checkout, ".."), listed: false },
    // An unplugged drive leaves the folder it was mounted at, empty.
    { what: "its disk is away and left its mount point empty", away: checkout => checkout, listed: true },
    { what: "its records folder does not answer", away: (_checkout, old) => old, answers: "EIO", listed: true },
  ])("forgets a listed folder only once it was removed from a disk that answers: $what", async ({ away, answers, listed }) => {
    const { folder, database } = await recording();
    const checkout = join(folder, "drive", "checkout");
    const old = sessionDirectory(recordsOf(checkout), "s");
    mkdirSync(old, { recursive: true });
    database.insert(ledgerFolders).values({ folder: old }).run();
    removeFolderSync(away(checkout, old));
    const files: LedgerFiles = {
      ...NODE_LEDGER_FILES,
      lstat: path => {
        if (answers !== undefined && path === recordsOf(checkout)) throw Object.assign(new Error("i/o error"), { code: answers });
        return NODE_LEDGER_FILES.lstat(path);
      },
    };

    expect(keepLedgersWithin(database, { now: NOW, env: {}, files })).toEqual(NONE);
    expect(database.select().from(ledgerFolders).all()).toEqual(listed ? [{ folder: old }] : []);
    database.$client.close();
  });

  it.each(["readdir", "unlink"] as const)("passes over a ledger another daemon's pass removed at this one's %s", async point => {
    const { folder, checkout, database } = await recording();
    const old = ledger(recordsOf(checkout), "s");
    const otherDatabase = openRerailDatabase(join(folder, "rerail.sqlite"));
    let other: LedgerUpkeep | undefined;
    const otherPass = (): void => {
      other ??= sweptOnce(otherDatabase);
    };
    const racing: LedgerFiles = point === "readdir"
      ? {
        ...NODE_LEDGER_FILES,
        readdir: path => {
          const names = NODE_LEDGER_FILES.readdir(path);
          otherPass();
          return names;
        },
      }
      : {
        ...NODE_LEDGER_FILES,
        unlink: path => {
          otherPass();
          NODE_LEDGER_FILES.unlink(path);
        },
      };

    expect(sweptOnce(database, { files: racing })).toEqual(NONE);
    expect(other).toEqual(REMOVED_ONE);
    expect(existsSync(old)).toBe(false);
  });
});
