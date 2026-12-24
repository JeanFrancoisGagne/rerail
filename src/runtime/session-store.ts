import { createHash, randomUUID } from "node:crypto";
import { readdirSync, readFileSync, rmSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { deserialize, serialize } from "node:v8";
import { and, asc, count, desc, eq, gt, gte, inArray, isNull, lt, ne, or, sql, type SQL } from "drizzle-orm";
import { z } from "zod";
import type { AdapterSession, AgentRef, RerailHost } from "../engine/adapter-contract.js";
import type { ViolationHistoryOutcomeFilter, ViolationHistoryQuery } from "../engine/audit/audit-store.js";
import type { DiscoveryGap, DiscoveryPendingBoundary, IgnoredEdit } from "../engine/code-rule/code-rule-bridge.js";
import type { IgnoreRulesChange } from "../engine/code-rule/ignore-rule-files.js";
import { loadRuleCatalog } from "../engine/catalog/rule-catalog.js";
import { isWorktreePack, WORKTREE_PACK_ID } from "../engine/catalog/worktree-pack.js";
import { sessionRuleCatalog } from "../engine/catalog/packs-file/checkout-packs.js";
import { filterRecordedRulesForCheckout } from "../engine/catalog/repository-rules/branch-rule-visibility.js";
import { ruleFilesRecordedFor } from "../engine/catalog/repository-rules/recorded-rules.js";
import { LazyReadonlyRerailDatabase, openRerailDatabase, type OpenReader, type RerailDatabase } from "../engine/storage/database.js";
import { decodeCursor, encodeCursor } from "../engine/storage/page-cursor.js";
import { borrowConnection, flushRecordWrites, openRecordWriter, type BorrowedConnection, type RecordWrite, type RecordWriter } from "../engine/storage/record-writes.js";
import { nameOnce, type StoredListLog } from "../engine/storage/stored-list.js";
import { ruleConfigurationSignature } from "../engine/catalog/rule-configuration.js";
import type { RuleCatalog } from "../engine/catalog/repository-model.js";
import { auditClaimants, audits, auditViolations, checkouts, events, inRepositories, ownedByRepository, ruleViolationRollup, sessions, steerFeedback, workLinks, type WorkLinkRow } from "../engine/storage/schema.js";
import { violationIdentity } from "../engine/storage/audit-history.js";
import { activityKey, receiptSize, SESSION_INTERVAL } from "../engine/storage/session-history.js";
import { KeptActivity, receiptsAbove, type Above, type KeptPart } from "../engine/audit/kept-activity.js";
import { stableJsonText } from "../engine/stable-json.js";
import { scrubSecrets } from "../engine/secret-scrub.js";
import type { DroppedEvents, LostEvent, LostEvents } from "./session-state.js";
import { eventNumbersBehindRemotes, keepEventNumbersPastRemotes } from "./remote-cursors.js";
import { SteerReceiptSchema, type SteerReceipt } from "./event-protocol.js";
import { payloadText } from "../engine/storage/damage/event-payload.js";
import { conflictFooter, type ConflictFooter } from "./merge-assist/notes.js";
import { mergeAssistExperimentEnabled } from "../engine/experimental-features.js";
import { physicalPath, withinCheckout } from "../engine/catalog/checkout-control.js";
import { checkoutAccepted, lookupCheckout } from "../engine/catalog/repository-registry.js";

/** The events that wait for the session's code-rule evaluator: a tool call, its result and a turn's end. */
export type CodeRulesPendingBoundary = "call" | "result" | "turn-end";

export interface SessionEvent {
  sessionId: string;
  kind: string;
  payload: unknown;
  eventId?: string;
  observedAt?: number;
}

export interface StoredSessionSummary {
  sessionId: string;
  host: AdapterSession["host"];
  cwd: string;
  /** Repository key the session ran in; null when the recorder had no repository to attribute it to. */
  repositoryId: string | null;
  startedAt: number;
  endedAt: number | null;
  eventCount: number;
  /** The agent whose command started the session (its lineage, `AdapterSession.dispatchedBy`); null where none was told. */
  dispatchedBy: AgentRef | null;
}

/** The `sessions` columns of `session`'s lineage; none where its adapter did not tell it, so a write keeps the row's. */
function dispatchedColumns(session: AdapterSession): Pick<typeof sessions.$inferInsert, "dispatchedBySessionId" | "dispatchedByAgentId"> {
  const by = session.dispatchedBy;
  return by === undefined ? {} : { dispatchedBySessionId: by.sessionId, dispatchedByAgentId: by.agentId ?? null };
}

/** A session row's lineage columns as the agent they name; null for none. */
function dispatchedRef(sessionId: string | null, agentId: string | null): AgentRef | null {
  if (sessionId === null) return null;
  return agentId === null ? { sessionId } : { sessionId, agentId };
}

/** A session as a surface drawn ahead of time reads it (`SqliteSessionReader.drawnSessions`). */
export interface DrawnSession extends Pick<StoredSessionSummary, "sessionId" | "cwd" | "endedAt"> {
  /** When its latest event was observed; when it started, for a session with none. */
  lastActiveAt: number;
}

export interface SessionEventRecord {
  sequence: number;
  sessionId: string;
  eventId: string;
  kind: string;
  observedAt: number;
  /**
   * The stable JSON form of the payload; `{ "encoding": "node:v8" }` when it was not JSON-representable, and null where
   * the stored text is no JSON.
   */
  payload: unknown;
}

export interface SessionEventQuery {
  /** Return events with a sequence strictly greater than this value. */
  after?: number;
  /** Return the last `limit` events with a sequence strictly less than this value, still in sequence order. */
  before?: number;
  limit?: number;
}

/** What a session's whole transcript says it missed (`SqliteSessionReader.gaps`). */
export interface SessionGaps {
  droppedEvents: number;
  /** Events Rerail recorded whose rows a power cut or an operating system crash took (`events-lost` counts). */
  lostEvents: number;
  uncheckedBoundaries: number;
  codeRulesPendingBoundaries: number;
  /** Tool edits of files no rule checked because Git ignores them (`ignored-edit`). */
  ignoredEdits: number;
  /** Changes seen during the session that make Git's ignore rules ignore more (`ignore-rules-changed`). */
  ignoreRuleChanges: number;
  /** The places the session's walks could not check that its record holds, each once (`source-discovery-gap`). */
  discoveryGaps: number;
  /** The walks met more such places than the record takes (`DiscoveryGap.more`): `discoveryGaps` holds the first of them. */
  discoveryGapsMore: boolean;
}

/** A `source-discovery-gap` event's payload, as `recordDiscoveryGap` writes it. */
const discoveryGapPayloadSchema = z.object({ boundary: z.string(), path: z.string().optional(), reason: z.string() });

/** A place a session's walks could not check (`source-discovery-gap`), and when it was first met. */
export type DiscoveryGapRecord = z.infer<typeof discoveryGapPayloadSchema> & { readonly observedAt: number };

/** The id of the one record that says the walks met more places than the record takes (`DiscoveryGap.more`): no place. */
const MORE_DISCOVERY_GAPS_EVENT = "source-discovery-gap:more";
/** A record of lost events (`recordLostEvents`): its kind, and its id, the start of one before its stretch's last event. */
const LOST_EVENTS_KIND = "events-lost";
const LOST_EVENTS_ID = `${LOST_EVENTS_KIND}:`;
/** How long before it was made a declared claim reaches (`declaredWriters`): a program declares what it has just written. */
const DECLARED_LOOKBACK_MS = 60_000;

const NO_GAPS: SessionGaps = {
  droppedEvents: 0, lostEvents: 0, uncheckedBoundaries: 0, codeRulesPendingBoundaries: 0, ignoredEdits: 0, ignoreRuleChanges: 0, discoveryGaps: 0, discoveryGapsMore: false,
};

/** A coding agent's note on a steer it declined (`rerail feedback`), with the audit whose steer it was. */
export interface DeclineNote {
  ruleId: string;
  /** The one line the agent gave the person. */
  reason: string;
  recordedAt: number;
  /** The audit that steered the rule's violations the agent declined (`declinedAudit`); null when none did. */
  auditId: string | null;
}

/** A rule's delivered violations in a range (`SqliteSessionReader.deliveredByRule`). */
export interface DeliveredViolations {
  /** Violations a steer reached the coding agent for. */
  delivered: number;
  /** Of those, the ones of a steer the coding agent declined (`SqliteSessionReader.declinedByRule`). */
  alsoDeclined: number;
}

/** The steers a session's coding agent declined (`SqliteSessionReader.declines`). */
export interface SessionDeclines {
  /** Steered violations of a declined steer: its audit's violations of the rule, each counted once however many notes name it. */
  violations: number;
  /** Oldest first. */
  notes: DeclineNote[];
}

/**
 * Each rule a stored receipt (the outer `events` row) names, as `rule.value`, where `RULE_NAMED` holds: the strings of
 * its `ruleIds` list. `json_each` over the field's path reads a `ruleIds` that is no list as items with no index, which
 * name no rule, where over the field's value it would raise on one that is a string. `valid` is `readPastDamage`'s
 * test: a receipt whose text is no JSON names none.
 */
const receiptRules = (valid: SQL) => sql`json_each(CASE WHEN ${valid} THEN ${events.payloadJson} ELSE '{}' END, '$.ruleIds') rule`;
const RULE_NAMED = sql`typeof(rule.key) = 'integer' AND rule.type = 'text'`;

/**
 * When a steer of the rule of the `steer_feedback` row aliased `note` last reached the coding agent of the note's
 * session at or before the note: the latest receipt (`steering-delivered`) there that names the rule, as `rerail
 * feedback` reads receipts to find the note's session. A hook records its receipt once its answer is written, before
 * the agent reads it, save one a daemon kept on disk and ended before recording (`keptReceipts`): the next daemon's
 * start records it, at that start's time, so a note written in between is bounded by the receipt before it. Null when
 * no receipt names the rule, as an older Rerail's receipts named none. It reads the rules a receipt names through
 * `receiptRules`, each receipt's text tested by `json_valid`: a read inside another query has no second read to fall
 * back on (`readPastDamage`).
 */
const LAST_STEER_SENT = sql`(
  SELECT max(${events.observedAt}) FROM ${events}, ${receiptRules(sql`json_valid(${events.payloadJson})`)}
  WHERE ${events.sessionId} = note.session_id AND ${events.kind} = 'steering-delivered'
    AND ${events.observedAt} <= note.recorded_at AND ${RULE_NAMED} AND rule.value = note.rule_id)`;

/**
 * Every finding of a tie, as a FROM clause naming each `tied` (its `seq`, `auditId`, `ruleId`, `startedAt`, `logged`,
 * `repositoryId`, and the violation it is a finding of, `violation`: `violationIdentity`). A tie's audit belongs to no session, and each session that claimed it (`audit_claimants`) was steered for
 * it, so its violations are each such session's too, as `violations_list` lists them (`CLAIMED_TIES` pairs each with
 * its sessions). They are read through the rollup's rows of no session, which leave the unattributed out, each an
 * `audit_violations_repository_key` probe, and the few violations stored without a rule through
 * `audit_violations_rule_started`. A session's claims hold every audit of its own as well, so reading them first would
 * probe one audit for each check the session ran.
 */
const TIED = sql`(
  SELECT tied.rowid AS seq, tied.audit_id AS auditId, tied.rule_id AS ruleId, tied.started_at AS startedAt, tied.logged AS logged,
    tied.repository_id AS repositoryId, tied.workspace_root AS workspaceRoot, ${violationIdentity("tied")} AS violation
  FROM ${ruleViolationRollup} shared
  CROSS JOIN ${auditViolations} tied ON tied.repository_id = shared.repository_id AND tied.rule_id = shared.rule_id
    AND tied.violation_key = shared.violation_key
  WHERE shared.session_id IS NULL AND tied.session_id IS NULL AND tied.attribution IS NOT 'unattributed'
  UNION ALL
  SELECT tied.rowid, tied.audit_id, tied.rule_id, tied.started_at, tied.logged, tied.repository_id, tied.workspace_root, ${violationIdentity("tied")}
  FROM ${auditViolations} tied
  WHERE tied.rule_id IS NULL AND tied.session_id IS NULL AND tied.attribution IS NOT 'unattributed'
) tied`;

/**
 * Every violation of a tie (`TIED`) with each session that claimed it (`sessionId`), as a FROM clause naming each
 * `tied`: once per session, however many of its agents claimed it. Read once for each use in a statement and looked
 * up by session, not once for each row, so a page of sessions, or the receipts of many, do not each read every tie again.
 */
const CLAIMED_TIES = sql`(
  SELECT DISTINCT claim.session_id AS sessionId, tied.seq AS seq, tied.auditId AS auditId, tied.ruleId AS ruleId,
    tied.startedAt AS startedAt, tied.logged AS logged, tied.repositoryId AS repositoryId, tied.workspaceRoot AS workspaceRoot, tied.violation AS violation
  FROM ${TIED} CROSS JOIN ${auditClaimants} claim ON claim.audit_id = tied.auditId
) tied`;

/**
 * In one repository's figures (`scope`), a session's violations count by their session, which the read scopes
 * already, and a tie's only when that repository recorded it, as `rules_activity` counts them (`ownedByRepository`):
 * a session of the repository can claim a tie another repository recorded. `violation` names an `audit_violations` row.
 * Placing a receipt or a note reads every tie its session claimed, as it happened; this decides only what it counts.
 */
type Scope = string | readonly string[] | undefined;
const counted = (violation: "steered" | "violation", scope: Scope) => (scope === undefined ? sql`1 = 1`
  : sql`(${sql.raw(violation)}.session_id IS NOT NULL OR ${ownedByRepository(sql.raw(`${violation}.session_id`), sql.raw(`${violation}.repository_id`), scope)})`);

/**
 * The findings of `session`, as a FROM clause naming each `found` (its `violation`, `logged` and `shared`): those of its
 * own audits, and those of the ties it claimed (`CLAIMED_TIES`) in `scope` (`counted`). `shared` is a finding of a tie
 * another session claimed too. A session's figures count violations (`violationIdentity`, decision 0793), so each
 * counts once however many findings of it the session holds.
 */
const sessionFindings = (session: SQL, scope: Scope, checkout?: string) => sql`(
  SELECT ${violationIdentity("own")} AS violation, own.logged AS logged, 0 AS shared
  FROM ${auditViolations} own
  WHERE own.session_id = ${session}${checkout === undefined ? sql`` : sql` AND own.workspace_root = ${checkout}`}
  UNION ALL
  SELECT tied.violation, tied.logged, EXISTS (
    SELECT 1 FROM ${auditClaimants} other WHERE other.audit_id = tied.auditId AND other.session_id <> ${session})
  FROM page_ties tied WHERE tied.sessionId = ${session}
    AND ${scope === undefined ? sql`1 = 1` : inRepositories(sql`tied.repositoryId`, scope)}${checkout === undefined ? sql`` : sql` AND tied.workspaceRoot = ${checkout}`}
) found`;

/**
 * How many steers the receipts (`steering-delivered`) `where` selects carried to a coding agent, as the status line
 * counts them (`steeringCount`): one for each rule a receipt names, and one for a receipt naming none. A receipt whose
 * text is no JSON counts none. Steers are events, not violations: one unfixed violation steered at three edits is three
 * steers (decision 0793).
 */
const steerTotal = (where: SQL) => sql`(
  SELECT coalesce(sum(${sql.raw(receiptSize("events.payload_json"))}), 0)
  FROM ${events} WHERE ${where})`;

// A checkout includes receipts from every session that belongs to it, not just those opened there.
function steerOwners(scope: Scope, checkout: string | undefined, evidence: SQL): SQL {
  const key = checkout === undefined ? "" : `:${checkout}`;
  const repository = scope === undefined ? undefined : inRepositories(sql`repository_id`, scope);
  return sql`SELECT session_id FROM steer_sessions WHERE ${and(sql`checkout_key = ${key}`, repository, evidence)}`;
}

function receiptsSince(since: number, scope: Scope, checkout?: string): SQL {
  const range = sql`${events.kind} = 'steering-delivered' AND ${events.observedAt} >= ${since}`;
  if (scope === undefined && checkout === undefined) return range;
  const owners = steerOwners(scope, checkout, sql`last_receipt_interval >= ${intervalOf(since)}`);
  return sql`${events.sessionId} IN (${owners}) AND ${range}`;
}

/** How many violations of `session`'s findings (`sessionFindings`) `where` holds of some finding. */
const sessionViolationCount = (session: SQL, scope: Scope, where: SQL = sql`1 = 1`, checkout?: string) => sql`(
  SELECT count(DISTINCT found.violation) FROM ${sessionFindings(session, scope, checkout)} WHERE ${where})`;

/**
 * The audit whose steer the `steer_feedback` row aliased `note` declined. A note keeps no audit, so the session's
 * receipts place it: it answers the last steer of its rule that reached the agent before it ({@link LAST_STEER_SENT}),
 * read as the latest audit of the note's session, or of a tie it claimed (`CLAIMED_TIES`), to report the rule's
 * violations steered (`logged = 0`) and finish by then, since an audit finishes before its steer goes out. A check
 * still running when that steer reached the agent, or finished after it, takes no note. With no receipt naming the
 * rule, the note's own time bounds the finish. Null when no audit did. The session's own and its ties are read apart,
 * each its latest, and the later of the two wins. The `+` keeps SQLite off `audit_violations_rule_started`, which
 * reads the rule's violations in every session: it walks the session's own back from the note
 * (`audit_violations_session_started`), probes each row's audit by its key, and stops at the first that finished in
 * time. Two audits that start at the same moment are told apart by rowid, the later row first: the index already
 * orders equal times by rowid, so the tie-break needs no sort.
 */
const declinedAudit = (ties: SQL) => sql`(
  SELECT auditId FROM (
    SELECT * FROM (
      SELECT steered.audit_id AS auditId, steered.started_at AS startedAt, steered.rowid AS seq FROM ${auditViolations} steered, ${audits} audit
      WHERE steered.session_id = note.session_id AND +steered.rule_id = note.rule_id
        AND steered.logged = 0 AND steered.started_at <= note.recorded_at
        AND audit.audit_id = steered.audit_id AND audit.finished_at <= coalesce(${LAST_STEER_SENT}, note.recorded_at)
      ORDER BY steered.started_at DESC, steered.rowid DESC LIMIT 1)
    UNION ALL
    SELECT * FROM (
      SELECT tied.auditId, tied.startedAt, tied.seq
      FROM ${ties} CROSS JOIN ${audits} audit ON audit.audit_id = tied.auditId
      WHERE tied.sessionId = note.session_id AND tied.ruleId = note.rule_id AND tied.logged = 0 AND tied.startedAt <= note.recorded_at
        AND audit.finished_at <= coalesce(${LAST_STEER_SENT}, note.recorded_at)
      ORDER BY tied.startedAt DESC, tied.seq DESC LIMIT 1)
  ) ORDER BY startedAt DESC, seq DESC LIMIT 1)`;

const PAGE_TIES = sql`page_ties tied`;
const PAGE_DECLINED_AUDIT = declinedAudit(PAGE_TIES);

/** The `page_ties` table: each finding of a tie the claims `claims` (a FROM clause naming each `claim`) hold, by session. */
const claimedTies = (claims: SQL) => sql`page_ties AS MATERIALIZED (
      SELECT DISTINCT claim.session_id AS sessionId, tied.rowid AS seq, tied.audit_id AS auditId, tied.rule_id AS ruleId,
        tied.started_at AS startedAt, tied.logged, tied.repository_id AS repositoryId, tied.workspace_root AS workspaceRoot,
        ${violationIdentity("tied")} AS violation
      FROM ${claims}
      CROSS JOIN ${auditViolations} tied ON tied.audit_id = claim.audit_id
      -- Probe by audit id, not the session index's range of all ties.
      WHERE +tied.session_id IS NULL AND tied.attribution IS NOT 'unattributed'
    )`;

// Place a note against all ties its session claimed, including ties another repository owns. Filter
// the resulting findings afterwards. No tie of an unrelated session needs to enter this read.
function requestedTies(owners: SQL): SQL {
  return sql`requested(session_id) AS MATERIALIZED (${owners}),
    ${claimedTies(sql`requested CROSS JOIN ${auditClaimants} claim ON claim.session_id = requested.session_id`)}`;
}

/** The ties among the audits `ids` names, with each session that claimed one (`page_ties`), by the audits' keys. */
const auditTies = (ids: readonly string[]) =>
  claimedTies(sql`json_each(${JSON.stringify(ids)}) named CROSS JOIN ${auditClaimants} claim ON claim.audit_id = named.value`);

/**
 * The sessions of the scope that noted since `since` (`owners`, every noted one with none) and their notes since then
 * (`notes`). A note declines an audit that started before it (`declinedAudit`), and a range drops the findings of an
 * audit started before it (`violationsOfSteers`), so an older note counts for nothing there.
 */
function notedSince(scope: Scope, checkout: string | undefined, since: number | undefined): { owners: SQL; notes: SQL } {
  if (since === undefined) {
    const owners = steerOwners(scope, checkout, sql`last_note_interval IS NOT NULL`);
    return { owners, notes: sql`note.session_id IN (${owners})` };
  }
  const owners = steerOwners(scope, checkout, sql`last_note_interval >= ${intervalOf(since)}`);
  return { owners, notes: sql`note.session_id IN (${owners}) AND note.recorded_at >= ${since}` };
}

/**
 * The notes a steer read of the scope places (`notedSince`) and the ties of their sessions, and of the sessions with a
 * receipt since `receiptsFrom`, when given.
 */
function steerActivity(scope: Scope, checkout?: string, since?: number, receiptsFrom?: number) {
  if (scope === undefined && checkout === undefined) return { prefix: sql``, notes: sql`1 = 1`, ties: CLAIMED_TIES };
  const noted = notedSince(scope, checkout, since);
  const owners = receiptsFrom === undefined ? noted.owners
    : sql`${noted.owners} UNION ${steerOwners(scope, checkout, sql`last_receipt_interval >= ${intervalOf(receiptsFrom)}`)}`;
  return { prefix: sql`${requestedTies(owners)},`, notes: noted.notes, ties: PAGE_TIES };
}

/** Each audit and rule (`auditId`, `ruleId`) of `session` whose steer a note declined (`declinedAudit`). */
const declinedSteersOf = (session: SQL, ties: SQL) => sql`SELECT ${declinedAudit(ties)} AS auditId, note.rule_id AS ruleId FROM ${steerFeedback} note WHERE note.session_id = ${session}`;

/**
 * The violations (`violationIdentity`, decision 0793) of the steers `steers` selects (its `auditId`, `ruleId`), as a
 * FROM clause naming each `steered`'s `violation`: the findings the steer's audit recorded for its rule on Steer, an
 * `audit_violations_audit_key` probe per steer. An audit belongs to one session, or to none for a tie, so
 * `(audit_id, rule_id)` alone finds them. `CROSS JOIN` keeps the steers first: as an IN list, a compound one, SQLite
 * would read every finding and test each against the list. In one repository's figures (`scope`) a tie's count as
 * `counted` says.
 */
const violationsOfSteerSet = (steers: SQL, scope: Scope, checkout?: string) => sql`(
  SELECT ${violationIdentity("steered")} AS violation
  FROM (${steers}) steer
  CROSS JOIN ${auditViolations} steered ON steered.audit_id = steer.auditId AND steered.rule_id = steer.ruleId
  WHERE steered.logged = 0 AND ${counted("steered", scope)}${checkout === undefined ? sql`` : sql` AND steered.workspace_root = ${checkout}`})`;

/**
 * How many steered violations of `session` a note declined: those its audit reported for its rule
 * (`violationsOfSteerSet`), each once however many notes or findings name it. The session index skips other notes.
 */
const declinedViolationCount = (session: SQL, scope: Scope, ties: SQL, checkout?: string) => sql`(
  SELECT count(DISTINCT violation) FROM ${violationsOfSteerSet(declinedSteersOf(session, ties), scope, checkout)})`;

/**
 * The `declined_steers` table of a read: each audit and rule (`auditId`, `ruleId`) of a steer a note declined
 * (`declinedAudit`), once however many notes name it, or once for each session whose notes do (`sessionId`) when
 * `bySession`. `notes` scopes the notes. Notes are few, so they drive a read.
 */
const declinedSteers = (notes: SQL, ties: SQL, bySession = false) => sql`
  declined_steers AS (
    SELECT DISTINCT ${declinedAudit(ties)} AS auditId, note.rule_id AS ruleId${bySession ? sql`, note.session_id AS sessionId` : sql``}
    FROM ${steerFeedback} note WHERE ${notes}
  )`;

/**
 * The findings in range of the steers the table `steers` holds (its `auditId`, `ruleId`), as a FROM clause naming each
 * `violation` finding and its `audit`: those the steer's audit recorded for its rule on Steer, an
 * `audit_violations_audit_key` probe per steer. `CROSS JOIN` keeps that order, and the `+` keeps SQLite off
 * `audit_violations_rule_started`, which would read every finding of the rule in range. In one repository's figures
 * (`scope`) a tie's count as `counted` says. A rule's figures count the violations (`violationIdentity`) they are
 * findings of.
 */
const violationsOfSteers = (steers: string, since: number, scope: Scope, checkout?: string) => sql`
  ${sql.raw(steers)} steer
  CROSS JOIN ${auditViolations} violation ON violation.audit_id = steer.auditId AND violation.rule_id = steer.ruleId
  WHERE violation.logged = 0 AND +violation.started_at >= ${since} AND ${counted("violation", scope)}${checkout === undefined ? sql`` : sql` AND violation.workspace_root = ${checkout}`}`;

/**
 * Each audit and rule (`auditId`, `ruleId`) whose steer reached the coding agent, by the `steering-delivered` rows
 * `receipts` selects: an audit of a receipt's session, or a tie it claimed (`audit_claimants`; a tie belongs to no
 * session, and each session that claimed it was steered for it), that reported the rule's violations steered (`logged = 0`) and
 * finished at or before a receipt naming the rule, so at or before the session's latest such receipt. A receipt keeps
 * no audit, and one answer can carry the steers of several checks of a rule (two files edited before it), so it counts
 * for every audit that had finished; an older steer a newer edit of its file dropped counts too, as the mode alone
 * counted it. By finish, not start: a steer goes out once its audit has finished, and the session's next check has
 * often started by then. `valid` is `readPastDamage`'s test. A session's ties are read as `CLAIMED_TIES` reads them. The
 * answer holds each audit and rule once.
 */
const deliveredAudits = (receipts: SQL | undefined, valid: SQL, ties: SQL) => {
  const latest = sql`(
    SELECT ${events.sessionId} AS sessionId, rule.value AS ruleId, max(${events.observedAt}) AS lastAt
    FROM ${events}, ${receiptRules(valid)}
    WHERE ${receipts} AND ${RULE_NAMED}
    -- Group only the matching receipts. Ordering by session first would scan ordinary events too.
    GROUP BY +${events.sessionId}, rule.value
  ) receipt`;
  return sql`
    SELECT steered.audit_id AS auditId, steered.rule_id AS ruleId
    FROM ${latest}
    CROSS JOIN ${auditViolations} steered ON steered.session_id = receipt.sessionId AND steered.rule_id = receipt.ruleId AND steered.logged = 0
    CROSS JOIN ${audits} audit ON audit.audit_id = steered.audit_id AND audit.finished_at <= receipt.lastAt
    UNION
    SELECT tied.auditId, tied.ruleId
    FROM ${latest}
    CROSS JOIN ${ties} ON tied.sessionId = receipt.sessionId AND tied.ruleId = receipt.ruleId
    CROSS JOIN ${audits} audit ON audit.audit_id = tied.auditId
    WHERE tied.logged = 0 AND audit.finished_at <= receipt.lastAt`;
};

/** Each audit and rule of `session` whose steer reached the coding agent (`deliveredAudits`). */
const deliveredSteersOf = (session: SQL) => deliveredAudits(
  sql`${events.sessionId} = ${session} AND ${events.kind} = 'steering-delivered'`, sql`json_valid(${events.payloadJson})`, PAGE_TIES);

/**
 * How many steered violations of `session` a steer reached the coding agent for: the violations of each audit and rule
 * the session's receipts delivered (`deliveredAudits`, `violationsOfSteerSet`), each once however many steers reached
 * it. A receipt whose text is no JSON names no rule here.
 */
const deliveredViolationCount = (session: SQL, scope: Scope, checkout?: string) => sql`(
  SELECT count(DISTINCT violation) FROM ${violationsOfSteerSet(deliveredSteersOf(session), scope, checkout)})`;

/**
 * How many steered violations of `session` both counts above hold: a steer of each reached the agent, and a note
 * declined a steer of it (the same one or another). A note and a receipt each find their audit by time, apart, so a
 * declined violation is not always a delivered one. Each set of steers is read once, then their violations.
 */
const declinedDeliveredViolationCount = (session: SQL, scope: Scope, checkout?: string) => sql`(
  SELECT count(*) FROM (
    SELECT violation FROM ${violationsOfSteerSet(declinedSteersOf(session, PAGE_TIES), scope, checkout)}
    INTERSECT
    SELECT violation FROM ${violationsOfSteerSet(deliveredSteersOf(session), scope, checkout)}))`;

/**
 * Match receipts and notes using the same rule and session IDs the audit store uses to select findings: those of the
 * read's sessions that hold them (`outcomeOwned`), each placed against the ties its own session claimed (`requestedTies`).
 * Only those at or after the read's `since`, of the sessions whose newest one is in or after its interval
 * (`steer_sessions`), as a ranged rule activity reads them: a note declines an audit that started at or before it
 * (`declinedAudit`), and an audit in range finished at or after it started, so a steer that reached the agent after
 * it finished came at or after `since` too.
 */
export function violationOutcomeQuery({ outcome }: {
  outcome?: ViolationHistoryOutcomeFilter["kind"] | undefined;
}): Pick<ViolationHistoryQuery, "outcomeFilter"> {
  if (outcome === undefined) return {};
  if (outcome === "logged") return { outcomeFilter: () => ({ kind: outcome }) };
  const outcomeFilter: NonNullable<ViolationHistoryQuery["outcomeFilter"]> = (repositoryIds, { ruleId, sessionId, since }) => {
    const owned = outcomeOwned(sql`note.session_id`, repositoryIds, sessionId, sql`last_note_interval >= ${intervalOf(since)}`);
    const notes = sql`note.recorded_at >= ${since} AND ${and(owned, noteOfRule(ruleId, owned)) ?? sql`1 = 1`}`;
    const declined = sql`WITH ${requestedTies(sql`SELECT note.session_id FROM ${steerFeedback} note WHERE ${notes}`)}
      SELECT ${PAGE_DECLINED_AUDIT} AS auditId, note.rule_id AS ruleId FROM ${steerFeedback} note WHERE ${notes}`;
    if (outcome === "declined") return { kind: outcome, declined };
    const receipt = sql`last_receipt_interval >= ${intervalOf(since)}`;
    const receipts = and(eq(events.kind, "steering-delivered"), gte(events.observedAt, since),
      outcomeOwned(sql`${events.sessionId}`, repositoryIds, sessionId, receipt), ruleId === null ? undefined : sql`rule.value = ${ruleId}`);
    const ties = requestedTies(steerOwners(repositoryIds, undefined, receipt));
    return { kind: outcome, declined, delivered: sql`WITH ${ties} ${deliveredAudits(receipts, sql`json_valid(${events.payloadJson})`, PAGE_TIES)}` };
  };
  return { outcomeFilter };
}

/**
 * Whether the note or receipt of `session` is History's: of the session asked for, if any, and of a session of the
 * read's repositories that holds the `evidence` (`steerOwners`), any session for the machine.
 */
function outcomeOwned(session: SQL, repositoryIds: Scope, sessionId: string | null, evidence: SQL): SQL | undefined {
  return and(
    sessionId === null ? undefined : sql`${session} = ${sessionId}`,
    repositoryIds === undefined ? undefined : sql`${session} IN (${steerOwners(repositoryIds, undefined, evidence)})`,
  );
}

/**
 * The test that a History read's note is of `ruleId`. Where the read names its sessions (`owned`), the `+` keeps
 * SQLite off `steer_feedback_rule_recorded`, which holds the rule's notes in every repository: it seeks the named
 * sessions' notes (`steer_feedback_session`) and tests each.
 */
function noteOfRule(ruleId: string | null, owned: SQL | undefined): SQL | undefined {
  if (ruleId === null) return undefined;
  return owned === undefined ? sql`note.rule_id = ${ruleId}` : sql`+note.rule_id = ${ruleId}`;
}

export interface SessionPageQuery {
  /** Only sessions active at or after this instant (`lastActiveAt`). */
  since?: number;
  /** Restrict to sessions whose `cwd` belongs to this checkout. */
  checkout?: string;
  limit: number;
  /** The previous page's `nextCursor`; the first page without one. */
  cursor?: string;
}

/** Per page row: its history counts and when it last recorded an event. */
export interface SessionPageRow extends StoredSessionSummary {
  /** Violations in the session's history (as `/api/violations?sessionId=` totals it), each once (decision 0793). */
  violationCount: number;
  /** Steers that reached the session's coding agent (`steerCount`): events, so they can outnumber its violations. */
  steers: number;
  /** Of the violations, the ones some audit recorded on Steer: steered (or blocked). */
  steeredViolations: number;
  /** Of the steered, the ones a steer reached the coding agent for (`deliveredViolationCount`). */
  deliveredViolations: number;
  /** Of the steered, those of a steer the coding agent declined (`SessionDeclines.violations`). */
  declinedViolations: number;
  /** Of the declined, the ones among the delivered (`declinedDeliveredViolationCount`). */
  declinedDeliveredViolations: number;
  /**
   * Of the violations, those with a finding of a tie another session claimed too (`sessionFindings`): they count in each
   * claiming session's row, so the rows can add up to more than the repository's violations, which count them once.
   */
  sharedViolations: number;
  /** `observed_at` of the session's newest event; null when it has none. */
  lastEventAt: number | null;
}

export interface SessionPage {
  /** Most recently active first (`lastActiveAt`). */
  sessions: SessionPageRow[];
  /** Every session the query matches, on every page. */
  total: number;
  nextCursor: string | null;
}

/**
 * A session's place in the page order: last activity descending, then id ascending. Tagged `active`: a cursor of the
 * start order an older daemon handed out (`[startedAt, sessionId]`) is refused, so a page open across an upgrade
 * starts its list over instead of reading a start as a last activity and skipping sessions.
 */
const sessionCursorSchema = z.tuple([z.literal("active"), z.number().int(), z.string()]);

export interface SessionHud {
  activeRuleCount: number | null;
  steeringCount: number | null;
  /**
   * The labels of the rule overlays in force in the session's checkout while `activeRuleCount` is current: `worktree`
   * while its `.rerail/rules` holds rules that load (`worktree-pack.ts`); empty otherwise.
   */
  overlays: string[];
  /** The footer's Merge Assist segment, present only while the session's checkout has an open conflict that is not quiet. */
  mergeAssist?: ConflictFooter;
  /** The `.rerail` rules Rerail turned off in the session's repository for their budget (decision 0796), set by the API. */
  turnedOffRuleCount?: number;
}

/** What a session's active-rule count was computed from, so the footer can tell whether it is still current. */
export interface RuleCoverage {
  repositoryId: string;
  /** The starting checkout and its parent checkouts, whose settings apply. */
  ownerCheckoutPaths: readonly string[];
  activeRuleCount: number | null;
  /** The repository's rule configuration signature the count was loaded at. */
  ruleSignature: string;
}

export interface WorkLink {
  sessionId: string;
  /** Reference namespace, e.g. `git-branch`, `github-pr`, `linear-issue`. Free-form. */
  kind: string;
  /** Branch name, pull request number, ticket identifier. */
  reference: string;
  url?: string;
}

export type WorkLinkRecord = WorkLinkRow;

export const SESSION_EVENT_PAGE_LIMIT = 500;

function isForeignKeyFailure(error: unknown): boolean {
  const cause = error instanceof Error && "cause" in error ? error.cause : error;
  return typeof cause === "object" && cause !== null && "code" in cause && cause.code === "SQLITE_CONSTRAINT_FOREIGNKEY";
}

/** Limits a shared-database view to the sessions of one repository (its key and, for older rows, clone ids). */
export interface RepositoryScope {
  repositoryId?: string | readonly string[] | undefined;
}

/**
 * Who a session row belongs to when a write has to (re)create it, and when the fact an event row records happened where
 * that is earlier than the write (`observedAt`: a fact of an event a hook left while the daemon did not read), which
 * the event's own `observedAt` overrides.
 */
export interface SessionAttribution {
  startedAt?: number;
  endedAt?: number | null;
  repositoryKey?: string | null;
  observedAt?: number;
}

function repositoryFilter(repositoryIds: string | readonly string[] | undefined) {
  if (repositoryIds === undefined) return undefined;
  const ids = typeof repositoryIds === "string" ? [repositoryIds] : [...repositoryIds];
  return ids.length === 0 ? sql`0` : inArray(sessions.repositoryId, ids);
}

/** The start of the ten-minute interval `at` falls in (`interval` in session-history.ts). */
function intervalOf(at: number): number {
  return at - (((at % SESSION_INTERVAL) + SESSION_INTERVAL) % SESSION_INTERVAL);
}

/** The key the activity indexes order by: a session's last activity to within its interval (`activityKey`). */
const ACTIVITY_KEY = sql.raw(activityKey("sessions"));

/** The session's newest event's `observed_at` by sequence, null with none: one seek of the (session, sequence) index. */
const newestEventAt = (id: SQL) => sql`(SELECT ${events.observedAt} FROM ${events} WHERE ${events.sessionId} = ${id}
  ORDER BY ${events.sequence} DESC LIMIT 1)`;

// The stored counts hold the events up to counted_sequence. Add the ones after it, for the rows a read returns.
const uncounted = (where: SQL = sql`1 = 1`) => sql`FROM ${events}
  WHERE ${events.sessionId} = ${sessions.sessionId} AND ${events.sequence} > ${sessions.countedSequence} AND ${where}`;
const storedEvents = sql<number>`${sessions.eventCount} + (SELECT count(*) ${uncounted()})`;
const storedSteers = sql<number>`${sessions.steerCount} + (SELECT coalesce(sum(${sql.raw(receiptSize("events.payload_json"))}), 0)
  ${uncounted(sql`${events.kind} = 'steering-delivered'`)})`;

/**
 * The page's order and bounds. A session is last active at its newest event's `observed_at`, else its end, else its
 * start, as the dashboard's `lastEventAt` reads a row: a session started days ago and still running lists with today's.
 * The index holds that time to its interval, so `since` and the cursor bound the intervals read, and the interval each
 * cuts is read whole and filtered by the exact time.
 */
function pageOrder({ since, cursor, checkout }: SessionPageQuery) {
  const after = cursor === undefined ? undefined : decodeCursor(cursor, sessionCursorSchema);
  const floor = since === undefined ? undefined : intervalOf(since);
  return { checkout, filter: pageFilter(since, after), floor, high: after === undefined ? undefined : intervalOf(after[1]) + SESSION_INTERVAL };
}

/** The exact cut of `since` and of the cursor, on each candidate's last activity. */
function pageFilter(since: number | undefined, after: z.infer<typeof sessionCursorSchema> | undefined): SQL | undefined {
  return and(
    since === undefined ? undefined : sql`lastActiveAt >= ${since}`,
    after === undefined ? undefined : sql`(lastActiveAt < ${after[1]} OR (lastActiveAt = ${after[1]} AND sessionId > ${after[2]}))`,
  );
}

type PageOrder = ReturnType<typeof pageOrder>;
type PageRange = { low: number | undefined; high: number | undefined };
type ListedSessionRow = Omit<StoredSessionSummary, "eventCount"> & Pick<SessionPageRow, "lastEventAt"> & { lastActiveAt: number; stamp: string };
type PagedSessionRow = ListedSessionRow & Pick<SessionPageRow, "eventCount" | "steers">;
type ViolationCounts = Omit<SessionPageRow, keyof PagedSessionRow>;
type PageCounts = { filter: string; rows: Map<string, { stamp: string; counts: ViolationCounts }> };

const pageKey = (page: PageOrder) => (page.checkout === undefined ? ACTIVITY_KEY : sql`member.active_at`);

function keyRange(at: SQL, { low, high }: PageRange): SQL | undefined {
  return and(low === undefined ? undefined : sql`${at} >= ${low}`, high === undefined ? undefined : sql`${at} < ${high}`);
}

/** The sessions or checkout members of `keys` (every repository when undefined) whose key lies in `range`. */
function pageSource(keys: readonly string[] | undefined, page: PageOrder, bounds: PageRange, withSession: boolean): SQL {
  const range = keyRange(pageKey(page), bounds);
  if (page.checkout === undefined) return sql`FROM ${sessions} WHERE ${and(repositoryFilter(keys), range) ?? sql`1 = 1`}`;
  const repository = keys === undefined ? undefined : inRepositories(sql`member.repository_id`, keys);
  const session = withSession ? sql`CROSS JOIN ${sessions} ON ${sessions.sessionId} = member.session_id` : sql``;
  return sql`FROM session_checkouts member ${session} WHERE ${and(sql`member.checkout_path = ${page.checkout}`, repository, range)}`;
}

/** A multi-key IN would sort the repository's entire history. Merge one ordered seek per distinct key instead. */
function orderedKeys(keys: readonly (string | undefined)[], page: PageOrder, range: PageRange, need: number): SQL {
  const order = sql`ORDER BY k DESC LIMIT ${need}`;
  // SQLite accepts at most 500 terms in a compound select. Each half need return at most `need` keys.
  if (keys.length > 500) {
    const middle = Math.floor(keys.length / 2);
    return sql`SELECT * FROM (${orderedKeys(keys.slice(0, middle), page, range, need)}) UNION ALL
      SELECT * FROM (${orderedKeys(keys.slice(middle), page, range, need)}) ${order}`;
  }
  const reads = keys.map(key => sql`SELECT ${pageKey(page)} AS k ${pageSource(key === undefined ? undefined : [key], page, range, false)}`);
  return sql`${sql.join(reads, sql` UNION ALL `)} ${order}`;
}

/** Every session of the intervals in `range`, each with its exact last activity, filtered and in page order. */
function pageBatch(database: RerailDatabase, keys: readonly string[] | undefined, page: PageOrder, range: PageRange, need: number) {
  const id = page.checkout === undefined ? sql`${sessions.sessionId}` : sql`member.session_id`;
  return database.all<Omit<ListedSessionRow, "dispatchedBy"> & { dispatchedBySessionId: string | null; dispatchedByAgentId: string | null }>(sql`
    WITH candidate AS MATERIALIZED (
      SELECT ${newestEventAt(id)} AS lastEventAt, ${id} AS sessionId, host, cwd, ${sessions.repositoryId} AS repositoryId,
        ${sessions.startedAt} AS startedAt, ended_at AS endedAt, dispatched_by_session_id AS dispatchedBySessionId,
        dispatched_by_agent_id AS dispatchedByAgentId, violation_stamp AS stamp
      ${pageSource(keys, page, range, true)})
    SELECT * FROM (SELECT *, coalesce(lastEventAt, endedAt, startedAt) AS lastActiveAt FROM candidate)
    WHERE ${page.filter ?? sql`1 = 1`} ORDER BY lastActiveAt DESC, sessionId LIMIT ${need}`);
}

/**
 * The page and one cursor lookahead. Find the interval of the `need`th session in index order, read every session of
 * that interval and the newer ones, and order them by their exact time; go on below it while the page is short.
 */
function sessionPageRows(database: RerailDatabase, scope: Scope, page: PageOrder, limit: number): ListedSessionRow[] {
  const keys = scopeKeys(scope);
  if (keys?.length === 0) return [];
  const rows: ReturnType<typeof pageBatch> = [];
  let high = page.high;
  while (rows.length < limit) {
    const low = batchFloor(database, keys, page, high, limit - rows.length);
    rows.push(...pageBatch(database, keys, page, { low, high }, limit - rows.length));
    if (low === page.floor) break;
    high = low;
  }
  return rows.map(({ dispatchedBySessionId, dispatchedByAgentId, ...row }) => ({ ...row, dispatchedBy: dispatchedRef(dispatchedBySessionId, dispatchedByAgentId) }));
}

/** A scope's distinct repository keys; undefined reads every repository. */
function scopeKeys(scope: Scope): readonly string[] | undefined {
  if (scope === undefined) return undefined;
  return [...new Set(typeof scope === "string" ? [scope] : scope)];
}

/** The interval of the `need`th key below `high` in index order, or the floor when fewer than `need` are left. */
function batchFloor(database: RerailDatabase, keys: readonly string[] | undefined, page: PageOrder, high: number | undefined, need: number) {
  const found = database.get<{ n: number; k: number | null }>(sql`SELECT count(*) AS n, min(k) AS k FROM (
    ${orderedKeys(keys ?? [undefined], page, { low: page.floor, high }, need)})`);
  return found.k === null || found.n < need ? page.floor : intervalOf(found.k);
}

/** The event and steer counts of the listed rows alone. A receipt writes no session row, so the stamp the violation
 * counts are kept by also names the session's newest receipt. */
function withEventCounts(database: RerailDatabase, rows: readonly ListedSessionRow[]): PagedSessionRow[] {
  if (rows.length === 0) return [];
  const ids = JSON.stringify(rows.map(row => row.sessionId));
  const counts = new Map(database.all<{ sessionId: string; eventCount: number; steers: number; receipt: number }>(sql`
    SELECT ${sessions.sessionId} AS sessionId, ${storedEvents} AS eventCount, ${storedSteers} AS steers,
      (SELECT coalesce(max(${events.sequence}), 0) FROM ${events} WHERE ${events.sessionId} = ${sessions.sessionId}
        AND ${events.kind} = 'steering-delivered') AS receipt
    FROM ${sessions} WHERE ${sessions.sessionId} IN (SELECT value FROM json_each(${ids}))`).map(({ sessionId, ...row }) => [sessionId, row]));
  return rows.map(row => {
    const counted = counts.get(row.sessionId);
    if (!counted) throw new Error(`Missing event counts for session ${row.sessionId}`);
    const { receipt, ...count } = counted;
    return { ...row, ...count, stamp: `${row.stamp}:${receipt}` };
  });
}

/** Start at the changed sessions' claims, not the repository rollup. All six counts share the same ties. */
function pageViolations(database: RerailDatabase, ids: string[], scope: Scope, checkout?: string) {
  const id = sql`page.session_id`;
  return database.all<ViolationCounts & { sessionId: string }>(sql`
    WITH ${requestedTies(sql`SELECT value FROM json_each(${JSON.stringify(ids)})`)}
    SELECT page.session_id AS sessionId,
      ${sessionViolationCount(id, scope, sql`1 = 1`, checkout)} AS violationCount,
      ${sessionViolationCount(id, scope, sql`found.logged = 0`, checkout)} AS steeredViolations,
      ${sessionViolationCount(id, scope, sql`found.shared`, checkout)} AS sharedViolations,
      ${deliveredViolationCount(id, scope, checkout)} AS deliveredViolations,
      ${declinedViolationCount(id, scope, PAGE_TIES, checkout)} AS declinedViolations,
      ${declinedDeliveredViolationCount(id, scope, checkout)} AS declinedDeliveredViolations
    FROM requested page`);
}

/** Keep only the last page, and only for the same repository and checkout filter. A plain transcript event changes
 * the order and event count, but cannot change a violation. Recounting on every finding would slow down the writer. */
function withPageCounts(database: RerailDatabase, rows: PagedSessionRow[], cache: PageCounts, scope: Scope, checkout?: string): SessionPageRow[] {
  const filter = JSON.stringify([scope, checkout]);
  const previous = filter === cache.filter ? cache.rows : undefined;
  const changed = rows.filter(row => previous?.get(row.sessionId)?.stamp !== row.stamp);
  const fresh = new Map<string, ViolationCounts>();
  if (changed.length > 0) {
    for (const { sessionId, ...counts } of pageViolations(database, changed.map(row => row.sessionId), scope, checkout)) fresh.set(sessionId, counts);
  }
  cache.filter = filter;
  cache.rows = new Map();
  return rows.map(({ lastActiveAt: _ordered, stamp, ...row }) => {
    const counts = fresh.get(row.sessionId) ?? previous?.get(row.sessionId)?.counts;
    if (!counts) throw new Error(`Missing violation counts for session ${row.sessionId}`);
    cache.rows.set(row.sessionId, { stamp, counts });
    return { ...row, ...counts };
  });
}

type TotalColumn = "total" | "starts";
type TotalTable = "repository_session_totals" | "checkout_session_totals";
type StoredTotals = { range: SQL; column: TotalColumn };

/** The all-time row counts each session of its scope once, which is both counts from a cutoff no interval lies under. */
const ALL_TIME: StoredTotals = { range: sql`interval_start = -1`, column: "total" };
const fromInterval = (start: number, column: TotalColumn): StoredTotals => ({ range: sql`interval_start >= ${start} AND interval_start <> -1`, column });

/**
 * Whether the scope (`where` over `table`) holds an interval that starts before `since`. With none, every session of
 * the scope started and was last active at or after it, so the all-time row answers: one row read per key, however
 * long the history, where the interval rows from `since` grow with it.
 */
function holdsOlder(database: RerailDatabase, table: TotalTable, where: SQL, since: number | undefined): since is number {
  if (since === undefined) return false;
  return database.get<{ older: number }>(sql`SELECT EXISTS (SELECT 1 FROM ${sql.raw(table)} WHERE ${where}
    AND interval_start < ${since} AND interval_start <> -1) AS older`).older === 1;
}

function sumTotals(database: RerailDatabase, table: TotalTable, where: SQL, { range, column }: StoredTotals): number {
  return database.get<{ total: number }>(sql`SELECT coalesce(sum(${sql.raw(column)}), 0) AS total FROM ${sql.raw(table)}
    WHERE ${where} AND ${range}`).total;
}

function checkoutTotal(database: RerailDatabase, scope: Scope, checkout: string, since?: number, column: TotalColumn = "total"): number {
  const keys = typeof scope === "string" ? [scope] : scope;
  const repository = keys === undefined ? sql`1 = 1` : inRepositories(sql`repository_key`, keys.map(key => `:${key}`));
  const where = sql`checkout_path = ${checkout} AND ${repository}`;
  if (!holdsOlder(database, "checkout_session_totals", where, since)) return sumTotals(database, "checkout_session_totals", where, ALL_TIME);
  const boundary = Math.ceil(since / SESSION_INTERVAL) * SESSION_INTERVAL;
  const total = sumTotals(database, "checkout_session_totals", where, fromInterval(boundary, column));
  return since === boundary ? total : total + cutTotal(database, scope, checkout, column, since);
}

/**
 * Only the first interval can straddle the cutoff: count its members that started, or were last active, at or after
 * it. A member's key is its session's exact time only when the session has no event; the others read their newest one.
 */
function cutTotal(database: RerailDatabase, scope: Scope, checkout: string, column: "total" | "starts", since: number | undefined): number {
  if (since === undefined) return 0;
  const [low, high] = [intervalOf(since), intervalOf(since) + SESSION_INTERVAL];
  const cut = column === "starts" ? sql`started_at >= ${since} AND started_at < ${high}` : sql`active_at >= ${low} AND active_at < ${high}
    AND coalesce(${newestEventAt(sql`session_checkouts.session_id`)}, active_at) >= ${since}`;
  const partial = and(sql`checkout_path = ${checkout}`, cut, scope === undefined ? undefined : inRepositories(sql`repository_id`, scope));
  return database.get<{ total: number }>(sql`SELECT count(*) AS total FROM session_checkouts WHERE ${partial}`).total;
}

/** Sessions last active at or after `since`: whole intervals by the index, the interval `since` cuts by exact time. */
function activeSince(since: number): SQL {
  const low = intervalOf(since);
  if (low === since) return sql`${ACTIVITY_KEY} >= ${since}`;
  return sql`${ACTIVITY_KEY} >= ${low} AND CASE WHEN ${ACTIVITY_KEY} >= ${low + SESSION_INTERVAL} THEN 1
    ELSE coalesce(${newestEventAt(sql`${sessions.sessionId}`)}, ${ACTIVITY_KEY}) >= ${since} END`;
}

/** Both dashboard ranges have stored totals. A cutoff inside an interval with an older one needs an exact count. */
function sessionPageTotal(database: RerailDatabase, scope: Scope, since?: number, checkout?: string, column: TotalColumn = "total"): number {
  if (checkout !== undefined) return checkoutTotal(database, scope, checkout, since, column);
  if (scope === undefined) return machineTotal(database, since, column);
  const where = inRepositories(sql`repository_id`, scope);
  if (!holdsOlder(database, "repository_session_totals", where, since)) return sumTotals(database, "repository_session_totals", where, ALL_TIME);
  if (since % SESSION_INTERVAL !== 0) return exactSessionTotal(database, scope, since, column);
  return sumTotals(database, "repository_session_totals", where, fromInterval(since, column));
}

/** Every session of the machine, counted by `session_totals`, when `since` is at or before all of them; else an exact count. */
function machineTotal(database: RerailDatabase, since: number | undefined, column: TotalColumn): number {
  const totals = database.get<{ total: number; firstStart: number | null } | undefined>(sql`SELECT total, first_start AS firstStart
    FROM session_totals WHERE id = 1`) ?? { total: 0, firstStart: null };
  if (since === undefined || everySessionSince(database, since, column, totals.firstStart)) return totals.total;
  return exactSessionTotal(database, undefined, since, column);
}

/** Starts: at or before the first start, a lower bound of every start. Activity: no session's key under `since`, one
 * seek of `sessions_activity`, as the key is at or before the session's last activity. */
function everySessionSince(database: RerailDatabase, since: number, column: TotalColumn, firstStart: number | null): boolean {
  if (column === "starts") return firstStart !== null && since <= firstStart;
  return database.get<{ older: number }>(sql`SELECT EXISTS (SELECT 1 FROM ${sessions} WHERE ${ACTIVITY_KEY} < ${since}) AS older`).older === 0;
}

function startedOrActiveSince(column: TotalColumn, since: number | undefined): SQL | undefined {
  if (since === undefined) return undefined;
  return column === "starts" ? sql`${sessions.startedAt} >= ${since}` : activeSince(since);
}

function exactSessionTotal(database: RerailDatabase, scope: Scope, since: number | undefined, column: TotalColumn): number {
  const matching = and(startedOrActiveSince(column, since), repositoryFilter(scope));
  if (matching === undefined) return database.get<{ total: number }>(sql`SELECT total FROM session_totals WHERE id = 1`)?.total ?? 0;
  return database.select({ total: count() }).from(sessions).where(matching).get()?.total ?? 0;
}

/** The cursor to the page after `rows`, read with one row past `limit`; null when that row is not there. */
function nextSessionCursor(rows: readonly ListedSessionRow[], limit: number): string | null {
  const last = rows[limit - 1];
  return rows.length > limit && last !== undefined ? encodeCursor(["active", last.lastActiveAt, last.sessionId]) : null;
}

function listSessions(
  database: RerailDatabase,
  { sessionId, startedAtOrAfter, repositoryIds }: {
    sessionId?: string;
    startedAtOrAfter?: number;
    repositoryIds?: string | readonly string[] | undefined;
  } = {},
): StoredSessionSummary[] {
  return database
    .select({
      sessionId: sessions.sessionId,
      host: sessions.host,
      cwd: sessions.cwd,
      repositoryId: sessions.repositoryId,
      startedAt: sessions.startedAt,
      endedAt: sessions.endedAt,
      eventCount: storedEvents,
      dispatchedBySessionId: sessions.dispatchedBySessionId,
      dispatchedByAgentId: sessions.dispatchedByAgentId,
    })
    .from(sessions)
    .where(and(
      sessionId === undefined ? undefined : eq(sessions.sessionId, sessionId),
      startedAtOrAfter === undefined ? undefined : gte(sessions.startedAt, startedAtOrAfter),
      repositoryFilter(repositoryIds),
    ))
    .orderBy(asc(sessions.startedAt), asc(sessions.sessionId))
    .all()
    .map(({ dispatchedBySessionId, dispatchedByAgentId, ...row }) => ({ ...row, dispatchedBy: dispatchedRef(dispatchedBySessionId, dispatchedByAgentId) }));
}

function listWorkLinks(database: RerailDatabase, sessionId: string): WorkLinkRecord[] {
  return database.select().from(workLinks).where(eq(workLinks.sessionId, sessionId)).orderBy(asc(workLinks.linkId)).all();
}

/** The event that records `gap` in the session `sessionId` (`recordDiscoveryGap`): its id is the gap's key's digest. */
function discoveryGapEvent(sessionId: string, gap: DiscoveryGap): SessionEvent {
  return {
    sessionId,
    eventId: gap.more === true ? MORE_DISCOVERY_GAPS_EVENT : `source-discovery-gap:${createHash("sha256").update(gap.key).digest("hex")}`,
    kind: "source-discovery-gap",
    payload: { boundary: gap.boundary, ...(gap.path === undefined ? {} : { path: gap.path }), reason: gap.reason },
  };
}

/**
 * The first `limit` places the session's walks could not check, in the order the session met them, and with `more` the
 * record that says they met more (`MORE_DISCOVERY_GAPS_EVENT`) where it falls. Indexed by session and kind.
 */
function listDiscoveryGaps(database: RerailDatabase, sessionId: string, limit: number, more: boolean): DiscoveryGapRecord[] {
  return database
    .select({ observedAt: events.observedAt, payloadJson: events.payloadJson })
    .from(events)
    .where(and(eq(events.sessionId, sessionId), eq(events.kind, "source-discovery-gap"), more ? undefined : ne(events.eventId, MORE_DISCOVERY_GAPS_EVENT)))
    .orderBy(asc(events.sequence))
    .limit(limit)
    .all()
    .flatMap(({ observedAt, payloadJson }) => {
      const payload = discoveryGapPayloadSchema.safeParse(parsedRow(payloadJson));
      return payload.success ? [{ ...payload.data, observedAt }] : [];
    });
}

/** A row's payload, or null when its text is no JSON: a read takes that row as one with no payload and fails on none. */
function parsedRow(payloadJson: string): unknown {
  try {
    return JSON.parse(payloadJson) as unknown;
  } catch {
    return null;
  }
}

/** Where a reader of stored session events reads them, and where the line that names one it leaves out goes. */
export interface EventSource {
  readonly database: RerailDatabase;
  readonly log: StoredListLog;
}

/** A stored event's id and text, as a reader that parses the text itself selects it. */
interface StoredEvent {
  readonly eventId: string;
  readonly payloadJson: string;
}

/**
 * Writes the line that names event `eventId` of session `sessionId`, which a reader took as one with no payload, to the
 * log once in this process for each event of each database file (`nameOnce`), as the violation history names an audit
 * it cannot read.
 */
export function sayLeftOut({ database, log }: EventSource, sessionId: string, eventId: string): void {
  const file = database.$client.name;
  // The column name the schema gives, so the line names the place a person mends.
  nameOnce(log, { file, place: `session ${sessionId} event ${eventId}` }, `rerail: ${file}: event ${eventId} of session ${sessionId} `
    + `reads with no payload, and each figure that counts it leaves it out: the ${events.payloadJson.name} of its row is no JSON `
    + "of the shape Rerail writes there, which only a damaged file or a hand edit leaves.\n");
}

/**
 * What `read(valid)` gives over the stored events `rows` selects, `valid` being the SQL that tests the text of the row
 * at hand. It reads first with no test, so a history whose texts all read costs what it did before any test. Where that
 * read fails, as `json_extract`, `json_array_length` and `json_each` fail the whole query on one text that is no JSON,
 * it reads again with each row tested by `json_valid`, which leaves such a row out, and names each row it left out once
 * (`sayLeftOut`); a failure the text did not cause fails the second read too. Testing every row in the one read instead
 * cost the rules activity about half its time again over 200,000 events.
 */
function readPastDamage<T>(source: EventSource, rows: SQL | undefined, read: (valid: SQL) => T): T {
  try {
    return read(sql`1`);
  } catch {
    const tested = read(sql`json_valid(${events.payloadJson})`);
    const damaged = source.database.select({ sessionId: events.sessionId, eventId: events.eventId }).from(events)
      .where(and(rows, sql`NOT json_valid(${events.payloadJson})`)).all();
    for (const { sessionId, eventId } of damaged) sayLeftOut(source, sessionId, eventId);
    return tested;
  }
}

/**
 * The payload of session `sessionId`'s stored event `row` as `schema` reads it; undefined for no row, and for one whose
 * text is no JSON or JSON of another shape, which reads as an event with no payload and is named once (`sayLeftOut`).
 */
function storedPayload<T>(source: EventSource, sessionId: string, row: StoredEvent | undefined, schema: z.ZodType<T>): T | undefined {
  if (row === undefined) return undefined;
  const payload = schema.safeParse(parsedRow(row.payloadJson));
  if (payload.success) return payload.data;
  sayLeftOut(source, sessionId, row.eventId);
  return undefined;
}

/**
 * The rule ids the stored steer receipt text `payloadJson` names (`steerEvent`): the strings of its `ruleIds` list, none
 * where it has no such list; undefined where the text is no JSON, which the readers of receipts leave out.
 */
export function storedReceiptRuleIds(payloadJson: string): string[] | undefined {
  const receipt = parsedRow(payloadJson);
  if (receipt === null) return undefined;
  const ruleIds = typeof receipt === "object" && "ruleIds" in receipt ? receipt.ruleIds : undefined;
  return Array.isArray(ruleIds) ? ruleIds.filter((id): id is string => typeof id === "string") : [];
}

/** A rule coverage event's payload (`RuleCoverage`) as `hud` reads it: coverage written before a field existed has none of it. */
const coveragePayloadSchema = z.object({
  repositoryId: z.string().nullish(),
  ownerCheckoutPaths: z.array(z.string()).nullish(),
  activeRuleCount: z.number().nullish(),
  ruleSignature: z.string().nullish(),
});
type CoveragePayload = z.infer<typeof coveragePayloadSchema>;

/** Coverage written with repository configuration: the fields that can make it current (`currentCoverage`). */
const configuredCoverageSchema = z.object({
  repositoryId: z.string(),
  ownerCheckoutPaths: z.array(z.string()),
  activeRuleCount: z.number().nullish(),
  ruleSignature: z.string(),
});

/** A session's rule coverage while the repository's rule configuration still has the signature it was counted at. */
interface CurrentCoverage {
  readonly repositoryId: string;
  readonly owners: readonly string[];
  readonly activeRuleCount: number | null;
  readonly ruleSignature: string;
}

/** A `hud-tracking-start` event's payload (`startHudTracking`). */
const hudTrackingPayloadSchema = z.object({ complete: z.boolean().optional() });

/** The newest rule coverage of session `sessionId`; undefined when it has none, or that event reads with no payload. */
function hudCoverage(source: EventSource, sessionId: string): CoveragePayload | undefined {
  const row = source.database.select({ eventId: events.eventId, payloadJson: events.payloadJson }).from(events)
    .where(and(eq(events.sessionId, sessionId), eq(events.kind, "rule-coverage"))).orderBy(desc(events.sequence)).limit(1).get();
  return storedPayload(source, sessionId, row, coveragePayloadSchema);
}

/**
 * `coverage` while it is current: coverage written before repository configuration has no rule signature and is never
 * current, and the signature is that of the rules of its owners, the first of which `catalog` holds the rules of.
 */
function currentCoverage(database: RerailDatabase, catalog: RuleCatalog, coverage: CoveragePayload | undefined): CurrentCoverage | undefined {
  const configured = configuredCoverageSchema.safeParse(coverage);
  if (!configured.success) return undefined;
  const { repositoryId, ownerCheckoutPaths: owners, activeRuleCount, ruleSignature } = configured.data;
  const current = ruleSignature === ruleConfigurationSignature(database, catalog, repositoryId, owners);
  return current ? { repositoryId, owners, activeRuleCount: activeRuleCount ?? null, ruleSignature } : undefined;
}

/**
 * What the HUD of session `sessionId` reads from its newest rule coverage: the checkouts it names (`owners`), the rule
 * catalog of the first, the checkout it was recorded in, whose own rules are in it, and the coverage while current.
 */
function hudRules(source: EventSource, sessionId: string): { owners: readonly string[] | null; catalog: RuleCatalog; current: CurrentCoverage | undefined } {
  const coverage = hudCoverage(source, sessionId);
  const owners = coverage?.ownerCheckoutPaths ?? null;
  const repositoryKey = coverage?.repositoryId;
  const installed = loadRuleCatalog();
  // The HUD only reads recorded rules, even when it borrows the writer's connection.
  const catalog = owners?.[0] === undefined || repositoryKey == null
    ? installed
    : sessionRuleCatalog(installed, owners[0], filterRecordedRulesForCheckout(
      owners[0], ruleFilesRecordedFor(source.database, repositoryKey),
    ));
  return { owners, catalog, current: currentCoverage(source.database, catalog, coverage) };
}

/** Whether the HUD has tracked session `sessionId` from its start (`startHudTracking`), so its steered count is whole. */
function trackedFromStart(source: EventSource, sessionId: string): boolean {
  const row = source.database.select({ eventId: events.eventId, payloadJson: events.payloadJson }).from(events).where(and(
    eq(events.sessionId, sessionId), eq(events.eventId, "hud-tracking-start"), eq(events.kind, "hud-tracking-start"),
  )).get();
  return storedPayload(source, sessionId, row, hudTrackingPayloadSchema)?.complete === true;
}

/**
 * The steers session `sessionId` was given, per rule, not per hook output (plan D5): the person counts the steer lines
 * they saw, and one edit can steer two rules. A receipt naming no rules still delivered one steer, as does one whose
 * `ruleIds` is no list. A receipt whose text is no JSON is not counted, and is named once (`readPastDamage`).
 */
function steeringCount(source: EventSource, sessionId: string): number {
  const receipts = and(eq(events.sessionId, sessionId), eq(events.kind, "steering-delivered"));
  return readPastDamage(source, receipts, valid => source.database.select({
    total: sql<number>`coalesce(sum(CASE WHEN ${valid} THEN max(1, coalesce(json_array_length(${events.payloadJson}, '$.ruleIds'), 0)) ELSE 0 END), 0)`,
  }).from(events).where(receipts).get()!.total);
}

/**
 * The HUD's Merge Assist segment for the session, absent when it has none: from the checkout it started in, as its
 * coverage names it (`owners`), else the deepest recorded checkout holding its working folder read through symlinks,
 * as checkouts are recorded. Nothing is read while the experiment is off.
 */
function sessionConflictFooter(database: RerailDatabase, sessionId: string, owners: readonly string[] | null): Pick<SessionHud, "mergeAssist"> {
  if (!mergeAssistExperimentEnabled()) return {};
  const checkout = owners?.[0] ?? sessionCheckout(database, sessionId);
  const mergeAssist = checkout === undefined ? undefined : conflictFooter(database, checkout);
  return mergeAssist === undefined ? {} : { mergeAssist };
}

/**
 * Resolves the canonical `physicalPath(cwd)` and the deepest recorded checkout containing it (`null` when no recorded
 * checkout contains `cwd` yet, so the `checkout_path IS NULL` fallback matches canonical-to-canonical
 * via `canonical_cwd` once the checkout is recorded while keeping recorded checkout roots equality-matched).
 */
function resolveSessionLocation(database: RerailDatabase, cwd: string): { readonly checkoutPath: string | null; readonly canonicalCwd: string } {
  const canonicalCwd = physicalPath(cwd);
  const checkoutPath = database.select({ path: checkouts.checkoutPath }).from(checkouts).all()
    .map(row => row.path)
    .filter(path => withinCheckout(path, canonicalCwd))
    .sort((left, right) => right.length - left.length)[0] ?? null;
  return { checkoutPath, canonicalCwd };
}

/** The deepest recorded checkout holding the session's working folder, read through symlinks. */
function sessionCheckout(database: RerailDatabase, sessionId: string): string | undefined {
  const session = database.select({ cwd: sessions.cwd }).from(sessions).where(eq(sessions.sessionId, sessionId)).get();
  if (session === undefined) return undefined;
  const real = physicalPath(session.cwd);
  return database.select({ path: checkouts.checkoutPath }).from(checkouts).all()
    .map(row => row.path)
    .filter(path => withinCheckout(path, real))
    .sort((left, right) => right.length - left.length)[0];
}


export function decodeEventPayload(payload: Uint8Array): unknown {
  return deserialize(payload);
}

/**
 * Each runtime borrows the file's connection until its stores close: the record writer's, so the hook events it
 * records leave the pages the runtime reads cached (`borrowConnection`).
 */
export function openRuntimeDatabase(path: string): BorrowedConnection {
  return borrowConnection(path, "checked");
}

/**
 * Append-only, process-safe session and event persistence. Raw event payloads remain local to the
 * configured database. Sessions are attributed to the repository key given when they open, else to the
 * store's own `repositoryId`. Every write goes through the database's record writer (`openRecordWriter`): made at
 * once, or, while another process holds the write lock, in order once it is given back, never waiting on the caller's
 * thread. Every read here is of what this process recorded, so it makes the waiting writes first (`#recorded`).
 */
export class SqliteSessionStore {
  readonly path: string;
  readonly #database: RerailDatabase;
  readonly #ownsDatabase: boolean;
  readonly #records: RecordWriter;
  readonly #repositoryId: string | null;
  /**
   * Each open session's repository as it opened here, to restore its row after a reset. A session's entry goes when it
   * closes, at its end or idle, so a daemon's map holds its open sessions only; what is recorded for a closed session
   * carries its repository in its attribution.
   */
  readonly #sessionRepositories = new Map<string, string | null>();
  readonly #onRowPutBack: ((sessionId: string) => void) | undefined;
  /** Whether a session opened here yet: its first open moves the event numbers past a remote's (`openSession`). */
  #opened = false;

  /**
   * `onRowPutBack` is told the session's id each time a write finds the session's row gone and writes it again
   * (`append`), so the process that holds the session can write again what it recorded at the open beside the row.
   */
  constructor(path: string, { repositoryId, onRowPutBack, database }: {
    repositoryId?: string | undefined;
    onRowPutBack?: ((sessionId: string) => void) | undefined;
    database?: RerailDatabase | undefined;
  } = {}) {
    this.path = path;
    this.#repositoryId = repositoryId ?? null;
    this.#onRowPutBack = onRowPutBack;
    this.#ownsDatabase = database === undefined;
    this.#database = database ?? openRerailDatabase(path);
    this.#records = openRecordWriter(path);
  }

  /**
   * The first session open here moves the store's event numbers past those a remote has taken
   * (`keepEventNumbersPastRemotes`), which a power cut can have taken back, before that session's first event: a writer
   * that opens no session, as a hook's steer receipt, reads no outbox. It is a record write, so it never waits for
   * another process's lock on this thread and commits ahead of the session's row and events, which wait behind it; and
   * one of no effect, as when the home has no remote, takes no write lock (`writeUnless`).
   */
  openSession(session: AdapterSession, startedAt = Date.now(), repositoryKey: string | null = this.#repositoryId): void {
    if (!this.#opened) {
      this.#records.writeUnless(() => !eventNumbersBehindRemotes(this.#database, this.path), database => keepEventNumbersPastRemotes(database, this.path));
    }
    this.#opened = true;
    this.#sessionRepositories.set(session.sessionId, repositoryKey);
    this.#records.write(database => {
      const { checkoutPath, canonicalCwd } = resolveSessionLocation(database, session.cwd);
      database
        .insert(sessions)
        .values({ ...session, checkoutPath, canonicalCwd, repositoryId: repositoryKey, startedAt, endedAt: null, ...dispatchedColumns(session) })
        .onConflictDoUpdate({
          target: sessions.sessionId,
          set: {
            host: session.host,
            cwd: session.cwd,
            checkoutPath,
            canonicalCwd,
            endedAt: null,
            ...(repositoryKey === null ? {} : { repositoryId: repositoryKey }),
            ...dispatchedColumns(session),
          },
        })
        .run();
    });
  }

  /** A stable identity makes reopen idempotent; missing history can never become complete later. */
  startHudTracking(session: AdapterSession, complete: boolean): void {
    this.append({
      sessionId: session.sessionId,
      eventId: "hud-tracking-start",
      kind: "hud-tracking-start",
      payload: { complete },
    }, session);
  }

  /** `ruleIds` credits the steer to the rules whose violations it carried. */
  recordSteer(
    session: AdapterSession,
    receiptId: string,
    ruleIds: readonly string[] = [],
    attribution?: SessionAttribution,
  ): void {
    this.append(steerEvent(session, receiptId, ruleIds), session, attribution);
  }

  /** Marks the session's history incomplete over a stretch of events its host never delivered. */
  recordDroppedEvents(session: AdapterSession, dropped: DroppedEvents, attribution?: SessionAttribution): void {
    this.append({
      sessionId: session.sessionId,
      eventId: `events-dropped:${dropped.id}`,
      kind: "events-dropped",
      payload: dropped,
    }, session, attribution);
  }

  /**
   * Where a walk back over the session's ledger for lost events ends (`lostEvents`): the id of the newest event of
   * `kinds` the session's history holds, or, when a record of lost events (`recordLostEvents`) is newer, the last event
   * of the stretch it looked over. One read: the session's rows newest first, to the first of those kinds, as the
   * database holds them now. It makes none of this process's waiting record writes first, which would hold this thread,
   * and so every session's hooks, for another process's write lock up to 5 s at each session's open: a row whose write
   * waits reads as not recorded, and `recordLostEvents` looks for it again once its own write is made, behind it.
   */
  lastRecordedEvent(sessionId: string, kinds: ReadonlySet<string>): string | undefined {
    const wanted = [...kinds, LOST_EVENTS_KIND].map(kind => sql`${kind}`);
    // `+kind` keeps SQLite on `events_session_sequence`, newest first, stopping at the first row of those kinds; on
    // `events_session_kind_sequence` it would read every row of each kind and sort them.
    const row = this.#database.get<{ kind: string; eventId: string } | undefined>(sql`
      SELECT ${events.kind} AS kind, ${events.eventId} AS eventId FROM ${events}
      WHERE ${events.sessionId} = ${sessionId} AND +${events.kind} IN (${sql.join(wanted, sql`, `)})
      ORDER BY ${events.sequence} DESC LIMIT 1
    `);
    return row?.kind === LOST_EVENTS_KIND ? row.eventId.slice(LOST_EVENTS_ID.length) : row?.eventId;
  }

  /**
   * Marks the session's history incomplete over `lost`, the ledger's events after the last recorded one, oldest first:
   * events it recorded whose rows a power cut or an operating system crash took (`LostEvents`). One record for the
   * stretch. Its id names the stretch's last event and it takes that event's time, whether that event's row is there
   * or not: the record commits after every row of the stretch that was made, so the next open's walk
   * (`lastRecordedEvent`) starts after the whole stretch, and what reads when the newest event was recorded
   * (`lastObservedEventAt`, `rerail status`) reads the newest event's time.
   * The record counts only the events whose rows the history lacks when its write is made, after the last event an
   * earlier record of the session named (`uncountedLostEvents`). The write is made behind every record write this
   * process asked for before it: an event whose row still waited for another process's lock when `lastRecordedEvent`
   * read is on disk by then and is not counted, and an event whose row never came is counted by
   * one record, however often the session opened while rows waited. When it would count none it writes nothing, and,
   * when no write waits, takes no write lock (`writeUnless`).
   */
  recordLostEvents(session: AdapterSession, lost: readonly LostEvent[]): void {
    const whole = lostEventsRow(session.sessionId, lost);
    if (whole === undefined) return;
    const uncounted = (database: RerailDatabase): LostEvent[] => uncountedLostEvents(database, session.sessionId, lost);
    const restore = this.#sessionRestore(session);
    this.#records.writeUnless(() => uncounted(this.#database).length === 0, database => {
      const row = lostEventsRow(session.sessionId, lost, uncounted(database));
      if (row !== undefined) this.#eventWrite([row], restore)(database);
    }, rowBytes(whole));
  }

  /** Marks a boundary answered before its shell-write check finished: what that check finds reaches a later boundary. */
  recordDiscoveryPending(session: AdapterSession, boundary: DiscoveryPendingBoundary, attribution?: SessionAttribution): void {
    this.append({
      sessionId: session.sessionId,
      eventId: `source-discovery-pending:${randomUUID()}`,
      kind: "source-discovery-pending",
      payload: { boundary },
    }, session, attribution);
  }

  /**
   * Marks a place a boundary's walks could not check, so shell writes there went unchecked: its path and why. A place is
   * recorded once per session and key (its path and its reason's kind, `DiscoveryGap.key`), at the first boundary that
   * meets it: its id is the key's digest, so a place every later turn end meets again, in whatever order, a daemon
   * restart and a reopened session add no copy of it. The record that says the walks met more places than the record
   * takes (`DiscoveryGap.more`) has an id of its own (`MORE_DISCOVERY_GAPS_EVENT`), which `gaps` counts apart.
   */
  recordDiscoveryGap(session: AdapterSession, gap: DiscoveryGap, attribution?: SessionAttribution): void {
    this.append(discoveryGapEvent(session.sessionId, gap), session, attribution);
  }

  /**
   * `recordDiscoveryGap` for each of `gaps`, in one record write, so one transaction: a write each would commit once per
   * place, and a commit that runs a checkpoint waits for the disk (`database.ts`), so a turn end that first meets 1,000
   * places would pay up to 1,000 of them. All of them or none. A write that finds the session's row gone puts it back
   * inside the transaction, and `onRowPutBack` is told once it has committed (`#eventWrite`): its claim write goes
   * through another connection, which would wait out the busy timeout (5 s) behind this one's write lock and fail,
   * holding the turn end that long.
   */
  recordDiscoveryGaps(session: AdapterSession, gaps: readonly DiscoveryGap[], attribution?: SessionAttribution): void {
    const rows = gaps.map(gap => eventRow(discoveryGapEvent(session.sessionId, gap), attribution?.observedAt));
    const bytes = rows.reduce((total, row) => total + rowBytes(row), 0);
    this.#records.write(this.#eventWrite(rows, this.#sessionRestore(session, attribution)), bytes);
  }

  /** Marks a code-rule boundary answered before the session's evaluator had opened: what it would have checked reaches a later boundary. */
  recordCodeRulesPending(session: AdapterSession, boundary: CodeRulesPendingBoundary, attribution?: SessionAttribution): void {
    this.append({
      sessionId: session.sessionId,
      eventId: `code-rules-pending:${randomUUID()}`,
      kind: "code-rules-pending",
      payload: { boundary },
    }, session, attribution);
  }

  /** Marks a tool edit of a file no rule checked because Git ignores it, with the pattern, file and line that ignore it. */
  recordIgnoredEdit(session: AdapterSession, edit: IgnoredEdit, attribution?: SessionAttribution): void {
    this.append({
      sessionId: session.sessionId,
      eventId: `ignored-edit:${randomUUID()}`,
      kind: "ignored-edit",
      payload: edit,
    }, session, attribution);
  }

  /** Marks a change seen in the session that makes Git's ignore rules ignore more, with the file and the patterns. */
  recordIgnoreRulesChanged(session: AdapterSession, change: IgnoreRulesChange, attribution?: SessionAttribution): void {
    this.append({
      sessionId: session.sessionId,
      eventId: `ignore-rules-changed:${randomUUID()}`,
      kind: "ignore-rules-changed",
      payload: change,
    }, session, attribution);
  }

  recordRuleCoverage(session: AdapterSession, coverage: RuleCoverage): void {
    // Streaming ingestion checks coverage often; persist transitions, not identical copies, read first so an unchanged
    // coverage takes no write lock and never waits. Looking in SQLite rather than an in-memory cache also recovers after
    // a reset. The write reads again, since a coverage still waiting for the lock may be the latest.
    const payloadJson = stableJsonText(coverage);
    const unchanged = (database: RerailDatabase): boolean => latestCoverage(database, session.sessionId) === payloadJson;
    const row = eventRow({ sessionId: session.sessionId, kind: "rule-coverage", payload: coverage });
    const restore = this.#sessionRestore(session);
    const write = this.#eventWrite([row], restore);
    this.#records.writeUnless(() => unchanged(this.#database), database => {
      if (!unchanged(database)) write(database);
    }, rowBytes(row));
  }

  append(event: SessionEvent, session?: AdapterSession, attribution?: SessionAttribution): string {
    const row = eventRow(event, attribution?.observedAt);
    const restore = session === undefined ? undefined : this.#sessionRestore(session, attribution);
    this.#records.write(this.#eventWrite([row], restore), rowBytes(row));
    return row.eventId;
  }

  /**
   * The record write of `rows` (`insertEvent`), one transaction for all of them. When one puts the session's row back,
   * the store's owner is told (`onRowPutBack`) once, after the write's transaction has ended, in a microtask: the owner
   * writes on its own connection, which would wait for the lock this write holds. A write kept until the lock is given
   * back tells it then.
   */
  #eventWrite(rows: readonly EventRow[], restore: typeof sessions.$inferInsert | undefined): RecordWrite {
    return database => {
      let putBack: string | undefined;
      for (const row of rows) if (insertEvent(database, row, restore)) putBack = row.sessionId;
      const told = this.#onRowPutBack;
      const sessionId = putBack;
      if (sessionId !== undefined && told !== undefined) queueMicrotask(() => told(sessionId));
    };
  }

  /**
   * The session row `insertEvent` puts back when a `rerail reset` rebuilt the tables underneath a running session,
   * its times and repository taken now: a write that waits for the lock is made later.
   */
  #sessionRestore(session: AdapterSession, attribution?: SessionAttribution): typeof sessions.$inferInsert {
    return {
      ...session,
      repositoryId: attribution?.repositoryKey ?? this.#sessionRepositories.get(session.sessionId) ?? this.#repositoryId,
      startedAt: attribution?.startedAt ?? Date.now(),
      endedAt: attribution?.endedAt ?? null,
      ...dispatchedColumns(session),
    };
  }

  closeSession(sessionId: string, endedAt = Date.now()): void {
    this.#sessionRepositories.delete(sessionId);
    this.#records.write(database => database.update(sessions).set({ endedAt }).where(eq(sessions.sessionId, sessionId)).run());
  }

  /**
   * The agents programs declared wrote `path` (absolute) as of `stamp` (`provenance_claims`, `rerail provenance claim`):
   * a claim covers the minute before it was made, as a program declares what it has just written, and runs until its
   * `until_at`, with none until the session's record goes. Only claims of sessions of `repositoryId`, the repository
   * of the change's checkout (null for a checkout the catalog does not know, as its sessions' is), count: a session of
   * another repository is never a writer of this one's change.
   */
  declaredWriters(path: string, stamp: number, repositoryId: string | null): AgentRef[] {
    const rows = this.#database.all<{ sessionId: string; agentId: string }>(sql`
      SELECT DISTINCT claim.session_id AS sessionId, claim.agent_id AS agentId
      FROM provenance_claims AS claim JOIN sessions ON sessions.session_id = claim.session_id
      WHERE claim.path = ${path} AND claim.from_at - ${DECLARED_LOOKBACK_MS} <= ${stamp} AND (claim.until_at IS NULL OR claim.until_at >= ${stamp})
        AND sessions.repository_id IS ${repositoryId}
    `);
    return rows.map(row => ({ sessionId: row.sessionId, ...(row.agentId === "" ? {} : { agentId: row.agentId }) }));
  }

  sessions(): readonly StoredSessionSummary[] {
    return listSessions(this.#recorded(), { repositoryIds: this.#repositoryId ?? undefined });
  }

  session(sessionId: string): StoredSessionSummary | undefined {
    return listSessions(this.#recorded(), { sessionId })[0];
  }

  /**
   * {@link session} as the database holds it on disk, this process's waiting record writes not made first: for a caller
   * that must not wait for another process's write lock, and knows itself what this process recorded.
   */
  storedSession(sessionId: string): StoredSessionSummary | undefined {
    return listSessions(this.#database, { sessionId })[0];
  }

  /**
   * The agent that started `sessionId` as its row holds it on disk: what its host told at an open, or what a launcher
   * recorded since (`provenance_dispatch`). A session whose host tells none takes it from here when it opens again.
   */
  storedLineage(sessionId: string): AgentRef | undefined {
    const row = this.#database.select({ by: sessions.dispatchedBySessionId, agent: sessions.dispatchedByAgentId })
      .from(sessions).where(eq(sessions.sessionId, sessionId)).get();
    return row === undefined ? undefined : dispatchedRef(row.by, row.agent) ?? undefined;
  }

  linkWork(link: WorkLink, createdAt = Date.now()): void {
    // The URL is stored scrubbed of secrets, as an event's payload is (`storedPayload` in the runtime), on the first link
    // and when the same kind and reference is linked again: a password in it becomes `[redacted:url-password:<6 hex>]`
    // and the rest of the URL stays.
    const url = typeof link.url === "string" ? scrubSecrets(link.url) : null;
    this.#records.write(database => database
      .insert(workLinks)
      .values({ ...link, url, createdAt })
      .onConflictDoUpdate({
        target: [workLinks.sessionId, workLinks.kind, workLinks.reference],
        set: { url },
      })
      .run());
  }

  workLinks(sessionId: string): readonly WorkLinkRecord[] {
    return listWorkLinks(this.#recorded(), sessionId);
  }

  /**
   * The connection for a read of what this process recorded, its waiting writes made first: a link just added, a row
   * just opened, which a holder of a moment in another process would otherwise hide from the caller acting on it.
   */
  #recorded(): RerailDatabase {
    flushRecordWrites(this.path);
    return this.#database;
  }

  /**
   * The first `limit` places the record holds that the session's walks could not check (`recordDiscoveryGap`), in the order
   * met, with the record that says they met more where it falls: the bridge reads it as its bound, at each open of a
   * session's evaluator. Read as the database holds them now: it makes none of this process's waiting record writes
   * first, which would hold this thread, and so every session's hooks, for another process's write lock up to 5 s. A
   * place whose write still waits reads as not held, and the bridge tells it once more at most, since a told place
   * counts as held from then on; its event id is its key's digest, so its record is not doubled.
   */
  discoveryGaps(sessionId: string, limit: number): readonly DiscoveryGapRecord[] {
    return listDiscoveryGaps(this.#database, sessionId, limit, true);
  }

  close(): void {
    this.#records.close();
    if (this.#ownsDatabase) this.#database.$client.close();
  }
}

type EventRow = typeof events.$inferInsert & { eventId: string; payloadJson: string; payloadV8: Buffer };

/** The event a steer's receipt is recorded as: its id is the receipt's, so a receipt recorded twice counts once. */
function steerEvent(session: AdapterSession, receiptId: string, ruleIds: readonly string[]): SessionEvent {
  return { sessionId: session.sessionId, eventId: `steering-delivered:${receiptId}`, kind: "steering-delivered", payload: { ruleIds: [...ruleIds] } };
}

/**
 * The row of `event`, observed at its own `observedAt`, else at `happenedAt` (`SessionAttribution.observedAt`), else now,
 * and its id, where it has none, made now: a write that waits for the lock is made later with both.
 */
function eventRow(event: SessionEvent, happenedAt?: number): EventRow {
  return {
    sessionId: event.sessionId,
    eventId: event.eventId ?? randomUUID(),
    kind: event.kind,
    observedAt: event.observedAt ?? happenedAt ?? Date.now(),
    payloadJson: payloadText(event.payload),
    payloadV8: serialize(event.payload),
  };
}

/**
 * The record of lost events (`recordLostEvents`) over the stretch `stretch`, oldest first, counting `counted`, the
 * events of it whose rows are gone: its id names the stretch's last event and it takes that event's time. Undefined
 * when it counts none.
 */
function lostEventsRow(sessionId: string, stretch: readonly LostEvent[], counted: readonly LostEvent[] = stretch): EventRow | undefined {
  const [end, first, last] = [stretch.at(-1), counted[0], counted.at(-1)];
  if (end === undefined || first === undefined || last === undefined) return undefined;
  const payload: LostEvents = {
    count: counted.length, kinds: kindCounts(counted), firstEventId: first.eventId, lastEventId: last.eventId,
    firstObservedAt: first.observedAt, lastObservedAt: last.observedAt,
  };
  return eventRow({ sessionId, eventId: `${LOST_EVENTS_ID}${end.eventId}`, kind: LOST_EVENTS_KIND, observedAt: end.observedAt, payload });
}

/** How many of `lost` there are of each kind. */
function kindCounts(lost: readonly LostEvent[]): Record<string, number> {
  const kinds: Record<string, number> = {};
  for (const event of lost) kinds[event.kind] = (kinds[event.kind] ?? 0) + 1;
  return kinds;
}

/**
 * The events of `lost`, a stretch of the session's ledger oldest first, that no record of lost events has counted and
 * whose rows the history lacks. A record names the last event of the stretch it looked over, and an open's stretch
 * ends at the ledger's end, so the session's newest record names the furthest: its write looked at every event up to
 * that one, and only those after it are left.
 */
function uncountedLostEvents(database: RerailDatabase, sessionId: string, lost: readonly LostEvent[]): LostEvent[] {
  const countedThrough = newestLostEventsEnd(database, sessionId);
  const from = lost.findIndex(event => event.eventId === countedThrough) + 1;
  return lost.slice(from).filter(event => !holdsEvent(database, sessionId, event.eventId));
}

/** The event the session's newest record of lost events names (one read on `events_session_kind_sequence`). */
function newestLostEventsEnd(database: RerailDatabase, sessionId: string): string | undefined {
  const row = database.select({ eventId: events.eventId }).from(events)
    .where(and(eq(events.sessionId, sessionId), eq(events.kind, LOST_EVENTS_KIND)))
    .orderBy(desc(events.sequence)).limit(1).get();
  return row?.eventId.slice(LOST_EVENTS_ID.length);
}

/** Whether the session's history holds the row of `eventId` (one lookup on `events_session_event`). */
function holdsEvent(database: RerailDatabase, sessionId: string, eventId: string): boolean {
  return database.select({ eventId: events.eventId }).from(events)
    .where(and(eq(events.sessionId, sessionId), eq(events.eventId, eventId))).get() !== undefined;
}

/** The payload of the session's latest rule coverage event, as stored. */
function latestCoverage(database: RerailDatabase, sessionId: string): string | undefined {
  return database.select({ payloadJson: events.payloadJson }).from(events)
    .where(and(eq(events.sessionId, sessionId), eq(events.kind, "rule-coverage")))
    .orderBy(desc(events.sequence)).limit(1).get()?.payloadJson;
}

function rowBytes(row: EventRow): number {
  return row.payloadJson.length + row.payloadV8.byteLength;
}

/**
 * Inserts `row`, and says whether it put the session's row back. A `rerail reset` rebuilt the tables underneath a
 * running session, or another program removed its row: it is gone, so `restore` puts it back and the event goes in after
 * it. The events before the reset are gone by design; these are not.
 */
function insertEvent(database: RerailDatabase, row: EventRow, restore: typeof sessions.$inferInsert | undefined): boolean {
  try {
    database.insert(events).values(row).onConflictDoNothing().run();
    return false;
  } catch (error) {
    if (restore === undefined || !isForeignKeyFailure(error)) throw error;
    const resolved = resolveSessionLocation(database, restore.cwd);
    const checkoutPath = restore.checkoutPath ?? resolved.checkoutPath;
    const canonicalCwd = restore.canonicalCwd ?? resolved.canonicalCwd;
    database.insert(sessions).values({ ...restore, checkoutPath, canonicalCwd }).onConflictDoNothing().run();
    database.insert(events).values(row).onConflictDoNothing().run();
    return true;
  }
}

/**
 * A scope's all-time steer figures as their kept parts: its steers, each rule's, each rule's violations a steer reached
 * the coding agent for, and each noted session's declines: the violations its notes declined a steer of.
 */
interface SteerParts {
  steers: number;
  readonly byRule: Map<string, number>;
  readonly delivered: Map<string, Set<string>>;
  readonly declines: Map<string, readonly RuleViolation[]>;
  /** The newest note read: the notes after it are read at the next refresh. */
  note: NoteMark;
}

/** A note by its rowid, with its id: a VACUUM may number notes again, and a new note is then known by a rowid above another's. */
type NoteMark = { readonly rowid: number; readonly id: string | null };

/** The newest note by rowid, one seek of the table's end. */
function lastNote(database: RerailDatabase): NoteMark {
  return database.get<NoteMark | undefined>(sql`SELECT rowid, id FROM ${steerFeedback} ORDER BY rowid DESC LIMIT 1`) ?? { rowid: 0, id: null };
}

/** Whether the note `mark` names still has its rowid; a deleted note's rowid can go to the next note written. */
function noteStays(database: RerailDatabase, mark: NoteMark): boolean {
  if (mark.id === null) return true;
  return database.get<{ id: string } | undefined>(sql`SELECT id FROM ${steerFeedback} WHERE rowid = ${mark.rowid}`)?.id === mark.id;
}

/**
 * The sessions that `owns` of the notes written after `mark`, by rowid (one row each), and the newest note then;
 * undefined when `mark` moved.
 */
function notesAbove(database: RerailDatabase, mark: NoteMark, owns: (session: SQL) => SQL): { last: NoteMark; sessions: string[] } | undefined {
  if (!noteStays(database, mark)) return undefined;
  const rows = database.all<NoteMark & { sessionId: string | null }>(sql`SELECT note.rowid AS rowid, note.id AS id,
    CASE WHEN ${owns(sql`note.session_id`)} THEN note.session_id END AS sessionId
    FROM ${steerFeedback} note WHERE note.rowid > ${mark.rowid} ORDER BY note.rowid`);
  const newest = rows.at(-1);
  return { last: newest === undefined ? mark : { rowid: newest.rowid, id: newest.id }, sessions: rows.flatMap(row => row.sessionId ?? []) };
}

/**
 * The sessions that `owns` whose notes a change since the boundary can place again (`declinedAudit`): each with a note
 * recorded at or after a receipt it received since (`receipts`), or after the start of an audit finished since
 * (`auditIds`), its own or a tie it claimed. A note is placed by its session's receipts up to it and its audits started
 * by then, so a later receipt or audit cannot move it. The owner is probed first, so another scope's notes are not read.
 */
function placedAgain(database: RerailDatabase, receipts: SQL, auditIds: readonly string[], owns: (session: SQL) => SQL): string[] {
  const named = sql`json_each(${JSON.stringify(auditIds)}) named CROSS JOIN ${audits} audit ON audit.audit_id = named.value`;
  return database.all<{ sessionId: string }>(sql`SELECT DISTINCT changed.sessionId AS sessionId FROM (
      SELECT ${events.sessionId} AS sessionId, ${events.observedAt} AS at FROM ${events} WHERE ${receipts}
      UNION ALL SELECT audit.session_id, audit.started_at FROM ${named} WHERE audit.session_id IS NOT NULL
      UNION ALL SELECT claim.session_id, audit.started_at FROM ${named} CROSS JOIN ${auditClaimants} claim ON claim.audit_id = audit.audit_id
    ) changed
    WHERE CASE WHEN ${owns(sql`changed.sessionId`)}
      THEN EXISTS (SELECT 1 FROM ${steerFeedback} note WHERE note.session_id = changed.sessionId AND note.recorded_at >= changed.at) ELSE 0 END`)
    .map(row => row.sessionId);
}

/**
 * Whether a receipt naming the rule `ruleId` reached `session` at or after `at`, from 0 on as `receiptsSince(0)` takes
 * them: the session's receipts from `at`, by its receipt index.
 */
const receiptAfter = (session: SQL, ruleId: SQL, at: SQL, valid: SQL) => sql`EXISTS (
  SELECT 1 FROM ${events}, ${receiptRules(valid)} WHERE ${events.sessionId} = ${session} AND ${events.kind} = 'steering-delivered'
    AND ${events.observedAt} >= ${at} AND ${events.observedAt} >= 0 AND ${RULE_NAMED} AND rule.value = ${ruleId})`;

/**
 * Each audit and rule (`auditId`, `ruleId`) of the finished audits `ids` names whose steer reached the coding agent, as
 * `deliveredAudits` pairs them: a receipt naming the rule reached a session of the audit that `owns` (its own, or one
 * that claimed its tie, `page_ties`) at or after the audit finished.
 */
const deliveredOf = (ids: readonly string[], valid: SQL, owns: (session: SQL) => SQL) => sql`
  SELECT steered.audit_id AS auditId, steered.rule_id AS ruleId
  FROM json_each(${JSON.stringify(ids)}) named CROSS JOIN ${audits} audit ON audit.audit_id = named.value
  CROSS JOIN ${auditViolations} steered ON steered.audit_id = audit.audit_id
  WHERE steered.session_id IS NOT NULL AND steered.logged = 0 AND ${owns(sql`steered.session_id`)}
    AND ${receiptAfter(sql`steered.session_id`, sql`steered.rule_id`, sql`audit.finished_at`, valid)}
  UNION
  SELECT tied.auditId, tied.ruleId FROM ${PAGE_TIES} CROSS JOIN ${audits} audit ON audit.audit_id = tied.auditId
  WHERE tied.logged = 0 AND ${owns(sql`tied.sessionId`)} AND ${receiptAfter(sql`tied.sessionId`, sql`tied.ruleId`, sql`audit.finished_at`, valid)}`;

/** The all-time steer figures: the kept parts, each rule's declined violations, and how many of its delivered are among them. */
type SteerFigures = SteerParts & { readonly declined: Map<string, Set<string>>; readonly alsoDeclined: Map<string, number> };

type RuleViolation = { ruleId: string; violation: string };

/**
 * The all-time steer figures, kept below a reader's boundary (`KeptActivity`). The receipts above it add their steers
 * and the violations they delivered a steer of; an audit finished since adds those a receipt reached its sessions for
 * at or after its finish, since a steer reaches the agent after its audit finished. A session with a note written
 * since, or a receipt or a finished audit that can place one of its notes again (`placedAgain`), in any scope, has its
 * declines read again from its own notes, receipts and findings, not the scope's: they take the place of those kept.
 */
class AllTimeSteers implements KeptPart<SteerParts, SteerFigures> {
  readonly stamped = "steers";
  readonly #source: EventSource;
  readonly #scope: Scope;
  readonly #checkout: string | undefined;

  constructor(source: EventSource, scope: Scope, checkout: string | undefined) {
    this.#source = source;
    this.#scope = scope;
    this.#checkout = checkout;
  }

  whole(): SteerParts {
    const receipts = receiptsSince(0, this.#scope, this.#checkout);
    const { prefix, notes, ties } = steerActivity(this.#scope, this.#checkout);
    const declines = this.#declinesOf(prefix, notes, ties);
    const parts: SteerParts = { steers: 0, byRule: new Map(), delivered: new Map(), declines, note: lastNote(this.#source.database) };
    this.#addReceipts(parts, receipts);
    const owners = steerActivity(this.#scope, this.#checkout, undefined, 0);
    this.#addDeliveries(parts, owners.prefix, receipts, valid => deliveredAudits(receipts, valid, owners.ties));
    return parts;
  }

  fold(kept: SteerParts, above: Above): boolean {
    const { database } = this.#source;
    const notes = notesAbove(database, kept.note, this.#owns);
    if (notes === undefined) return false;
    kept.note = notes.last;
    const fresh = receiptsAbove(database, { repositoryIds: this.#scope, checkout: this.#checkout }, above.sequence);
    const since = sql`${events.sequence} IN (SELECT value FROM json_each(${JSON.stringify(fresh)}))`;
    if (fresh.length > 0) this.#addSince(kept, sql`${since} AND ${events.observedAt} >= 0`);
    if (above.finished.length > 0) this.#addFinished(kept, above.finished);
    this.#placeAgain(kept, [...notes.sessions, ...placedAgain(database, since, [...above.finished, ...above.outside], this.#owns)]);
    return true;
  }

  /** Whether `session` steers or notes in the scope (`ownsSteers`). */
  readonly #owns = (session: SQL): SQL => ownsSteers(session, this.#scope, this.#checkout);

  /**
   * The receipts `receipts` selects, from 0 on as `receiptsSince(0)` takes them: their steers, and the violations they
   * delivered a steer of, each placed by its session's own findings and ties.
   */
  #addSince(kept: SteerParts, receipts: SQL): void {
    this.#addReceipts(kept, receipts);
    const ties = sql`${requestedTies(sql`SELECT DISTINCT ${events.sessionId} FROM ${events} WHERE ${receipts}`)},`;
    this.#addDeliveries(kept, ties, receipts, valid => deliveredAudits(receipts, valid, PAGE_TIES));
  }

  /** The violations the finished audits `ids` names delivered a steer of to a session that steers in the scope (`deliveredOf`). */
  #addFinished(kept: SteerParts, ids: readonly string[]): void {
    const receipts = sql`${events.sessionId} IN (${auditSessions(ids)}) AND ${events.kind} = 'steering-delivered'`;
    this.#addDeliveries(kept, sql`${auditTies(ids)},`, receipts, valid => deliveredOf(ids, valid, this.#owns));
  }

  /** The declines of each of `sessions`, read again from its own notes, receipts and findings in place of those kept. */
  #placeAgain(kept: SteerParts, sessions: readonly string[]): void {
    if (sessions.length === 0) return;
    const ids = JSON.stringify([...new Set(sessions)]);
    const requested = sql`${requestedTies(sql`SELECT value FROM json_each(${ids})`)},`;
    // Each session's notes, when it notes in the scope (a probe of its owner row).
    const noted = sql`note.session_id IN (SELECT value FROM json_each(${ids})) AND ${ownsSteers(sql`note.session_id`, this.#scope, this.#checkout)}`;
    for (const session of sessions) kept.declines.delete(session);
    for (const [session, rows] of this.#declinesOf(requested, noted, PAGE_TIES)) kept.declines.set(session, rows);
  }

  /** The kept parts with each rule's declined violations, over every noted session's, and how many were delivered too. */
  answer(kept: SteerParts): SteerFigures {
    const declined = new Map<string, Set<string>>();
    for (const rows of kept.declines.values()) for (const row of rows) addTo(declined, row);
    const alsoDeclined = new Map([...declined].map(([ruleId, violations]): [string, number] => {
      const delivered = kept.delivered.get(ruleId);
      return [ruleId, [...violations].filter(violation => delivered?.has(violation) === true).length];
    }));
    return { ...kept, declined, alsoDeclined };
  }

  /** The steers of the receipts `receipts` selects, overall and by the rules each names. */
  #addReceipts(parts: SteerParts, receipts: SQL | undefined): void {
    const { database } = this.#source;
    parts.steers += database.get<{ steers: number }>(sql`SELECT ${steerTotal(receipts ?? sql`1`)} AS steers`).steers;
    for (const row of readPastDamage(this.#source, receipts, valid => database.all<{ ruleId: string; deliveries: number }>(sql`
      SELECT rule.value AS ruleId, count(DISTINCT ${events.sequence}) AS deliveries FROM ${events}, ${receiptRules(valid)}
      WHERE ${receipts} AND ${RULE_NAMED} GROUP BY rule.value`))) {
      parts.byRule.set(row.ruleId, (parts.byRule.get(row.ruleId) ?? 0) + row.deliveries);
    }
  }

  /**
   * The violations of the steers `steers` gives over the receipts `receipts` reads (`deliveredAudits`, `deliveredOf`);
   * `prefix`, empty or ending in a comma, names the ties they read.
   */
  #addDeliveries(parts: SteerParts, prefix: SQL, receipts: SQL | undefined, steers: (valid: SQL) => SQL): void {
    const { database } = this.#source;
    const rows = readPastDamage(this.#source, receipts, valid => database.all<RuleViolation>(sql`
      WITH ${prefix} delivered_steers AS (${steers(valid)})
      SELECT DISTINCT violation.rule_id AS ruleId, ${violationIdentity("violation")} AS violation
      FROM ${violationsOfSteers("delivered_steers", 0, this.#scope, this.#checkout)}`));
    for (const row of rows) addTo(parts.delivered, row);
  }

  /** The violations the notes `notes` selects declined a steer of (`declinedSteers`), by each note's session; `prefix` as above. */
  #declinesOf(prefix: SQL, notes: SQL, ties: SQL): Map<string, RuleViolation[]> {
    const rows = this.#source.database.all<RuleViolation & { sessionId: string }>(sql`WITH ${prefix} ${declinedSteers(notes, ties, true)}
      SELECT DISTINCT steer.sessionId AS sessionId, violation.rule_id AS ruleId, ${violationIdentity("violation")} AS violation
      FROM ${violationsOfSteers("declined_steers", 0, this.#scope, this.#checkout)}`);
    const declines = new Map<string, RuleViolation[]>();
    for (const { sessionId, ruleId, violation } of rows) {
      const session = declines.get(sessionId);
      if (session === undefined) declines.set(sessionId, [{ ruleId, violation }]);
      else session.push({ ruleId, violation });
    }
    return declines;
  }
}

/** The sessions of the audits `ids` names, by the audits' keys: each audit's own session, and each claimant of a tie. */
function auditSessions(ids: readonly string[]): SQL {
  const named = sql`SELECT value FROM json_each(${JSON.stringify(ids)})`;
  return sql`SELECT session_id AS sessionId FROM ${audits} WHERE audit_id IN (${named}) AND session_id IS NOT NULL
    UNION SELECT session_id FROM ${auditClaimants} WHERE audit_id IN (${named})`;
}

/** Whether `session` steers in the scope (`steer_sessions`, probed by its key), as `steerOwners` selects; any for the machine. */
function ownsSteers(session: SQL, scope: Scope, checkout: string | undefined): SQL {
  if (scope === undefined && checkout === undefined) return sql`1 = 1`;
  const key = sql`owner.checkout_key = ${checkout === undefined ? "" : `:${checkout}`}`;
  const repository = scope === undefined ? undefined : inRepositories(sql`owner.repository_id`, scope);
  return sql`EXISTS (SELECT 1 FROM steer_sessions owner WHERE ${and(sql`owner.session_id = ${session}`, key, repository)})`;
}

function addTo(sets: Map<string, Set<string>>, { ruleId, violation }: RuleViolation): void {
  const set = sets.get(ruleId);
  if (set === undefined) sets.set(ruleId, new Set([violation]));
  else set.add(violation);
}

/**
 * Read-only view over a database written by {@link SqliteSessionStore}.
 *
 * With a `repositoryId` (a key, or a key and the clone ids of its checkouts), listings and aggregates cover
 * only that repository's sessions; a call that names `repositoryIds` uses those instead. A session addressed
 * by its id is found whichever repository recorded it.
 *
 * The database may not exist yet when a viewer starts before any session has
 * been recorded; reads then report no sessions and the handle is opened on the
 * first read after the writer creates the file.
 */
export class SqliteSessionReader {
  readonly path: string;
  readonly #database: LazyReadonlyRerailDatabase;
  readonly #repositoryIds: string | readonly string[] | undefined;
  readonly #log: StoredListLog;
  // not checkout-keyed: counts by session id, replaced on each page read.
  readonly #pageCounts: PageCounts = { filter: "", rows: new Map() };
  // The all-time steer figures of a few scopes, kept below a boundary (`KeptActivity`): the four share one kept part.
  readonly #allTime = new KeptActivity();

  /** `log`: where the line that names an event whose stored text does not read goes (`sayLeftOut`). */
  constructor(path: string, { repositoryId, log = process.stderr, opener }: RepositoryScope & { log?: StoredListLog; opener?: OpenReader } = {}) {
    this.path = path;
    this.#repositoryIds = repositoryId;
    this.#log = log;
    this.#database = new LazyReadonlyRerailDatabase(path, opener);
  }

  sessions(repositoryIds: readonly string[] | undefined = undefined): readonly StoredSessionSummary[] {
    const database = this.#database.open();
    return database === undefined ? [] : listSessions(database, { repositoryIds: repositoryIds ?? this.#repositoryIds });
  }

  session(sessionId: string): StoredSessionSummary | undefined {
    const database = this.#database.open();
    return database === undefined ? undefined : listSessions(database, { sessionId })[0];
  }

  /**
   * The open sessions of `host` active at or after `since`, and those among `sessionIds` whatever their activity.
   * `sessionIds` names existing status files. The daemon's stop ends every open session, so an ended session with
   * a file may still be running. Its next event opens it again. An open session whose end hook did not arrive
   * only gets a status line while its activity is recent.
   */
  drawnSessions(host: AdapterSession["host"], since: number, sessionIds: readonly string[]): DrawnSession[] {
    const database = this.#database.open();
    if (database === undefined) return [];
    // Bind the file names once for both filters so large status folders stay within SQLite's parameter limit.
    // Skip ended sessions without a file before looking up their last event.
    return database.all<DrawnSession>(sql`
      WITH named(session_id) AS MATERIALIZED (SELECT value FROM json_each(${JSON.stringify(sessionIds)}))
      SELECT * FROM (
        SELECT
          session.session_id AS sessionId, session.cwd AS cwd, session.ended_at AS endedAt,
          coalesce((SELECT event.observed_at FROM ${events} AS event WHERE event.session_id = session.session_id
            ORDER BY event.sequence DESC LIMIT 1), session.started_at) AS lastActiveAt
        FROM ${sessions} AS session WHERE session.host = ${host} AND (session.ended_at IS NULL OR session.session_id IN named)
      ) AS drawn WHERE drawn.lastActiveAt >= ${since} OR drawn.sessionId IN named
    `);
  }

  hud(sessionId: string): SessionHud {
    const database = this.#database.open();
    if (database === undefined) return { activeRuleCount: null, steeringCount: null, overlays: [] };
    const source = { database, log: this.#log };
    // Read coverage, lifetime totals, and the catalog signature from one snapshot.
    return database.transaction(() => {
      const { owners, catalog, current } = hudRules(source, sessionId);
      return {
        activeRuleCount: current === undefined ? null : current.activeRuleCount,
        steeringCount: trackedFromStart(source, sessionId) ? steeringCount(source, sessionId) : null,
        overlays: current !== undefined && isWorktreePack(catalog.packs.get(WORKTREE_PACK_ID)) ? [WORKTREE_PACK_ID] : [],
        ...sessionConflictFooter(database, sessionId, owners),
      };
    });
  }

  /**
   * What the session's whole transcript says it missed, however much of it a reader has loaded: events its host
   * never delivered (`events-dropped` counts), events whose rows a power cut took (`events-lost` counts), boundaries
   * that answered before the shell-write check finished or before code rules were running, tool edits of files Git
   * ignores, changes to Git's ignore rules, and what the shell-write check could not check, the record that says it
   * met more of those than the record takes counted apart (`MORE_DISCOVERY_GAPS_EVENT`). Indexed by session and kind. A
   * record of dropped or lost events whose text is no JSON counts none, and is named once (`readPastDamage`).
   */
  gaps(sessionId: string): SessionGaps {
    const database = this.#database.open();
    if (database === undefined) return { ...NO_GAPS };
    const counts = and(eq(events.sessionId, sessionId), inArray(events.kind, ["events-dropped", LOST_EVENTS_KIND]));
    const row = readPastDamage({ database, log: this.#log }, counts, valid => database.all<Omit<SessionGaps, "discoveryGapsMore"> & { discoveryGapsMore: number }>(sql`
      SELECT
        coalesce(sum(CASE WHEN ${events.kind} = 'events-dropped' AND ${valid} THEN coalesce(json_extract(${events.payloadJson}, '$.count'), 0) END), 0) AS droppedEvents,
        coalesce(sum(CASE WHEN ${events.kind} = 'events-lost' AND ${valid} THEN coalesce(json_extract(${events.payloadJson}, '$.count'), 0) END), 0) AS lostEvents,
        count(*) FILTER (WHERE ${events.kind} = 'source-discovery-pending') AS uncheckedBoundaries,
        count(*) FILTER (WHERE ${events.kind} = 'code-rules-pending') AS codeRulesPendingBoundaries,
        count(*) FILTER (WHERE ${events.kind} = 'ignored-edit') AS ignoredEdits,
        count(*) FILTER (WHERE ${events.kind} = 'ignore-rules-changed') AS ignoreRuleChanges,
        count(*) FILTER (WHERE ${events.kind} = 'source-discovery-gap' AND ${events.eventId} <> ${MORE_DISCOVERY_GAPS_EVENT}) AS discoveryGaps,
        count(*) FILTER (WHERE ${events.kind} = 'source-discovery-gap' AND ${events.eventId} = ${MORE_DISCOVERY_GAPS_EVENT}) AS discoveryGapsMore
      FROM ${events}
      WHERE ${events.sessionId} = ${sessionId}
        AND ${events.kind} IN ('events-dropped', 'events-lost', 'source-discovery-pending', 'code-rules-pending', 'ignored-edit', 'ignore-rules-changed', 'source-discovery-gap')
    `)[0]);
    return row === undefined ? { ...NO_GAPS } : { ...row, discoveryGapsMore: row.discoveryGapsMore > 0 };
  }

  /** The first `limit` places the session's walks could not check, in the order the session met them; no record that says they met more. */
  discoveryGaps(sessionId: string, limit: number): readonly DiscoveryGapRecord[] {
    const database = this.#database.open();
    return database === undefined ? [] : listDiscoveryGaps(database, sessionId, limit, false);
  }

  /**
   * The steers the session's coding agent declined, each with the reason it recorded and the audit whose steer it was.
   * Only a note says a steer was declined: an agent can decline one without recording why, so a steer with no note is
   * not known to be followed either. In one repository's history (`repositoryIds`) the count holds what that repository's
   * figures do (`counted`); the notes are all the session's.
   */
  declines(sessionId: string, repositoryIds: readonly string[] | undefined = undefined): SessionDeclines {
    const database = this.#database.open();
    if (database === undefined) return { violations: 0, notes: [] };
    const scope = repositoryIds ?? this.#repositoryIds;
    const ties = requestedTies(sql`SELECT ${sessionId}`);
    return database.transaction(() => ({
      violations: database.all<{ total: number }>(sql`WITH ${ties}
        SELECT ${declinedViolationCount(sql`${sessionId}`, scope, PAGE_TIES)} AS total`)[0]?.total ?? 0,
      notes: database.all<DeclineNote>(sql`WITH ${ties}
        SELECT note.rule_id AS ruleId, note.reason AS reason, note.recorded_at AS recordedAt, ${PAGE_DECLINED_AUDIT} AS auditId
        FROM ${steerFeedback} note
        WHERE note.session_id = ${sessionId}
        ORDER BY note.recorded_at, note.rowid
      `),
    }));
  }

  /**
   * The notes of the sessions `sessionIds` placed on the steer each declined, oldest first: `violations_list` marks
   * each violation of such a steer's audit and rule with the reasons. A note no audit steered before is left out.
   */
  placedDeclineNotes(sessionIds: readonly string[]): Array<DeclineNote & { auditId: string }> {
    const database = this.#database.open();
    if (database === undefined || sessionIds.length === 0) return [];
    return database.all<DeclineNote & { auditId: string }>(sql`WITH ${requestedTies(sql`SELECT value FROM json_each(${JSON.stringify(sessionIds)})`)}
      SELECT ruleId, reason, recordedAt, auditId FROM (
        SELECT note.rule_id AS ruleId, note.reason AS reason, note.recorded_at AS recordedAt, ${PAGE_DECLINED_AUDIT} AS auditId,
          note.rowid AS seq
        FROM ${steerFeedback} note
        WHERE note.session_id IN (${sql.join(sessionIds.map(id => sql`${id}`), sql`, `)})
      ) WHERE auditId IS NOT NULL
      ORDER BY recordedAt, seq
    `);
  }

  /**
   * The steers of the sessions `sessionIds` that reached the coding agent, each as the audit and rule it spoke for
   * (`deliveredAudits`): `violations_list` marks each violation of such an audit and rule delivered. A receipt whose
   * text is no JSON delivers none, and is named once (`readPastDamage`).
   */
  deliveredSteers(sessionIds: readonly string[]): Array<{ auditId: string; ruleId: string }> {
    const database = this.#database.open();
    if (database === undefined || sessionIds.length === 0) return [];
    const receipts = and(inArray(events.sessionId, [...sessionIds]), eq(events.kind, "steering-delivered"));
    const ties = requestedTies(sql`SELECT value FROM json_each(${JSON.stringify(sessionIds)})`);
    return readPastDamage({ database, log: this.#log }, receipts, valid => database.all<{ auditId: string; ruleId: string }>(
      sql`WITH ${ties} ${deliveredAudits(receipts, valid, PAGE_TIES)}`));
  }

  /**
   * Per rule, its violations in range that a steer reached the coding agent for, counted as `rules_activity` counts the
   * rule's violations (`violationIdentity`, decision 0793): each once however many of its steers reached the agent.
   * Receipts drive the read, as notes drive `declinedByRule`: the audits the receipts in range delivered
   * (`deliveredAudits`), then each one's findings of the rule (`violationsOfSteers`). `alsoDeclined` is how many of them
   * a note declined a steer of, this one or another (`declinedSteers`): a note and a receipt each find their audit by
   * time, apart, so a declined violation is not always a delivered one.
   */
  deliveredByRule(since: number, repositoryIds: readonly string[] | undefined = undefined, checkout?: string): Map<string, DeliveredViolations> {
    const database = this.#database.open();
    if (database === undefined) return new Map();
    const scope = repositoryIds ?? this.#repositoryIds;
    if (since === 0) {
      const { delivered, alsoDeclined } = this.#steerParts(database, scope, checkout);
      return new Map([...delivered].map(([ruleId, violations]) => [ruleId, { delivered: violations.size, alsoDeclined: alsoDeclined.get(ruleId) ?? 0 }]));
    }
    const receipts = receiptsSince(since, scope, checkout);
    const { prefix, notes, ties } = steerActivity(scope, checkout, since, since);
    const rows = readPastDamage({ database, log: this.#log }, receipts, valid => database.all<DeliveredViolations & { ruleId: string }>(sql`
      WITH ${prefix} delivered_steers AS (${deliveredAudits(receipts, valid, ties)}),
      ${declinedSteers(notes, ties)},
      declined_violations AS MATERIALIZED (
        SELECT DISTINCT ${violationIdentity("violation")} AS violation FROM ${violationsOfSteers("declined_steers", since, scope, checkout)}
      )
      SELECT ruleId, count(*) AS delivered, sum(violation IN (SELECT violation FROM declined_violations)) AS alsoDeclined FROM (
        SELECT DISTINCT violation.rule_id AS ruleId, ${violationIdentity("violation")} AS violation
        FROM ${violationsOfSteers("delivered_steers", since, scope, checkout)}
      ) GROUP BY ruleId
    `));
    return new Map(rows.map(({ ruleId, delivered, alsoDeclined }) => [ruleId, { delivered, alsoDeclined }]));
  }

  /**
   * Per rule, how many of its violations in range the coding agent declined a steer of, counted as `rules_activity`
   * counts the rule's violations (`violationIdentity`, decision 0793): each once however many of its steers a note
   * declined. A declined steer is in range when its audit started in it. Each is a violation recorded on Steer, so none is Log only. Notes drive the read (`declinedSteers`).
   */
  declinedByRule(since: number, repositoryIds: readonly string[] | undefined = undefined, checkout?: string): Map<string, number> {
    const database = this.#database.open();
    if (database === undefined) return new Map();
    const scope = repositoryIds ?? this.#repositoryIds;
    if (since === 0) return new Map([...this.#steerParts(database, scope, checkout).declined].map(([ruleId, violations]) => [ruleId, violations.size]));
    const { prefix, notes, ties } = steerActivity(scope, checkout, since);
    const rows = database.all<{ ruleId: string; declined: number }>(sql`
      WITH ${prefix} ${declinedSteers(notes, ties)}
      SELECT violation.rule_id AS ruleId, count(DISTINCT ${violationIdentity("violation")}) AS declined
      FROM ${violationsOfSteers("declined_steers", since, scope, checkout)}
      GROUP BY violation.rule_id
    `);
    return new Map(rows.map(({ ruleId, declined }) => [ruleId, declined]));
  }

  /** The scope's all-time steer figures (`AllTimeSteers`), read from what came above the kept part's boundary. */
  #steerParts(database: RerailDatabase, scope: Scope, checkout: string | undefined): SteerFigures {
    return this.#allTime.read(database, { repositoryIds: scope, checkout }, new AllTimeSteers({ database, log: this.#log }, scope, checkout));
  }

  events(sessionId: string, query: SessionEventQuery = {}): readonly SessionEventRecord[] {
    const database = this.#database.open();
    if (database === undefined) return [];
    const limit = Math.min(Math.max(1, Math.trunc(query.limit ?? SESSION_EVENT_PAGE_LIMIT)), SESSION_EVENT_PAGE_LIMIT);
    // With `before`, the page is the last `limit` events before it: read backwards, returned in sequence order.
    const backwards = query.before !== undefined;
    const rows = database
      .select({
        sequence: events.sequence,
        sessionId: events.sessionId,
        eventId: events.eventId,
        kind: events.kind,
        observedAt: events.observedAt,
        payloadJson: events.payloadJson,
      })
      .from(events)
      .where(and(
        eq(events.sessionId, sessionId),
        gt(events.sequence, Math.max(0, Math.trunc(query.after ?? 0))),
        backwards ? lt(events.sequence, Math.trunc(query.before!)) : undefined,
      ))
      .orderBy(backwards ? desc(events.sequence) : asc(events.sequence))
      .limit(limit)
      .all();
    if (backwards) rows.reverse();
    // A row whose text is no JSON keeps its place with no payload: the page stays whole, so a reader's next page and
    // its "earlier events" read as for any other page.
    return rows.map(({ payloadJson, ...row }) => ({ ...row, payload: parsedRow(payloadJson) }));
  }

  workLinks(sessionId: string): readonly WorkLinkRecord[] {
    const database = this.#database.open();
    return database === undefined ? [] : listWorkLinks(database, sessionId);
  }

  /** Most recently active first. Count changed sessions only after cutting off the cursor lookahead. */
  sessionPage(query: SessionPageQuery, repositoryIds: readonly string[] | undefined = undefined): SessionPage {
    // A malformed cursor is refused whether or not any history exists yet.
    const page = pageOrder(query);
    const database = this.#database.open();
    if (database === undefined) return { sessions: [], total: 0, nextCursor: null };
    const scope = repositoryIds ?? this.#repositoryIds;
    // The page and its total come from one snapshot, so a commit between them cannot make them disagree.
    return database.transaction(() => {
      const rows = sessionPageRows(database, scope, page, query.limit + 1);
      return {
        sessions: withPageCounts(database, withEventCounts(database, rows.slice(0, query.limit)), this.#pageCounts, scope, query.checkout),
        total: sessionPageTotal(database, scope, query.since, query.checkout),
        nextCursor: nextSessionCursor(rows, query.limit),
      };
    });
  }

  /** How many sessions started at or after `since`. */
  sessionCount(since: number, repositoryIds: readonly string[] | undefined = undefined, checkout?: string): number {
    const database = this.#database.open();
    if (database === undefined) return 0;
    return sessionPageTotal(database, repositoryIds ?? this.#repositoryIds, since, checkout, "starts");
  }

  /** How many sessions were active at or after `since` (`lastActiveAt`), however long ago they started. */
  activeSessionCount(since: number, repositoryIds: readonly string[] | undefined = undefined, checkout?: string): number {
    const database = this.#database.open();
    if (database === undefined) return 0;
    return sessionPageTotal(database, repositoryIds ?? this.#repositoryIds, since, checkout);
  }

  /**
   * Steers that reached a coding agent at or after `since`, in the sessions of `repositoryIds` (`steerTotal`): the sum
   * of the sessions' status lines, and events, so they can outnumber the violations they were for.
   */
  steerCount(since: number, repositoryIds: readonly string[] | undefined = undefined, checkout?: string): number {
    const database = this.#database.open();
    if (database === undefined) return 0;
    const scope = repositoryIds ?? this.#repositoryIds;
    if (since === 0) return this.#steerParts(database, scope, checkout).steers;
    return database.get<{ steers: number }>(sql`SELECT ${steerTotal(receiptsSince(since, scope, checkout))} AS steers`).steers;
  }

  /**
   * Steers per rule: steers in range, counted against each rule the delivery
   * named: the strings of its `ruleIds` list. A delivery that named no rule contributes to nothing, nor does one whose
   * text is no JSON, which is named once (`readPastDamage`).
   */
  steersByRule(since: number, repositoryIds: readonly string[] | undefined = undefined, checkout?: string): Map<string, number> {
    const database = this.#database.open();
    if (database === undefined) return new Map();
    const scope = repositoryIds ?? this.#repositoryIds;
    if (since === 0) return new Map(this.#steerParts(database, scope, checkout).byRule);
    const receipts = receiptsSince(since, scope, checkout);
    const rows = readPastDamage({ database, log: this.#log }, receipts, valid => database.all<{ ruleId: string; deliveries: number }>(sql`
      SELECT rule.value AS ruleId, count(DISTINCT ${events.sequence}) AS deliveries
      FROM ${events}, ${receiptRules(valid)}
      WHERE ${receipts} AND ${RULE_NAMED}
      GROUP BY rule.value
    `));
    return new Map(rows.map(row => [row.ruleId, row.deliveries]));
  }

  close(): void {
    this.#pageCounts.rows.clear();
    this.#allTime.clear();
    this.#database.close();
  }
}

/**
 * When the newest event in the Rerail database at `databasePath` was observed (epoch ms), read without writing; null
 * when it holds none or cannot be read. `rerail status` compares it with the hook failure log.
 */
export function lastObservedEventAt(databasePath: string): number | null {
  let database: RerailDatabase | undefined;
  try {
    database = openRerailDatabase(databasePath, { readonly: true });
    const [row] = database.select({ at: events.observedAt }).from(events).orderBy(desc(events.sequence)).limit(1).all();
    return row?.at ?? null;
  } catch {
    return null;
  } finally {
    database?.$client.close();
  }
}

/**
 * Which of `hosts` the Rerail database at `databasePath` holds a session of, read without writing in one pass; undefined
 * when it cannot be read. `rerail status` reads only Rerail's own records to tell that a coding agent's hooks or
 * extension never reached it.
 */
export function hostsWithSessions(databasePath: string, hosts: readonly RerailHost[]): ReadonlySet<RerailHost> | undefined {
  let database: RerailDatabase | undefined;
  try {
    database = openRerailDatabase(databasePath, { readonly: true });
    const rows = database.selectDistinct({ host: sessions.host }).from(sessions).where(inArray(sessions.host, [...hosts])).all();
    return new Set(rows.map(row => row.host));
  } catch {
    return undefined;
  } finally {
    database?.$client.close();
  }
}

/**
 * The record write of `receipt` in the database at `databasePath`, for a record writer (`openRecordWriter`): its event
 * (`steerEvent`), and, when a reset removed its session's row, that row put back, crediting the repository of the
 * checkout the session's folder is in. The file is opened read-only here to find that repository, which checks it is a
 * database this build can write, as a writable open does, without taking its write lock.
 */
export function steerReceiptWrite(databasePath: string, { session, receiptId, ruleIds }: SteerReceipt): RecordWrite {
  const database = openRerailDatabase(databasePath, { readonly: true });
  let repositoryId: string | null;
  try {
    repositoryId = checkoutRepository(database, session.cwd);
  } finally {
    database.$client.close();
  }
  const row = eventRow(steerEvent(session, receiptId, ruleIds));
  const restore = { ...session, repositoryId, startedAt: Date.now(), endedAt: null };
  return target => insertEvent(target, row, restore);
}

/**
 * The repository key of the checkout `cwd` is in; null when none is known, the lookup fails, or no person accepted the
 * checkout into that repository (`checkoutAccepted`), whose sessions the runtime files under none.
 */
function checkoutRepository(database: RerailDatabase, cwd: string): string | null {
  try {
    const checkout = lookupCheckout(database, cwd);
    return checkout === undefined || !checkoutAccepted(database, checkout) ? null : checkout.repositoryKey;
  } catch {
    return null;
  }
}

/*
 * The receipts of steers the daemon took from hooks while another process held the database's write lock, kept on
 * disk until their records are made. The hook that handed one over has ended by then, so a daemon that dies first
 * (killed, crashed, the machine shut down) would lose it, where the hook used to wait for the lock and record it
 * itself. One file per receipt in a folder beside the database (`rerail.sqlite-receipts`), named by its id's hash, which
 * goes once its record is made; the next daemon's start records what is left (`keptReceipts`). A receipt recorded twice
 * counts once, so a file a removal missed costs one more insert of nothing.
 */

/** A receipt kept on disk, and the record write that removes its file once queued behind the receipt's own write. */
export interface KeptReceipt {
  readonly receipt: SteerReceipt;
  /**
   * Removes the receipt's file once the database holds the receipt's event. A record writer makes writes in the order
   * they were asked for, so queued behind the receipt's own write it runs once that one is made, or failed: a record
   * that failed (the disk full, the database read-only) leaves the file for the next start, as a removal that fails
   * does.
   */
  readonly forget: RecordWrite;
}

function keptReceiptsFolder(databasePath: string): string {
  return `${databasePath}-receipts`;
}

/** Removes `file`; one a scanner holds on Windows stays, and the next start records it again, which counts once. */
function forgetFile(file: string): void {
  try {
    rmSync(file, { force: true });
  } catch {
    // Left for the next start.
  }
}

function keptReceipt(file: string, receipt: SteerReceipt): KeptReceipt {
  const where = and(eq(events.sessionId, receipt.session.sessionId), eq(events.eventId, steerEvent(receipt.session, receipt.receiptId, []).eventId!));
  return {
    receipt,
    forget: database => {
      if (database.select({ sequence: events.sequence }).from(events).where(where).get() !== undefined) forgetFile(file);
    },
  };
}

/**
 * Keeps `receipt` in a file beside the database at `databasePath` (0600, in a 0700 folder) before it resolves, off the
 * calling thread. The file survives the end of this process; it is not flushed to the drive, as the hook that held
 * the receipt in memory before survived no power loss either.
 */
export async function keepReceipt(databasePath: string, receipt: SteerReceipt): Promise<KeptReceipt> {
  const folder = keptReceiptsFolder(databasePath);
  await mkdir(folder, { recursive: true, mode: 0o700 });
  const file = join(folder, `${createHash("sha256").update(receipt.receiptId).digest("hex")}.json`);
  await writeFile(file, JSON.stringify(receipt), { mode: 0o600 });
  return keptReceipt(file, receipt);
}

/**
 * The receipts kept beside the database at `databasePath` whose records were never made: a daemon took them and ended
 * first. A file read whole that holds no receipt (one whose write the daemon's end cut short, before it answered the
 * hook, which then recorded the receipt itself) is removed. A file that cannot be read now (another process holds it,
 * access is refused, no descriptor is free) stays, so the next start reads it again. None when the folder does not
 * exist, as it does not until a receipt is handed over while the lock is held.
 */
export function keptReceipts(databasePath: string): KeptReceipt[] {
  const folder = keptReceiptsFolder(databasePath);
  let names: string[];
  try {
    names = readdirSync(folder);
  } catch {
    return [];
  }
  return names.flatMap(name => {
    const file = join(folder, name);
    const text = keptText(file);
    if (text === undefined) return [];
    const receipt = receiptIn(text);
    if (receipt !== undefined) return [keptReceipt(file, receipt)];
    forgetFile(file);
    return [];
  });
}

/** What `file` holds, or undefined when it cannot be read now. */
function keptText(file: string): string | undefined {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return undefined;
  }
}

/** The receipt `text` holds, or undefined when it holds none. */
function receiptIn(text: string): SteerReceipt | undefined {
  try {
    return SteerReceiptSchema.parse(JSON.parse(text));
  } catch {
    return undefined;
  }
}
