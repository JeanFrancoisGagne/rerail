/**
 * What Since install reads of the history the upkeep removed (`history-retention.ts`): the rows of `kept_sessions`,
 * `kept_rule_counts` and `kept_violations` the upkeep wrote in the transactions that removed what they stand for
 * (`HistoryKeeper`). Only a read since install (`since` 0) adds them (`keptAt`): every shorter range lies within the
 * history kept. Each fragment holds the kept rows a figure reads, in the repository and checkout the figure reads, so
 * the figure counts them as it counts the rows that remain: a session once, a violation once (`violationIdentity`,
 * decision 0793) whichever rows hold it.
 */
import { sql, type SQL } from "drizzle-orm";
import type { RerailDatabase } from "../database.js";
import { inRepositories } from "../schema.js";
import { holdsTable } from "../table-probe.js";

type Repository = string | readonly string[] | undefined;

/**
 * Whether a read since `since` adds what the upkeep removed: only Since install's, and only from a file that holds the
 * kept rows' tables (`holdsTable`: a read-only open of a file an earlier build wrote applies no schema).
 */
export const keptAt = (database: RerailDatabase, since: number | undefined): boolean => since === 0 && holdsTable(database.$client, "kept_violations");

/** The kept rows aliased `kept` in one repository's figures and one checkout's, as the remaining rows are scoped. */
function keptScope(repositoryIds: Repository, checkout: string | undefined, checkoutColumn: string): SQL {
  const inCheckout = checkout === undefined ? sql`` : sql` AND ${sql.raw(`kept.${checkoutColumn}`)} = ${checkout}`;
  if (repositoryIds === undefined) return sql`1 = 1${inCheckout}`;
  return sql`${inRepositories(sql`kept.repository_id`, repositoryIds)}${inCheckout}`;
}

/** `kept_violations` rows in scope: a claimed tie counts in a repository only when its session is that repository's too. */
function keptViolationScope(repositoryIds: Repository, checkout: string | undefined): SQL {
  const claimant = repositoryIds === undefined ? sql``
    : sql` AND (NOT kept.claimed OR ${inRepositories(sql`kept.session_repository_id`, repositoryIds)})`;
  return sql`${keptScope(repositoryIds, checkout, "workspace_root")}${claimant}`;
}

/** `kept_violations` rows aliased `kept` where `where` holds, in scope, as more rows of a compound select; none unless `kept`. */
function keptViolations(kept: boolean, columns: SQL, where: SQL, repositoryIds: Repository, checkout: string | undefined): SQL {
  if (!kept) return sql``;
  return sql` UNION ALL SELECT ${columns} FROM kept_violations kept WHERE ${where} AND ${keptViolationScope(repositoryIds, checkout)}`;
}

/**
 * The removed findings of a rule's violations, as `ruleActivity`'s `recorded` rows (rule, violation, logged, session,
 * time): a session's own and the repository's, attributed.
 */
export const keptRecorded = (kept: boolean, repositoryIds: Repository, checkout?: string): SQL => keptViolations(kept,
  sql`kept.rule_id, kept.violation, kept.logged, kept.session_id, kept.last_seen_at`,
  sql`NOT kept.claimed AND kept.attributed AND kept.rule_id IS NOT NULL`, repositoryIds, checkout);

/**
 * The removed sessions that reached a rule, as `ruleActivity`'s `reach` rows (rule, session, last sighting): the
 * findings `recorded` holds only where the read names no checkout, and the ties each session claimed, which name no
 * sighting there, as the claims that remain.
 */
export function keptReach(kept: boolean, repositoryIds: Repository, checkout?: string): SQL {
  const claimedAt = checkout === undefined ? sql`NULL` : sql`kept.last_seen_at`;
  const which = checkout === undefined ? sql`kept.attributed` : sql`kept.claimed AND kept.attributed`;
  return keptViolations(kept, sql`kept.rule_id, kept.session_id, CASE WHEN kept.claimed THEN ${claimedAt} ELSE kept.last_seen_at END`,
    sql`${which} AND kept.rule_id IS NOT NULL`, repositoryIds, checkout);
}

/** The removed findings as `ruleActivity` groups the unattributed: rule, violation, and whether one was attributed. */
export const keptPlaces = (kept: boolean, repositoryIds: Repository, checkout?: string): SQL => keptViolations(kept,
  sql`kept.rule_id, kept.violation, kept.attributed`, sql`NOT kept.claimed AND kept.rule_id IS NOT NULL`, repositoryIds, checkout);

/** The removed sessions with a violation, as `sessionsWithViolations` reads them: its own findings, or a tie it claimed. */
export function keptSessionsWithViolations(kept: boolean, repositoryIds: Repository, checkout?: string): SQL {
  const counted = checkout === undefined ? sql`(kept.attributed OR kept.rule_id IS NULL)` : sql`(NOT kept.claimed OR kept.attributed)`;
  return keptViolations(kept, sql`kept.session_id`, sql`kept.session_id IS NOT NULL AND ${counted}`, repositoryIds, checkout);
}

/** The removed violations a steer reached the agent for (`delivered`) or a note declined (`declined`): rule, violation. */
export const keptSteered = (outcome: "delivered" | "declined", kept: boolean, repositoryIds: Repository, checkout?: string): SQL =>
  keptViolations(kept, sql`kept.rule_id, kept.violation`, sql.raw(`kept.${outcome}`), repositoryIds, checkout);

/** The removed audits that evaluated each rule, as `ruleActivity`'s `audited` rows (rule, audits). */
export function keptAudited(kept: boolean, repositoryIds: Repository, checkout?: string): SQL {
  if (!kept) return sql``;
  return sql` UNION ALL SELECT kept.rule_id, kept.audits FROM kept_rule_counts kept WHERE kept.audits <> 0 AND ${keptScope(repositoryIds, checkout, "workspace_root")}`;
}

/** Per rule, the steers the removed receipts named (`steersByRule`), at `since`. */
export function keptSteersByRule(database: RerailDatabase, since: number, repositoryIds: Repository, checkout?: string): Map<string, number> {
  if (!keptAt(database, since)) return new Map();
  const rows = database.all<{ ruleId: string; steers: number }>(sql`
    SELECT kept.rule_id AS ruleId, sum(kept.steers) AS steers FROM kept_rule_counts kept
    WHERE kept.steers <> 0 AND ${keptScope(repositoryIds, checkout, "workspace_root")} GROUP BY kept.rule_id`);
  return new Map(rows.map(row => [row.ruleId, row.steers]));
}

/**
 * The sessions the upkeep removed whole, in scope, at `since`, and the steers their removed receipts carried. A session
 * a new event opened again after its row went counts once, by its row.
 */
export function keptSessionTotals(database: RerailDatabase, since: number | undefined, repositoryIds: Repository, checkout?: string): { sessions: number; steers: number } {
  if (!keptAt(database, since)) return { sessions: 0, steers: 0 };
  return database.get<{ sessions: number; steers: number }>(sql`
    SELECT count(*) FILTER (WHERE kept.removed AND NOT EXISTS (SELECT 1 FROM sessions live WHERE live.session_id = kept.session_id)) AS sessions,
      coalesce(sum(kept.steers), 0) AS steers
    FROM kept_sessions kept WHERE ${keptScope(repositoryIds, checkout, "checkout_path")}`) ?? { sessions: 0, steers: 0 };
}

/** Removes the kept history of `repositoryId`, as `rerail reset` removes the rest of its history. */
export function forgetKeptHistory(database: RerailDatabase, repositoryId: string): void {
  database.run(sql`DELETE FROM kept_violations WHERE repository_id = ${repositoryId} OR session_repository_id = ${repositoryId}`);
  database.run(sql`DELETE FROM kept_rule_counts WHERE repository_id = ${repositoryId}`);
  database.run(sql`DELETE FROM kept_sessions WHERE repository_id = ${repositoryId}`);
}

/** `counts` with each of `kept`'s added to its rule's. */
export function plusKept(counts: Map<string, number>, kept: ReadonlyMap<string, number>): Map<string, number> {
  for (const [ruleId, count] of kept) counts.set(ruleId, (counts.get(ruleId) ?? 0) + count);
  return counts;
}
