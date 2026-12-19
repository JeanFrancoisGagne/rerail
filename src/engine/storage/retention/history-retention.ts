/**
 * How much history a Rerail database keeps, and the upkeep that holds it there.
 *
 * A person keeps the history of the last `keepDays` days, in at most `keepMegabytes` of the file's pages, whichever
 * comes first (`readHistoryLimits`; the dashboard's Settings changes both). Upkeep removes, oldest first, the whole
 * history of each session that ended before the window: its events, its audits (and the violation history derived from
 * them, through the triggers on `audits`), work links, audit requests and provenance claims, its runtime ownership and
 * its row. It removes the audits no session owns that began before the window too. While the pages still hold more than
 * the cap, it removes the oldest ended sessions whatever their age. A session still open keeps all of its history, and
 * one that a new event opens again keeps what is left of it. Rules, settings, steer feedback notes and each checkout's
 * repository audit record stay.
 *
 * Each batch is one write transaction on the upkeep's own connection, sized to hold the write lock about `BATCH_MS`,
 * after a pause, so other writers commit between batches; the daemon runs it on a thread of its own
 * (`keepHistoryInWorker` in `daemon/history-upkeep.ts`), so no hook waits for it. It never waits inside SQLite for
 * another connection: it pauses and tries again.
 *
 * A file whose `auto_vacuum` is INCREMENTAL, as every file this build creates (`database.ts`), gives the pages the
 * deletes freed back to the file system, in batches (`incremental_vacuum`). A file an earlier build made cannot, until
 * it is rebuilt once: when its pages hold no more than the cap, upkeep turns INCREMENTAL on and rebuilds it with
 * `VACUUM` (`eraseFreedPages`), which needs free disk of about twice what the pages hold, never the file's size, and
 * holds the write lock while it runs.
 */
import { existsSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import type Database from "better-sqlite3";
import { getTableName } from "drizzle-orm";
import { eraseFreedPages, openRerailDatabase, type RerailDatabase } from "../database.js";
import { historyLimits, PRUNED_SESSION_HISTORY_TABLES } from "../schema.js";
import { isBusy } from "../sqlite-wal.js";

/** How much history to keep: the days of it, and the most megabytes the file's pages may hold. */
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
 * batch), a batch of `events` or `audits` rows by rowid, or the session's own row (last).
 */
export type HistoryRemoval =
  | { readonly kind: "session" | "session-row"; readonly session: string }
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
}

/** What one upkeep pass did. */
export interface HistoryUpkeep {
  /** Ended sessions removed with their history. */
  readonly sessions: number;
  /** Audits no session owned, removed. */
  readonly audits: number;
  /** The file's pages, in bytes, before and after: free pages included, the log beside it not. */
  readonly bytesBefore: number;
  readonly bytesAfter: number;
}

const DAY_MS = 86_400_000;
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

/** Whether the session is still ended: one a new event opened again keeps what is left of its history. */
const ENDED = "(SELECT ended_at FROM sessions WHERE session_id = @session) IS NOT NULL";

/** The tables that hold a session's history by its id, a batch of rows at a time. */
const SESSION_TABLES = PRUNED_SESSION_HISTORY_TABLES.map(table => getTableName(table));

/** The session's last rows, once its history is gone, in one transaction: as `rerail reset` removes an ended session. */
const SESSION_LAST = [
  "DELETE FROM policy_session_owners WHERE session_id = @session",
  "DELETE FROM merge_assist_state WHERE key = 'delivered:' || @session",
  "DELETE FROM sessions WHERE session_id = @session",
];

/** The oldest ended session that is due: ended before `cutoff`, or any while the pages are over the cap. */
function nextSession(client: Database.Database, cutoff: number, limits: HistoryLimits): string | undefined {
  const over = overCap(pagesOf(client), limits) ? 1 : 0;
  return client.prepare("SELECT session_id FROM sessions WHERE ended_at IS NOT NULL AND (ended_at < @cutoff OR @over) "
    + "ORDER BY ended_at LIMIT 1").pluck().get({ cutoff, over }) as string | undefined;
}

/** A pass's database, its keeper and its batches. */
interface Pass {
  readonly database: RerailDatabase;
  readonly keeper: HistoryKeeper;
  readonly batches: Batches;
}

/** The rows of `table` a batch removes: `select` picks their rowids with `values` and the batch's `limit`. */
interface Picked {
  readonly table: string;
  readonly select: string;
  readonly values: Record<string, unknown>;
  /** Runs first in each batch's transaction. */
  readonly before?: () => void;
}

/**
 * In one write transaction: the rows `picked` names, kept by the pass's keeper (events and audits), then removed. How
 * many it removed.
 */
function removeBatch(pass: Pass, { table, select, values, before }: Picked): (limit: number) => number {
  const client = pass.database.$client;
  const pick = client.prepare(select).pluck();
  const remove = client.prepare(`DELETE FROM ${table} WHERE rowid IN (SELECT value FROM json_each(@rowids))`);
  return limit => client.transaction(() => {
    before?.();
    const rowids = pick.all({ ...values, limit }) as number[];
    if (rowids.length === 0) return 0;
    if (table === "events" || table === "audits") pass.keeper.keep(pass.database, { kind: table, rowids });
    return remove.run({ rowids: JSON.stringify(rowids) }).changes;
  }).immediate();
}

/** Removes `session` and its history in batches, kept first by the pass's keeper; false when stopped first. */
async function removeSession(pass: Pass, session: string): Promise<boolean> {
  const client = pass.database.$client;
  const { batches } = pass;
  // The keeper reads the session's receipts, notes and audits together: it keeps them in the first batch, before any goes.
  let kept = false;
  const before = (): void => { if (!kept) pass.keeper.keep(pass.database, { kind: "session", session }); };
  for (const table of SESSION_TABLES) {
    const select = `SELECT rowid FROM ${table} WHERE session_id = @session AND ${ENDED} ORDER BY rowid LIMIT @limit`;
    const batch = removeBatch(pass, { table, select, values: { session }, before });
    if (await batches.drain(limit => { const removed = batch(limit); kept = true; return removed; }) === STOPPED) return false;
  }
  const last = SESSION_LAST.map(statement => client.prepare(statement));
  const ended = client.prepare(`SELECT ${ENDED}`).pluck();
  return await batches.once(() => client.transaction(() => {
    if (ended.get({ session }) !== 1) return;
    pass.keeper.keep(pass.database, { kind: "session-row", session });
    for (const statement of last) statement.run({ session });
  }).immediate()) !== STOPPED;
}

/** Removes the due ended sessions, oldest first: how many, or `STOPPED`. */
async function removeEndedSessions(pass: Pass, cutoff: number, limits: HistoryLimits): Promise<number | typeof STOPPED> {
  const client = pass.database.$client;
  let removed = 0;
  for (let session = nextSession(client, cutoff, limits); session !== undefined; session = nextSession(client, cutoff, limits)) {
    if (!(await removeSession(pass, session))) return STOPPED;
    removed += 1;
  }
  return removed;
}

/** Removes the audits no session owns that began before `cutoff`, oldest first, kept first: how many, or `STOPPED`. */
async function removeOwnerlessAudits(pass: Pass, cutoff: number): Promise<number | typeof STOPPED> {
  const select = "SELECT rowid FROM audits WHERE session_id IS NULL AND started_at < @cutoff ORDER BY started_at LIMIT @limit";
  return await pass.batches.drain(removeBatch(pass, { table: "audits", select, values: { cutoff } }));
}

/** Gives back up to `limit` free pages of an INCREMENTAL file: how many it gave. */
function vacuumed(client: Database.Database, limit: number): number {
  const free = pagesOf(client).free;
  if (free === 0) return 0;
  client.pragma(`incremental_vacuum(${limit})`);
  return free - pagesOf(client).free;
}

/**
 * Gives the freed pages back. An INCREMENTAL file does so in batches; a file an earlier build made is rebuilt once as
 * INCREMENTAL when its pages in use are within the cap, so the rebuild needs no more disk than the history kept.
 */
async function giveBackPages(database: RerailDatabase, limits: HistoryLimits, options: HistoryUpkeepOptions): Promise<void> {
  const client = database.$client;
  const pages = pagesOf(client);
  if (pages.incremental) {
    await new Batches(options).drain(limit => vacuumed(client, limit));
    return;
  }
  if (overCap(pages, limits)) return;
  await new Batches(options).once(() => {
    client.pragma("auto_vacuum = INCREMENTAL");
    return eraseFreedPages(database);
  });
}

/**
 * One upkeep pass over `database`: removes the history past the person's limits (`readHistoryLimits`), oldest first,
 * then gives the freed pages back. A stop ends it before its next batch; what it removed so far stays removed.
 */
export async function keepHistoryWithin(database: RerailDatabase, options: HistoryUpkeepOptions): Promise<HistoryUpkeep> {
  const client = database.$client;
  const bytesBefore = fileBytes(pagesOf(client));
  const limits = readHistoryLimits(database);
  const cutoff = (options.now ?? Date.now)() - limits.keepDays * DAY_MS;
  const pass: Pass = { database, keeper: options.keeper, batches: new Batches(options) };
  const sessions = await removeEndedSessions(pass, cutoff, limits);
  const audits = sessions === STOPPED ? STOPPED : await removeOwnerlessAudits(pass, cutoff);
  if (audits !== STOPPED) await giveBackPages(database, limits, options);
  return { sessions: counted(sessions), audits: counted(audits), bytesBefore, bytesAfter: fileBytes(pagesOf(client)) };
}

const counted = (value: number | typeof STOPPED): number => (value === STOPPED ? 0 : value);

/** Whether the file's pages leave a pass something to give back: free pages, or an earlier build's file within the cap. */
const pagesDue = (pages: Pages, limits: HistoryLimits): boolean => (pages.incremental ? pages.free > 0 : !overCap(pages, limits));

/** Whether an ended session or an audit no session owns is due (`nextSession`, `removeOwnerlessAudits`). */
function historyDue(client: Database.Database, cutoff: number, over: boolean): boolean {
  const session = client.prepare("SELECT 1 FROM sessions WHERE ended_at IS NOT NULL AND (ended_at < @cutoff OR @over) LIMIT 1")
    .pluck().get({ cutoff, over: over ? 1 : 0 });
  return session !== undefined
    || client.prepare("SELECT 1 FROM audits WHERE session_id IS NULL AND started_at < @cutoff LIMIT 1").pluck().get({ cutoff }) !== undefined;
}

/**
 * Whether a pass over `database` at `now` (epoch ms) would remove or give back anything, read from at most two rows and
 * its page counts, so the daemon starts no thread for a file within its limits.
 */
export function historyUpkeepDue(database: RerailDatabase, now: number): boolean {
  const limits = readHistoryLimits(database);
  const pages = pagesOf(database.$client);
  return pagesDue(pages, limits) || historyDue(database.$client, now - limits.keepDays * DAY_MS, overCap(pages, limits));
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
    const emptied = await batches.once(() => (client.pragma("wal_checkpoint(TRUNCATE)") as Array<{ busy: number }>)[0]?.busy === 0);
    if (emptied !== false) return;
  }
}

/**
 * {@link keepHistoryWithin} on a connection of its own to the file at `path`, which waits for no other connection inside
 * SQLite, then empties the log the pass filled (`emptyLog`). Nothing for a file not there yet.
 */
export async function keepHistoryWithinFile(path: string, options: HistoryUpkeepOptions): Promise<HistoryUpkeep | undefined> {
  if (!existsSync(path)) return undefined;
  const database = openRerailDatabase(path);
  try {
    database.$client.pragma("busy_timeout = 0");
    const kept = await keepHistoryWithin(database, options);
    await emptyLog(database.$client, options);
    return kept;
  } finally {
    database.$client.close();
  }
}
