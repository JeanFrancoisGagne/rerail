/**
 * The engine's runs of `.rerail` files' `.test` blocks, over its test store or over none. The store keeps the runs of
 * each test by its file's path (the engine's `work_name`), so a copy tested in a folder made new for the run adds runs
 * that no later run reads, and the store grows by them on every run: `rerail migrate` tests its ported copies so, and
 * `rules add` and `rules test` a rule they cannot test where it is.
 */
import { loadNativeBinding, type NativeRrTestResult } from "../../native/native.js";

/** `run` over the engine's test store, or over none (`RERAIL_TAPE_CACHE=off`) when not `store`. */
function overTestStore<T>(store: boolean, run: () => T): T {
  if (store) return run();
  const before = process.env.RERAIL_TAPE_CACHE;
  process.env.RERAIL_TAPE_CACHE = "off";
  try {
    return run();
  } finally {
    if (before === undefined) delete process.env.RERAIL_TAPE_CACHE;
    else process.env.RERAIL_TAPE_CACHE = before;
  }
}

/**
 * Each `.test` block of the `.rerail` files `paths`, run by the engine over its test store when `store`: a file tested
 * at its own path, whose next run reads what this one kept. A copy in a folder of the run's own takes none.
 */
export function rerailTestResults(paths: readonly string[], store: boolean): NativeRrTestResult[] {
  return JSON.parse(overTestStore(store, () => loadNativeBinding().CodeRuleDslRuntime.testRr(JSON.stringify(paths), null))) as NativeRrTestResult[];
}
