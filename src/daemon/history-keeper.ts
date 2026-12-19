/**
 * What the history upkeep keeps of the history it removes (`HistoryKeeper`, `history-retention.ts`), so the dashboard's
 * Since install counts the same before and after (`kept-history.ts` reads it). Each write runs in the transaction that
 * removes the rows it stands for, before they go, and reads them as the figures read them: steers by the status line's
 * count (`steerTotal`), a session's ties (`CLAIMED_TIES`), and the steers that reached its agent or a note declined
 * (`deliveredSteersOf`, `declinedSteersOf`). Rows of a batch add to the rows before; a violation is kept per session it
 * counts for, and counted once however many rows hold it.
 */
import { sql, type SQL } from "drizzle-orm";
import { violationIdentity } from "../engine/storage/audit-history.js";
import type { RerailDatabase } from "../engine/storage/database.js";
import type { HistoryKeeper, HistoryRemoval } from "../engine/storage/retention/history-retention.js";
import { events } from "../engine/storage/schema.js";
import { CLAIMED_TIES, declinedSteersOf, deliveredSteersOf, receiptRules, RULE_NAMED, steerTotal } from "../runtime/session-store.js";

const KEPT_VIOLATION_COLUMNS = sql.raw(`kept_violations (session_id, repository_id, session_repository_id, rule_id, workspace_root, violation,
  claimed, attributed, logged, delivered, declined, last_seen_at)`);

/** The rows of `rowids`, a batch the upkeep removes, as a list to test a rowid against. */
const listed = (rowids: readonly number[]): SQL => sql`(SELECT value FROM json_each(${JSON.stringify(rowids)}))`;

/** The repository of the session `session` names: its row's, or the kept row's once its row went. */
const repositoryOf = (session: SQL): SQL => sql`coalesce((SELECT repository_id FROM sessions WHERE session_id = ${session}),
  (SELECT repository_id FROM kept_sessions WHERE session_id = ${session}))`;

/**
 * The checkout a session counts in, kept with it (`sessionInCheckout`): its recorded checkout; else the deepest recorded
 * checkout holding its folder; else where its last ongoing audit ran.
 */
const KEPT_CHECKOUT = sql`coalesce(checkout_path,
  (SELECT c.checkout_path FROM checkouts c WHERE coalesce(canonical_cwd, cwd) = c.checkout_path
    OR substr(coalesce(canonical_cwd, cwd), 1, length(c.checkout_path) + 1) IN (c.checkout_path || '/', c.checkout_path || '\\')
    ORDER BY length(c.checkout_path) DESC LIMIT 1),
  (SELECT a.workspace_root FROM audits a WHERE a.session_id = sessions.session_id AND a.origin = 'ongoing' ORDER BY a.started_at DESC LIMIT 1))`;

/** Keeps, per session that claimed a tie and its repository, the violations `steers` (audit and rule) steered, flagged `outcome`. */
function keepSteered(database: RerailDatabase, session: string, outcome: "delivered" | "declined", steers: SQL): void {
  const repository = repositoryOf(sql`${session}`);
  database.run(sql`INSERT INTO ${KEPT_VIOLATION_COLUMNS}
    SELECT ${session}, CASE WHEN steered.session_id IS NULL THEN steered.repository_id ELSE ${repository} END, ${repository},
      steered.rule_id, steered.workspace_root, ${violationIdentity("steered")}, steered.session_id IS NULL,
      max(steered.attribution IS NOT 'unattributed'), 0, ${outcome === "delivered" ? 1 : 0}, ${outcome === "declined" ? 1 : 0}, max(steered.started_at)
    FROM (${steers}) steer CROSS JOIN audit_violations steered ON steered.audit_id = steer.auditId AND steered.rule_id = steer.ruleId
    WHERE steered.logged = 0
    GROUP BY steered.session_id IS NULL, steered.repository_id, ${violationIdentity("steered")}`);
}

/**
 * Before an ended session's history goes: its place (repository and checkout), the ties it claimed, and the violations
 * its steers reached its agent for or a note declined, which read its receipts, notes and audits together.
 */
function keepSession(database: RerailDatabase, session: string): void {
  database.run(sql`INSERT INTO kept_sessions (session_id, repository_id, checkout_path, steers, removed)
    SELECT session_id, repository_id, ${KEPT_CHECKOUT}, 0, 0 FROM sessions WHERE session_id = ${session}
    ON CONFLICT (session_id) DO UPDATE SET repository_id = excluded.repository_id, checkout_path = excluded.checkout_path`);
  database.run(sql`INSERT INTO ${KEPT_VIOLATION_COLUMNS}
    SELECT ${session}, tied.repositoryId, ${repositoryOf(sql`${session}`)}, tied.ruleId, tied.workspaceRoot, tied.violation, 1, 1,
      min(tied.logged), 0, 0, max(tied.startedAt)
    FROM ${CLAIMED_TIES} WHERE tied.sessionId = ${session}
    GROUP BY tied.repositoryId, tied.violation`);
  keepSteered(database, session, "delivered", deliveredSteersOf(sql`${session}`));
  keepSteered(database, session, "declined", declinedSteersOf(sql`${session}`));
}

const ADD_RULE_COUNTS = sql`ON CONFLICT DO UPDATE SET audits = audits + excluded.audits, steers = steers + excluded.steers`;

/** Before a batch of `events` rows goes: the steers its receipts carried, in all and per rule (`steerTotal`, `steersByRule`). */
function keepEvents(database: RerailDatabase, rowids: readonly number[]): void {
  const batch = listed(rowids);
  database.run(sql`UPDATE kept_sessions SET steers = steers + ${steerTotal(sql`${events.sessionId} = kept_sessions.session_id AND ${events}.rowid IN ${batch}`)}
    WHERE session_id IN (SELECT session_id FROM ${events} WHERE rowid IN ${batch})`);
  database.run(sql`INSERT INTO kept_rule_counts (repository_id, workspace_root, rule_id, audits, steers)
    SELECT kept.repository_id, kept.checkout_path, rule.value, 0, count(DISTINCT ${events.sequence})
    FROM ${events} JOIN kept_sessions kept ON kept.session_id = ${events.sessionId}, ${receiptRules(sql`json_valid(${events.payloadJson})`)}
    WHERE ${events}.rowid IN ${batch} AND ${events.kind} = 'steering-delivered' AND ${RULE_NAMED}
    GROUP BY ${events.sessionId}, rule.value
    ${ADD_RULE_COUNTS}`);
}

/** The repository a row of an audit `owner` (a session, or none) counts in: the session's, or the audit's own. */
const ownerRepository = (session: string, repository: string): SQL =>
  sql.raw(`CASE WHEN ${session} IS NULL THEN ${repository} ELSE coalesce((SELECT repository_id FROM sessions WHERE session_id = ${session}),
    (SELECT repository_id FROM kept_sessions WHERE session_id = ${session})) END`);

/** Before a batch of audits goes: per rule, the audits that evaluated it, and every violation of their findings. */
function keepAuditCounts(database: RerailDatabase, audits: SQL): void {
  database.run(sql`INSERT INTO kept_rule_counts (repository_id, workspace_root, rule_id, audits, steers)
    SELECT ${ownerRepository("uses.session_id", "uses.repository_id")}, audit.workspace_root, rules.rule_id, count(*), 0
    FROM audits audit JOIN audit_rule_set_uses uses ON uses.audit_id = audit.audit_id
    JOIN audit_rule_set_rules rules ON rules.rule_set_id = uses.rule_set_id
    WHERE audit.audit_id IN ${audits}
    GROUP BY uses.session_id, uses.repository_id, audit.workspace_root, rules.rule_id
    ${ADD_RULE_COUNTS}`);
  database.run(sql`INSERT INTO ${KEPT_VIOLATION_COLUMNS}
    SELECT found.session_id, ${ownerRepository("found.session_id", "found.repository_id")}, NULL, found.rule_id, found.workspace_root,
      ${violationIdentity("found")}, 0, max(found.attribution IS NOT 'unattributed'),
      coalesce(min(CASE WHEN found.attribution IS NOT 'unattributed' THEN found.logged END), 1), 0, 0, max(found.started_at)
    FROM audit_violations found WHERE found.audit_id IN ${audits}
    GROUP BY found.session_id, found.repository_id, ${violationIdentity("found")}`);
}

/**
 * Before a batch of audits goes, for those no session owns: each session that claimed one of their ties, and the
 * violations of them its steers reached or a note declined.
 */
function keepTies(database: RerailDatabase, audits: SQL): void {
  const ties = sql`(SELECT audit_id FROM audits WHERE audit_id IN ${audits} AND session_id IS NULL)`;
  database.run(sql`INSERT INTO ${KEPT_VIOLATION_COLUMNS}
    SELECT claim.session_id, tied.repository_id, ${repositoryOf(sql`claim.session_id`)}, tied.rule_id, tied.workspace_root,
      ${violationIdentity("tied")}, 1, 1, min(tied.logged), 0, 0, max(tied.started_at)
    FROM audit_violations tied JOIN audit_claimants claim ON claim.audit_id = tied.audit_id
    WHERE tied.audit_id IN ${ties} AND tied.session_id IS NULL AND tied.attribution IS NOT 'unattributed'
    GROUP BY claim.session_id, tied.repository_id, ${violationIdentity("tied")}`);
  const claimants = database.all<{ session: string }>(sql`SELECT DISTINCT session_id AS session FROM audit_claimants WHERE audit_id IN ${ties}`);
  for (const { session } of claimants) {
    keepSteered(database, session, "delivered", sql`SELECT * FROM (${deliveredSteersOf(sql`${session}`)}) WHERE auditId IN ${ties}`);
    keepSteered(database, session, "declined", sql`SELECT * FROM (${declinedSteersOf(sql`${session}`)}) WHERE auditId IN ${ties}`);
  }
}

/** Before a batch of audits goes (`rowids`, a session's or none's). */
function keepAudits(database: RerailDatabase, rowids: readonly number[]): void {
  const audits = sql`(SELECT audit_id FROM audits WHERE rowid IN ${listed(rowids)})`;
  keepAuditCounts(database, audits);
  keepTies(database, audits);
}

/** Before an ended session's row goes, last: it now counts as a session by its kept row (`keptSessionTotals`). */
function keepSessionRow(database: RerailDatabase, session: string): void {
  database.run(sql`UPDATE kept_sessions SET removed = 1 WHERE session_id = ${session}`);
}

/** The keeper the daemon's upkeep runs with. */
export const historyKeeper: HistoryKeeper = {
  keep(database: RerailDatabase, removal: HistoryRemoval): void {
    if ("rowids" in removal) (removal.kind === "events" ? keepEvents : keepAudits)(database, removal.rowids);
    else (removal.kind === "session" ? keepSession : keepSessionRow)(database, removal.session);
  },
};
