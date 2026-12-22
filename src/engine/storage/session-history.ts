import { and, sql, type SQL } from "drizzle-orm";
import type { RerailDatabase } from "./database.js";
import { inRepositories } from "./schema.js";

/** A receipt counts once per rule, once if unnamed, and not at all if unreadable. */
export function receiptSize(payload: string): string {
  return `CASE WHEN json_valid(${payload}) THEN max(1, coalesce(json_array_length(${payload}, '$.ruleIds'), 0)) ELSE 0 END`;
}

// The reader counts distinct violations once per changed session. Invalidate in the writer's transaction, including
// writes from older builds. A new stamp on insert also distinguishes a session id re-used after a reset.
const mark = (where: string) => `UPDATE sessions SET violation_stamp = hex(randomblob(16)) WHERE ${where};`;
const claimants = (row: string) => `session_id IN (SELECT session_id FROM audit_claimants WHERE audit_id = ${row}.audit_id)`;
const affected = (row: string) => `${mark(`session_id = ${row}.session_id`)}
    ${mark(`${row}.session_id IS NULL AND ${claimants(row)}`)}`;

// A reader keeps a scope's all-time rule activity until a write under the scope moves its stamp: the machine's (the
// empty key) and each repository's (':' and its key) that `repositories`, a select of `id`, names. Only writes that
// change activity stamp, so an ordinary event writes no row here; a receipt's insert neither, as the reader finds the
// receipts written since it kept its figures by their sequence.
const stamp = (repositories: string, when = "1") => `INSERT INTO activity_stamps (scope, stamp)
    SELECT scope, hex(randomblob(8)) FROM (SELECT '' AS scope UNION SELECT ':' || id FROM (${repositories}) WHERE id IS NOT NULL)
    WHERE ${when} ON CONFLICT DO UPDATE SET stamp = excluded.stamp;`;
const sessionRepository = (row: string) => `SELECT repository_id AS id FROM sessions WHERE session_id = ${row}.session_id`;
// An audit, a note and a rule set use name a repository and a session; a finding and a claim go by their audit's too.
const ownedRepositories = (row: string) => `SELECT ${row}.repository_id AS id UNION ALL ${sessionRepository(row)}`;
const auditRepositories = (row: string, own: string) => `${own} UNION ALL ${sessionRepository(row)}
    UNION ALL SELECT repository_id FROM audit_scopes WHERE audit_id = ${row}.audit_id`;
const claimRepositories = (row: string) => auditRepositories(row, `SELECT repository_id AS id FROM audits WHERE audit_id = ${row}.audit_id`);
// A membership or a new session changes activity only for a session that steers, notes, claims or owns an audit.
const takesPart = (row: string) => `(EXISTS (SELECT 1 FROM steer_sessions WHERE session_id = ${row}.session_id)
    OR EXISTS (SELECT 1 FROM audit_claimants WHERE session_id = ${row}.session_id)
    OR EXISTS (SELECT 1 FROM audits WHERE session_id = ${row}.session_id))`;

// The Overview rounds its sliding window down to ten minutes. No interval starts at -1, the all-time total.
export const SESSION_INTERVAL = 600_000;
export function interval(at: string): string {
  return `(${at} - ((${at} % ${SESSION_INTERVAL} + ${SESSION_INTERVAL}) % ${SESSION_INTERVAL}))`;
}

/** The key the activity indexes order by: the interval of the newest event, else the end, else the start. A session with
 * no event keeps its exact time there, which falls in the same interval. Unqualified for an index expression. */
export function activityKey(row?: string): string {
  const of = row === undefined ? "" : `${row}.`;
  return `coalesce(${of}last_event_interval, ${of}ended_at, ${of}started_at)`;
}
export function activityInterval(row: "NEW" | "OLD" | "sessions"): string {
  return interval(activityKey(row));
}

// The newest event by sequence, as main orders a session's history: a replay can carry an earlier time.
const newestInterval = (session: string) =>
  `(SELECT ${interval("observed_at")} FROM events WHERE session_id = ${session} ORDER BY sequence DESC LIMIT 1)`;
const moveInterval = (session: string) => `UPDATE sessions SET last_event_interval = ${newestInterval(session)}
    WHERE session_id = ${session} AND last_event_interval IS NOT ${newestInterval(session)};`;

// The stored counts cover the events up to counted_sequence; the reader adds the ones after it. An event at or under it
// changes the stored counts as it comes, goes or changes.
const steerSize = (row: string) => `CASE WHEN ${row}.kind = 'steering-delivered' THEN ${receiptSize(`${row}.payload_json`)} ELSE 0 END`;
const countOne = (row: "NEW" | "OLD", sign: "+" | "-") => `UPDATE sessions SET event_count = event_count ${sign} 1,
      steer_count = steer_count ${sign} ${steerSize(row)}
    WHERE session_id = ${row}.session_id AND ${row}.sequence <= counted_sequence;`;
const after = "FROM events WHERE session_id = sessions.session_id AND sequence > sessions.counted_sequence";
// Fold the uncounted events in while the row is written anyway, so the reader's part stays within one interval.
// AUTOINCREMENT gives a new event a sequence above every earlier one, so it is the newest and the last counted.
const countForward = `UPDATE sessions SET event_count = event_count + (SELECT count(*) ${after}),
      steer_count = steer_count + (SELECT coalesce(sum(${receiptSize("payload_json")}), 0) ${after} AND kind = 'steering-delivered'),
      counted_sequence = NEW.sequence
    WHERE session_id = NEW.session_id;`;
// An event, a receipt included, inside its session's interval writes no session row. The page reader tells a new
// receipt by the session's newest receipt's sequence.
const eventMoves = `(SELECT last_event_interval IS NOT ${interval("NEW.observed_at")} FROM sessions WHERE session_id = NEW.session_id)`;

// A session can start in one interval and last appear in another. Keep both counters even when the
// intervals coincide. The all-time row counts each session once, regardless of its timestamps.
const increment = `ON CONFLICT DO UPDATE SET total = total + excluded.total, starts = starts + excluded.starts;`;
const addSession = `INSERT INTO repository_session_totals (repository_id, interval_start, total, starts)
    SELECT NEW.repository_id, -1, 1, 0 WHERE NEW.repository_id IS NOT NULL UNION ALL
    SELECT NEW.repository_id, ${activityInterval("NEW")}, 1, 0 WHERE NEW.repository_id IS NOT NULL UNION ALL
    SELECT NEW.repository_id, ${interval("NEW.started_at")}, 0, 1 WHERE NEW.repository_id IS NOT NULL
    ${increment}`;

function removeTotals(table: string, scope: string, activity: string): string {
  const start = interval("OLD.started_at");
  const rows = `${scope} AND interval_start IN (-1, ${activity}, ${start})`;
  return `UPDATE ${table} SET total = total - (interval_start IN (-1, ${activity})),
      starts = starts - (interval_start = ${start}) WHERE ${rows};
    DELETE FROM ${table} WHERE ${rows} AND total = 0 AND starts = 0;`;
}
const removeSession = removeTotals("repository_session_totals", "repository_id = OLD.repository_id", activityInterval("OLD"));

// Keep the four checkout sources distinct on writes. Removing a claim must not remove a session
// that still belongs through another agent, another audit or its own location. Audits can outlive a session.
function addSources(source: string): string {
  return `INSERT INTO session_checkouts (session_id, checkout_path, repository_id, active_at, started_at, sources)
    SELECT s.session_id, edge.root, s.repository_id, ${activityKey("s")}, s.started_at, 1
    FROM (${source}) edge CROSS JOIN sessions s ON s.session_id = edge.sid WHERE edge.root IS NOT NULL
    ON CONFLICT DO UPDATE SET sources = sources + 1;`;
}

function dropSources(source: string): string {
  return `UPDATE session_checkouts SET sources = sources - removed.n
    FROM (SELECT sid, root, count(*) AS n FROM (${source}) GROUP BY sid, root) removed
    WHERE session_id = removed.sid AND checkout_path = removed.root;`;
}

// A reader can ask for an unregistered path. For an unrooted session keep every directory prefix down to and
// including the deepest registered root. A session recorded with a root never falls back, even after pruning.
export function sessionCheckoutSources(filter: string): string {
  return `WITH RECURSIVE selected AS (SELECT * FROM sessions WHERE ${filter}),
    parents(sid, path, n) AS (
      SELECT session_id, coalesce(canonical_cwd, cwd), length(coalesce(canonical_cwd, cwd)) FROM selected WHERE checkout_path IS NULL
      UNION ALL
      SELECT sid, path, n - 1 FROM parents WHERE n > 1 AND NOT EXISTS (
        SELECT 1 FROM checkouts WHERE checkout_path = substr(path, 1, n)
          AND (n = length(path) OR substr(path, n + 1, 1) IN ('/', '\\')))
    )
    SELECT sid, substr(path, 1, n) AS root FROM parents WHERE n = length(path) OR substr(path, n + 1, 1) IN ('/', '\\')
    UNION ALL SELECT session_id, checkout_path FROM selected WHERE checkout_path IS NOT NULL
    UNION ALL SELECT a.session_id, a.workspace_root FROM selected s CROSS JOIN audits a ON a.session_id = s.session_id WHERE a.origin = 'ongoing'
    UNION ALL SELECT c.session_id, a.workspace_root FROM selected s CROSS JOIN audit_claimants c ON c.session_id = s.session_id
      JOIN audits a ON a.audit_id = c.audit_id WHERE a.session_id IS NULL AND a.origin = 'ongoing'`;
}

// A checkout registration changes only the fallback for previously unrooted sessions under that path.
function refreshLocations(root: string): string {
  const path = "coalesce(canonical_cwd, cwd)";
  const filter = `checkout_path IS NULL AND (${path} = ${root} OR substr(${path}, 1, length(${root}) + 1) IN (${root} || '/', ${root} || '\\'))`;
  return `DELETE FROM session_checkouts WHERE session_id IN (SELECT session_id FROM sessions WHERE ${filter});
    ${addSources(sessionCheckoutSources(filter))}`;
}

const auditSources = (row: string) => `SELECT ${row}.session_id AS sid, ${row}.workspace_root AS root
    WHERE ${row}.origin = 'ongoing' AND ${row}.session_id IS NOT NULL
    UNION ALL SELECT session_id, ${row}.workspace_root FROM audit_claimants WHERE audit_id = ${row}.audit_id
      AND ${row}.origin = 'ongoing' AND ${row}.session_id IS NULL`;
const claimSource = (row: string) => `SELECT ${row}.session_id AS sid, workspace_root AS root FROM audits
    WHERE audit_id = ${row}.audit_id AND origin = 'ongoing' AND session_id IS NULL`;
const newSession = addSources(sessionCheckoutSources("session_id = NEW.session_id"));

// A prefix distinguishes a real key from the empty bucket for a session with no repository.
const addCheckout = `INSERT INTO checkout_session_totals (checkout_path, repository_key, interval_start, total, starts)
    VALUES (NEW.checkout_path, coalesce(':' || NEW.repository_id, ''), -1, 1, 0),
      (NEW.checkout_path, coalesce(':' || NEW.repository_id, ''), ${interval("NEW.active_at")}, 1, 0),
      (NEW.checkout_path, coalesce(':' || NEW.repository_id, ''), ${interval("NEW.started_at")}, 0, 1)
    ${increment}`;
const oldCheckout = `checkout_path = OLD.checkout_path AND repository_key = coalesce(':' || OLD.repository_id, '')`;
const removeCheckout = removeTotals("checkout_session_totals", oldCheckout, interval("OLD.active_at"));

const checkoutHistory = [
  "CREATE INDEX IF NOT EXISTS `checkout_repository_activity` ON session_checkouts (checkout_path, repository_id, active_at DESC, session_id)",
  "CREATE INDEX IF NOT EXISTS `checkout_starts` ON session_checkouts (checkout_path, started_at, repository_id)",
  `CREATE TRIGGER IF NOT EXISTS \`checkout_total_insert\` AFTER INSERT ON session_checkouts BEGIN ${addCheckout} END`,
  `CREATE TRIGGER IF NOT EXISTS \`checkout_total_delete\` AFTER DELETE ON session_checkouts BEGIN ${removeCheckout} END`,
  `CREATE TRIGGER IF NOT EXISTS \`checkout_total_move\` AFTER UPDATE OF repository_id, active_at, started_at ON session_checkouts
    WHEN OLD.repository_id IS NOT NEW.repository_id OR ${interval("OLD.active_at")} <> ${interval("NEW.active_at")}
      OR ${interval("OLD.started_at")} <> ${interval("NEW.started_at")} BEGIN
    ${removeCheckout}
    ${addCheckout}
  END`,
  `CREATE TRIGGER IF NOT EXISTS \`checkout_last_source\` AFTER UPDATE OF sources ON session_checkouts WHEN NEW.sources = 0 BEGIN
    DELETE FROM session_checkouts WHERE session_id = NEW.session_id AND checkout_path = NEW.checkout_path;
  END`,
  `CREATE TRIGGER IF NOT EXISTS \`session_checkout_insert\` AFTER INSERT ON sessions BEGIN ${newSession} END`,
  `CREATE TRIGGER IF NOT EXISTS \`session_checkout_delete\` AFTER DELETE ON sessions BEGIN
    DELETE FROM session_checkouts WHERE session_id = OLD.session_id;
  END`,
  `CREATE TRIGGER IF NOT EXISTS \`session_checkout_location\` AFTER UPDATE OF checkout_path, canonical_cwd, cwd ON sessions
    WHEN OLD.checkout_path IS NOT NEW.checkout_path OR OLD.canonical_cwd IS NOT NEW.canonical_cwd OR OLD.cwd <> NEW.cwd BEGIN
    DELETE FROM session_checkouts WHERE session_id = OLD.session_id;
    ${newSession}
  END`,
  // Moving activity must not rewrite the start index, and an end after an event moves nothing.
  `CREATE TRIGGER IF NOT EXISTS \`session_checkout_move\` AFTER UPDATE OF last_event_interval, ended_at, started_at ON sessions
    WHEN ${activityKey("OLD")} IS NOT ${activityKey("NEW")} BEGIN
    UPDATE session_checkouts SET active_at = ${activityKey("NEW")} WHERE session_id = NEW.session_id;
  END`,
  `CREATE TRIGGER IF NOT EXISTS \`session_checkout_start\` AFTER UPDATE OF repository_id, started_at ON sessions
    WHEN OLD.repository_id IS NOT NEW.repository_id OR OLD.started_at <> NEW.started_at BEGIN
    UPDATE session_checkouts SET repository_id = NEW.repository_id, started_at = NEW.started_at WHERE session_id = NEW.session_id;
  END`,
  `CREATE TRIGGER IF NOT EXISTS \`checkout_register\` AFTER INSERT ON checkouts BEGIN ${refreshLocations("NEW.checkout_path")} END`,
  `CREATE TRIGGER IF NOT EXISTS \`checkout_forget\` AFTER DELETE ON checkouts BEGIN ${refreshLocations("OLD.checkout_path")} END`,
  `CREATE TRIGGER IF NOT EXISTS \`checkout_rename\` AFTER UPDATE OF checkout_path ON checkouts WHEN OLD.checkout_path <> NEW.checkout_path BEGIN
    ${refreshLocations("OLD.checkout_path")}
    ${refreshLocations("NEW.checkout_path")}
  END`,
  // Read the departing audit's claimants before the cascade. Their delete trigger then sees no parent audit.
  `CREATE TRIGGER IF NOT EXISTS \`checkout_audit_delete\` BEFORE DELETE ON audits BEGIN ${dropSources(auditSources("OLD"))} END`,
  `CREATE TRIGGER IF NOT EXISTS \`checkout_audit_insert\` AFTER INSERT ON audits BEGIN ${addSources(auditSources("NEW"))} END`,
  `CREATE TRIGGER IF NOT EXISTS \`checkout_audit_update\` AFTER UPDATE OF session_id, workspace_root, origin ON audits BEGIN
    ${dropSources(auditSources("OLD"))}
    ${addSources(auditSources("NEW"))}
  END`,
  `CREATE TRIGGER IF NOT EXISTS \`checkout_claim_delete\` AFTER DELETE ON audit_claimants BEGIN ${dropSources(claimSource("OLD"))} END`,
  `CREATE TRIGGER IF NOT EXISTS \`checkout_claim_insert\` AFTER INSERT ON audit_claimants BEGIN ${addSources(claimSource("NEW"))} END`,
  `CREATE TRIGGER IF NOT EXISTS \`checkout_claim_update\` AFTER UPDATE OF session_id, audit_id ON audit_claimants BEGIN
    ${dropSources(claimSource("OLD"))}
    ${addSources(claimSource("NEW"))}
    ${stamp(`${claimRepositories("OLD")} UNION ALL ${claimRepositories("NEW")}`)}
  END`,
];

// Keep only the interval of the last receipt, not the payload, so a receipt in the same interval writes no row here.
// It can move backwards after a deletion or replay.
// The empty checkout key is the session itself. A new checkout membership can copy that row directly.
export function indexSteers(filter: string): string {
  return `INSERT INTO steer_sessions (session_id, checkout_key, repository_id, last_receipt_interval, has_feedback)
    WITH evidence AS MATERIALIZED (
      SELECT s.session_id, s.repository_id,
        (SELECT max(observed_at) FROM events WHERE session_id = s.session_id AND kind = 'steering-delivered') AS last_at,
        EXISTS (SELECT 1 FROM steer_feedback WHERE session_id = s.session_id) AS notes
      FROM sessions s WHERE ${filter}
    ), active AS (SELECT session_id, repository_id, ${interval("last_at")} AS last_at, notes FROM evidence WHERE last_at IS NOT NULL OR notes)
    SELECT session_id, '', repository_id, last_at, notes FROM active
    UNION ALL SELECT a.session_id, ':' || c.checkout_path, a.repository_id, a.last_at, a.notes
      FROM active a CROSS JOIN session_checkouts c ON c.session_id = a.session_id WHERE 1
    ON CONFLICT DO UPDATE SET last_receipt_interval = excluded.last_receipt_interval, has_feedback = excluded.has_feedback;`;
}

// A receipt whose interval the session's newest receipt already reached changes no row.
const newReceiptInterval = `NOT EXISTS (SELECT 1 FROM steer_sessions WHERE session_id = NEW.session_id AND checkout_key = ''
    AND last_receipt_interval >= ${interval("NEW.observed_at")})`;

// A session may arrive after its audits. Until it does, only repository-owned audits have a scope.
export function indexAudits(filter: string): string {
  return `INSERT INTO audit_scopes (audit_id, repository_id, checkout_path, started_at)
    SELECT a.audit_id, CASE WHEN a.session_id IS NULL THEN a.repository_id ELSE s.repository_id END, a.workspace_root, a.started_at
    FROM audits a LEFT JOIN sessions s ON s.session_id = a.session_id
    WHERE a.origin = 'ongoing' AND (a.session_id IS NULL OR s.session_id IS NOT NULL) AND ${filter};`;
}

const newSteers = indexSteers("s.session_id = NEW.session_id");
const oldSteers = `DELETE FROM steer_sessions WHERE session_id = OLD.session_id;
    ${indexSteers("s.session_id = OLD.session_id")}`;
const newAudit = indexAudits("a.audit_id = NEW.audit_id");
const oldAudit = "DELETE FROM audit_scopes WHERE audit_id = OLD.audit_id;";
const sessionAudits = "audit_id IN (SELECT audit_id FROM audits WHERE session_id = OLD.session_id)";
const bothSessions = `${sessionRepository("OLD")} UNION ALL ${sessionRepository("NEW")}`;
const bothNotes = `${ownedRepositories("OLD")} UNION ALL ${ownedRepositories("NEW")}`;

// An audit's insert and deletion stamp through its findings and rule set uses; its move stamps here.
const activityHistory = [
  `CREATE TRIGGER IF NOT EXISTS \`scope_session_insert\` AFTER INSERT ON sessions BEGIN
    ${newSteers}
    ${indexAudits("a.session_id = NEW.session_id")}
    ${stamp("SELECT NEW.repository_id AS id", takesPart("NEW"))}
  END`,
  `CREATE TRIGGER IF NOT EXISTS \`scope_session_delete\` AFTER DELETE ON sessions BEGIN
    ${stamp("SELECT OLD.repository_id AS id", takesPart("OLD"))}
    DELETE FROM steer_sessions WHERE session_id = OLD.session_id;
    DELETE FROM audit_scopes WHERE ${sessionAudits};
  END`,
  `CREATE TRIGGER IF NOT EXISTS \`scope_session_move\` AFTER UPDATE OF repository_id ON sessions
  WHEN OLD.repository_id IS NOT NEW.repository_id BEGIN
    UPDATE steer_sessions SET repository_id = NEW.repository_id WHERE session_id = OLD.session_id;
    UPDATE audit_scopes SET repository_id = NEW.repository_id WHERE ${sessionAudits};
    ${stamp("SELECT OLD.repository_id AS id UNION ALL SELECT NEW.repository_id", takesPart("NEW"))}
  END`,
  `CREATE TRIGGER IF NOT EXISTS \`scope_checkout_insert\` AFTER INSERT ON session_checkouts BEGIN
    INSERT INTO steer_sessions SELECT session_id, ':' || NEW.checkout_path, repository_id, last_receipt_interval, has_feedback
    FROM steer_sessions WHERE session_id = NEW.session_id AND checkout_key = '';
    ${stamp("SELECT NEW.repository_id AS id", takesPart("NEW"))}
  END`,
  `CREATE TRIGGER IF NOT EXISTS \`scope_checkout_delete\` AFTER DELETE ON session_checkouts BEGIN
    ${stamp("SELECT OLD.repository_id AS id", takesPart("OLD"))}
    DELETE FROM steer_sessions WHERE session_id = OLD.session_id AND checkout_key = ':' || OLD.checkout_path;
  END`,
  `CREATE TRIGGER IF NOT EXISTS \`scope_audit_insert\` AFTER INSERT ON audits BEGIN ${newAudit} END`,
  `CREATE TRIGGER IF NOT EXISTS \`scope_audit_delete\` AFTER DELETE ON audits BEGIN ${oldAudit} END`,
  `CREATE TRIGGER IF NOT EXISTS \`scope_audit_update\` AFTER UPDATE OF audit_id, repository_id, session_id, workspace_root, started_at, origin ON audits
    BEGIN ${stamp(auditRepositories("OLD", ownedRepositories("OLD")))} ${oldAudit} ${newAudit} ${stamp(auditRepositories("NEW", ownedRepositories("NEW")))} END`,
  `CREATE TRIGGER IF NOT EXISTS \`scope_receipt_insert\` AFTER INSERT ON events WHEN NEW.kind = 'steering-delivered'
    AND ${newReceiptInterval} BEGIN ${newSteers} END`,
  `CREATE TRIGGER IF NOT EXISTS \`scope_receipt_delete\` AFTER DELETE ON events WHEN OLD.kind = 'steering-delivered' BEGIN
    ${oldSteers} ${stamp(sessionRepository("OLD"))} END`,
  // A scrub rewrites a receipt's rules, which the steer figures count.
  `CREATE TRIGGER IF NOT EXISTS \`scope_receipt_update\` AFTER UPDATE OF session_id, kind, observed_at, payload_json ON events
    WHEN OLD.kind = 'steering-delivered' OR NEW.kind = 'steering-delivered' BEGIN ${oldSteers} ${newSteers} ${stamp(bothSessions)} END`,
  `CREATE TRIGGER IF NOT EXISTS \`scope_feedback_insert\` AFTER INSERT ON steer_feedback BEGIN ${newSteers} ${stamp(ownedRepositories("NEW"))} END`,
  `CREATE TRIGGER IF NOT EXISTS \`scope_feedback_delete\` AFTER DELETE ON steer_feedback BEGIN ${oldSteers} ${stamp(ownedRepositories("OLD"))} END`,
  `CREATE TRIGGER IF NOT EXISTS \`scope_feedback_update\` AFTER UPDATE OF session_id, rule_id, repository_id, recorded_at ON steer_feedback BEGIN
    ${oldSteers} ${newSteers} ${stamp(bothNotes)} END`,
  // An audit's rule set uses are its count of audits per rule.
  ...["INSERT", "DELETE"].map(action => {
    const row = action === "INSERT" ? "NEW" : "OLD";
    return `CREATE TRIGGER IF NOT EXISTS \`activity_uses_${action.toLowerCase()}\` AFTER ${action} ON audit_rule_set_uses BEGIN
    ${stamp(ownedRepositories(row))} END`;
  }),
];

const receipt = (row: "NEW" | "OLD") => mark(`session_id = ${row}.session_id AND ${row}.kind = 'steering-delivered'`);

/** Activity, page total and the inputs to violation, delivery and decline counts. The other session columns used
 * in the order are part of the index expression, so closing or reopening a session with no event moves it too. */
export const SESSION_HISTORY_STATEMENTS = [
  ...checkoutHistory,
  ...activityHistory,
  `CREATE INDEX IF NOT EXISTS \`sessions_activity\` ON sessions (${activityKey()} DESC, session_id)`,
  `CREATE INDEX IF NOT EXISTS \`sessions_repository_activity\` ON sessions (repository_id, ${activityKey()} DESC, session_id)`,
  `CREATE TRIGGER IF NOT EXISTS \`sessions_repository_insert\` AFTER INSERT ON sessions BEGIN
    ${addSession}
  END`,
  `CREATE TRIGGER IF NOT EXISTS \`sessions_repository_delete\` AFTER DELETE ON sessions BEGIN
    ${removeSession}
  END`,
  // Most events move a session within one interval. Leave the totals alone on those writes.
  `CREATE TRIGGER IF NOT EXISTS \`sessions_repository_move\` AFTER UPDATE OF repository_id, last_event_interval, ended_at, started_at ON sessions
  WHEN OLD.repository_id IS NOT NEW.repository_id OR ${activityInterval("OLD")} <> ${activityInterval("NEW")}
    OR ${interval("OLD.started_at")} <> ${interval("NEW.started_at")} BEGIN
    ${removeSession}
    ${addSession}
  END`,
  `CREATE TRIGGER IF NOT EXISTS \`sessions_page_insert\` AFTER INSERT ON sessions BEGIN
    INSERT INTO session_totals (id, total, first_start) VALUES (1, 1, NEW.started_at)
      ON CONFLICT(id) DO UPDATE SET total = total + 1, first_start = min(coalesce(first_start, excluded.first_start), excluded.first_start);
    ${mark("session_id = NEW.session_id")}
  END`,
  `CREATE TRIGGER IF NOT EXISTS \`sessions_page_delete\` AFTER DELETE ON sessions BEGIN
    UPDATE session_totals SET total = total - 1 WHERE id = 1;
  END`,
  // The first start is a lower bound: a deletion or a later start leaves it low, which only sends a cutoff above it
  // to the exact count.
  `CREATE TRIGGER IF NOT EXISTS \`sessions_first_start\` AFTER UPDATE OF started_at ON sessions
  WHEN NEW.started_at < (SELECT first_start FROM session_totals WHERE id = 1) BEGIN
    UPDATE session_totals SET first_start = NEW.started_at WHERE id = 1;
  END`,
  `CREATE TRIGGER IF NOT EXISTS \`events_page_insert\` AFTER INSERT ON events WHEN ${eventMoves} BEGIN
    ${countForward}
    ${moveInterval("NEW.session_id")}
  END`,
  `CREATE TRIGGER IF NOT EXISTS \`events_page_delete\` AFTER DELETE ON events BEGIN
    ${countOne("OLD", "-")}
    ${moveInterval("OLD.session_id")}
    ${receipt("OLD")}
  END`,
  `CREATE TRIGGER IF NOT EXISTS \`events_page_update\` AFTER UPDATE OF session_id, sequence, observed_at, kind, payload_json ON events
  WHEN OLD.kind = 'steering-delivered' OR NEW.kind = 'steering-delivered' OR OLD.session_id <> NEW.session_id
    OR OLD.sequence <> NEW.sequence OR OLD.observed_at <> NEW.observed_at BEGIN
    ${countOne("OLD", "-")}
    ${countOne("NEW", "+")}
    ${moveInterval("OLD.session_id")}
    ${moveInterval("NEW.session_id")}
    ${receipt("OLD")}
    ${receipt("NEW")}
  END`,
  `CREATE TRIGGER IF NOT EXISTS \`audits_page_finish\` AFTER UPDATE OF finished_at ON audits
  WHEN OLD.finished_at IS NOT NEW.finished_at AND EXISTS (SELECT 1 FROM audit_violations WHERE audit_id = NEW.audit_id) BEGIN
    ${affected("NEW")}
    ${stamp(auditRepositories("NEW", ownedRepositories("NEW")))}
  END`,
  ...["INSERT", "DELETE"].flatMap(action => {
    const row = action === "INSERT" ? "NEW" : "OLD";
    return [
      `CREATE TRIGGER IF NOT EXISTS \`violations_page_${action.toLowerCase()}\` AFTER ${action} ON audit_violations BEGIN
        ${affected(row)}
        ${stamp(auditRepositories(row, `SELECT ${row}.repository_id AS id`))}
      END`,
      // A second claimant changes the shared count of the first one. On delete include the departing session too.
      `CREATE TRIGGER IF NOT EXISTS \`claims_page_${action.toLowerCase()}\` AFTER ${action} ON audit_claimants
      WHEN EXISTS (SELECT 1 FROM audit_violations WHERE audit_id = ${row}.audit_id AND session_id IS NULL) BEGIN
        ${mark(`session_id = ${row}.session_id OR ${claimants(row)}`)}
        ${stamp(claimRepositories(row))}
      END`,
      `CREATE TRIGGER IF NOT EXISTS \`feedback_page_${action.toLowerCase()}\` AFTER ${action} ON steer_feedback BEGIN
        ${mark(`session_id = ${row}.session_id`)}
      END`,
    ];
  }),
];

/** The scopes a reader keeps each all-time figure for: the dashboard shows one repository or checkout at a time. */
export const KEPT_SCOPES = 4;

/** A read's repositories (every one when undefined) and checkout, as the activity readers take them. */
export interface ActivityScope {
  repositoryIds: string | readonly string[] | undefined;
  checkout: string | undefined;
}

type Kept = { stamp: string; sequence: number; value: unknown };

/**
 * A reader's all-time rule activity figures (a read from 0, as the dashboard's all-time request sends), kept for each
 * scope until a write under it moves the scope's stamps (`activity_stamps`, which the session history triggers write):
 * the machine's for a read of every repository, else each of the read's repositories'. A refresh with nothing changed
 * under its scope then reads a few stamp rows, however long the history. A receipt's insert moves no stamp, so a figure
 * that counts receipts also reads the events written since it was kept, by sequence, and is read again when one of
 * them is a receipt of the scope.
 */
export class KeptActivity {
  // not checkout-keyed: by a read's repositories and checkout, at most KEPT_SCOPES of them.
  readonly #kept = new Map<string, Kept>();
  readonly #receipts: boolean;

  constructor({ receipts }: { receipts: boolean }) {
    this.#receipts = receipts;
  }

  /** `read`'s answer from `since`, kept for the scope when `since` is 0; the stamps and the read share one snapshot. */
  read<T>(database: RerailDatabase, since: number, scope: ActivityScope, read: () => T): T {
    if (since > 0) return read();
    return database.transaction(() => {
      const key = JSON.stringify([scope.repositoryIds, scope.checkout]);
      const kept = this.#kept.get(key);
      this.#kept.delete(key);
      const stamp = scopeStamp(database, scope.repositoryIds);
      const sequence = this.#receipts ? lastSequence(database) : 0;
      const value = kept !== undefined && this.#unchanged(database, scope, kept, stamp) ? (kept.value as T) : read();
      this.#keep(key, { stamp, sequence, value });
      return value;
    });
  }

  clear(): void {
    this.#kept.clear();
  }

  #unchanged(database: RerailDatabase, scope: ActivityScope, kept: Kept, stamp: string): boolean {
    return kept.stamp === stamp && !(this.#receipts && receiptsSince(database, scope, kept.sequence));
  }

  /** The least recently read scope goes first. */
  #keep(key: string, kept: Kept): void {
    this.#kept.set(key, kept);
    const [oldest] = this.#kept.keys();
    if (this.#kept.size > KEPT_SCOPES && oldest !== undefined) this.#kept.delete(oldest);
  }
}

function scopeKeys(repositoryIds: ActivityScope["repositoryIds"]): string[] {
  if (repositoryIds === undefined) return [""];
  return [...new Set(typeof repositoryIds === "string" ? [repositoryIds] : repositoryIds)].map(id => `:${id}`);
}

function scopeStamp(database: RerailDatabase, repositoryIds: ActivityScope["repositoryIds"]): string {
  const keys = scopeKeys(repositoryIds);
  if (keys.length === 0) return "";
  return database.all<{ stamp: string }>(sql`SELECT scope || '=' || stamp AS stamp FROM activity_stamps
    WHERE scope IN (${sql.join(keys.map(key => sql`${key}`), sql`, `)}) ORDER BY scope`).map(row => row.stamp).join(";");
}

/** The newest event's sequence: AUTOINCREMENT keeps it in `sqlite_sequence` and never gives a lower one again. */
function lastSequence(database: RerailDatabase): number {
  return database.get<{ seq: number } | undefined>(sql`SELECT seq FROM sqlite_sequence WHERE name = 'events'`)?.seq ?? 0;
}

/** The scope's steer owner (`steer_sessions`) of the event `e`; none for the machine, whose every receipt counts. */
function receiptOwner({ repositoryIds, checkout }: ActivityScope): SQL | undefined {
  if (repositoryIds === undefined && checkout === undefined) return undefined;
  const key = sql`owner.checkout_key = ${checkout === undefined ? "" : `:${checkout}`}`;
  const repository = repositoryIds === undefined ? undefined : inRepositories(sql`owner.repository_id`, repositoryIds);
  return and(sql`owner.session_id = e.session_id`, key, repository);
}

/**
 * Whether a receipt of the scope came after `sequence`: a walk of the events written since, one row each, and one probe
 * of the owner of each receipt among them. The kind is tested inside the CASE, so SQLite neither takes the receipt
 * indexes, which hold every receipt of the history, nor probes an owner for an ordinary event.
 */
function receiptsSince(database: RerailDatabase, scope: ActivityScope, sequence: number): boolean {
  const owner = receiptOwner(scope);
  const scoped = owner === undefined ? sql`1` : sql`EXISTS (SELECT 1 FROM steer_sessions owner WHERE ${owner})`;
  return database.get<{ found: number } | undefined>(sql`SELECT 1 AS found FROM events e
    WHERE e.sequence > ${sequence} AND CASE WHEN e.kind = 'steering-delivered' THEN ${scoped} ELSE 0 END LIMIT 1`) !== undefined;
}
