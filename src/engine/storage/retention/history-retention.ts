/**
 * How much history a Rerail database keeps: the limits a person sets. Nothing removes history yet: an upkeep pass
 * keeps every row and gives no page back.
 */
import { existsSync } from "node:fs";
import { openRerailDatabase, type RerailDatabase } from "../database.js";
import { historyLimits } from "../schema.js";

/** How much history to keep: the days of it, and the most megabytes the file's pages may hold. */
export interface HistoryLimits {
  readonly keepDays: number;
  readonly keepMegabytes: number;
}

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

export interface HistoryUpkeepOptions {
  readonly now?: () => number;
  readonly pause?: () => Promise<void>;
  readonly timer?: () => number;
  readonly signal?: AbortSignal;
  readonly most?: number;
}

export interface HistoryUpkeep {
  readonly sessions: number;
  readonly audits: number;
  readonly bytesBefore: number;
  readonly bytesAfter: number;
}

/** One upkeep pass over `database`: it keeps everything. */
export async function keepHistoryWithin(database: RerailDatabase, _options: HistoryUpkeepOptions = {}): Promise<HistoryUpkeep> {
  const read = (pragma: string): number => Number(database.$client.pragma(pragma, { simple: true }));
  const bytes = read("page_count") * read("page_size");
  return await Promise.resolve({ sessions: 0, audits: 0, bytesBefore: bytes, bytesAfter: bytes });
}

/** {@link keepHistoryWithin} on a connection of its own to the file at `path`. */
export async function keepHistoryWithinFile(path: string, options: HistoryUpkeepOptions = {}): Promise<HistoryUpkeep | undefined> {
  if (!existsSync(path)) return undefined;
  const database = openRerailDatabase(path);
  try {
    return await keepHistoryWithin(database, options);
  } finally {
    database.$client.close();
  }
}
