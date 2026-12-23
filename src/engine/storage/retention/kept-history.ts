/**
 * What Since install reads of the history the upkeep removed (`history-retention.ts`): the rows of `kept_sessions`,
 * `kept_rule_counts` and `kept_violations` the upkeep wrote in the transactions that removed what they stand for
 * (`HistoryKeeper`). Only a read since install (`since` 0) adds them (`keptAt`): every shorter range lies within the
 * history kept. Each fragment holds the kept rows a figure reads, in the repository and checkout the figure reads, so
 * the figure counts them as it counts the rows that remain: a session once, a violation once (`violationIdentity`,
 * decision 0793) whichever rows hold it.
 */
import { crc32, deflateRawSync, inflateRawSync } from "node:zlib";
import type Database from "better-sqlite3";
import { sql, type SQL } from "drizzle-orm";
import type { RerailDatabase } from "../database.js";
import { inRepositories } from "../schema.js";
import { holdsTable } from "../table-probe.js";

type Repository = string | readonly string[] | undefined;

/**
 * A count alone cannot distinguish a reopened session or a finding seen again (decision 0793). Pack each distinct
 * set together: repeated path prefixes, checkout names and spans compress together, without a hash collision or a
 * second copy in an index. Only upkeep and Since install register SQL functions for these sets.
 */
const registered = new WeakSet<Database.Database>();
const part = (id: string): number => crc32(id) % 32;
const unpack = (members: Buffer): string => inflateRawSync(members).toString("utf8");

function identities(packed: Buffer): unknown[] {
  const ids: unknown = JSON.parse(unpack(packed));
  if (!Array.isArray(ids)) throw new Error("Expected a set of history identities");
  return ids;
}

function union(left: Buffer, right: Buffer): Buffer {
  return pack(JSON.stringify([...new Set([...identities(left), ...identities(right)])]));
}

const pack = (members: string): Buffer => deflateRawSync(members, { level: 1 });

/** Register once per connection. A schema object cannot call into the decompressor. */
export function registerKeptSets(client: Database.Database): void {
  if (registered.has(client)) return;
  const options = { deterministic: true, directOnly: true };
  // Only select a part by checksum. Equal checksums share a row, not an identity. Each write unpacks just that part.
  client.function("kept_part", options, part);
  client.function("kept_pack", options, pack);
  client.function("kept_union", options, union);
  client.function("kept_members", options, unpack);
  registered.add(client);
}

/**
 * Whether a read since `since` adds what the upkeep removed: only Since install's, and only from a file that holds the
 * kept rows' tables (`holdsTable`: a read-only open of a file an earlier build wrote applies no schema).
 */
export function keptAt(database: RerailDatabase, since: number | undefined): boolean {
  if (since !== 0 || !holdsTable(database.$client, "kept_violations")) return false;
  registerKeptSets(database.$client);
  return true;
}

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

/** Expand one distinct set, never its product with the other. An ownerless finding still contributes a last sighting. */
function keptViolations(kept: boolean, columns: SQL, where: SQL, repositoryIds: Repository, checkout: string | undefined, sessions = false): SQL {
  if (!kept) return sql``;
  const members = sessions ? sql`kept.session_ids` : sql`kept.violations`;
  // A finding with no owner still supplies its timestamp. A part with no findings supplies no violation.
  const join = sessions ? sql`LEFT JOIN` : sql`JOIN`;
  return sql` UNION ALL SELECT ${columns} FROM kept_violations kept
    ${join} json_each(kept_members(${members})) member ON true
    WHERE ${where} AND ${keptViolationScope(repositoryIds, checkout)}`;
}

/**
 * The removed findings of a rule's violations, as `ruleActivity`'s `recorded` rows (rule, violation, logged, session,
 * time): a session's own and the repository's, attributed.
 */
export const keptRecorded = (kept: boolean, repositoryIds: Repository, checkout?: string): SQL => keptViolations(kept,
  sql`kept.rule_id, member.value, kept.logged, NULL, kept.last_seen_at`,
  sql`NOT kept.claimed AND kept.attributed AND kept.rule_id IS NOT NULL`, repositoryIds, checkout);

/**
 * The sessions behind `recorded` and the ties they claimed, as `ruleActivity`'s `reach` rows. As with live claims,
 * only a checkout read counts a claimed tie's timestamp as a sighting.
 */
export function keptReach(kept: boolean, repositoryIds: Repository, checkout?: string): SQL {
  const claimedAt = checkout === undefined ? sql`NULL` : sql`kept.last_seen_at`;
  return keptViolations(kept, sql`kept.rule_id, member.value, CASE WHEN kept.claimed THEN ${claimedAt} ELSE kept.last_seen_at END`,
    sql`kept.attributed AND kept.rule_id IS NOT NULL`, repositoryIds, checkout, true);
}

/** The removed findings as `ruleActivity` groups the unattributed: rule, violation, and whether one was attributed. */
export const keptPlaces = (kept: boolean, repositoryIds: Repository, checkout?: string): SQL => keptViolations(kept,
  sql`kept.rule_id, member.value, kept.attributed`, sql`NOT kept.claimed AND kept.rule_id IS NOT NULL`, repositoryIds, checkout);

/** The removed sessions with a violation, as `sessionsWithViolations` reads them: its own findings, or a tie it claimed. */
export function keptSessionsWithViolations(kept: boolean, repositoryIds: Repository, checkout?: string): SQL {
  const counted = checkout === undefined ? sql`(kept.attributed OR kept.rule_id IS NULL)` : sql`(NOT kept.claimed OR kept.attributed)`;
  return keptViolations(kept, sql`member.value`, sql`member.value IS NOT NULL AND ${counted}`, repositoryIds, checkout, true);
}

/** The removed violations a steer reached the agent for (`delivered`) or a note declined (`declined`): rule, violation. */
export const keptSteered = (outcome: "delivered" | "declined", kept: boolean, repositoryIds: Repository, checkout?: string): SQL =>
  keptViolations(kept, sql`kept.rule_id, member.value`, sql.raw(`kept.${outcome}`), repositoryIds, checkout);

/** The removed audits that evaluated each rule, as `ruleActivity`'s `audited` rows (rule, audits). */
export function keptAudited(kept: boolean, repositoryIds: Repository, checkout?: string): SQL {
  if (!kept) return sql``;
  return sql` UNION ALL SELECT kept.rule_id, kept.audits FROM kept_rule_counts kept WHERE kept.audits <> 0 AND ${keptScope(repositoryIds, checkout, "workspace_root")}`;
}

/** A session can belong to several checkouts. Only the NULL place counts its receipts outside a checkout read. */
function receiptScope(repositoryIds: Repository, checkout: string | undefined, column: string): SQL {
  const scope = keptScope(repositoryIds, checkout, column);
  return checkout === undefined ? sql`${scope} AND ${sql.raw(`kept.${column}`)} IS NULL` : scope;
}

/** Per rule, the steers the removed receipts named (`steersByRule`), at `since`. */
export function keptSteersByRule(database: RerailDatabase, since: number, repositoryIds: Repository, checkout?: string): Map<string, number> {
  if (!keptAt(database, since)) return new Map();
  const rows = database.all<{ ruleId: string; steers: number }>(sql`
    SELECT kept.rule_id AS ruleId, sum(kept.steers) AS steers FROM kept_rule_counts kept
    WHERE kept.steers <> 0 AND ${receiptScope(repositoryIds, checkout, "workspace_root")} GROUP BY kept.rule_id`);
  return new Map(rows.map(row => [row.ruleId, row.steers]));
}

/**
 * The sessions the upkeep removed whole, in scope, at `since`, and the steers their removed receipts carried. A session
 * a new event opened again after its row went counts once, by its row.
 */
export function keptSessionTotals(database: RerailDatabase, since: number | undefined, repositoryIds: Repository, checkout?: string): { sessions: number; steers: number } {
  if (!keptAt(database, since)) return { sessions: 0, steers: 0 };
  return database.get<{ sessions: number; steers: number }>(sql`
    SELECT coalesce(sum(kept.sessions - (SELECT count(*) FROM json_each(kept_members(kept.session_ids)) member
      JOIN sessions live ON live.session_id = member.value)), 0) AS sessions,
      coalesce(sum(kept.steers), 0) AS steers
    FROM kept_sessions kept WHERE ${receiptScope(repositoryIds, checkout, "checkout_path")}`) ?? { sessions: 0, steers: 0 };
}

/**
 * After a session goes, its checkout audit still belongs to its original repository, not whoever uses the folder now.
 * Unpack only the parts that can hold one of these sessions. Bind the matching ids so the page and reset statements
 * work on any SQLite connection, even one without the functions Since install uses.
 */
export function keptRepositoryAudit(database: RerailDatabase, repositoryIds: string | readonly string[]): SQL {
  if (!holdsTable(database.$client, "kept_sessions")) return sql`0`;
  const detached = sql`NOT EXISTS (SELECT 1 FROM sessions WHERE session_id = repository_audits.session_id)`;
  const markers = database.all<{ id: string }>(sql`SELECT DISTINCT session_id AS id FROM repository_audits WHERE ${detached}`);
  if (markers.length === 0) return sql`0`;
  const wanted = new Set(markers.map(row => row.id));
  const parts = [...new Set(markers.map(row => part(row.id)))];
  const rows = database.all<{ ids: Buffer }>(sql`SELECT session_ids AS ids FROM kept_sessions
    WHERE checkout_path IS NULL AND ${inRepositories(sql`repository_id`, repositoryIds)}
      AND part IN (SELECT value FROM json_each(${JSON.stringify(parts)}))`);
  const matches = rows.flatMap(row => identities(row.ids).filter(id => typeof id === "string" && wanted.has(id)));
  return sql`${detached} AND repository_audits.session_id IN (SELECT value FROM json_each(${JSON.stringify(matches)}))`;
}

/**
 * The sessions a steer of `ruleId` reached whose receipts the upkeep removed, as a list to test a session id against
 * (`rerail feedback`); undefined in a file that holds no kept rows.
 */
export function keptSteeredSessions(database: RerailDatabase, ruleId: string): SQL | undefined {
  if (!keptAt(database, 0)) return undefined;
  return sql`(SELECT member.value FROM kept_violations kept, json_each(kept_members(kept.session_ids)) member
    WHERE kept.rule_id = ${ruleId} AND kept.delivered)`;
}

/** Removes the kept history of `repositoryId`, as `rerail reset` removes the rest of its history. */
export function forgetKeptHistory(database: RerailDatabase, repositoryId: string): void {
  const kept = keptRepositoryAudit(database, repositoryId);
  database.run(sql`DELETE FROM audits WHERE audit_id IN (SELECT audit_id FROM repository_audits WHERE ${kept})`);
  database.run(sql`DELETE FROM repository_audits WHERE ${kept}`);
  database.run(sql`DELETE FROM kept_violations WHERE repository_id = ${repositoryId} OR session_repository_id = ${repositoryId}`);
  database.run(sql`DELETE FROM kept_rule_counts WHERE repository_id = ${repositoryId}`);
  database.run(sql`DELETE FROM kept_sessions WHERE repository_id = ${repositoryId}`);
}

/** `counts` with each of `kept`'s added to its rule's. */
export function plusKept(counts: Map<string, number>, kept: ReadonlyMap<string, number>): Map<string, number> {
  for (const [ruleId, count] of kept) counts.set(ruleId, (counts.get(ruleId) ?? 0) + count);
  return counts;
}
