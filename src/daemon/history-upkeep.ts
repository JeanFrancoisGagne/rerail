/**
 * The daemon's upkeep of the history it records: when it starts and every hour after, it keeps the database within the
 * person's limits (`history-retention.ts`), and the session ledgers in the places it records within the day limit
 * (`ledger-retention.ts`), one pass at a time, each part of it on a thread of its own, so no hook waits for it. Its own
 * thread only reads whether a pass has anything to do (`historyUpkeepDue`, or a ledger the last pass kept that is due
 * now, or the first hourly pass after it starts), and starts none when not.
 */
import { existsSync } from "node:fs";
import type { Worker } from "node:worker_threads";
import { ENTRY_POINTS } from "../engine/package-root.js";
import { openRerailDatabase } from "../engine/storage/database.js";
import { historyLimitWarning, historyUpkeepDue, type HistoryUpkeep, type RebuildRoom } from "../engine/storage/retention/history-retention.js";
import { lastPosted, startThread } from "../engine/storage/rule-provenance-move.js";
import type { LedgerFailure, LedgerUpkeep } from "./ledger-retention.js";

/** What `keepHistoryInWorker` posts to stop the upkeep's thread (`history-upkeep-worker.ts`). */
export const UPKEEP_STOP = "rerail-history-upkeep-stop";

/** What one pass did: to the database, and to the session ledgers of the places it records. */
export type UpkeepPass = HistoryUpkeep & { readonly ledgers?: LedgerUpkeep };

/** The part of a pass a thread runs (`history-upkeep-worker.ts`): the session ledgers' sweep, or the database's pass. */
export type UpkeepPart = "ledgers" | "history";

/** A thread that runs `part` of a pass over the file at `path` (`history-upkeep-worker.ts`). */
function upkeepThread(path: string, part: UpkeepPart): Worker {
  return startThread(ENTRY_POINTS.historyUpkeepWorker, new URL("./history-upkeep-worker.ts", import.meta.url), { path, part });
}

/**
 * Runs the database's part of an upkeep pass over the file at `path` on a worker thread, so its batches, the rebuild
 * that gives free pages back included, never run on the calling thread, which in the daemon answers every session's
 * hooks. `signal` stops it before its next batch. Resolves to what the pass did; rejects with what the thread threw.
 */
export function keepHistoryInWorker(path: string, signal?: AbortSignal): Promise<HistoryUpkeep | undefined> {
  return lastPosted<HistoryUpkeep>(upkeepThread(path, "history"), UPKEEP_STOP, signal, "keeping history within its limits");
}

/**
 * Sweeps the session ledgers past the day limit (`keepLedgersWithinFile`) on a worker thread. A stop does not end it: it
 * makes the file system's calls one after another, with no batch to stop before. A thread left waiting on a share that
 * never answers holds no daemon open.
 */
function sweepInWorker(path: string): Promise<LedgerUpkeep | undefined> {
  const worker = upkeepThread(path, "ledgers");
  worker.unref();
  return lastPosted<LedgerUpkeep>(worker, UPKEEP_STOP, undefined, "removing session ledgers");
}

/**
 * How long a pass waits for its ledger sweep before the database's part goes on without it. A stat on a hard-mounted
 * share whose server is down never answers (`checkout-pruning.ts`): the sweep's thread waits on it, and no later pass
 * sweeps until that thread has ended, so a share that does not answer holds one thread, never the database's upkeep or
 * the daemon's stop.
 */
const LEDGER_SWEEP_LIMIT_MS = 15 * 60 * 1000;

/** What a pass's wait for its sweep ends with when the sweep's time limit comes first. */
const GAVE_UP = Symbol("gave up");

/** `sweep`'s answer; undefined once `signal` aborts first, and {@link GAVE_UP} once `limitMs` passes first. */
async function sweptWithin(sweep: Promise<LedgerUpkeep | undefined>, signal: AbortSignal, limitMs: number): Promise<LedgerUpkeep | undefined | typeof GAVE_UP> {
  const { promise: ended, resolve } = Promise.withResolvers<undefined | typeof GAVE_UP>();
  const limit = setTimeout(() => resolve(GAVE_UP), limitMs);
  const stopped = (): void => resolve(undefined);
  signal.addEventListener("abort", stopped, { once: true });
  try {
    return await Promise.race([sweep, ended]);
  } finally {
    clearTimeout(limit);
    signal.removeEventListener("abort", stopped);
  }
}

/**
 * The ledger sweep of each pass of one upkeep, as `sweep` runs it. A pass sweeps nothing while an earlier one's sweep
 * has not ended, and waits for its own at most `limitMs`, as checkout pruning waits for a pass (`checkout-pruning.ts`).
 */
function ledgerSweeps(
  sweep: (path: string) => Promise<LedgerUpkeep | undefined>,
  limitMs: number,
  log: (line: string) => void,
): (path: string, signal: AbortSignal) => Promise<LedgerUpkeep | undefined> {
  let unanswered: Promise<unknown> | undefined;
  return async (path: string, signal: AbortSignal): Promise<LedgerUpkeep | undefined> => {
    if (unanswered !== undefined) return undefined;
    const swept = sweep(path);
    unanswered = swept;
    const answered = (): void => { unanswered = undefined; };
    void swept.then(answered, answered);
    // A sweep that fails, as one whose write lock stays busy does, leaves the database's part of the pass to go on.
    const answer = await sweptWithin(swept, signal, limitMs).catch((error: unknown) => {
      log(`rerail daemon: session ledgers: the sweep failed: ${error instanceof Error ? error.message : String(error)}; the next hourly upkeep sweeps again\n`);
      return undefined;
    });
    if (answer !== GAVE_UP) return answer;
    log(`rerail daemon: session ledgers: gave up on a sweep the filesystem had not answered after ${Math.round(limitMs / 1000)} s; later passes read no ledger until it answers\n`);
    return undefined;
  };
}

/** Each pass of one upkeep: the session ledgers first, then the database, each on a thread of its own. */
function threadPasses(options: HistoryUpkeepRunOptions, log: (line: string) => void): Upkeep["pass"] {
  const ledgers = ledgerSweeps(options.sweep ?? sweepInWorker, options.sweepLimitMs ?? LEDGER_SWEEP_LIMIT_MS, log);
  return async (path, signal) => {
    // The ledgers go first: a database pass can wait most of an hour for a quiet spell before it gives pages back, and
    // removes the rows of the sessions whose folders the sweep reads.
    const swept = await ledgers(path, signal);
    if (signal.aborted) return undefined;
    const history = await keepHistoryInWorker(path, signal);
    return history === undefined || swept === undefined ? history : { ...history, ledgers: swept };
  };
}

/** How often a running daemon removes the history past its limits: history stays at most this long past them. */
const HISTORY_UPKEEP_INTERVAL_MS = 60 * 60 * 1000;

export interface HistoryUpkeepRun {
  /** Stops the passes; a pass under way ends before its next batch. Settles once it has. */
  stop(): Promise<void>;
}

export interface HistoryUpkeepRunOptions {
  readonly intervalMs?: number;
  readonly log?: (line: string) => void;
  /** Runs one pass: the ledgers' sweep, then {@link keepHistoryInWorker}; tests pass their own. */
  readonly pass?: (path: string, signal: AbortSignal) => Promise<UpkeepPass | undefined>;
  /** Sweeps the session ledgers ({@link sweepInWorker}); tests pass their own. */
  readonly sweep?: (path: string) => Promise<LedgerUpkeep | undefined>;
  /** How long a pass waits for its sweep ({@link LEDGER_SWEEP_LIMIT_MS}). */
  readonly sweepLimitMs?: number;
}

/** Whether the file at `path` has history past its limits or pages to give back, read on a read-only connection. */
function dueAt(path: string): boolean {
  const database = openRerailDatabase(path, { readonly: true });
  try {
    return historyUpkeepDue(database, Date.now());
  } finally {
    database.$client.close();
  }
}

const megabytes = (bytes: number): string => (bytes / 1_048_576).toFixed(1);

/** What `kept` says in the daemon's log, when it removed or gave back anything. */
function upkeepLine(kept: HistoryUpkeep | undefined): string | undefined {
  if (kept === undefined || (kept.sessions + kept.events + kept.audits === 0 && kept.bytesAfter === kept.bytesBefore)) return undefined;
  return `rerail daemon: history kept within its limits: ended sessions removed ${kept.sessions}, older events removed ${kept.events}, `
    + `finished audits removed ${kept.audits}; `
    + `the database went from ${megabytes(kept.bytesBefore)} MB to ${megabytes(kept.bytesAfter)} MB\n`;
}

/** What the log says of a rebuild a disk had too little room for. */
function roomLine({ folder, needed, free }: RebuildRoom): string {
  return `rerail daemon: giving back the database's free pages needs a rebuild, which needs ${megabytes(needed)} MB free on the disk `
    + `that holds ${folder}; it has ${megabytes(free)} MB. The daemon looks again at each hourly upkeep and when it starts\n`;
}

/** Says once that a disk lacks the room for the rebuild, until a pass finds it no longer short. */
function roomReporter(log: (line: string) => void): (kept: HistoryUpkeep | undefined) => void {
  let said = false;
  return kept => {
    if (kept?.roomShort !== undefined && !said) log(roomLine(kept.roomShort));
    said = kept?.roomShort !== undefined;
  };
}

/** What the log says of a session folder a pass could not remove. */
function ledgerFailureLine({ folder, code }: LedgerFailure): string {
  return `rerail daemon: could not remove the session ledger in ${folder} (${code}); the daemon tries again at its next hourly upkeep\n`;
}

/** A pass that read no ledger: no database file yet, or no pass at all. */
const NO_LEDGERS: LedgerUpkeep = { removed: 0, bytes: 0, failed: [] };

/** Says how many ledgers a pass removed, and once each folder it could not remove until a pass no longer lists it. */
function ledgerReporter(log: (line: string) => void): (kept: UpkeepPass | undefined) => void {
  let said: ReadonlySet<string> = new Set();
  return kept => {
    const { removed, bytes, failed } = kept?.ledgers ?? NO_LEDGERS;
    for (const failure of failed.filter(({ folder }) => !said.has(folder))) log(ledgerFailureLine(failure));
    said = new Set(failed.map(({ folder }) => folder));
    if (removed > 0) log(`rerail daemon: session ledgers past the day limit removed ${removed}, ${megabytes(bytes)} MB\n`);
  };
}

/**
 * Warn once until the file fits again, and once while a disk lacks the room for the rebuild or a session folder cannot
 * be removed. A check with no work due also clears each warning.
 */
export function upkeepReporter(log: (line: string) => void): (kept: UpkeepPass | undefined) => void {
  let warned = false;
  const room = roomReporter(log);
  const ledgers = ledgerReporter(log);
  return kept => {
    room(kept);
    ledgers(kept);
    if (kept?.overLimit) {
      if (!warned) log(`rerail daemon: ${historyLimitWarning(kept.keepMegabytes)}\n`);
      warned = true;
      return;
    }
    warned = false;
    const line = upkeepLine(kept);
    if (line !== undefined) log(line);
  };
}

/** What the passes of one upkeep share. */
interface Upkeep {
  readonly report: (kept: UpkeepPass | undefined) => void;
  readonly pass: NonNullable<HistoryUpkeepRunOptions["pass"]>;
  /**
   * When the first ledger the last pass kept is due (`LedgerUpkeep.dueAt`), epoch ms: a pass starts then though the
   * database has nothing due, as after a ledger it could not remove. Zero, due at the next hourly pass, while no due time
   * is known: before the first pass, and after one whose sweep failed or was given up on.
   */
  ledgersDue: number;
}

/**
 * Whether a pass has anything to do: the database's history, or a ledger the last pass kept, which a start's own pass
 * leaves to the first hourly one (`ledgersDue` zero): a start starts no thread unless the database has history due.
 */
const passDue = (path: string, upkeep: Upkeep, atStart: boolean): boolean => dueAt(path) || (!atStart && Date.now() >= upkeep.ledgersDue);

/** One pass when one is due, on a thread of its own. A stopped pass has no final size to report. */
async function upkeepPass(path: string, signal: AbortSignal, upkeep: Upkeep, atStart: boolean): Promise<void> {
  const kept = passDue(path, upkeep, atStart) ? await upkeep.pass(path, signal) : undefined;
  if (signal.aborted) return;
  if (kept !== undefined) upkeep.ledgersDue = kept.ledgers === undefined ? 0 : kept.ledgers.dueAt ?? Number.POSITIVE_INFINITY;
  upkeep.report(kept);
}

/**
 * Keeps the history within its limits now and every `intervalMs`, one pass at a time. A daemon with no database yet
 * does not create one. It never throws and never holds the daemon open; a failed pass is logged and the next one tries
 * again.
 */
export function startHistoryUpkeep(databasePath: string, options: HistoryUpkeepRunOptions = {}): HistoryUpkeepRun {
  const log = options.log ?? (line => process.stderr.write(line));
  // The first hourly pass reads the ledgers whatever the database holds, so one whose session's row went before the
  // daemon stopped, by the size limit or `rerail reset`, is found though the database never falls due again.
  const upkeep: Upkeep = { report: upkeepReporter(log), pass: options.pass ?? threadPasses(options, log), ledgersDue: 0 };
  let stopped = false;
  let running: { readonly done: Promise<void>; readonly abort: AbortController } | undefined;
  const run = (atStart = false): void => {
    if (stopped || running !== undefined || !existsSync(databasePath)) return;
    const abort = new AbortController();
    const done = upkeepPass(databasePath, abort.signal, upkeep, atStart)
      .catch((error: unknown) => log(`rerail daemon: keeping history within its limits failed: ${error instanceof Error ? error.message : String(error)}\n`))
      .finally(() => { running = undefined; });
    running = { done, abort };
  };
  const timer = setInterval(() => run(), options.intervalMs ?? HISTORY_UPKEEP_INTERVAL_MS);
  timer.unref();
  run(true);
  return {
    async stop() {
      stopped = true;
      clearInterval(timer);
      running?.abort.abort();
      await running?.done;
    },
  };
}
