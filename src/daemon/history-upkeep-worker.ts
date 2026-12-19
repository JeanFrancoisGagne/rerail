/**
 * The thread `keepHistoryInWorker` starts (`history-upkeep.ts`). It runs one upkeep pass over the database file named
 * in `workerData` on a connection of its own, keeping what Since install counts of what it removes (`historyKeeper`),
 * stops before its next batch once the starting thread posts `UPKEEP_STOP`, and posts back what the pass did. The
 * thread ends with the pass.
 */
import { parentPort, workerData } from "node:worker_threads";
import { keepHistoryWithinFile } from "../engine/storage/retention/history-retention.js";
import { historyKeeper } from "./history-keeper.js";
import { UPKEEP_STOP } from "./history-upkeep.js";

// `keepHistoryInWorker` starts this thread with `{ path }`.
const { path } = workerData as { path: string };
const stop = new AbortController();
// Unreferenced, the port does not keep the thread alive once the pass has ended; the pass's own pauses do until then.
parentPort?.on("message", (message: unknown) => {
  if (message === UPKEEP_STOP) stop.abort();
}).unref();
parentPort?.postMessage(await keepHistoryWithinFile(path, { keeper: historyKeeper, signal: stop.signal }));
