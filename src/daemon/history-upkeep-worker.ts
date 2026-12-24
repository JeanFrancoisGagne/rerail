/**
 * The thread `history-upkeep.ts` starts for each part of an upkeep pass over the database file named in `workerData`:
 * the session ledgers past the day limit (`keepLedgersWithinFile`), or the database on a connection of its own, keeping
 * what Since install counts of what it removes (`historyKeeper`). The database's part stops before its next batch once
 * the starting thread posts `UPKEEP_STOP`. Each posts back what it did, and the thread ends with it.
 */
import { parentPort, workerData } from "node:worker_threads";
import { keepHistoryWithinFile } from "../engine/storage/retention/history-retention.js";
import { historyKeeper } from "./history-keeper.js";
import { UPKEEP_STOP, type UpkeepPart } from "./history-upkeep.js";
import { keepLedgersWithinFile } from "./ledger-retention.js";

// `history-upkeep.ts` starts this thread with `{ path, part }`.
const { path, part } = workerData as { path: string; part: UpkeepPart };
const stop = new AbortController();
// Unreferenced, the port does not keep the thread alive once the pass has ended; the pass's own pauses do until then.
parentPort?.on("message", (message: unknown) => {
  if (message === UPKEEP_STOP) stop.abort();
}).unref();
parentPort?.postMessage(part === "ledgers" ? keepLedgersWithinFile(path) : await keepHistoryWithinFile(path, { keeper: historyKeeper, signal: stop.signal }));
