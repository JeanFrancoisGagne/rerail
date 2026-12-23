/**
 * The thread `keepHistoryInWorker` starts (`history-upkeep.ts`). It runs one upkeep pass over the database file named
 * in `workerData`: first the session ledgers past the day limit (`keepLedgersWithinFile`), then the database on a
 * connection of its own, keeping what Since install counts of what it removes (`historyKeeper`). It stops before its
 * next batch once the starting thread posts `UPKEEP_STOP`, and posts back what the pass did. The thread ends with the
 * pass.
 */
import { parentPort, workerData } from "node:worker_threads";
import { keepHistoryWithinFile } from "../engine/storage/retention/history-retention.js";
import { historyKeeper } from "./history-keeper.js";
import { UPKEEP_STOP, type UpkeepPass } from "./history-upkeep.js";
import { keepLedgersWithinFile } from "./ledger-retention.js";

// `keepHistoryInWorker` starts this thread with `{ path }`.
const { path } = workerData as { path: string };
const stop = new AbortController();
// Unreferenced, the port does not keep the thread alive once the pass has ended; the pass's own pauses do until then.
parentPort?.on("message", (message: unknown) => {
  if (message === UPKEEP_STOP) stop.abort();
}).unref();
// The ledgers go first: a database pass can wait most of an hour for a quiet spell before it gives pages back. A stop
// posted meanwhile ends the database pass before its first batch.
const ledgers = keepLedgersWithinFile(path);
const history = await keepHistoryWithinFile(path, { keeper: historyKeeper, signal: stop.signal });
const pass: UpkeepPass | undefined = history === undefined || ledgers === undefined ? history : { ...history, ledgers };
parentPort?.postMessage(pass);
