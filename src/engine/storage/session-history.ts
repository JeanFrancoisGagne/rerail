/** A receipt counts once per rule, once if unnamed, and not at all if unreadable. */
export function receiptSize(payload: string): string {
  return `CASE WHEN json_valid(${payload}) THEN max(1, coalesce(json_array_length(${payload}, '$.ruleIds'), 0)) ELSE 0 END`;
}

// Re-read only the end of the sequence index. A replay can carry an earlier timestamp than its predecessor.
function eventChange(row: "NEW" | "OLD", sign: "+" | "-"): string {
  return `UPDATE sessions SET
      last_event_at = (SELECT observed_at FROM events WHERE session_id = ${row}.session_id ORDER BY sequence DESC LIMIT 1),
      event_count = event_count ${sign} 1,
      steer_count = steer_count ${sign} CASE WHEN ${row}.kind = 'steering-delivered' THEN ${receiptSize(`${row}.payload_json`)} ELSE 0 END,
      violation_stamp = CASE WHEN ${row}.kind = 'steering-delivered' THEN hex(randomblob(16)) ELSE violation_stamp END
    WHERE session_id = ${row}.session_id;`;
}

// The reader counts distinct violations once per changed session. Invalidate in the writer's transaction, including
// writes from older builds. A new stamp on insert also distinguishes a session id re-used after a reset.
const mark = (where: string) => `UPDATE sessions SET violation_stamp = hex(randomblob(16)) WHERE ${where};`;
const claimants = (row: string) => `session_id IN (SELECT session_id FROM audit_claimants WHERE audit_id = ${row}.audit_id)`;
const affected = (row: string) => `${mark(`session_id = ${row}.session_id`)}
    ${mark(`${row}.session_id IS NULL AND ${claimants(row)}`)}`;

// The Overview rounds its sliding window down to ten minutes. No interval starts at -1, the all-time total.
export const SESSION_INTERVAL = 600_000;
export function activityInterval(row: "NEW" | "OLD" | "sessions"): string {
  const at = `coalesce(${row}.last_event_at, ${row}.ended_at, ${row}.started_at)`;
  return `(${at} - ((${at} % ${SESSION_INTERVAL} + ${SESSION_INTERVAL}) % ${SESSION_INTERVAL}))`;
}

const addSession = `INSERT INTO repository_session_totals (repository_id, interval_start, total)
    SELECT NEW.repository_id, -1, 1 WHERE NEW.repository_id IS NOT NULL UNION ALL
    SELECT NEW.repository_id, ${activityInterval("NEW")}, 1 WHERE NEW.repository_id IS NOT NULL
    ON CONFLICT DO UPDATE SET total = total + 1;`;
const oldTotals = `repository_id = OLD.repository_id AND interval_start IN (-1, ${activityInterval("OLD")})`;
const removeSession = `UPDATE repository_session_totals SET total = total - 1 WHERE ${oldTotals};
    DELETE FROM repository_session_totals WHERE ${oldTotals} AND total = 0;`;

/** Activity, page total and the inputs to violation, delivery and decline counts. The other session columns used
 * in the order are part of the index expression, so closing or reopening a session with no event moves it too. */
export const SESSION_HISTORY_STATEMENTS = [
  "CREATE INDEX IF NOT EXISTS `sessions_activity` ON sessions (coalesce(last_event_at, ended_at, started_at) DESC, session_id)",
  "CREATE INDEX IF NOT EXISTS `sessions_repository_activity` ON sessions (repository_id, coalesce(last_event_at, ended_at, started_at) DESC, session_id)",
  `CREATE TRIGGER IF NOT EXISTS \`sessions_repository_insert\` AFTER INSERT ON sessions BEGIN
    ${addSession}
  END`,
  `CREATE TRIGGER IF NOT EXISTS \`sessions_repository_delete\` AFTER DELETE ON sessions BEGIN
    ${removeSession}
  END`,
  // Most events move a session within one interval. Leave the totals alone on those writes.
  `CREATE TRIGGER IF NOT EXISTS \`sessions_repository_move\` AFTER UPDATE OF repository_id, last_event_at, ended_at, started_at ON sessions
  WHEN OLD.repository_id IS NOT NEW.repository_id OR ${activityInterval("OLD")} <> ${activityInterval("NEW")} BEGIN
    ${removeSession}
    ${addSession}
  END`,
  `CREATE TRIGGER IF NOT EXISTS \`sessions_page_insert\` AFTER INSERT ON sessions BEGIN
    INSERT INTO session_totals (id, total) VALUES (1, 1) ON CONFLICT(id) DO UPDATE SET total = total + 1;
    ${mark("session_id = NEW.session_id")}
  END`,
  `CREATE TRIGGER IF NOT EXISTS \`sessions_page_delete\` AFTER DELETE ON sessions BEGIN
    UPDATE session_totals SET total = total - 1 WHERE id = 1;
  END`,
  `CREATE TRIGGER IF NOT EXISTS \`events_page_insert\` AFTER INSERT ON events BEGIN
    ${eventChange("NEW", "+")}
  END`,
  `CREATE TRIGGER IF NOT EXISTS \`events_page_delete\` AFTER DELETE ON events BEGIN
    ${eventChange("OLD", "-")}
  END`,
  `CREATE TRIGGER IF NOT EXISTS \`events_page_update\` AFTER UPDATE OF session_id, sequence, observed_at, kind, payload_json ON events
  WHEN OLD.kind = 'steering-delivered' OR NEW.kind = 'steering-delivered' OR OLD.session_id <> NEW.session_id
    OR OLD.sequence <> NEW.sequence OR OLD.observed_at <> NEW.observed_at BEGIN
    ${eventChange("OLD", "-")}
    ${eventChange("NEW", "+")}
  END`,
  `CREATE TRIGGER IF NOT EXISTS \`audits_page_finish\` AFTER UPDATE OF finished_at ON audits
  WHEN OLD.finished_at IS NOT NEW.finished_at AND EXISTS (SELECT 1 FROM audit_violations WHERE audit_id = NEW.audit_id) BEGIN
    ${affected("NEW")}
  END`,
  ...["INSERT", "DELETE"].flatMap(action => {
    const row = action === "INSERT" ? "NEW" : "OLD";
    return [
      `CREATE TRIGGER IF NOT EXISTS \`violations_page_${action.toLowerCase()}\` AFTER ${action} ON audit_violations BEGIN
        ${affected(row)}
      END`,
      // A second claimant changes the shared count of the first one. On delete include the departing session too.
      `CREATE TRIGGER IF NOT EXISTS \`claims_page_${action.toLowerCase()}\` AFTER ${action} ON audit_claimants
      WHEN EXISTS (SELECT 1 FROM audit_violations WHERE audit_id = ${row}.audit_id AND session_id IS NULL) BEGIN
        ${mark(`session_id = ${row}.session_id OR ${claimants(row)}`)}
      END`,
      `CREATE TRIGGER IF NOT EXISTS \`feedback_page_${action.toLowerCase()}\` AFTER ${action} ON steer_feedback BEGIN
        ${mark(`session_id = ${row}.session_id`)}
      END`,
    ];
  }),
];
