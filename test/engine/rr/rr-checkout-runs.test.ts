import { afterEach, describe, expect, it, vi } from "vitest";
import type { AuditRecorder } from "../../../src/engine/audit/audit.js";
import type { RuleSteerDelivery } from "../../../src/engine/code-rule/code-rule.js";
import type { CodeRuleDslCatalog } from "../../../src/engine/code-rule/code-rule-dsl-catalog.js";
import { CheckoutRerailRuns } from "../../../src/engine/rr/rr-checkout-runs.js";
import { CheckoutRrSession } from "../../../src/engine/rr/rr-checkout-session.js";

afterEach(() => {
  vi.restoreAllMocks();
});

/** A session's `.rerail` runs of a checkout whose catalog's version stays `v1`, its edits waited for 1 s. */
function checkoutRuns(): CheckoutRerailRuns {
  const catalog = { status: { version: "v1" }, snapshot: () => ({ rerailRules: [] }) } as unknown as CodeRuleDslCatalog;
  const audits: AuditRecorder = { start: () => "audit", finish: () => undefined, progress: () => undefined, interrupt: () => undefined };
  const delivery: RuleSteerDelivery = { requestSteer: async () => undefined };
  const root = "/rr-checkout-runs";
  return new CheckoutRerailRuns({
    sessionId: "session", workspaceRoot: root, catalog, audits, nestedCheckouts: () => [], editCheckWaitMs: 1_000,
    steerTarget: { sessionId: "session", delivery, workspaceRoot: root, presentPath: path => path, steerShell: undefined },
  });
}

describe("a session's .rerail runs of one checkout", () => {
  // `waited`: a boundary waits for the opening (a session that opens again in a hook host, an edit in a checkout new to
  // the session), so the opening waits for the first run and the edit is checked warm. `behind`: a first start, whose
  // rules open with the run going on.
  it.each([
    { firstRun: "waited", order: ["run ended", "opened"] },
    { firstRun: "behind", order: ["opened", "run ended"] },
  ] as const)("opens $firstRun the checkout's first run", async ({ firstRun, order }) => {
    const run = Promise.withResolvers<void>();
    const events: string[] = [];
    const ended = run.promise.then(() => { events.push("run ended"); });
    vi.spyOn(CheckoutRrSession.prototype, "warm").mockReturnValue(ended);
    const runs = checkoutRuns();
    try {
      const opened = runs.open(firstRun).then(() => { events.push("opened"); });
      run.resolve();
      await Promise.all([opened, ended]);
      expect(events).toEqual(order);
    } finally {
      await runs.close();
    }
  });

  it("starts the checkout's session again at the next rules load where it is to, though the rules did not change", async () => {
    const warm = vi.spyOn(CheckoutRrSession.prototype, "warm").mockResolvedValue(undefined);
    const startsAgain = vi.spyOn(CheckoutRrSession.prototype, "startsAgain", "get").mockReturnValue(false);
    const runs = checkoutRuns();
    try {
      await runs.open();
      runs.rulesChanged();
      expect(warm).toHaveBeenCalledTimes(1);
      // A run that failed lost the session: the next rules load, the catalog's version the same, starts it again.
      startsAgain.mockReturnValue(true);
      runs.rulesChanged();
      expect(warm).toHaveBeenCalledTimes(2);
      expect(runs.takeRulesWarming()).toBeDefined();
    } finally {
      await runs.close();
    }
  });
});
