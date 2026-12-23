import { sql, type SQL } from "drizzle-orm";
import type { RerailDatabase } from "../storage/database.js";
import { violationIdentity } from "../storage/audit-history.js";
import { ofScope, type ActivityScope, type Above, type KeptPart } from "./kept-activity.js";
import { auditClaimants, auditRuleSetRules, auditRuleSetUses, auditViolations, sessionInScope } from "../storage/schema.js";
import type { RuleActivityTotals } from "./audit-store.js";

/**
 * One rule's all-time figures as their parts, so the audits above a reader's boundary join them exactly: each violation
 * (`violationIdentity`, decision 0793) with whether every finding of it was logged, the sessions, the newest sighting,
 * the audits that ran it, and each place with whether an agent's audit found it there.
 */
class RuleParts {
  // not checkout-keyed: by violation (`violationIdentity`), whose checkout is part of it.
  readonly violations = new Map<string, number>();
  logged = 0;
  // not checkout-keyed: session ids.
  readonly sessions = new Set<string>();
  lastSeenAt: number | null = null;
  audits = 0;
  // not checkout-keyed: by place (`violationIdentity`), whose checkout is part of it.
  readonly places = new Map<string, number>();
  unattributed = 0;
}

/** The parts of the scope's all-time rule activity and of its sessions with a violation. */
export interface AuditParts {
  readonly rules: Map<string, RuleParts>;
  readonly sessions: Set<string>;
}

interface FindingRow {
  ruleId: string | null;
  violation: string;
  logged: number;
  sessionId: string | null;
  startedAt: number;
  counted: number;
}

/** A finding the read audits recorded with no session, and a session of the scope that claimed its audit. */
interface ClaimRow {
  ruleId: string | null;
  sessionId: string;
}

/** Which audits a read takes, as a condition on a row's audit (`auditId`) and its start (`startedAt`). */
type AuditsOf = (auditId: SQL, startedAt: SQL) => SQL;

/** The audits `ids` names, each by its key. */
const auditsNamed = (ids: readonly string[]): AuditsOf => auditId => sql`${auditId} IN (SELECT value FROM json_each(${JSON.stringify(ids)}))`;

/**
 * The rows of the audits `of` takes that the figures count, as `ruleActivity` and `sessionsWithViolations` read them:
 * every finding, each claim of a finding of no session by a session of the scope (an unattributed audit has none:
 * `claimantRows` writes it no claimant), and each rule's audits by the audits' rule sets. The derived tables lead, so
 * no audit's own row is read.
 */
function auditRows(database: RerailDatabase, of: AuditsOf, { repositoryIds, checkout }: ActivityScope, byKey = false) {
  const found = of(sql`f.audit_id`, sql`f.started_at`);
  const findings = database.all<FindingRow>(sql`
    SELECT f.rule_id AS ruleId, ${violationIdentity("f")} AS violation, f.logged AS logged, f.session_id AS sessionId,
      f.started_at AS startedAt, f.attribution IS NOT 'unattributed' AS counted
    FROM ${auditViolations} f WHERE ${found}`);
  // Audits named by key are probed by key: the session index's range of no session holds every tie on the machine.
  const tied = byKey ? sql`+f.session_id IS NULL` : sql`f.session_id IS NULL`;
  const claims = database.all<ClaimRow>(sql`
    SELECT f.rule_id AS ruleId, claim.session_id AS sessionId
    FROM ${auditViolations} f CROSS JOIN ${auditClaimants} claim ON claim.audit_id = f.audit_id
    WHERE ${found} AND ${tied} AND ${sessionInScope(sql`claim.session_id`, repositoryIds, checkout)}`);
  const uses = database.all<{ ruleId: string; audits: number }>(sql`
    SELECT rules.rule_id AS ruleId, count(*) AS audits
    FROM ${auditRuleSetUses} used CROSS JOIN ${auditRuleSetRules} rules ON rules.rule_set_id = used.rule_set_id
    WHERE ${of(sql`used.audit_id`, sql`used.started_at`)} GROUP BY rules.rule_id`);
  return { findings, claims, uses };
}

function ruleOf(parts: AuditParts, ruleId: string): RuleParts {
  const found = parts.rules.get(ruleId);
  if (found !== undefined) return found;
  const made = new RuleParts();
  parts.rules.set(ruleId, made);
  return made;
}

/** A counted finding's violation: Log only while every finding of it was. */
function addViolation(rule: RuleParts, row: FindingRow): void {
  const logged = rule.violations.get(row.violation);
  if (logged === undefined) rule.logged += row.logged;
  else if (logged === 1 && row.logged === 0) rule.logged -= 1;
  if (logged !== 0) rule.violations.set(row.violation, row.logged);
}

/** A finding's place: unattributed while no agent's audit found it there. */
function addPlace(rule: RuleParts, row: FindingRow): void {
  const counted = rule.places.get(row.violation);
  if (counted === undefined) rule.unattributed += 1 - row.counted;
  else if (counted === 0 && row.counted === 1) rule.unattributed -= 1;
  if (counted !== 1) rule.places.set(row.violation, row.counted);
}

/** A finding of a rule: when counted, a violation with its session and sighting; a place either way. */
function addFinding(rule: RuleParts, row: FindingRow): void {
  if (row.counted === 1) {
    addViolation(rule, row);
    if (row.sessionId !== null) rule.sessions.add(row.sessionId);
    rule.lastSeenAt = Math.max(rule.lastSeenAt ?? row.startedAt, row.startedAt);
  }
  addPlace(rule, row);
}

/**
 * Each session that claimed a tie with a violation: the rule's when the finding names one, and the scope's. Outside a
 * checkout the scope's only when the finding names a rule, as the rollup holds only those.
 */
function addClaims(parts: AuditParts, claims: readonly ClaimRow[], checkout: string | undefined): void {
  for (const row of claims) {
    if (row.ruleId !== null) ruleOf(parts, row.ruleId).sessions.add(row.sessionId);
    if (row.ruleId !== null || checkout !== undefined) parts.sessions.add(row.sessionId);
  }
}

/** Joins the rows of audits not yet in `parts`: their findings, the claims of their ties, and each rule's audits. */
function addRows(parts: AuditParts, rows: ReturnType<typeof auditRows>, checkout: string | undefined): void {
  for (const row of rows.findings) {
    if (row.sessionId !== null) parts.sessions.add(row.sessionId);
    if (row.ruleId !== null) addFinding(ruleOf(parts, row.ruleId), row);
  }
  addClaims(parts, rows.claims, checkout);
  for (const row of rows.uses) ruleOf(parts, row.ruleId).audits += row.audits;
}

const countNew = <T>(kept: ReadonlySet<T> | ReadonlyMap<T, unknown> | undefined, added: Iterable<T>) =>
  [...added].filter(item => kept?.has(item) !== true).length;

/** How many of `extra`'s entries change `kept`'s count of entries at `value`: those it adds there, less those it moves away. */
function countAt(kept: ReadonlyMap<string, number> | undefined, extra: ReadonlyMap<string, number>, value: number, lowest: boolean): number {
  let change = 0;
  for (const [key, added] of extra) {
    const was = kept?.get(key);
    const now = was === undefined ? added : lowest ? Math.min(was, added) : Math.max(was, added);
    change += Number(now === value) - Number(was === value);
  }
  return change;
}

/** A rule's figures from its kept parts and the running audits' (`extra`), which join them without being kept. */
function totals(kept: RuleParts | undefined, extra: RuleParts | undefined): RuleActivityTotals {
  const none = new RuleParts();
  const [base, more] = [kept ?? none, extra ?? none];
  const seen = [base.lastSeenAt, more.lastSeenAt].filter(at => at !== null);
  return {
    violations: base.violations.size + countNew<string>(base.violations, more.violations.keys()),
    sessions: base.sessions.size + countNew<string>(base.sessions, more.sessions),
    lastSeenAt: seen.length === 0 ? null : Math.max(...seen),
    audits: base.audits + more.audits,
    loggedViolations: base.logged + countAt(base.violations, more.violations, 1, true),
    unattributedViolations: base.unattributed + countAt(base.places, more.places, 0, false),
  };
}

/** The kept parts, and the running audits' (`extra`), which join them at each read and are never kept. */
export type AuditAnswer = AuditParts & { extra: AuditParts };

/** The all-time rule activity and sessions with a violation, kept below a reader's boundary (`KeptActivity`). */
export class AllTimeAudits implements KeptPart<AuditParts, AuditAnswer> {
  readonly stamped = "audits";
  readonly #database: RerailDatabase;
  readonly #scope: ActivityScope;

  constructor(database: RerailDatabase, scope: ActivityScope) {
    this.#database = database;
    this.#scope = scope;
  }

  whole(running: readonly string[]): AuditParts {
    const parts: AuditParts = { rules: new Map(), sessions: new Set() };
    const others = auditsNamed(running);
    const of: AuditsOf = (auditId, startedAt) => sql`${ofScope(this.#scope, auditId, startedAt)} AND NOT ${others(auditId, startedAt)}`;
    addRows(parts, auditRows(this.#database, of, this.#scope), this.#scope.checkout);
    return parts;
  }

  fold(kept: AuditParts, above: Above): boolean {
    if (above.finished.length > 0) addRows(kept, auditRows(this.#database, auditsNamed(above.finished), this.#scope, true), this.#scope.checkout);
    return true;
  }

  answer(kept: AuditParts, running: readonly string[]): AuditAnswer {
    const extra: AuditParts = { rules: new Map(), sessions: new Set() };
    if (running.length > 0) addRows(extra, auditRows(this.#database, auditsNamed(running), this.#scope, true), this.#scope.checkout);
    return { ...kept, extra };
  }
}

/** Each rule's figures. A rule has parts only from a violation, an unattributed place or an audit that ran it. */
export function allTimeRules({ rules, extra }: AuditAnswer): Map<string, RuleActivityTotals> {
  const ruleIds = new Set([...rules.keys(), ...extra.rules.keys()]);
  return new Map([...ruleIds].map(ruleId => [ruleId, totals(rules.get(ruleId), extra.rules.get(ruleId))]));
}

/** The distinct sessions with a violation. */
export function allTimeSessions({ sessions, extra }: AuditAnswer): number {
  return sessions.size + countNew<string>(sessions, extra.sessions);
}
