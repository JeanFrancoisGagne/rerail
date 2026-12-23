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
import { CLAIMED_TIES, declinedSteersOf, deliveredSteersIn, deliveredSteersOf, receiptRules, RULE_NAMED, steerTotal } from "../runtime/session-store.js";

/** The rows of `rowids`, a batch the upkeep removes, as a list to test a rowid against. */
const listed = (rowids: readonly number[]): SQL => sql`(SELECT value FROM json_each(${JSON.stringify(rowids)}))`;

/** A tie's claimant can have gone before the audit. Its repository still scopes the tie. */
const repositoryOf = (session: SQL): SQL => sql`coalesce((SELECT repository_id FROM sessions WHERE session_id = ${session}),
  (SELECT repository_id FROM kept_sessions WHERE checkout_path IS NULL AND part = kept_part(${session})
    AND ${session} IN (SELECT value FROM json_each(kept_members(session_ids)))))`;

/** Each checkout `sessionInCheckout` matches, and one NULL for reads without a checkout. UNION counts each once. */
const sessionPlaces = (session: string): SQL => sql`
  SELECT NULL AS checkout_path
  UNION SELECT coalesce(checkout_path,
    (SELECT c.checkout_path FROM checkouts c WHERE coalesce(canonical_cwd, cwd) = c.checkout_path
      OR substr(coalesce(canonical_cwd, cwd), 1, length(c.checkout_path) + 1) IN (c.checkout_path || '/', c.checkout_path || '\\')
      ORDER BY length(c.checkout_path) DESC LIMIT 1)) FROM sessions WHERE session_id = ${session}
  UNION SELECT workspace_root FROM audits WHERE session_id = ${session} AND origin = 'ongoing'
  UNION SELECT a.workspace_root FROM audit_claimants c JOIN audits a ON a.audit_id = c.audit_id
    WHERE c.session_id = ${session} AND a.session_id IS NULL AND a.origin = 'ongoing'`;

/** Keep membership before its evidence goes, including a live claimant whose audit is about to disappear. */
function keepPlaces(database: RerailDatabase, session: string, places: SQL, ended: boolean): void {
  database.run(sql`INSERT INTO kept_sessions (repository_id, checkout_path, part, sessions, session_ids, steers)
    SELECT s.repository_id, p.checkout_path, kept_part(s.session_id), 1, kept_pack(json_array(s.session_id)), 0
    FROM sessions s CROSS JOIN (${places}) p WHERE s.session_id = ${session} ${ended ? sql`AND s.ended_at IS NOT NULL` : sql``}
    ON CONFLICT DO UPDATE SET sessions = sessions + 1, session_ids = kept_union(session_ids, excluded.session_ids)
    WHERE ${session} NOT IN (SELECT value FROM json_each(kept_members(session_ids)))`);
}

/** Fold the batch once per place and outcome. No row or index key per session, claimant, receipt or finding. */
function keepFindings(database: RerailDatabase, findings: SQL): void {
  database.run(sql`WITH found (session_id, repository_id, session_repository_id, rule_id, workspace_root, violation,
      claimed, attributed, logged, delivered, declined, last_seen_at) AS (${findings}),
    parts AS (
      SELECT found.*, kept_part(violation) AS part FROM found
      UNION ALL SELECT found.*, kept_part(session_id) FROM found WHERE session_id IS NOT NULL
    )
    INSERT INTO kept_violations (part, session_ids, repository_id, session_repository_id, rule_id, workspace_root, violations,
      claimed, attributed, logged, delivered, declined, last_seen_at)
    SELECT part, kept_pack(json_group_array(DISTINCT session_id) FILTER (WHERE session_id IS NOT NULL AND kept_part(session_id) = part)),
      repository_id, session_repository_id, rule_id, workspace_root,
      kept_pack(json_group_array(DISTINCT violation) FILTER (WHERE kept_part(violation) = part)),
      claimed, attributed, logged, delivered, declined, max(last_seen_at)
    FROM parts GROUP BY part, repository_id, session_repository_id, rule_id, workspace_root, claimed, attributed, logged, delivered, declined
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
  keepPlaces(database, session, sessionPlaces(session), true);
  keepFindings(database, sql`
    SELECT ${session}, tied.repositoryId, ${repositoryOf(sql`${session}`)}, tied.ruleId, tied.workspaceRoot, tied.violation, 1, 1,
      min(tied.logged), 0, 0, max(tied.startedAt)
    FROM ${CLAIMED_TIES} WHERE tied.sessionId = ${session}
    GROUP BY tied.repositoryId, tied.violation`);
  keepSteered(database, session, "delivered", deliveredSteersOf(sql`${session}`));
  keepSteered(database, session, "declined", declinedSteersOf(sql`${session}`));
}

const ADD_RULE_COUNTS = sql`ON CONFLICT DO UPDATE SET audits = audits + excluded.audits, steers = steers + excluded.steers`;

/** A batch by age holds the oldest events of any sessions: each session's are kept on their own. */
function keepEvents(database: RerailDatabase, rowids: readonly number[]): void {
  const owners = database.all<{ session: string; rowids: string }>(sql`SELECT session_id AS session, json_group_array(rowid) AS rowids
    FROM ${events} WHERE rowid IN ${listed(rowids)} GROUP BY session_id`);
  for (const { session, rowids: owned } of owners) keepSessionEvents(database, session, JSON.parse(owned) as number[]);
}

/**
 * Count a session's receipts in each of its places, even after a tie's audit went. A session that stays (open, resumed,
 * or ended within the window) becomes a member of its places first. Its later receipts no longer place the steers
 * these delivered, nor the audits its notes declined (`LAST_STEER_SENT`), so both are kept while the receipts are there.
 */
function keepSessionEvents(database: RerailDatabase, session: string, rowids: readonly number[]): void {
  keepPlaces(database, session, sessionPlaces(session), false);
  const batch = listed(rowids);
  const places = sql`part = kept_part(${session}) AND ${session} IN (SELECT value FROM json_each(kept_members(session_ids)))`;
  database.run(sql`UPDATE kept_sessions SET steers = steers + ${steerTotal(sql`${events}.rowid IN ${batch}`)} WHERE ${places}`);
  database.run(sql`INSERT INTO kept_rule_counts (repository_id, workspace_root, rule_id, audits, steers)
    SELECT kept.repository_id, kept.checkout_path, rule.value, 0, count(DISTINCT ${events.sequence})
    FROM kept_sessions kept CROSS JOIN ${events}, ${receiptRules(sql`json_valid(${events.payloadJson})`)}
    WHERE ${places} AND ${events}.rowid IN ${batch} AND ${events.kind} = 'steering-delivered' AND ${RULE_NAMED}
    GROUP BY kept.place, rule.value
    ${ADD_RULE_COUNTS}`);
  const receipts = sql`${events}.rowid IN ${batch} AND ${events.kind} = 'steering-delivered'`;
  if (database.get(sql`SELECT 1 FROM ${events} WHERE ${receipts}`) === undefined) return;
  keepSteered(database, session, "delivered", deliveredSteersIn(receipts));
  keepSteered(database, session, "declined", declinedSteersOf(sql`${session}`));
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
    keepPlaces(database, session, sql`SELECT DISTINCT a.workspace_root AS checkout_path FROM audits a
      JOIN audit_claimants c ON c.audit_id = a.audit_id WHERE c.session_id = ${session} AND a.origin = 'ongoing' AND a.audit_id IN ${ties}`, false);
    keepSteered(database, session, "delivered", sql`SELECT * FROM (${deliveredSteersOf(sql`${session}`)}) WHERE auditId IN ${ties}`);
    keepSteered(database, session, "declined", sql`SELECT * FROM (${declinedSteersOf(sql`${session}`)}) WHERE auditId IN ${ties}`);
  }
}

/**
 * Before the audits of sessions that stay go: each session keeps the places those audits gave it, and the steers its
 * receipts and notes placed on them.
 */
function keepOwners(database: RerailDatabase, audits: SQL): void {
  const owners = database.all<{ session: string }>(sql`SELECT DISTINCT audit.session_id AS session FROM audits audit
    JOIN sessions owner ON owner.session_id = audit.session_id WHERE audit.audit_id IN ${audits}`);
  for (const { session } of owners) {
    keepPlaces(database, session, sessionPlaces(session), false);
    keepSteered(database, session, "delivered", sql`SELECT * FROM (${deliveredSteersOf(sql`${session}`)}) WHERE auditId IN ${audits}`);
    keepSteered(database, session, "declined", sql`SELECT * FROM (${declinedSteersOf(sql`${session}`)}) WHERE auditId IN ${audits}`);
  }
}

/** Before a batch of audits goes (`rowids`, of sessions, ended or not, or of none). */
function keepAudits(database: RerailDatabase, rowids: readonly number[]): void {
  const audits = sql`(SELECT audit_id FROM audits WHERE rowid IN ${listed(rowids)})`;
  keepOwners(database, audits);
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
