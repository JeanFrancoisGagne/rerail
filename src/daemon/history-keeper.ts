/**
 * What Since install counts of rows the upkeep removes. Each write runs in the transaction that removes the rows,
 * before they go. Count receipts and audits by addition, sessions and violations by distinct membership. A new
 * sighting or a second claimant can add a session without adding a violation (decision 0793).
 */
import { sql, type SQL } from "drizzle-orm";
import { violationIdentity } from "../engine/storage/audit-history.js";
import type { RerailDatabase } from "../engine/storage/database.js";
import type { HistoryKeeper, HistoryRemoval } from "../engine/storage/retention/history-retention.js";
import { registerKeptSets } from "../engine/storage/retention/kept-history.js";
import { events } from "../engine/storage/schema.js";
import { CLAIMED_TIES, declinedSteersOf, deliveredSteersOf, receiptRules, RULE_NAMED, steerTotal } from "../runtime/session-store.js";

/** The rows of `rowids`, a batch the upkeep removes, as a list to test a rowid against. */
const listed = (rowids: readonly number[]): SQL => sql`(SELECT value FROM json_each(${JSON.stringify(rowids)}))`;

/** A tie's claimant can have gone before the audit. Its repository still scopes the tie. */
const repositoryOf = (session: SQL): SQL => sql`coalesce((SELECT repository_id FROM sessions WHERE session_id = ${session}),
  (SELECT repository_id FROM kept_sessions WHERE ${session} IN (SELECT value FROM json_each(kept_members(session_ids)))))`;

/**
 * The checkout a session counts in, kept with it (`sessionInCheckout`): its recorded checkout; else the deepest recorded
 * checkout holding its folder; else where its last ongoing audit ran.
 */
const KEPT_CHECKOUT = sql`coalesce(checkout_path,
  (SELECT c.checkout_path FROM checkouts c WHERE coalesce(canonical_cwd, cwd) = c.checkout_path
    OR substr(coalesce(canonical_cwd, cwd), 1, length(c.checkout_path) + 1) IN (c.checkout_path || '/', c.checkout_path || '\\')
    ORDER BY length(c.checkout_path) DESC LIMIT 1),
  (SELECT a.workspace_root FROM audits a WHERE a.session_id = sessions.session_id AND a.origin = 'ongoing' ORDER BY a.started_at DESC LIMIT 1))`;

/** Fold the batch once per place and outcome. No row or index key per session, claimant, receipt or finding. */
function keepFindings(database: RerailDatabase, findings: SQL): void {
  database.run(sql`WITH found (session_id, repository_id, session_repository_id, rule_id, workspace_root, violation,
      claimed, attributed, logged, delivered, declined, last_seen_at) AS (${findings})
    INSERT INTO kept_violations (session_ids, repository_id, session_repository_id, rule_id, workspace_root, violations,
      claimed, attributed, logged, delivered, declined, last_seen_at)
    SELECT kept_pack(json_group_array(DISTINCT session_id) FILTER (WHERE session_id IS NOT NULL)),
      repository_id, session_repository_id, rule_id, workspace_root, kept_pack(json_group_array(DISTINCT violation)),
      claimed, attributed, logged, delivered, declined, max(last_seen_at)
    FROM found GROUP BY repository_id, session_repository_id, rule_id, workspace_root, claimed, attributed, logged, delivered, declined
    ON CONFLICT DO UPDATE SET session_ids = kept_union(session_ids, excluded.session_ids),
      violations = kept_union(violations, excluded.violations), last_seen_at = max(last_seen_at, excluded.last_seen_at)`);
}

/** The violations `steers` (audit and rule) steered for a session, including the ties it claimed. */
function keepSteered(database: RerailDatabase, session: string, outcome: "delivered" | "declined", steers: SQL): void {
  const repository = repositoryOf(sql`${session}`);
  keepFindings(database, sql`
    SELECT ${session}, CASE WHEN steered.session_id IS NULL THEN steered.repository_id ELSE ${repository} END, ${repository},
      steered.rule_id, steered.workspace_root, ${violationIdentity("steered")}, steered.session_id IS NULL,
      max(steered.attribution IS NOT 'unattributed'), 0, ${outcome === "delivered" ? 1 : 0}, ${outcome === "declined" ? 1 : 0}, max(steered.started_at)
    FROM (${steers}) steer CROSS JOIN audit_violations steered ON steered.audit_id = steer.auditId AND steered.rule_id = steer.ruleId
    WHERE steered.logged = 0
    GROUP BY steered.session_id IS NULL, steered.repository_id, ${violationIdentity("steered")}`);
}

/** Count a session once, even on resumption. Until its row goes the live count takes precedence (`keptSessionTotals`). */
function keepSession(database: RerailDatabase, session: string): void {
  database.run(sql`INSERT INTO kept_sessions (repository_id, checkout_path, sessions, session_ids, steers)
    SELECT repository_id, ${KEPT_CHECKOUT}, 1, kept_pack(json_array(session_id)), 0 FROM sessions
    WHERE session_id = ${session} AND ended_at IS NOT NULL
    ON CONFLICT DO UPDATE SET sessions = sessions + 1, session_ids = kept_union(session_ids, excluded.session_ids)
    WHERE ${session} NOT IN (SELECT value FROM json_each(kept_members(session_ids)))`);
  keepFindings(database, sql`
    SELECT ${session}, tied.repositoryId, ${repositoryOf(sql`${session}`)}, tied.ruleId, tied.workspaceRoot, tied.violation, 1, 1,
      min(tied.logged), 0, 0, max(tied.startedAt)
    FROM ${CLAIMED_TIES} WHERE tied.sessionId = ${session}
    GROUP BY tied.repositoryId, tied.violation`);
  keepSteered(database, session, "delivered", deliveredSteersOf(sql`${session}`));
  keepSteered(database, session, "declined", declinedSteersOf(sql`${session}`));
}

const ADD_RULE_COUNTS = sql`ON CONFLICT DO UPDATE SET audits = audits + excluded.audits, steers = steers + excluded.steers`;

/** A batch belongs to one session, whose audits still supply the checkout when the receipt itself cannot. */
function keepEvents(database: RerailDatabase, rowids: readonly number[]): void {
  const batch = listed(rowids);
  const owner = sql`(SELECT session_id FROM events WHERE rowid = ${rowids[0]})`;
  database.run(sql`UPDATE kept_sessions SET steers = steers + ${steerTotal(sql`${events}.rowid IN ${batch}`)}
    WHERE place = (SELECT json_array(repository_id, ${KEPT_CHECKOUT}) FROM sessions WHERE session_id = ${owner})`);
  database.run(sql`INSERT INTO kept_rule_counts (repository_id, workspace_root, rule_id, audits, steers)
    SELECT sessions.repository_id, ${KEPT_CHECKOUT}, rule.value, 0, count(DISTINCT ${events.sequence})
    FROM ${events} JOIN sessions ON sessions.session_id = ${events.sessionId}, ${receiptRules(sql`json_valid(${events.payloadJson})`)}
    WHERE ${events}.rowid IN ${batch} AND ${events.kind} = 'steering-delivered' AND ${RULE_NAMED}
    GROUP BY ${events.sessionId}, rule.value
    ${ADD_RULE_COUNTS}`);
}

/** The repository a row of an audit counts in: the session's, or the audit's own. */
const ownerRepository = (session: string, repository: string): SQL =>
  sql`CASE WHEN ${sql.raw(session)} IS NULL THEN ${sql.raw(repository)} ELSE ${repositoryOf(sql.raw(session))} END`;

/** Before a batch of audits goes: per rule, the audits that evaluated it, and the distinct violations and sessions. */
function keepAuditCounts(database: RerailDatabase, audits: SQL): void {
  database.run(sql`INSERT INTO kept_rule_counts (repository_id, workspace_root, rule_id, audits, steers)
    SELECT ${ownerRepository("uses.session_id", "uses.repository_id")}, audit.workspace_root, rules.rule_id, count(*), 0
    FROM audits audit JOIN audit_rule_set_uses uses ON uses.audit_id = audit.audit_id
    JOIN audit_rule_set_rules rules ON rules.rule_set_id = uses.rule_set_id
    WHERE audit.audit_id IN ${audits}
    GROUP BY uses.session_id, uses.repository_id, audit.workspace_root, rules.rule_id
    ${ADD_RULE_COUNTS}`);
  keepFindings(database, sql`
    SELECT found.session_id, ${ownerRepository("found.session_id", "found.repository_id")}, NULL, found.rule_id, found.workspace_root,
      ${violationIdentity("found")}, 0, max(found.attribution IS NOT 'unattributed'),
      coalesce(min(CASE WHEN found.attribution IS NOT 'unattributed' THEN found.logged END), 1), 0, 0, max(found.started_at)
    FROM audit_violations found WHERE found.audit_id IN ${audits}
    GROUP BY found.session_id, found.repository_id, ${violationIdentity("found")}`);
}

/** Before a batch of repository audits goes, keep each tie's claimants and the steers they received or declined. */
function keepTies(database: RerailDatabase, audits: SQL): void {
  const ties = sql`(SELECT audit_id FROM audits WHERE audit_id IN ${audits} AND session_id IS NULL)`;
  keepFindings(database, sql`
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

/** The keeper the daemon's upkeep runs with. */
export const historyKeeper: HistoryKeeper = {
  keep(database: RerailDatabase, removal: HistoryRemoval): void {
    registerKeptSets(database.$client);
    if (removal.kind === "session") keepSession(database, removal.session);
    else (removal.kind === "events" ? keepEvents : keepAudits)(database, removal.rowids);
  },
};
