/**
 * How much history this computer keeps (`history-retention.ts`): read by anyone, changed by a person in the
 * dashboard's Settings. The daemon's upkeep applies a change at its next hourly pass, or at its next start.
 */
import { z } from "zod";
import { DEFAULT_HISTORY_LIMITS, readHistoryLimits, writeHistoryLimits } from "../engine/storage/retention/history-retention.js";
import { ApiError, defineOperation, writtenWhenFree, type Operation } from "./operation.js";

/** A day to ten years; 64 MB, about a busy morning of agent work, to 1 TB. */
const historyLimitsSchema = z.object({
  keepDays: z.number().int().min(1).max(3_650)
    .describe("Days to keep each event, and each audit after it finishes, whatever its session's state: ended, resumed, suspended or open. "
      + "Each checkout's first repository audit and an audit an open request names stay."),
  keepMegabytes: z.number().int().min(64).max(1_048_576)
    .describe("Above this many megabytes in use, the daemon removes more, oldest first: sessions their agent ended, finished "
      + "repository-owned audits, events older than 7 days, then feedback without a session. The last 7 days of events, "
      + "audits within the day limit and Since install records can exceed it."),
}).strict();

export const historyLimitsOperations: readonly Operation[] = [
  defineOperation({
    id: "history_limits_get",
    method: "GET",
    path: "/api/history/limits",
    summary: `How much history this computer keeps, whichever limit comes first: ${DEFAULT_HISTORY_LIMITS.keepDays} days and `
      + `${DEFAULT_HISTORY_LIMITS.keepMegabytes} MB unless a person changed them.`,
    output: historyLimitsSchema,
    handler: stores => readHistoryLimits(stores.database()),
  }),
  defineOperation({
    id: "history_limits_set",
    method: "PUT",
    path: "/api/history/limits",
    summary: "Change how much history this computer keeps. At startup and every hour the daemon removes each event older than the "
      + "day limit and each audit that finished that long ago, whatever its session's state, and each session that ended before "
      + "then with its feedback; above the size limit, more. Each checkout's first repository audit and an audit an open "
      + "request names stay. People only.",
    body: historyLimitsSchema,
    output: historyLimitsSchema,
    handler: async (stores, input, caller) => {
      if (caller.kind === "agent") throw new ApiError(403, "agent-not-permitted", "only a person decides how much history this computer keeps, in the dashboard's Settings");
      await writtenWhenFree(stores, database => writeHistoryLimits(database, input, Date.now()));
      return input;
    },
  }),
];
