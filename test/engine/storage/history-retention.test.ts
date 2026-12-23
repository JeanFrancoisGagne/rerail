import { statfsSync, statSync } from "node:fs";
import { mkdir, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, sep } from "node:path";
import Database from "better-sqlite3";
import { eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { afterEach, describe, expect, it, vi } from "vitest";
import { openRerailDatabase, type RerailDatabase, resetRepositoryHistory } from "../../../src/engine/storage/database.js";
import { keptRepositoryAudit, registerKeptSets } from "../../../src/engine/storage/retention/kept-history.js";
import * as schema from "../../../src/engine/storage/schema.js";
import { copyFolder, type Disk, type HistoryKeeper, type HistoryUpkeep, historyUpkeepDue, keepHistoryWithin, keepHistoryWithinFile, readDisk, writeHistoryLimits } from "../../../src/engine/storage/retention/history-retention.js";
import { audits, events, sessions, steerFeedback } from "../../../src/engine/storage/schema.js";
import { removeFolder } from "../../support/platform/remove-folder.js";

const DAY = 86_400_000;
const NOW = Date.UTC(2026, 11, 19, 12);
const PAYLOAD = "x".repeat(4_000);
/** These cases read what the pass removes; what it keeps for Since install is the API's (`history-kept.test.ts`). */
const KEEP_NOTHING: HistoryKeeper = { keep: () => undefined };
/** No wait, but a turn of the event loop, so a pass that never ends still lets the test's timeout end it. */
const noPause = (): Promise<void> => new Promise(resolve => setImmediate(resolve));

const folders: string[] = [];
afterEach(async () => {
  await Promise.all(folders.splice(0).map(async folder => await removeFolder(folder)));
});

async function databaseFile(): Promise<string> {
  const folder = await mkdtemp(join(tmpdir(), "rerail-history-"));
  folders.push(folder);
  return join(folder, "rerail.sqlite");
}

/**
 * A session started at `startedAt`, ended at `endedAt` (open when null), with `count` events of about 4 KB. An ended
 * one's last event is the end its agent sent.
 */
function session(database: RerailDatabase, sessionId: string, startedAt: number, endedAt: number | null, count: number): void {
  database.insert(sessions).values({ sessionId, host: "claude-code", cwd: "/work", startedAt, endedAt }).run();
  for (let index = 0; index < count; index += 1) {
    const kind = endedAt !== null && index === count - 1 ? "session-end" : "tool-call";
    database.insert(events).values({ sessionId, eventId: `e${index}`, kind, observedAt: startedAt, payloadJson: JSON.stringify(PAYLOAD) }).run();
  }
}

/** An audit of `sessionId`, or of the repository's own work with none, started at `startedAt`. */
function audit(database: RerailDatabase, auditId: string, sessionId: string | null, startedAt: number): void {
  database.insert(audits).values({
    auditId, sessionId, workspaceRoot: "/work", scope: "touched-files", mode: "log", revision: 0, ruleProvenance: [], paths: [],
    startedAt, finishedAt: startedAt, status: "completed", violations: [], failures: [], repositoryId: sessionId === null ? "repo" : null,
  }).run();
}

const sessionIds = (database: RerailDatabase): string[] => database.select({ id: sessions.sessionId }).from(sessions).all().map(row => row.id).sort();
const eventSessions = (database: RerailDatabase): string[] =>
  [...new Set(database.select({ id: events.sessionId }).from(events).all().map(row => row.id))].sort();
const auditIds = (database: RerailDatabase): string[] => database.select({ id: audits.auditId }).from(audits).all().map(row => row.id).sort();
const pragma = (database: RerailDatabase, name: string): number => Number(database.$client.pragma(name, { simple: true }));

type Read = (this: Database.Statement, ...parameters: unknown[]) => unknown;

/**
 * The rows the statements of `client` that read `events` hand back while `work` runs. A pass picks events with no
 * condition but their order (`firstRecorded`), so each event it reads is a row handed back.
 */
async function eventRowsRead(client: Database.Database, work: () => Promise<unknown>): Promise<number> {
  // Every statement shares this prototype.
  const prototype = Object.getPrototypeOf(client.prepare("SELECT 1")) as Record<"all" | "get" | "iterate", Read>;
  const { all, get, iterate } = prototype;
  const reads = (statement: Database.Statement): boolean => statement.database === client && /\bevents\b/.test(statement.source);
  let rows = 0;
  prototype.all = function (...parameters) {
    const read = all.apply(this, parameters) as unknown[];
    if (reads(this)) rows += read.length;
    return read;
  };
  prototype.get = function (...parameters) {
    const read = get.apply(this, parameters);
    if (reads(this) && read !== undefined) rows += 1;
    return read;
  };
  prototype.iterate = function* (...parameters) {
    for (const row of iterate.apply(this, parameters) as Iterable<unknown>) {
      if (reads(this)) rows += 1;
      yield row;
    }
  };
  try {
    await work();
  } finally {
    Object.assign(prototype, { all, get, iterate });
  }
  return rows;
}

describe("keepHistoryWithin", () => {
  it("removes each event and finished audit older than the window whatever its session's state, and the sessions that ended before it", async () => {
    const database = openRerailDatabase(await databaseFile());
    try {
      // Recorded in the order they happened.
      session(database, "open-for-60-days", NOW - 60 * DAY, null, 3);
      session(database, "ended-40-days-ago", NOW - 41 * DAY, NOW - 40 * DAY, 3);
      // Resumed under its id each day since it began: its agent's last end was yesterday.
      session(database, "resumed", NOW - 41 * DAY, NOW - DAY, 3);
      session(database, "ended-yesterday", NOW - 2 * DAY, NOW - DAY, 3);
      const recorded = (sessionId: string, eventId: string, observedAt: number): void => {
        database.insert(events).values({ sessionId, eventId, kind: "tool-call", observedAt, payloadJson: "{}" }).run();
      };
      recorded("resumed", "today", NOW);
      recorded("open-for-60-days", "today", NOW);
      audit(database, "of-the-open-session", "open-for-60-days", NOW - 40 * DAY);
      audit(database, "owed", "open-for-60-days", NOW - 40 * DAY);
      audit(database, "of-the-old-session", "ended-40-days-ago", NOW - 40 * DAY);
      audit(database, "repository-40-days-ago", null, NOW - 40 * DAY);
      audit(database, "repository-yesterday", null, NOW - DAY);
      // An evaluator can record its audit before the session writer creates a row, or without one ever arriving.
      audit(database, "no-recorder", "missing", NOW - 40 * DAY);
      audit(database, "awaiting-recorder", "missing", NOW);
      for (const id of ["ended-40-days-ago", "ended-yesterday"]) {
        database.$client.exec(`INSERT INTO work_links (session_id, kind, reference, created_at) VALUES ('${id}', 'pull-request', 'r', 0);
          INSERT INTO audit_requests (id, session_id, workspace_root, scope, mode, paths_json, status, created_at, audit_ids_json)
            VALUES ('${id}', '${id}', '/work', 'touched-files', 'log', '[]', 'completed', 0, '[]');
          INSERT INTO provenance_claims (session_id, path, from_at, source, created_at) VALUES ('${id}', 'a.ts', 0, 'write', 0)`);
      }
      database.$client.exec(`INSERT INTO audit_requests (id, session_id, workspace_root, scope, mode, paths_json, status, created_at, audit_ids_json)
        VALUES ('owing', 'open-for-60-days', '/work', 'touched-files', 'log', '[]', 'running', 0, '["owed"]')`);

      const kept = await keepHistoryWithin(database, { keeper: KEEP_NOTHING, now: () => NOW, pause: noPause });

      expect(database.$client.prepare("SELECT session_id || ':' || event_id FROM events ORDER BY 1").pluck().all())
        .toEqual(["ended-yesterday:e0", "ended-yesterday:e1", "ended-yesterday:e2", "open-for-60-days:today", "resumed:today"]);
      expect(auditIds(database)).toEqual(["awaiting-recorder", "owed", "repository-yesterday"]);
      expect([kept.sessions, kept.events, kept.audits]).toEqual([1, 6, 3]);
      expect(sessionIds(database)).toEqual(["ended-yesterday", "open-for-60-days", "resumed"]);
      expect(database.$client.prepare(`SELECT session_id FROM work_links UNION ALL SELECT session_id FROM audit_requests
        UNION ALL SELECT session_id FROM provenance_claims`).pluck().all()).toEqual(["ended-yesterday", "ended-yesterday", "open-for-60-days", "ended-yesterday"]);
    } finally {
      database.$client.close();
    }
  });

  it("reads the events it removes and the first one it keeps, and removes one recorded late once the pass reaches it", async () => {
    const path = await databaseFile();
    const database = openRerailDatabase(path);
    const due = openRerailDatabase(path, { readonly: true });
    try {
      session(database, "old", NOW - 40 * DAY, null, 3);
      database.$client.transaction(() => {
        for (let index = 0; index < 300; index += 1) session(database, `recent-${index}`, NOW - DAY, null, 1);
      })();
      // Left by a hook while the daemon was stopped, and recorded after the newer events above.
      database.insert(events).values({ sessionId: "old", eventId: "late", kind: "tool-call", observedAt: NOW - 35 * DAY, payloadJson: "{}" }).run();
      const pass = (now: number): Promise<HistoryUpkeep> => keepHistoryWithin(database, { keeper: KEEP_NOTHING, now: () => now, pause: noPause, quietSpell: noPause });

      const reads = [
        await eventRowsRead(database.$client, async () => expect((await pass(NOW)).events).toBe(3)),
        await eventRowsRead(due.$client, async () => expect(historyUpkeepDue(due, NOW)).toBe(false)),
        await eventRowsRead(database.$client, async () => expect((await pass(NOW)).events).toBe(0)),
      ];

      expect(reads).toEqual([4, 1, 1]);
      expect((await pass(NOW + 30 * DAY)).events).toBe(301);
      expect(eventSessions(database)).toEqual([]);
    } finally {
      due.$client.close();
      database.$client.close();
    }
  });

  it("removes the oldest ended sessions while the pages hold more than the cap", async () => {
    const database = openRerailDatabase(await databaseFile());
    try {
      writeHistoryLimits(database, { keepDays: 30, keepMegabytes: 4 }, NOW);
      // The first session to start and the first one recorded was the last to end. Each holds about 2.4 MB, so one fits
      // beside the empty schema's pages even at twice their size today, and two do not.
      for (const day of [1, 2, 3, 4]) session(database, `ended-${day}-days-ago`, NOW - (10 - day) * DAY, NOW - day * DAY, 600);
      session(database, "open", NOW - DAY, null, 1);

      await keepHistoryWithin(database, { keeper: KEEP_NOTHING, now: () => NOW, pause: noPause, quietSpell: noPause });

      expect(sessionIds(database)).toEqual(["ended-1-days-ago", "open"]);
      expect((pragma(database, "page_count") - pragma(database, "freelist_count")) * pragma(database, "page_size")).toBeLessThanOrEqual(4 * 1_048_576);
    } finally {
      database.$client.close();
    }
  });

  it("removes, while the pages exceed the cap, the oldest events past the floor of a session whose agent never ends it, and keeps the last week", async () => {
    const database = openRerailDatabase(await databaseFile());
    try {
      writeHistoryLimits(database, { keepDays: 30, keepMegabytes: 1 }, NOW);
      // Resumed under its id each day for 20 days: its agent's end is never its last event. A week of it alone exceeds
      // the cap.
      database.insert(sessions).values({ sessionId: "resumed", host: "claude-code", cwd: "/work", startedAt: NOW - 20 * DAY }).run();
      for (let day = 20; day >= 1; day -= 1) {
        for (let index = 0; index < 50; index += 1) {
          database.insert(events).values({ sessionId: "resumed", eventId: `${day}-${index}`, kind: "tool-call", observedAt: NOW - day * DAY, payloadJson: JSON.stringify(PAYLOAD) }).run();
        }
      }

      const kept = await keepHistoryWithin(database, { keeper: KEEP_NOTHING, now: () => NOW, pause: noPause, quietSpell: noPause });

      const days = database.$client.prepare("SELECT DISTINCT (? - observed_at) / ? FROM events ORDER BY 1").pluck().all(NOW, DAY);
      expect(days).toEqual([1, 2, 3, 4, 5, 6, 7]);
      expect([kept.events, kept.overLimit]).toEqual([650, true]);
    } finally {
      database.$client.close();
    }
  });

  it("keeps feedback no session owns when removing the events past the floor brings the pages within the cap", async () => {
    const database = openRerailDatabase(await databaseFile());
    try {
      writeHistoryLimits(database, { keepDays: 30, keepMegabytes: 2 }, NOW);
      // 50 events a day from 20 days ago to 8 exceed the cap; the 5 a day of the last week fit within it.
      database.insert(sessions).values({ sessionId: "resumed", host: "claude-code", cwd: "/work", startedAt: NOW - 20 * DAY }).run();
      for (let day = 20; day >= 1; day -= 1) {
        for (let index = 0; index < (day > 7 ? 50 : 5); index += 1) {
          database.insert(events).values({ sessionId: "resumed", eventId: `${day}-${index}`, kind: "tool-call", observedAt: NOW - day * DAY, payloadJson: JSON.stringify(PAYLOAD) }).run();
        }
      }
      database.insert(steerFeedback).values({ id: "note", repositoryId: "repo", ruleId: "rule", reason: "wrong", rerailVersion: "0", recordedAt: NOW }).run();

      const kept = await keepHistoryWithin(database, { keeper: KEEP_NOTHING, now: () => NOW, pause: noPause, quietSpell: noPause });

      expect(database.select({ id: steerFeedback.id }).from(steerFeedback).all()).toEqual([{ id: "note" }]);
      expect(kept.overLimit).toBe(false);
      expect(kept.events).toBeGreaterThan(0);
    } finally {
      database.$client.close();
    }
  });

  it("removes recent finished repository audits and unowned feedback before reporting that an open session still exceeds the cap", async () => {
    const database = openRerailDatabase(await databaseFile());
    try {
      writeHistoryLimits(database, { keepDays: 30, keepMegabytes: 1 }, NOW);
      session(database, "open", NOW, null, 260);
      audit(database, "recent", null, NOW - DAY);
      audit(database, "awaiting-recorder", "missing", NOW - 40 * DAY);
      database.$client.prepare("UPDATE audits SET finished_at = ? WHERE audit_id = 'awaiting-recorder'").run(NOW);
      audit(database, "in-flight", null, NOW);
      database.$client.exec("UPDATE audits SET finished_at = NULL, status = 'running' WHERE audit_id = 'in-flight'");
      database.insert(steerFeedback).values({ id: "note", repositoryId: "repo", ruleId: "rule", reason: "wrong", rerailVersion: "0", recordedAt: NOW }).run();

      const result = await keepHistoryWithin(database, { keeper: KEEP_NOTHING, now: () => NOW, pause: noPause });

      expect(result).toMatchObject({ sessions: 0, audits: 1, overLimit: true });
      expect(auditIds(database)).toEqual(["awaiting-recorder", "in-flight"]);
      expect(database.select().from(steerFeedback).all()).toEqual([]);
      expect(eventSessions(database)).toEqual(["open"]);
    } finally {
      database.$client.close();
    }
  });

  it("commits each batch of at most `most` rows before the next, so another writer commits between them", async () => {
    const path = await databaseFile();
    const database = openRerailDatabase(path);
    const other = new Database(path, { timeout: 0 });
    try {
      session(database, "ended-40-days-ago", NOW - 41 * DAY, NOW - 40 * DAY, 10);
      other.exec(`INSERT INTO policy_session_owners VALUES ('ended-40-days-ago', 'background', 0, 1, 't', 0);
        INSERT INTO merge_assist_state (key, value_json) VALUES ('delivered:ended-40-days-ago', '[]')`);
      const left: number[] = [];
      const pause = async (): Promise<void> => {
        left.push(Number(other.prepare("SELECT count(*) FROM events WHERE session_id = 'ended-40-days-ago'").pluck().get()));
        other.prepare("INSERT INTO policy_session_owners (session_id, delivery, active, process_id, token, updated_at) VALUES (?, 'background', 1, 1, 't', 0)")
          .run(`written-between-${left.length}`);
      };

      await keepHistoryWithin(database, { keeper: KEEP_NOTHING, now: () => NOW, pause, most: 4, timer: () => 0 });

      expect(left[0]).toBe(10);
      expect(left.at(-1)).toBe(0);
      for (const [index, remaining] of left.slice(1).entries()) expect(left[index]! - remaining).toBeLessThanOrEqual(4);
      expect(Number(other.prepare("SELECT count(*) FROM policy_session_owners").pluck().get())).toBe(left.length);
      expect(other.prepare("SELECT key FROM merge_assist_state WHERE key = 'delivered:ended-40-days-ago'").get()).toBeUndefined();
    } finally {
      other.close();
      database.$client.close();
    }
  });
});

describe("historyUpkeepDue", () => {
  it("finds a pass due for an open session's event older than the window, none while it is within it, and one for a rebuild", async () => {
    const database = openRerailDatabase(await databaseFile());
    try {
      session(database, "open", NOW - 40 * DAY, null, 1);

      expect([historyUpkeepDue(database, NOW), historyUpkeepDue(database, NOW - 20 * DAY)]).toEqual([true, false]);
      // A few free pages new events take: no pass. As many free as in use: a pass gives them back by a rebuild.
      session(database, "removed", NOW, null, 600);
      const remove = database.$client.prepare("DELETE FROM events WHERE session_id = 'removed' AND CAST(substr(event_id, 2) AS INTEGER) < ?");
      const dueOnceRemoved = (first: number): boolean => remove.run(first).changes > 0 && historyUpkeepDue(database, NOW - 20 * DAY);
      expect([dueOnceRemoved(10), dueOnceRemoved(600)]).toEqual([false, true]);
    } finally {
      database.$client.close();
    }
  });
});

describe("keepHistoryWithinFile", () => {
  it("lets a plain SQLite connection write findings and read the first audit of a removed session after upgrade, and rerail reset remove it", async () => {
    const path = await databaseFile();
    const earlier = openRerailDatabase(path);
    earlier.$client.exec("DROP TABLE kept_sessions; DROP TABLE kept_rule_counts; DROP TABLE kept_violations; DROP TABLE history_limits").close();
    const writer = openRerailDatabase(path);
    const client = new Database(path);
    try {
      const plain = drizzle(client, { schema });
      // The checkout's first audit outlived its session `gone`, which the upkeep removed and kept, as it does, on its own connection.
      client.exec(`INSERT INTO sessions (session_id, host, cwd, repository_id, started_at, ended_at) VALUES ('s', 'codex', '/work', 'repo', 1, 2);
        INSERT INTO events (session_id, event_id, kind, observed_at, payload_json) VALUES ('s', 'e', 'tool-call', 1, '{}');
        INSERT INTO audits (audit_id, session_id, workspace_root, scope, mode, revision, rule_provenance_json, paths_json,
          started_at, finished_at, status, violations_json, failures_json)
          VALUES ('a', 's', '/work', 'touched-files', 'log', 1, '[]', '[]', 1, 2, 'completed', '[{"ruleId":"rule"}]', '[]'),
            ('first', 'gone', '/work', 'repository', 'log', 1, '[]', '[]', 1, 2, 'completed', '[]', '[]');
        INSERT INTO repository_audits (workspace_root, session_id, audit_id, status, started_at, finished_at) VALUES ('/work', 'gone', 'first', 'completed', 1, 2)`);
      registerKeptSets(writer.$client);
      writer.$client.exec(`INSERT INTO kept_sessions (repository_id, checkout_path, part, sessions, session_ids, steers)
        VALUES ('repo', NULL, kept_part('gone'), 1, kept_pack(json_array('gone')), 0)`);
      expect(client.prepare("SELECT rule_id FROM audit_violations").pluck().all()).toEqual(["rule"]);
      // The page and reset share this predicate. Preparing it on another connection must not need the writer's functions.
      expect(plain.all(sql`SELECT audit_id FROM repository_audits WHERE ${keptRepositoryAudit(writer, "repo")}`)).toEqual([{ audit_id: "first" }]);
      // `rerail reset` opens a connection of its own, which never registered them.
      expect(resetRepositoryHistory(path, "repo")).toEqual({ sessions: 1, openSessions: 0 });
      expect(client.prepare(`SELECT audit_id FROM audits UNION ALL SELECT audit_id FROM audit_violations UNION ALL SELECT event_id FROM events
        UNION ALL SELECT session_id FROM repository_audits`).all()).toEqual([]);
    } finally {
      client.close();
      writer.$client.close();
    }
  });

  it("rebuilds the file once as many of its pages are free as in use, though what it keeps exceeds the size limit", async () => {
    const path = await databaseFile();
    const database = openRerailDatabase(path);
    writeHistoryLimits(database, { keepDays: 30, keepMegabytes: 1 }, NOW);
    session(database, "open", NOW - DAY, null, 300);
    session(database, "old", NOW - 2 * DAY, null, 600); // recent: neither the day limit nor the floor frees a page of it
    const version = pragma(database, "schema_version");
    expect((await keepHistoryWithin(database, { keeper: KEEP_NOTHING, now: () => NOW, pause: noPause })).overLimit).toBe(true);
    // No page is free yet: a rebuild, which adds one to the schema's version, would hold the write lock for nothing.
    expect(pragma(database, "schema_version")).toBe(version);
    database.update(sessions).set({ endedAt: NOW - 40 * DAY }).where(eq(sessions.sessionId, "old")).run();
    database.$client.pragma("wal_checkpoint(TRUNCATE)");
    database.$client.close();
    const before = statSync(path).size;

    expect(await keepHistoryWithinFile(path, { keeper: KEEP_NOTHING, now: () => NOW, pause: noPause, quietSpell: noPause })).toMatchObject({ sessions: 1, overLimit: true });

    expect(before - statSync(path).size).toBeGreaterThan(600 * 4_000);
  });

  it("starts no rebuild while a disk lacks the room for its copy and its log, says what it needs, and rebuilds once there is room", async () => {
    const path = await databaseFile();
    const copies = dirname(await databaseFile());
    // SQLite writes the copy in TMP on Windows and in SQLITE_TMPDIR elsewhere.
    vi.stubEnv("SQLITE_TMPDIR", copies);
    vi.stubEnv("TMP", copies);
    const database = openRerailDatabase(path);
    try {
      session(database, "open", NOW - DAY, null, 100);
      session(database, "old", NOW - 41 * DAY, NOW - 40 * DAY, 600);
      const version = pragma(database, "schema_version");
      // The database's disk, then the copy's. Each is read at its folder with a separator after it, the form Windows reads
      // a folder's own disk in, so a read in any other form finds no disk here and fails the pass.
      let disks = (): Disk[] => [{ id: 1, free: Number.MAX_SAFE_INTEGER }, { id: 2, free: 0 }];
      const disk = (at: string): Disk => disks()[[`${dirname(path)}${sep}`, `${copies}${sep}`].indexOf(at)]!;
      const pass = () => keepHistoryWithin(database, { keeper: KEEP_NOTHING, now: () => NOW, pause: noPause, quietSpell: noPause, disk });
      const first = await pass();
      const each = Math.ceil((pragma(database, "page_count") - pragma(database, "freelist_count")) * pragma(database, "page_size") * 1.25);
      expect(first.roomShort).toEqual({ folder: copies, needed: each, free: 0 });
      // On one disk, the copy and the log need room together.
      disks = () => [{ id: 1, free: 2 * each - 1 }, { id: 1, free: 2 * each - 1 }];
      expect((await pass()).roomShort).toEqual({ folder: dirname(path), needed: 2 * each, free: 2 * each - 1 });
      expect([pragma(database, "schema_version") - version, pragma(database, "freelist_count") > 0]).toEqual([0, true]);
      disks = () => [{ id: 1, free: 2 * each }, { id: 1, free: 2 * each }];
      expect((await pass()).roomShort).toBeUndefined();
      expect([pragma(database, "schema_version") - version, pragma(database, "freelist_count"), pragma(database, "auto_vacuum")]).toEqual([1, 0, 0]);
    } finally {
      database.$client.close();
      vi.unstubAllEnvs();
    }
  });

  it.each([
    { spells: "an event in the first two", event: (spell: number) => spell <= 2, stop: false, looked: 3, rebuilds: 1 },
    { spells: "an event in each", event: () => true, stop: false, looked: 11, rebuilds: 0 },
    { spells: "a stop in the first", event: () => false, stop: true, looked: 1, rebuilds: 0 },
  ])("rebuilds only after a 5-minute spell with no hook event, looking for 55 minutes: $spells", async ({ event, stop, looked, rebuilds }) => {
    const path = await databaseFile();
    const database = openRerailDatabase(path);
    try {
      session(database, "open", NOW - DAY, null, 100);
      session(database, "old", NOW - 41 * DAY, NOW - 40 * DAY, 600);
      const version = pragma(database, "schema_version");
      let clock = NOW;
      let spell = 0;
      // Each spell moves the clock 5 minutes; an agent's hook event comes during the spells `event` names. A stop ends a
      // spell as the daemon's does, rejecting. A pass that looked on past the hour ends here instead of looping.
      const quietSpell = async (): Promise<void> => {
        clock += 5 * 60_000;
        spell += 1;
        if (stop || spell > 30) throw new Error(stop ? "stopped" : "looked on past the hour");
        if (event(spell)) database.insert(events).values({ sessionId: "open", eventId: `late-${spell}`, kind: "tool-call", observedAt: clock, payloadJson: "{}" }).run();
      };

      await keepHistoryWithin(database, { keeper: KEEP_NOTHING, now: () => clock, pause: noPause, quietSpell });

      expect([spell, pragma(database, "schema_version") - version]).toEqual([looked, rebuilds]);
    } finally {
      database.$client.close();
    }
  });

  it("copies the log its rebuild filled on its own connection, before the pass ends, once a read of the file as it was lets go", async () => {
    const path = await databaseFile();
    const database = openRerailDatabase(path);
    const daemon = new Database(path, { readonly: true });
    try {
      session(database, "open", NOW - DAY, null, 100);
      session(database, "old", NOW - 41 * DAY, NOW - 40 * DAY, 600);
      const version = pragma(database, "schema_version");
      // As keepHistoryWithinFile sets it: no wait inside SQLite but the one for the rebuilt file's log.
      database.$client.pragma("busy_timeout = 0");
      // The daemon reads the file as it was through the removal, the rebuild and the first copy, and lets go at the
      // first pause after the rebuild, which the pass's own connection reads. No other connection writes, so none but
      // the pass's can copy the log.
      daemon.exec("BEGIN");
      daemon.prepare("SELECT count(*) FROM events").get();
      const pause = async (): Promise<void> => {
        if (daemon.inTransaction && pragma(database, "schema_version") > version) daemon.exec("COMMIT");
        await noPause();
      };

      await keepHistoryWithin(database, { keeper: KEEP_NOTHING, now: () => NOW, pause, quietSpell: noPause, logWaitMs: 0 });

      expect([daemon.inTransaction, statSync(`${path}-wal`).size]).toEqual([false, 0]);
    } finally {
      daemon.close();
      database.$client.close();
    }
  });

  it("empties the log it filled once another connection's read lets go of it", async () => {
    const path = await databaseFile();
    const database = openRerailDatabase(path);
    session(database, "ended-40-days-ago", NOW - 41 * DAY, NOW - 40 * DAY, 100);
    database.$client.close();
    const reader = new Database(path, { readonly: true });
    // The pass's tries to empty the log. With no quiet spell no rebuild runs, so no other step of the pass tries.
    const checkpoints = vi.spyOn(Database.prototype, "pragma");
    const tries = (): number => checkpoints.mock.calls.filter(([source]) => source === "wal_checkpoint(TRUNCATE)").length;
    try {
      reader.exec("BEGIN");
      reader.prepare("SELECT count(*) FROM events").get();
      // The read holds the log through the removal and the first try to empty it, and ends at the pause before the second.
      const pause = async (): Promise<void> => {
        if (tries() === 1 && reader.inTransaction) reader.exec("COMMIT");
        await noPause();
      };
      const noQuietSpell = (): Promise<void> => Promise.reject(new Error("an agent is at work"));

      await keepHistoryWithinFile(path, { keeper: KEEP_NOTHING, now: () => NOW, pause, quietSpell: noQuietSpell });

      expect([tries(), statSync(`${path}-wal`).size]).toEqual([2, 0]);
    } finally {
      checkpoints.mockRestore();
      reader.close();
    }
  });
});

describe("readDisk", () => {
  it("reads the free space of its folder's disk with a separator after it", async () => {
    const target = await mkdtemp(join(tmpdir(), "rerail-disk-"));
    folders.push(target);
    const { bavail, bsize } = statfsSync(target);

    const direct = readDisk(`${target}${sep}`);

    expect(direct.free).toBeGreaterThan(0);
    expect(Math.abs(bavail * bsize - direct.free)).toBeLessThanOrEqual(direct.free * 0.05);
    expect(direct.id).toBe(statSync(target).dev);
  });
});

describe("copyFolder", () => {
  // On Windows, SQLite in this process: with TMP naming a folder that is missing and TEMP one that exists, a rebuild
  // whose copy spills to a file fails, and it succeeds once the folder copyFolder names exists.
  it.runIf(process.platform === "win32")("names the folder this process's SQLite writes a rebuild's copy in on Windows", async () => {
    const root = await mkdtemp(join(tmpdir(), "rerail-copies-"));
    folders.push(root);
    const database = new Database(join(root, "rerail.sqlite"));
    try {
      // A cache of 10 pages makes the rebuild write its copy of about 200 pages to a file rather than keep it in memory.
      database.pragma("cache_size = 10");
      database.exec(`CREATE TABLE t (x BLOB);
        WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 200) INSERT INTO t SELECT randomblob(4000) FROM n`);
      vi.stubEnv("TMP", join(root, "missing"));
      vi.stubEnv("TEMP", root);

      expect(copyFolder()).toBe(join(root, "missing"));
      expect(() => database.exec("VACUUM")).toThrow(Database.SqliteError);
      await mkdir(join(root, "missing"));
      expect(() => database.exec("VACUUM")).not.toThrow();
    } finally {
      database.close();
      vi.unstubAllEnvs();
    }
  });

  // Each variable names a folder of its own. Off Windows SQLite takes SQLITE_TMPDIR, then TMPDIR, and never TMP.
  it.each([
    { platform: "linux", set: ["SQLITE_TMPDIR", "TMPDIR", "TMP"], folder: "SQLITE_TMPDIR" },
    { platform: "linux", set: ["TMPDIR", "TMP"], folder: "TMPDIR" },
  ] as const)("takes the folder SQLite writes its copy in on $platform with $set set: $folder", async ({ platform, set, folder }) => {
    const root = await mkdtemp(join(tmpdir(), "rerail-copies-"));
    folders.push(root);
    await Promise.all(set.map(async name => await mkdir(join(root, name))));

    const chosen = copyFolder({ platform, env: Object.fromEntries(set.map(name => [name, join(root, name)])) });

    expect(chosen).toBe(join(root, folder));
  });
});
