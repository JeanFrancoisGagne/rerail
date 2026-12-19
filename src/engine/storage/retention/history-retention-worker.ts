/**
 * The thread `keepHistoryInWorker` starts (`history-retention.ts`). It runs one upkeep pass over the database file
 * named in `workerData` on a connection of its own, stops before its next batch once the starting thread posts
 * `UPKEEP_STOP`, and posts back what the pass did. The thread ends with the pass.
 */
import { parentPort, workerData } from "node:worker_threads";
import { keepHistoryWithinFile, UPKEEP_STOP } from "./history-retention.js";

// `keepHistoryInWorker` starts this thread with `{ path }`.
const { path } = workerData as { path: string };
const stop = new AbortController();
// Unreferenced, the port does not keep the thread alive once the pass has ended; the pass's own pauses do until then.
parentPort?.on("message", (message: unknown) => {
  if (message === UPKEEP_STOP) stop.abort();
}).unref();
parentPort?.postMessage(await keepHistoryWithinFile(path, { signal: stop.signal }));
