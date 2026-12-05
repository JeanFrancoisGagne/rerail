import { mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate as settle } from "node:timers/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AuditRecorder } from "../../../src/engine/audit/audit.js";
import type { RuleSteerDelivery } from "../../../src/engine/code-rule/code-rule.js";
import type { CodeRuleDslCatalog, RerailRuleEntry } from "../../../src/engine/code-rule/code-rule-dsl-catalog.js";
import { CheckoutRerailRuns } from "../../../src/engine/rr/rr-checkout-runs.js";
import { CheckoutRrSession, type RrSessionCheck } from "../../../src/engine/rr/rr-checkout-session.js";
import { RrAuditRun } from "../../../src/engine/rr/rr-audit-run.js";
import { NOTHING_RUN, PROCESS_SLOTS } from "../../../src/engine/rr/rr-run-slots.js";
import type { RrRunOutcome } from "../../../src/engine/rr/rr-runner.js";
import { removeFolder } from "../../support/platform/remove-folder.js";

const residentRuns: Array<(outcome: RrRunOutcome) => void> = [];
let draining = false;

vi.mock("../../../src/engine/rr/rr-session.js", () => ({
  RrSession: class {
    readonly lost = undefined;
    run(): Promise<RrRunOutcome> {
      if (draining) return Promise.resolve(NOTHING_RUN);
      const { promise, resolve } = Promise.withResolvers<RrRunOutcome>();
      residentRuns.push(resolve);
      return promise;
    }
    async close(): Promise<void> {}
  },
}));

function ran(wallMs: number, path?: string): RrRunOutcome {
  const findings = path === undefined ? [] : [{
    policy: RULE.documents[0]!.path, clause: "Found", code: "F001", message: "Do not write this line.", path,
    line: 1, tag: null, parameters: {}, fix: null,
    span: { startByte: 0, endByte: 5, startLine: 0, startColumn: 0, endLine: 0, endColumn: 5 },
  }];
  return { ...NOTHING_RUN, status: "completed", failures: [], peakRssBytes: 1, files: 1, findings, wallMs };
}

async function finishResident(wallMs: number, path?: string): Promise<void> {
  await settle();
  expect(residentRuns).toHaveLength(1);
  residentRuns.shift()!(ran(wallMs, path));
  await settle();
}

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
function checkoutRuns(rules: readonly RerailRuleEntry[] = [], root = "/rr-checkout-runs", sessionId = "session", steers: string[] = []): CheckoutRerailRuns {
  const catalog = { status: { version: "v1" }, snapshot: () => ({ rerailRules: rules }) } as unknown as CodeRuleDslCatalog;
  const audits: AuditRecorder = { start: () => "audit", finish: () => undefined, progress: () => undefined, interrupt: () => undefined };
  const delivery: RuleSteerDelivery = { requestSteer: async id => { steers.push(id); } };
  return new CheckoutRerailRuns({
    sessionId, workspaceRoot: root, catalog, audits, nestedCheckouts: () => [], editCheckWaitMs: 1_000,
    steerTarget: { sessionId, delivery, workspaceRoot: root, presentPath: path => path, steerShell: undefined },
  });
}

function sharedCheckout() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "rr-checkout-runs-")));
  const steers: string[] = [];
  const a = checkoutRuns([RULE], root, "a", steers);
  const b = checkoutRuns([RULE], root, "b", steers);
  const edit = (runs: CheckoutRerailRuns, path: string): void => {
    const text = "x = 1\n";
    writeFileSync(join(root, path), text);
    expect(runs.gather([{ path, language: "python", generatedText: text }], 1, "touched-files", "steer", "session")).toBeUndefined();
  };
  const warm = async (checkMs: number): Promise<void> => {
    const opening = a.open();
    await finishResident(1);
    await finishResident(checkMs);
    await opening;
  };
  const close = async (): Promise<void> => {
    draining = true;
    try {
      for (const resolve of residentRuns.splice(0)) resolve(NOTHING_RUN);
      await PROCESS_SLOTS.take(async () => NOTHING_RUN, 0);
      await a.close();
      await b.close();
      await removeFolder(root);
    } finally {
      draining = false;
    }
  };
  return { root, a, b, steers, edit, warm, close };
}

/** Whether `work` has settled once the work queued now has run. */
async function settledNow(work: Promise<unknown>): Promise<boolean> {
  return await Promise.race([work.then(() => true), settle().then(() => false)]);
}

describe("a session's .rerail runs of one checkout", () => {
  it("waits at A's stop for A's check, not the later check B asked for in the same checkout", async () => {
    const { a, b, steers, edit, warm, close } = sharedCheckout();
    try {
      await warm(9_000);
      edit(a, "a.py");
      await settle();
      edit(b, "b.py");
      const stop = a.settleUnwaited(15_000);
      expect(await settledNow(stop)).toBe(false);
      await finishResident(9_000, "a.py");
      expect(await settledNow(stop)).toBe(true);
      expect(steers).toEqual(["a"]);
      await finishResident(9_000, "b.py");
      expect(steers).toEqual(["a", "b"]);
    } finally {
      await close();
    }
  });

  it("waits at a stop for a short check behind a cancelled audit that never started", async () => {
    const { root, a, steers, edit, warm, close } = sharedCheckout();
    const first = Promise.withResolvers<RrRunOutcome>();
    try {
      await warm(2_000);
      void PROCESS_SLOTS.take(() => first.promise, 300);
      const audit = new RrAuditRun({ root, rules: [RULE], paths: undefined, nestedCheckouts: [] });
      audit.start();
      const results = audit.results();
      audit.abort();
      await expect(results).rejects.toThrow("its session closed");
      edit(a, "a.py");
      await settle();
      const stop = a.settleUnwaited(15_000);
      expect(await settledNow(stop)).toBe(false);
      first.resolve(ran(300));
      await finishResident(2_000, "a.py");
      await stop;
      expect(steers).toEqual(["a"]);
    } finally {
      first.resolve(NOTHING_RUN);
      await close();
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
