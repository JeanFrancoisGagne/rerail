/** What the history upkeep keeps of the history it removes, so Since install counts it: nothing yet. */
import type { HistoryKeeper } from "../engine/storage/retention/history-retention.js";

export const historyKeeper: HistoryKeeper = { keep: () => undefined };
