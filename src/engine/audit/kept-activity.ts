import { and, sql, type SQL } from "drizzle-orm";
import type { RerailDatabase } from "../storage/database.js";
import { inRepositories } from "../storage/schema.js";
import type { StampedPart } from "../storage/session-history.js";

/** The scopes a reader keeps each all-time figure for: the dashboard shows one repository or checkout at a time. */
export const KEPT_SCOPES = 4;

/** A read's repositories (every one when undefined) and checkout, as the activity readers take them. */
export interface ActivityScope {
  repositoryIds: string | readonly string[] | undefined;
  checkout: string | undefined;
}

/**
 * What a scope holds above a reader's boundary: the event sequence the kept part ends at (its receipts are after it),
 * the audits of the scope that finished since (folded into the kept part), and those still running, whose rows are
 * read at each refresh and never kept, since their findings can still come. `outside` names the audits outside the
 * scope that finished since: a note of one of the scope's sessions can be placed against one.
 */
export interface Above {
  readonly sequence: number;
  readonly finished: readonly string[];
  readonly running: readonly string[];
  readonly outside: readonly string[];
}

/** One all-time figure's kept part (`K`) and its answer (`T`), as `KeptActivity` holds them. */
export interface KeptPart<K, T> {
  /** The stamp a write to what this part reads moves (`activity_stamps`). */
  readonly stamped: StampedPart;
  /** The scope's history up to now: every receipt, and every audit but those still `running`. */
  whole(running: readonly string[]): K;
  /** Folds what came above the boundary into `kept`; false when it changes what `kept` holds, which is read whole again. */
  fold(kept: K, above: Above): boolean;
  /** The figure: `kept` with the audits still running. */
  answer(kept: K, running: readonly string[]): T;
}

/**
 * Where a kept part ends: the newest event and audit it read, the scope's audits running then, and the machine's other
 * audits running then (`outside`), each read again by its id until it finishes. An audit's rowid is kept with its id: a
 * VACUUM may number audits again, and a new audit is then known by a rowid above another's.
 */
interface Boundary {
  readonly sequence: number;
  readonly rowid: number;
  readonly auditId: string | null;
  readonly running: readonly string[];
  readonly outside: readonly string[];
}

type Kept = { stamp: string; boundary: Boundary; value: unknown };

/**
 * A reader's all-time rule activity figures (a read from 0, as the dashboard's all-time request sends), kept for each
 * scope as the figures of its rows below a boundary: the events up to a sequence, and the audits up to a rowid that had
 * finished. A refresh reads only what is above it: the events written since (one row each, and the owner of each receipt
 * among them), the audits written since and those running at the last read, and the rows each figure joins to them.
 * Then the boundary moves up to what the refresh read, so the next one reads only what came after it. The audits outside
 * the scope written since and those running at the last read are read the same way, apart (`Above.outside`).
 *
 * Every write that changes a row below the boundary moves the scope's stamps of the parts that read it
 * (`activity_stamps`, which the session history triggers write), and such a part is read whole again: a finished
 * audit's findings, finish or rule set changed, an audit moved or deleted, a claim made or withdrawn on a finished audit
 * with findings, a session moved, deleted or taken into or out of a checkout while it steers, notes, claims or owns an
 * audit (both parts); a note or a receipt changed or deleted (the steers' alone); a rule set use deleted (the audits'
 * alone). An event, a receipt, a note, an audit's start, its findings and its finish move none, but an audit started in
 * a checkout its session was not in, which takes the session into it.
 */
export class KeptActivity {
  // not checkout-keyed: by a read's repositories and checkout, at most KEPT_SCOPES of them.
  readonly #kept = new Map<string, Kept>();

  /** `part`'s all-time answer for the scope; the stamps, the boundary and the reads share one snapshot. */
  read<K, T>(database: RerailDatabase, scope: ActivityScope, part: KeptPart<K, T>): T {
    return database.transaction(() => {
      const key = JSON.stringify([scope.repositoryIds, scope.checkout]);
      const kept = this.#kept.get(key);
      this.#kept.delete(key);
      const stamp = scopeStamp(database, part.stamped, scope.repositoryIds);
      const next = (kept?.stamp === stamp ? folded(database, scope, part, kept) : undefined) ?? whole(database, scope, part);
      this.#keep(key, { stamp, boundary: { sequence: lastSequence(database), ...next.audits }, value: next.value });
      return part.answer(next.value, next.audits.running);
    });
  }

  clear(): void {
    this.#kept.clear();
  }

  /** The least recently read scope goes first. */
  #keep(key: string, kept: Kept): void {
    this.#kept.set(key, kept);
    const [oldest] = this.#kept.keys();
    if (this.#kept.size > KEPT_SCOPES && oldest !== undefined) this.#kept.delete(oldest);
  }
}

type Next<K> = { audits: Omit<Boundary, "sequence">; value: K };

/** The kept part with what came above its boundary, and the boundary moved up; undefined when it must be read whole. */
function folded<K, T>(database: RerailDatabase, scope: ActivityScope, part: KeptPart<K, T>, kept: Kept): Next<K> | undefined {
  const above = auditsAbove(database, scope, kept.boundary);
  if (above === undefined || !part.fold(kept.value as K, above)) return undefined;
  return { audits: { ...above.last, running: above.running }, value: kept.value as K };
}

/** The scope's whole history but its running audits, the newest audit, and the machine's other running audits. */
function whole<K, T>(database: RerailDatabase, scope: ActivityScope, part: KeptPart<K, T>): Next<K> {
  const { running, outside } = runningAudits(database, scope);
  return { audits: { ...lastAudit(database), running, outside }, value: part.whole(running) };
}

function scopeKeys(part: StampedPart, repositoryIds: ActivityScope["repositoryIds"]): string[] {
  if (repositoryIds === undefined) return [part];
  return [...new Set(typeof repositoryIds === "string" ? [repositoryIds] : repositoryIds)].map(id => `${part}:${id}`);
}

function scopeStamp(database: RerailDatabase, part: StampedPart, repositoryIds: ActivityScope["repositoryIds"]): string {
  const keys = scopeKeys(part, repositoryIds);
  if (keys.length === 0) return "";
  return database.all<{ stamp: string }>(sql`SELECT scope || '=' || stamp AS stamp FROM activity_stamps
    WHERE scope IN (${sql.join(keys.map(key => sql`${key}`), sql`, `)}) ORDER BY scope`).map(row => row.stamp).join(";");
}

/** The newest event's sequence: AUTOINCREMENT keeps it in `sqlite_sequence` and never gives a lower one again. */
function lastSequence(database: RerailDatabase): number {
  return database.get<{ seq: number } | undefined>(sql`SELECT seq FROM sqlite_sequence WHERE name = 'events'`)?.seq ?? 0;
}

/** The newest audit by rowid, one seek of the table's end. */
function lastAudit(database: RerailDatabase): { rowid: number; auditId: string | null } {
  return database.get<{ rowid: number; auditId: string } | undefined>(sql`SELECT rowid, audit_id AS auditId FROM audits
    ORDER BY rowid DESC LIMIT 1`) ?? { rowid: 0, auditId: null };
}

/** Whether the `audit_scopes` row `own` (a table or its alias) is the scope's: of its repositories and its checkout. */
export function auditScopeOf(own: string, { repositoryIds, checkout }: ActivityScope): SQL | undefined {
  return and(
    repositoryIds === undefined ? undefined : inRepositories(sql.raw(`${own}.repository_id`), repositoryIds),
    checkout === undefined ? undefined : sql`${sql.raw(own)}.checkout_path = ${checkout}`,
  );
}

/** Whether the audit `a` is in the scope: its own scope (`audit_scopes`, an ongoing audit's) is, or any for the machine. */
function inScope(scope: ActivityScope): SQL {
  if (scope.repositoryIds === undefined && scope.checkout === undefined) return sql`1`;
  return sql`EXISTS (SELECT 1 FROM audit_scopes own WHERE ${and(sql`own.audit_id = a.audit_id`, auditScopeOf("own", scope))})`;
}

/**
 * Whether the audit `auditId` names is of the scope's history from 0, as the readers from `since` take it: in the
 * scope's audits (`audit_scopes`), every audit for the machine; and started at or after 0 (`startedAt`).
 */
export function ofScope(scope: ActivityScope, auditId: SQL, startedAt: SQL): SQL {
  if (scope.repositoryIds === undefined && scope.checkout === undefined) return sql`${startedAt} >= 0`;
  return sql`${auditId} IN (SELECT own.audit_id FROM audit_scopes own WHERE ${and(auditScopeOf("own", scope), sql`own.started_at >= 0`)})`;
}

/**
 * The machine's running audits, by the status index, apart: the scope's (`running`), whose findings can still come, so
 * none is kept, and the others (`outside`).
 */
function runningAudits(database: RerailDatabase, scope: ActivityScope): { running: string[]; outside: string[] } {
  const rows = database.all<{ auditId: string; inside: number }>(sql`SELECT a.audit_id AS auditId,
    a.started_at >= 0 AND ${inScope(scope)} AS inside FROM audits a WHERE a.status = 'running'`);
  return { running: rows.filter(row => row.inside === 1).map(row => row.auditId), outside: rows.filter(row => row.inside !== 1).map(row => row.auditId) };
}

type AuditState = { rowid: number; auditId: string; inside: number; finished: number };

/** The audits `ids` names, by id. */
function auditsNamed(database: RerailDatabase, ids: readonly string[]): Omit<AuditState, "inside">[] {
  return database.all<Omit<AuditState, "inside">>(sql`SELECT a.rowid AS rowid, a.audit_id AS auditId,
    a.status <> 'running' AS finished FROM audits a WHERE a.audit_id IN (SELECT value FROM json_each(${JSON.stringify(ids)}))`);
}

/**
 * The audits above `boundary`, and the newest audit then: the audits written after the boundary's newest, read from it
 * by rowid, each tested for the scope, and those running at the last read, by id, the scope's apart from the others;
 * undefined when the boundary's newest audit no longer has its rowid.
 */
function auditsAbove(database: RerailDatabase, scope: ActivityScope, boundary: Boundary): (Above & { last: Omit<Boundary, "sequence" | "running"> }) | undefined {
  if (boundary.auditId !== null) {
    const same = database.get<{ auditId: string } | undefined>(sql`SELECT audit_id AS auditId FROM audits WHERE rowid = ${boundary.rowid}`);
    if (same?.auditId !== boundary.auditId) return undefined;
  }
  const written = database.all<AuditState>(sql`SELECT a.rowid AS rowid, a.audit_id AS auditId,
    a.started_at >= 0 AND ${inScope(scope)} AS inside, a.status <> 'running' AS finished FROM audits a WHERE a.rowid > ${boundary.rowid}`);
  const rows = [...written.filter(row => row.inside === 1), ...auditsNamed(database, boundary.running)];
  const away = [...written.filter(row => row.inside !== 1), ...auditsNamed(database, boundary.outside)];
  const newest = written.reduce<AuditState | undefined>((top, row) => (top === undefined || row.rowid > top.rowid ? row : top), undefined);
  const last = newest === undefined ? { rowid: boundary.rowid, auditId: boundary.auditId } : { rowid: newest.rowid, auditId: newest.auditId };
  return {
    sequence: boundary.sequence,
    finished: rows.filter(row => row.finished === 1).map(row => row.auditId),
    running: rows.filter(row => row.finished !== 1).map(row => row.auditId),
    outside: away.filter(row => row.finished === 1).map(row => row.auditId),
    last: { ...last, outside: away.filter(row => row.finished !== 1).map(row => row.auditId) },
  };
}

/**
 * Whether the `steer_sessions` row `owner` (a table or its alias) is the scope's: a session's own row (its key is ''), or
 * its row of the checkout, which every session that belongs to the checkout has, not just those opened there; of the
 * scope's repositories.
 */
export function steerOwnerOf(owner: string, { repositoryIds, checkout }: ActivityScope): SQL {
  const key = sql`${sql.raw(owner)}.checkout_key = ${checkout === undefined ? "" : `:${checkout}`}`;
  return repositoryIds === undefined ? key : sql`${key} AND ${inRepositories(sql.raw(`${owner}.repository_id`), repositoryIds)}`;
}

/** Whether `session` steers or notes in the scope (`steerOwnerOf`, probed by its key); any session for the machine. */
export function ownsSteers(session: SQL, scope: ActivityScope): SQL {
  if (scope.repositoryIds === undefined && scope.checkout === undefined) return sql`1`;
  return sql`EXISTS (SELECT 1 FROM steer_sessions owner WHERE owner.session_id = ${session} AND ${steerOwnerOf("owner", scope)})`;
}

/**
 * The sequences of the scope's receipts after `sequence`: a walk of the events written since, one row each, and one
 * probe of the owner of each receipt among them. The kind is tested inside the CASE, so SQLite neither takes the receipt
 * indexes, which hold every receipt of the history, nor probes an owner for an ordinary event.
 */
export function receiptsAbove(database: RerailDatabase, scope: ActivityScope, sequence: number): number[] {
  return database.all<{ sequence: number }>(sql`SELECT e.sequence AS sequence FROM events e
    WHERE e.sequence > ${sequence} AND CASE WHEN e.kind = 'steering-delivered' THEN ${ownsSteers(sql`e.session_id`, scope)} ELSE 0 END`)
    .map(row => row.sequence);
}
