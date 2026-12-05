import { setImmediate as settle } from "node:timers/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AuditRecorder } from "../../../src/engine/audit/audit.js";
import type { RuleSteerDelivery } from "../../../src/engine/code-rule/code-rule.js";
import type { CodeRuleDslCatalog, RerailRuleEntry } from "../../../src/engine/code-rule/code-rule-dsl-catalog.js";
import { CheckoutRerailRuns } from "../../../src/engine/rr/rr-checkout-runs.js";
import { CheckoutRrSession, type RrSessionCheck } from "../../../src/engine/rr/rr-checkout-session.js";

afterEach(() => {
  vi.restoreAllMocks();
});

/** A Python rule of one document, on everywhere. */
const RULE: RerailRuleEntry = {
  id: "sample",
  documents: [{ path: "/packs/sample/rules/sample.rerail", scope: { include: ["**/*.py"], exclude: [], text: [] }, language: "python" }],
  placement: [{ folder: "", mode: "steer" }],
  files: [],
  config: null,
  provenance: {
    ruleId: "sample", revision: 1, payloadHash: "hash-sample", source: { kind: "pack", id: "sample", packId: "sample" },
    repositoryKey: "repository", checkoutPath: "/rr-checkout-runs", placement: [],
  },
};

/** A session's `.rerail` runs of a checkout whose catalog's version stays `v1` and holds `rules`, its edits waited for 1 s. */
function checkoutRuns(rules: readonly RerailRuleEntry[] = []): CheckoutRerailRuns {
  const catalog = { status: { version: "v1" }, snapshot: () => ({ rerailRules: rules }) } as unknown as CodeRuleDslCatalog;
  const audits: AuditRecorder = { start: () => "audit", finish: () => undefined, progress: () => undefined, interrupt: () => undefined };
  const delivery: RuleSteerDelivery = { requestSteer: async () => undefined };
  const root = "/rr-checkout-runs";
  return new CheckoutRerailRuns({
    sessionId: "session", workspaceRoot: root, catalog, audits, nestedCheckouts: () => [], editCheckWaitMs: 1_000,
    steerTarget: { sessionId: "session", delivery, workspaceRoot: root, presentPath: path => path, steerShell: undefined },
  });
}

/** Whether `work` has settled once the work queued now has run. */
async function settledNow(work: Promise<unknown>): Promise<boolean> {
  return await Promise.race([work.then(() => true), settle().then(() => false)]);
}

describe("a session's .rerail runs of one checkout", () => {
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

  // A turn's end asks with what is left of its 15 s. Checks the checkout's session cannot end within it would cost the
  // whole of it, and the session's later hooks wait behind it: their steers ride the session's next boundary instead.
  it("settles at once, at a turn's end, the checks no edit's answer waited for that the session cannot end within what is left of its wait", async () => {
    const ran = Promise.withResolvers<RrSessionCheck>();
    vi.spyOn(CheckoutRrSession.prototype, "check").mockReturnValue(ran.promise);
    vi.spyOn(CheckoutRrSession.prototype, "ready", "get").mockReturnValue(true);
    vi.spyOn(CheckoutRrSession.prototype, "quickWithin").mockReturnValue(false);
    const endsWithin = vi.spyOn(CheckoutRrSession.prototype, "endsWithin").mockReturnValue(false);
    const runs = checkoutRuns([RULE]);
    try {
      expect(runs.gather([{ path: "a.py", language: "python", generatedText: "x = 1\n" }], 1, "touched-files", "steer", "session")).toBeUndefined();
      expect(await settledNow(runs.settleUnwaited(12_000))).toBe(true);
      expect(endsWithin).toHaveBeenLastCalledWith(12_000);
      // Where the session ends them within it, the turn's end waits for them.
      endsWithin.mockReturnValue(true);
      const waiting = runs.settleUnwaited(12_000);
      expect(await settledNow(waiting)).toBe(false);
      ran.resolve({ outcome: { status: "completed", findings: [], failures: [], files: 1, wallMs: 1, peakRssBytes: 1 }, before: undefined });
      await waiting;
    } finally {
      ran.resolve({ outcome: { status: "completed", findings: [], failures: [], files: 1, wallMs: 1, peakRssBytes: 1 }, before: undefined });
      await runs.close();
    }
  });

  // The open counts its own first run as none (only that run tells its time; a small checkout's ends well inside the
  // 5 s), but not the turns ahead of it: behind another checkout's first run it could not even start in the wait.
  it("opens at once where the pool's turns ahead of the checkout's first run cannot end within the open's wait, and waits for that run otherwise", async () => {
    const firstRun = Promise.withResolvers<void>();
    vi.spyOn(CheckoutRrSession.prototype, "warm").mockReturnValue(firstRun.promise);
    const endsWithin = vi.spyOn(CheckoutRrSession.prototype, "endsWithin").mockReturnValue(false);
    const behind = checkoutRuns();
    const ahead = checkoutRuns();
    try {
      expect(await settledNow(behind.open())).toBe(true);
      expect(endsWithin).toHaveBeenLastCalledWith(5_000, 0);
      endsWithin.mockReturnValue(true);
      const opening = ahead.open();
      expect(await settledNow(opening)).toBe(false);
      firstRun.resolve();
      await opening;
    } finally {
      firstRun.resolve();
      await behind.close();
      await ahead.close();
    }
  });
});
