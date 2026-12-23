/**
 * The daemon's upkeep of the history it records: when it starts and every hour after, it keeps the database within the
 * person's limits (`history-retention.ts`), one pass at a time, each on a thread of its own, so no hook waits for it.
 * Its own thread only reads whether a pass has anything to do (`historyUpkeepDue`), and starts none when not.
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import { ENTRY_POINTS, PACKAGE_ROOT } from "../engine/package-root.js";
import { openRerailDatabase } from "../engine/storage/database.js";
import { historyLimitWarning, historyUpkeepDue, type HistoryUpkeep, type RebuildRoom } from "../engine/storage/retention/history-retention.js";

/** What `keepHistoryInWorker` posts to stop the upkeep's thread (`history-upkeep-worker.ts`). */
export const UPKEEP_STOP = "rerail-history-upkeep-stop";

/** The compiled thread stays under dist/daemon even when this module runs inside the daemon's bundle. */
function upkeepWorker(path: string): Worker {
  if (!import.meta.url.endsWith(".ts")) return new Worker(join(PACKAGE_ROOT, ENTRY_POINTS.historyUpkeepWorker), { workerData: { path } });
  return new Worker(new URL("./history-upkeep-worker.ts", import.meta.url), { workerData: { path }, execArgv: ["--import", "tsx"] });
}

/**
 * Runs one upkeep pass over the file at `path` on a worker thread (`history-upkeep-worker.ts`), so its batches, the
 * rebuild of an earlier build's file included, never run on the calling thread, which in the daemon answers every
 * session's hooks. `signal` stops it before its next batch. Resolves to what the pass did; rejects with what the thread
 * threw.
 */
export function keepHistoryInWorker(path: string, signal?: AbortSignal): Promise<HistoryUpkeep | undefined> {
  const worker = upkeepWorker(path);
  const stop = (): void => worker.postMessage(UPKEEP_STOP);
  signal?.addEventListener("abort", stop, { once: true });
  return new Promise<HistoryUpkeep | undefined>((resolve, reject) => {
    let kept: HistoryUpkeep | undefined;
    worker.on("message", (message: HistoryUpkeep | undefined) => { kept = message; });
    worker.once("error", reject);
    worker.once("exit", code => {
      if (code === 0) resolve(kept);
      else reject(new Error(`the thread keeping history within its limits exited with code ${code}`));
    });
  }).finally(() => signal?.removeEventListener("abort", stop));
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

/**
 * Warn once until the file fits again, and once while a disk lacks the room for the rebuild. A check with no work due
 * also clears each warning.
 */
export function upkeepReporter(log: (line: string) => void): (kept: HistoryUpkeep | undefined) => void {
  let warned = false;
  const room = roomReporter(log);
  return kept => {
    room(kept);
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

/** One pass when one is due, on a thread of its own. A stopped pass has no final size to report. */
async function upkeepPass(path: string, signal: AbortSignal, report: (kept: HistoryUpkeep | undefined) => void): Promise<void> {
  const kept = dueAt(path) ? await keepHistoryInWorker(path, signal) : undefined;
  if (!signal.aborted) report(kept);
}

/**
 * Keeps the history within its limits now and every `intervalMs`, one pass at a time. A daemon with no database yet
 * does not create one. It never throws and never holds the daemon open; a failed pass is logged and the next one tries
 * again.
 */
export function startHistoryUpkeep(databasePath: string, options: HistoryUpkeepRunOptions = {}): HistoryUpkeepRun {
  const log = options.log ?? (line => process.stderr.write(line));
  const report = upkeepReporter(log);
  let stopped = false;
  let running: { readonly done: Promise<void>; readonly abort: AbortController } | undefined;
  const run = (): void => {
    if (stopped || running !== undefined || !existsSync(databasePath)) return;
    const abort = new AbortController();
    const done = upkeepPass(databasePath, abort.signal, report)
      .catch((error: unknown) => log(`rerail daemon: keeping history within its limits failed: ${error instanceof Error ? error.message : String(error)}\n`))
      .finally(() => { running = undefined; });
    running = { done, abort };
  };
  const timer = setInterval(run, options.intervalMs ?? HISTORY_UPKEEP_INTERVAL_MS);
  timer.unref();
  run();
  return {
    async stop() {
      stopped = true;
      clearInterval(timer);
      running?.abort.abort();
      await running?.done;
    },
  };
}
