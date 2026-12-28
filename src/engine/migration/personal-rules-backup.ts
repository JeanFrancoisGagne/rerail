import type { HomeRulePlan } from "../catalog/home-rules/home-rule-sync.js";

/** A sync changes rows by rule id. Turning a By Rerail original back on writes its setting under the original's id. */
export function homeRuleBackupIds(plan: HomeRulePlan, answers?: ReadonlyMap<string, string>): string[] {
  const ids = plan.states.filter(state => state.decision !== "none" && state.decision !== "unlisted").map(state => state.id);
  if (answers === undefined) return ids;
  for (const state of plan.states) {
    const original = state.row?.copiedFrom;
    if (original != null && answers.get(`original:${state.id}`) === "on") ids.push(original);
  }
  return ids;
}
