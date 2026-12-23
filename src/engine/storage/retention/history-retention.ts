/**
 * How much history a Rerail database keeps, and the upkeep that holds it there.
 *
 * `keepDays` is an age for each event and each finished audit; `keepMegabytes` tells the daemon when to remove more,
 * not how large the file can get. Settings changes both limits. An event goes once it is older than the day limit,
 * and a finished audit once it finished that long ago, whatever the state of its session: ended, resumed, suspended
 * or open. Events go in the order they were recorded (`firstRecorded`), so one a hook left while the daemon was
 * stopped goes at most the day limit after it was recorded. Audit triggers remove derived violations. A session ended before the window goes whole, oldest end first,
 * with its feedback, work links, audit requests, provenance claims and runtime ownership; any other session keeps its
 * row. Each checkout keeps its first audit and its entries, and an audit stays while it runs or an open request names
 * it. Size pressure removes, in this order, sessions their agent ended, other finished repository audits and unowned
 * feedback, then events older than `FLOOR_DAYS` of any session, oldest first. When the remaining rows exceed the
 * limit, the daemon and status say how to free space.
 *
 * Each batch is one write transaction on the upkeep's own connection, sized to hold the write lock about `BATCH_MS`,
 * after a pause, so other writers commit between batches; the daemon runs it on a thread of its own
 * (`keepHistoryInWorker` in `daemon/history-upkeep.ts`), so no hook waits for it. It waits inside SQLite for another
 * connection only to copy the log a rebuild filled (`rebuild`); elsewhere it pauses and tries again.
 *
 * A file whose `auto_vacuum` is INCREMENTAL, as every file this build creates (`database.ts`), gives the pages the
 * deletes freed back to the file system, in batches (`incremental_vacuum`). A file an earlier build made cannot, until
 * it is rebuilt once: when as many of its pages are free as in use, no hook event came for 5 minutes (`quietSpell`),
 * and its disks have room for the copy and the log the rebuild writes (`roomShort`), upkeep turns INCREMENTAL on and
 * rebuilds it with `VACUUM` (`eraseFreedPages`), which holds the write lock while it runs, then copies the rebuilt file
 * from the log into the database file on its own thread before giving the lock back. A pass that finds no quiet
 * spell within 55 minutes, or too little room, changes nothing, and says how much room it needs; the next pass looks
 * again.
 */
import { accessSync, constants, existsSync, statfsSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, sep } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type Database from "better-sqlite3";
import { getTableName, sql } from "drizzle-orm";
import type { AdapterEvent } from "../../adapter-contract.js";
import { BUSY_TIMEOUT_MS, deleteEndedSessions, eraseFreedPages, openRerailDatabase, type RerailDatabase } from "../database.js";
import { historyLimits, PRUNED_SESSION_HISTORY_TABLES } from "../schema.js";
import { isBusy } from "../sqlite-wal.js";
import { holdsTable } from "../table-probe.js";

/** Remove events and finished audits older than this many days, and more when the database uses more than this many megabytes. */
export interface HistoryLimits {
  readonly keepDays: number;
  readonly keepMegabytes: number;
}

/**
 * The limits with no row written: 30 days, the dashboard's longest range short of Since install, and 2,048 MB, which
 * a busy day of agent work (about 380 MB) reaches in five days.
 */
export const DEFAULT_HISTORY_LIMITS: HistoryLimits = { keepDays: 30, keepMegabytes: 2_048 };

/** The limits a person set, or {@link DEFAULT_HISTORY_LIMITS}. */
export function readHistoryLimits(database: RerailDatabase): HistoryLimits {
  if (!holdsTable(database.$client, "history_limits")) return DEFAULT_HISTORY_LIMITS;
  const row = database.select({ keepDays: historyLimits.keepDays, keepMegabytes: historyLimits.keepMegabytes }).from(historyLimits).get();
  return row ?? DEFAULT_HISTORY_LIMITS;
}

/** Records `limits` as the person's, at `now` (epoch ms). */
export function writeHistoryLimits(database: RerailDatabase, limits: HistoryLimits, now: number): void {
  const values = { keepDays: limits.keepDays, keepMegabytes: limits.keepMegabytes, updatedAt: now };
  database.insert(historyLimits).values({ id: 1, ...values }).onConflictDoUpdate({ target: historyLimits.id, set: values }).run();
}

/**
 * What a pass is about to remove, in the transaction that removes it: an ended session's history (before its first
 * batch) or a batch of `events` or `audits` rows by rowid.
 */
export type HistoryRemoval =
  | { readonly kind: "session"; readonly session: string }
  | { readonly kind: "events" | "audits"; readonly rowids: readonly number[] };

/**
 * Keeps what the dashboard's Since install counts of what a pass removes (`kept-history.ts`), in the transaction that
 * removes it, before it goes.
 */
export interface HistoryKeeper {
  keep(database: RerailDatabase, removal: HistoryRemoval): void;
}

export interface HistoryUpkeepOptions {
  /** Keeps what Since install counts of the history the pass removes. */
  readonly keeper: HistoryKeeper;
  /** The window's end, epoch ms. */
  readonly now?: () => number;
  /** Waits before each batch, and between tries while another connection holds the lock; tests pass their own. */
  readonly pause?: () => Promise<void>;
  /** The milliseconds that time each batch; tests pass their own. */
  readonly timer?: () => number;
  /** Stops the upkeep before its next batch. */
  readonly signal?: AbortSignal;
  /** The most rows, or pages, one batch takes. */
  readonly most?: number;
  /** Reads the disk that holds a path, before a rebuild; tests pass their own. */
  readonly disk?: (path: string) => Disk;
  /** Waits one quiet spell (`QUIET_MS`) before a rebuild looks again for hook events, rejecting once stopped; tests pass their own. */
  readonly quietSpell?: () => Promise<void>;
  /** How long the copy of a rebuilt file's log waits inside SQLite for a read of the file before it (`REBUILT_LOG_WAIT_MS`); tests pass their own. */
  readonly logWaitMs?: number;
}

/** The disk that holds a path: which one (its device), and the bytes free on it for this user. */
export interface Disk {
  readonly id: number;
  readonly free: number;
}

/** A rebuild that did not start: the disk that holds `folder` has `free` bytes where the rebuild needs `needed`. */
export interface RebuildRoom {
  readonly folder: string;
  readonly needed: number;
  readonly free: number;
}

/** What one upkeep pass did. */
export interface HistoryUpkeep {
  /** Ended sessions removed with their history. */
  readonly sessions: number;
  /** Events removed by their own age, or past the floor while the pages exceeded the size limit. */
  readonly events: number;
  /** Finished audits removed by their own age, or by size when no session owned them. */
  readonly audits: number;
  /** The file's pages, in bytes, before and after: free pages included, the log beside it not. */
  readonly bytesBefore: number;
  readonly bytesAfter: number;
  /** Whether the data still in use exceeds the configured size. */
  readonly overLimit: boolean;
  readonly keepMegabytes: number;
  /** Set when the file is due its one rebuild and a disk lacks the room for it. */
  readonly roomShort?: RebuildRoom;
}

const DAY_MS = 86_400_000;

/** Events and audits older than this time, ended sessions and sessions still suspended since before it can expire. */
export function historyCutoff(limits: HistoryLimits, now: number): number {
  return now - limits.keepDays * DAY_MS;
}

/**
 * The days of events the size limit leaves: past them it takes the oldest events of sessions that stay, a session
 * resumed every day among them, while the pages exceed the limit. A week of work is what a person looks back on.
 */
export const FLOOR_DAYS = 7;

const MEGABYTE = 1_048_576;

/** How long one batch aims to hold the write lock, as the provenance move's do (`rule-provenance-move.ts`). */
const BATCH_MS = 100;
/** Longer than SQLite's longest busy sleep (100 ms), so another process waiting for the lock takes it between batches. */
const PAUSE_MS = 150;
const FIRST_BATCH = 50;
const MOST_PER_BATCH = 5_000;

const STOPPED = Symbol("stopped");
const BUSY = Symbol("busy");

/** What `step` returns, or `BUSY` when another connection held what it needed. */
function tried<T>(step: () => T): T | typeof BUSY {
  try {
    return step();
  } catch (error) {
    if (isBusy(error)) return BUSY;
    throw error;
  }
}

/** Runs batches of a step, each after a pause, sized from how long the one before held the write lock. */
class Batches {
  #size: number;
  readonly #pause: () => Promise<void>;
  readonly #timer: () => number;
  readonly #signal: AbortSignal | undefined;
  readonly #most: number;

  constructor(options: HistoryUpkeepOptions) {
    this.#pause = options.pause ?? (() => sleep(PAUSE_MS));
    this.#timer = options.timer ?? (() => performance.now());
    this.#signal = options.signal;
    this.#most = options.most ?? MOST_PER_BATCH;
    this.#size = Math.min(FIRST_BATCH, this.#most);
  }

  /** Runs `batch` with the batch size until it changes nothing: how much it changed in all, or `STOPPED`. */
  async drain(batch: (limit: number) => number): Promise<number | typeof STOPPED> {
    let total = 0;
    for (;;) {
      const changed = await this.once(() => batch(this.#size));
      if (changed === STOPPED) return STOPPED;
      if (changed === 0) return total;
      total += changed;
    }
  }

  /** `step` after a pause, tried again after another while another connection is in its way; `STOPPED` once stopped. */
  async once<T>(step: () => T): Promise<T | typeof STOPPED> {
    for (;;) {
      await this.#pause();
      if (this.#signal?.aborted === true) return STOPPED;
      const began = this.#timer();
      const done = tried(step);
      if (done === BUSY) continue;
      const took = this.#timer() - began;
      this.#size = Math.max(1, Math.min(this.#most, 2 * this.#size, Math.floor((this.#size * BATCH_MS) / Math.max(took, 1))));
      return done;
    }
  }
}

/** What the file's pages hold: in use, free, their size, and whether it gives freed pages back. */
interface Pages {
  readonly used: number;
  readonly free: number;
  readonly size: number;
  readonly incremental: boolean;
}

function pagesOf(client: Database.Database): Pages {
  const read = (pragma: string): number => Number(client.pragma(pragma, { simple: true }));
  const free = read("freelist_count");
  return { used: read("page_count") - free, free, size: read("page_size"), incremental: read("auto_vacuum") === 2 };
}

const fileBytes = (pages: Pages): number => (pages.used + pages.free) * pages.size;
const overCap = (pages: Pages, limits: HistoryLimits): boolean => pages.used * pages.size > limits.keepMegabytes * MEGABYTE;

/** The same remedy in the daemon log and in `rerail status`, including outside a checkout. */
export function historyLimitWarning(keepMegabytes: number): string {
  return `Rerail database: over the ${keepMegabytes} MB history limit. The daemon ends sessions that stay suspended past the day limit in Settings. `
    + "To free space now, run rerail reset in a repository to erase its history and Since install counts.";
}

/** Read live page use so that closing sessions or resetting a repository can clear a warning without a restart. */
export function historyStatusLines(database: RerailDatabase): string[] {
  const limits = readHistoryLimits(database);
  return overCap(pagesOf(database.$client), limits) ? [historyLimitWarning(limits.keepMegabytes)] : [];
}

/** Whether the session is still ended: one a new event opened again keeps what is left of its history. */
const ENDED = "(SELECT ended_at FROM sessions WHERE session_id = @session) IS NOT NULL";

/** The tables that hold a session's history by its id, a batch of rows at a time. */
const SESSION_TABLES = PRUNED_SESSION_HISTORY_TABLES.map(table => getTableName(table));

/** The checkout record keeps its entries through both the session pass and later passes without a session. */
const UNREFERENCED = "audit_id NOT IN (SELECT audit_id FROM repository_audits WHERE audit_id IS NOT NULL)";

/**
 * The kind of the event an agent sends as its session ends. The daemon records none when it ends a session itself: at
 * its stop, for the sessions it held and those it had suspended; at the next start, for those a daemon that died left
 * open; and when the idle sweep ends a quiet one. Their agents may still be at work.
 */
const AGENT_END: AdapterEvent["kind"] = "session-end";

/**
 * Whether the size limit may take the session whole: its last event is its agent's end. A session the daemon ended
 * keeps its row until its day limit, and so does one whose removal a stop cut after its events went; their events go
 * by age, or past the floor (`removeOldEvents`).
 */
const AGENT_ENDED = "(SELECT kind FROM events WHERE events.session_id = sessions.session_id ORDER BY sequence DESC LIMIT 1) = @end";

/** The oldest ended session that is due: ended before `cutoff`, or one its agent ended while the pages are over the cap. */
function nextSession(client: Database.Database, cutoff: number, limits: HistoryLimits): string | undefined {
  const over = overCap(pagesOf(client), limits) ? 1 : 0;
  return client.prepare(`SELECT session_id FROM sessions WHERE ended_at IS NOT NULL AND (ended_at < @cutoff OR (@over AND ${AGENT_ENDED})) `
    + "ORDER BY ended_at LIMIT 1").pluck().get({ cutoff, over, end: AGENT_END }) as string | undefined;
}

/** A pass's database, its keeper and its batches. */
interface Pass {
  readonly database: RerailDatabase;
  readonly keeper: HistoryKeeper;
  readonly batches: Batches;
}

/** The rows of `table` a batch removes: `rows` picks at most the batch's `limit` of their rowids. */
interface Picked {
  readonly table: string;
  readonly rows: (limit: number) => number[];
  /** Runs first in each batch's transaction. */
  readonly before?: () => void;
}

/** The rowids `select` picks with `values` and a batch's `limit`. */
function selected(client: Database.Database, select: string, values: Record<string, unknown>): (limit: number) => number[] {
  const pick = client.prepare(select).pluck();
  return limit => pick.all({ ...values, limit }) as number[];
}

/**
 * In one write transaction: the rows `picked` names, kept by the pass's keeper (events and audits), then removed. How
 * many it removed.
 */
function removeBatch(pass: Pass, { table, rows, before }: Picked): (limit: number) => number {
  const client = pass.database.$client;
  const remove = client.prepare(`DELETE FROM ${table} WHERE rowid IN (SELECT value FROM json_each(@rowids))`);
  return limit => client.transaction(() => {
    before?.();
    const rowids = rows(limit);
    if (rowids.length === 0) return 0;
    if (table === "events" || table === "audits") pass.keeper.keep(pass.database, { kind: table, rowids });
    return remove.run({ rowids: JSON.stringify(rowids) }).changes;
  }).immediate();
}

/** Only the final DELETE can tell whether this pass removed a session. A writer can reopen it between batches. */
function finishSession(database: RerailDatabase, session: string): number {
  const ended = sql`SELECT session_id FROM sessions WHERE session_id = ${session} AND ended_at IS NOT NULL`;
  return database.transaction(() => deleteEndedSessions(database, ended), { behavior: "immediate" });
}

/** Removes `session` and its history in batches, keeping the counts first. */
async function removeSession(pass: Pass, session: string): Promise<number | typeof STOPPED> {
  const { batches } = pass;
  // The keeper reads the session's receipts, notes and audits together: it keeps them in the first batch, before any goes.
  let kept = false;
  const before = (): void => { if (!kept) pass.keeper.keep(pass.database, { kind: "session", session }); };
  for (const table of SESSION_TABLES) {
    const eligible = table === "audits" ? `${ENDED} AND ${UNREFERENCED}` : ENDED;
    const select = `SELECT rowid FROM ${table} WHERE session_id = @session AND ${eligible} ORDER BY rowid LIMIT @limit`;
    const batch = removeBatch(pass, { table, rows: selected(pass.database.$client, select, { session }), before });
    if (await batches.drain(limit => { const removed = batch(limit); kept = true; return removed; }) === STOPPED) return STOPPED;
  }
  return await batches.once(() => finishSession(pass.database, session));
}

/** Removes the due ended sessions, oldest first: how many, or `STOPPED`. */
async function removeEndedSessions(pass: Pass, cutoff: number, limits: HistoryLimits): Promise<number | typeof STOPPED> {
  const client = pass.database.$client;
  let removed = 0;
  for (let session = nextSession(client, cutoff, limits); session !== undefined; session = nextSession(client, cutoff, limits)) {
    const deleted = await removeSession(pass, session);
    if (deleted === STOPPED) return STOPPED;
    removed += deleted;
  }
  return removed;
}

/**
 * The rowids of the first events recorded (`sequence`, the order the daemon recorded them in), up to `limit`, while each
 * was observed before `before`. It stops reading at the first event observed at or after `before`, and reads none in
 * later calls: events are recorded in the order they happen, so it reads the events it picks and one more, however many
 * newer ones follow. An event a hook left while the daemon was stopped is recorded after newer ones with its own older
 * time: it is picked once the events recorded before it are past `before` too, at most the limit after it was recorded.
 */
function firstRecorded(client: Database.Database, before: number): (limit: number) => number[] {
  const first = client.prepare("SELECT sequence, observed_at FROM events ORDER BY sequence LIMIT ?").raw();
  let reached = false;
  return limit => {
    const rowids: number[] = [];
    if (reached) return rowids;
    for (const [sequence, observedAt] of first.iterate(limit) as Iterable<[number, number]>) {
      reached = observedAt >= before;
      if (reached) break;
      rowids.push(sequence);
    }
    return rowids;
  };
}

/**
 * Removes the first events recorded while they were observed before `before`, whatever their session's state, while
 * `more` holds (`firstRecorded`): how many, or `STOPPED`.
 */
async function removeOldEvents(pass: Pass, before: number, more: () => boolean = () => true): Promise<number | typeof STOPPED> {
  const batch = removeBatch(pass, { table: "events", rows: firstRecorded(pass.database.$client, before) });
  return await pass.batches.drain(limit => (more() ? batch(limit) : 0));
}

/** An audit a check still owes names: one an open request (`audit_requests`, queued or running) lists. */
const OWED = `audit_id NOT IN (SELECT owed.value FROM audit_requests
  CROSS JOIN json_each(CASE WHEN json_valid(audit_ids_json) THEN audit_ids_json ELSE '[]' END) AS owed WHERE status IN ('queued', 'running'))`;

// A session writer can arrive after evaluation finishes. Give a session's audit the full window from its finish even
// under size pressure; then it goes whether its session is open, resumed or ended.
const FINISHED_AUDIT = `finished_at IS NOT NULL AND status <> 'running' AND ${UNREFERENCED} AND ${OWED}
  AND (session_id IS NULL OR finished_at < @cutoff)`;
const UNOWNED_NOTE = "NOT EXISTS (SELECT 1 FROM sessions WHERE sessions.session_id = steer_feedback.session_id)";

/** Check page use again between batches. Do not lose a running evaluator's row or a session's notes. */
async function removeUnowned(pass: Pass, cutoff: number, limits: HistoryLimits, table: "audits" | "steer_feedback"): Promise<number | typeof STOPPED> {
  const [where, time] = table === "audits" ? [FINISHED_AUDIT, "started_at"] : [UNOWNED_NOTE, "recorded_at"];
  const select = `SELECT rowid FROM ${table} WHERE ${where} AND (${time} < @cutoff OR @over) ORDER BY ${time} LIMIT @limit`;
  const values = { cutoff, over: 0 };
  const batch = removeBatch(pass, { table, rows: selected(pass.database.$client, select, values) });
  return await pass.batches.drain(limit => {
    values.over = overCap(pagesOf(pass.database.$client), limits) ? 1 : 0;
    return batch(limit);
  });
}

/** A writer can reuse a revision set as long as it exists. Remove its members and the set under the same lock. */
function removeUnusedSets(pass: Pass): Promise<number | typeof STOPPED> {
  const client = pass.database.$client;
  const unused = client.prepare(`SELECT rule_set_id FROM audit_rule_sets AS sets WHERE NOT EXISTS
    (SELECT 1 FROM audit_rule_set_uses AS uses WHERE uses.rule_set_id = sets.rule_set_id) LIMIT ?`).pluck();
  const members = client.prepare("DELETE FROM audit_rule_set_rules WHERE rule_set_id = ?");
  const sets = client.prepare("DELETE FROM audit_rule_sets WHERE rule_set_id = ?");
  const batch = client.transaction((limit: number) => {
    let removed = 0;
    for (const id of unused.all(limit)) {
      removed += members.run(id).changes + sets.run(id).changes;
      if (removed >= limit) break;
    }
    return removed;
  });
  return pass.batches.drain(limit => batch.immediate(limit));
}

/** Gives back up to `limit` free pages of an INCREMENTAL file: how many it gave. */
function vacuumed(client: Database.Database, limit: number): number {
  const free = pagesOf(client).free;
  if (free === 0) return 0;
  client.pragma(`incremental_vacuum(${limit})`);
  return free - pagesOf(client).free;
}

/** The disk that holds `path`, as a rebuild reads it (`roomShort`) unless a test passes its own. */
export const readDisk = (path: string): Disk => {
  const { bavail, bsize } = statfsSync(path);
  return { id: statSync(path).dev, free: bavail * bsize };
};

function writableFolder(folder: string): boolean {
  try {
    accessSync(folder, constants.W_OK | constants.X_OK);
    return statSync(folder).isDirectory();
  } catch {
    return false;
  }
}

/**
 * The folder SQLite writes a rebuild's copy in, chosen as SQLite chooses it (`unixTempFileDir`, `winGetTempname` in
 * sqlite3.c; this build sets no temporary folder of its own): on Windows the first of TMP, TEMP and USERPROFILE, as
 * GetTempPathW reads them; elsewhere the first writable folder of SQLITE_TMPDIR, TMPDIR, /var/tmp, /usr/tmp and /tmp.
 */
function copyFolder(): string {
  const { SQLITE_TMPDIR, TMPDIR, TMP, TEMP, USERPROFILE } = process.env;
  if (process.platform === "win32") return [TMP, TEMP, USERPROFILE].find(folder => folder !== undefined && folder !== "") ?? tmpdir();
  return [SQLITE_TMPDIR, TMPDIR, "/var/tmp", "/usr/tmp", "/tmp"].find(folder => folder !== undefined && writableFolder(folder)) ?? process.cwd();
}

/**
 * A rebuild writes a copy of the pages in use in SQLite's temporary folder, then the rebuilt file into the log beside
 * the database, each about the size of the pages in use (1.92 times between them, measured on a 2 GB rebuild). It asks
 * for a quarter more of each: room for other writers and the log's frame headers.
 */
const ROOM_MARGIN = 1.25;

/**
 * Whether a disk lacks the room a rebuild of the file at `path` needs, read now: the disk that is short, or undefined.
 * Each disk is read at its folder with a separator after it, the form Windows takes for a folder (GetDiskFreeSpaceW),
 * so a folder that links to another disk is read as that disk.
 */
function roomShort(path: string, pages: Pages, read: (path: string) => Disk): RebuildRoom | undefined {
  const each = Math.ceil(pages.used * pages.size * ROOM_MARGIN);
  const temporary = copyFolder();
  const [home, copy] = [read(`${dirname(path)}${sep}`), read(`${temporary}${sep}`)];
  const needs = home.id === copy.id
    ? [{ folder: dirname(path), disk: home, needed: 2 * each }]
    : [{ folder: dirname(path), disk: home, needed: each }, { folder: temporary, disk: copy, needed: each }];
  const short = needs.find(need => need.disk.free < need.needed);
  return short && { folder: short.folder, needed: short.needed, free: short.disk.free };
}

/**
 * A rebuild starts only once no hook event came for this long, so that the write lock it holds while it copies the
 * pages in use meets no agent at work; a pass looks again after each spell.
 */
const QUIET_MS = 5 * 60_000;
/** How long one pass looks for a quiet spell, ending before the next hourly pass starts, which looks again. */
const LOOKING_MS = 55 * 60_000;

/** The newest hook event's number, which every event recorded moves. */
const newestEvent = (client: Database.Database): unknown => client.prepare("SELECT max(sequence) FROM events").pluck().get();

/** Whether a whole quiet spell passed with no hook event, looking after each spell for `LOOKING_MS`; false once stopped. */
async function quietSpell(client: Database.Database, options: HistoryUpkeepOptions): Promise<boolean> {
  const now = options.now ?? Date.now;
  const spell = options.quietSpell ?? (() => sleep(QUIET_MS, undefined, { signal: options.signal }));
  const until = now() + LOOKING_MS;
  for (let seen = newestEvent(client); now() < until;) {
    if (!await spell().then(() => true, () => false)) return false;
    const newest = newestEvent(client);
    if (newest === seen) return true;
    seen = newest;
  }
  return false;
}

/**
 * Gives the freed pages back: in batches for an INCREMENTAL file; for a file an earlier build made, by one rebuild as
 * INCREMENTAL once as many of its pages are free as in use, a quiet spell has passed and its disks have room. What a
 * disk lacks, when one does.
 */
async function giveBackPages(database: RerailDatabase, options: HistoryUpkeepOptions): Promise<RebuildRoom | undefined> {
  const client = database.$client;
  const pages = pagesOf(client);
  if (pages.incremental) {
    await new Batches(options).drain(limit => vacuumed(client, limit));
    return undefined;
  }
  // The rebuild's write lock lasts as long as it copies the pages in use; fewer free pages would not repay it.
  if (pages.free < pages.used || !await quietSpell(client, options)) return undefined;
  return await rebuild(database, options);
}

/**
 * How long the copy of a rebuilt file's log waits inside SQLite for each read of the file as it was before the rebuild,
 * as every Rerail connection waits for a lock. It holds the write lock and the checkpoint lock meanwhile, so the daemon's
 * writes wait in memory, as during the rebuild, and its next commit finds the log copied. Else SQLite's automatic
 * checkpoint after that commit copies the whole rebuilt file on the thread that answers hooks: 3.5 s with 2 GB kept,
 * 13 s with 6 GB, measured.
 */
const REBUILT_LOG_WAIT_MS = BUSY_TIMEOUT_MS;
/** How many times a pass copies a rebuilt file's log, each after a pause, while a read outlasts the wait. */
const REBUILT_LOG_TRIES = 3;

/** Copies the log into the database file and empties it (`wal_checkpoint(TRUNCATE)`): whether no read or writer stopped it. */
const logEmptied = (client: Database.Database): boolean => (client.pragma("wal_checkpoint(TRUNCATE)") as Array<{ busy: number }>)[0]?.busy === 0;

/**
 * `step` on `client` as a rebuild needs it, then `client` as it was: a wait of up to `waitMs` inside SQLite for another
 * connection's lock, and no automatic checkpoint after a commit (`wal_autocheckpoint`). After `VACUUM` that checkpoint
 * would copy the whole rebuilt file with the write lock free, and the daemon's thread waited for it (2 s with 2 GB kept,
 * measured); the copy that follows instead holds the write lock, as the rebuild did.
 */
function asRebuilding<T>(client: Database.Database, waitMs: number, step: () => T): T {
  const busy = Number(client.pragma("busy_timeout", { simple: true }));
  const every = Number(client.pragma("wal_autocheckpoint", { simple: true }));
  client.pragma(`busy_timeout = ${waitMs}`);
  client.pragma("wal_autocheckpoint = 0");
  try {
    return step();
  } finally {
    client.pragma(`busy_timeout = ${busy}`);
    client.pragma(`wal_autocheckpoint = ${every}`);
  }
}

/**
 * Turns INCREMENTAL on and rebuilds the file once its disks have room (`roomShort`), copying the log the rebuild filled
 * into the file on this connection before any other writer meets it (`REBUILT_LOG_WAIT_MS`), and again after a pause
 * while a read outlasts the wait. What a disk lacks, when one does.
 */
async function rebuild(database: RerailDatabase, options: HistoryUpkeepOptions): Promise<RebuildRoom | undefined> {
  const client = database.$client;
  const batches = new Batches(options);
  const waitMs = options.logWaitMs ?? REBUILT_LOG_WAIT_MS;
  const rebuilt = await batches.once(() => {
    const short = roomShort(client.name, pagesOf(client), options.disk ?? readDisk);
    if (short !== undefined) return short;
    client.pragma("auto_vacuum = INCREMENTAL");
    return asRebuilding(client, waitMs, () => eraseFreedPages(database));
  });
  if (rebuilt === false) await copyRebuiltLog(client, batches, waitMs);
  return typeof rebuilt === "object" ? rebuilt : undefined;
}

/** The copy of a rebuilt file's log, tried again after a pause while a read of the file before it outlasted the wait. */
async function copyRebuiltLog(client: Database.Database, batches: Batches, waitMs: number): Promise<void> {
  for (let tries = 1; tries < REBUILT_LOG_TRIES; tries += 1) {
    if (await batches.once(() => asRebuilding(client, waitMs, () => logEmptied(client))) !== false) return;
  }
}

/** What a pass's removals took, and whether a stop ended them. */
interface Removed {
  sessions: number;
  events: number;
  audits: number;
  stopped: boolean;
}

/**
 * The removals of a pass at `now`, each after the one before, until one is stopped: ended sessions, then events and
 * audits by age, then, while the pages exceed the limit, events older than the floor.
 */
async function removeDue(pass: Pass, now: number, limits: HistoryLimits): Promise<Removed> {
  const cutoff = historyCutoff(limits, now);
  const over = (): boolean => overCap(pagesOf(pass.database.$client), limits);
  const steps: ReadonlyArray<readonly [keyof Omit<Removed, "stopped"> | undefined, () => Promise<number | typeof STOPPED>]> = [
    ["sessions", () => removeEndedSessions(pass, cutoff, limits)],
    ["events", () => removeOldEvents(pass, cutoff)],
    ["audits", () => removeUnowned(pass, cutoff, limits, "audits")],
    ["events", () => removeOldEvents(pass, now - FLOOR_DAYS * DAY_MS, over)],
    [undefined, () => removeUnusedSets(pass)],
    [undefined, () => removeUnowned(pass, cutoff, limits, "steer_feedback")],
  ];
  const removed: Removed = { sessions: 0, events: 0, audits: 0, stopped: false };
  for (const [what, step] of steps) {
    const count = await step();
    if (count === STOPPED) return { ...removed, stopped: true };
    if (what !== undefined) removed[what] += count;
  }
  return removed;
}

/**
 * One upkeep pass over `database`: removes the history past the person's limits (`readHistoryLimits`), oldest first,
 * then gives the freed pages back. A stop ends it before its next batch; what it removed so far stays removed.
 */
export async function keepHistoryWithin(database: RerailDatabase, options: HistoryUpkeepOptions): Promise<HistoryUpkeep> {
  const client = database.$client;
  const bytesBefore = fileBytes(pagesOf(client));
  const limits = readHistoryLimits(database);
  const pass: Pass = { database, keeper: options.keeper, batches: new Batches(options) };
  const { stopped, ...removed } = await removeDue(pass, (options.now ?? Date.now)(), limits);
  const roomShort = stopped ? undefined : await giveBackPages(database, options);
  const pages = pagesOf(client);
  return {
    ...removed, bytesBefore, bytesAfter: fileBytes(pages),
    overLimit: overCap(pages, limits), keepMegabytes: limits.keepMegabytes, ...(roomShort === undefined ? {} : { roomShort }),
  };
}

/**
 * Whether the file has any expired history, reading one event: the first recorded, as a pass does (`firstRecorded`).
 * Avoid starting a thread when the file is already within its limits.
 */
function historyDue(client: Database.Database, cutoff: number): boolean {
  const has = (query: string): boolean => client.prepare(`${query} LIMIT 1`).get({ cutoff }) !== undefined;
  return has("SELECT 1 FROM sessions WHERE ended_at < @cutoff")
    || firstRecorded(client, cutoff)(1).length > 0
    || has(`SELECT 1 FROM audits WHERE ${FINISHED_AUDIT} AND started_at < @cutoff`)
    || has(`SELECT 1 FROM steer_feedback WHERE recorded_at < @cutoff AND ${UNOWNED_NOTE}`);
}

/** An over-limit file needs a pass even when only protected rows remain: the daemon reports the excess. */
export function historyUpkeepDue(database: RerailDatabase, now: number): boolean {
  const limits = readHistoryLimits(database);
  const pages = pagesOf(database.$client);
  return !pages.incremental || pages.free > 0 || overCap(pages, limits) || historyDue(database.$client, historyCutoff(limits, now));
}

/** How many times a pass tries to empty the log while another connection's read holds it: about 30 s of pauses. */
const LOG_TRIES = 200;

/**
 * Empties the log (`wal_checkpoint(TRUNCATE)`), trying again after each pause while another connection's read holds it,
 * at most `LOG_TRIES` times. A rebuild leaves the log as large as the history kept, and SQLite never shrinks it again
 * by itself while the daemon's connections stay open.
 */
async function emptyLog(client: Database.Database, options: HistoryUpkeepOptions): Promise<void> {
  const batches = new Batches(options);
  for (let tries = 0; tries < LOG_TRIES; tries += 1) {
    const emptied = await batches.once(() => logEmptied(client));
    if (emptied !== false) return;
  }
}

/**
 * {@link keepHistoryWithin} on a connection of its own to the file at `path`, which waits for no other connection inside
 * SQLite but to copy a rebuilt file's log, then empties the log the pass filled (`emptyLog`), also after a rebuild a
 * full disk ended: SQLite undid it, and the log still held what it had written. Nothing for a file not there yet.
 */
export async function keepHistoryWithinFile(path: string, options: HistoryUpkeepOptions): Promise<HistoryUpkeep | undefined> {
  if (!existsSync(path)) return undefined;
  const database = openRerailDatabase(path);
  try {
    database.$client.pragma("busy_timeout = 0");
    return await keepHistoryWithin(database, options);
  } finally {
    await emptyLog(database.$client, options);
    database.$client.close();
  }
}
