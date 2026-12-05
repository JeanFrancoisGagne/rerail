import { mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate as settle } from "node:timers/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AuditRecorder } from "../../../src/engine/audit/audit.js";
import type { RuleSteerDelivery } from "../../../src/engine/code-rule/code-rule.js";
import type { CodeRuleDslCatalog, RerailRuleEntry } from "../../../src/engine/code-rule/code-rule-dsl-catalog.js";
import { CheckoutRerailRuns } from "../../../src/engine/rr/rr-checkout-runs.js";
import { CheckoutRrSession } from "../../../src/engine/rr/rr-checkout-session.js";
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
    policy: RULE.id, clause: "Found", code: "F001", message: "Do not write this line.", path,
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
function checkoutRuns(
  rules: readonly RerailRuleEntry[] = [],
  root = "/rr-checkout-runs",
  sessionId = "session",
  onSteer: (id: string) => Promise<void> = async () => undefined,
): CheckoutRerailRuns {
  const catalog = { status: { version: "v1" }, snapshot: () => ({ rerailRules: rules }) } as unknown as CodeRuleDslCatalog;
  const audits: AuditRecorder = { start: () => "audit", finish: () => undefined, progress: () => undefined, interrupt: () => undefined };
  const delivery: RuleSteerDelivery = { requestSteer: onSteer };
  return new CheckoutRerailRuns({
    sessionId, workspaceRoot: root, catalog, audits, nestedCheckouts: () => [], editCheckWaitMs: 1_000,
    steerTarget: { sessionId, delivery, workspaceRoot: root, presentPath: path => path, steerShell: undefined },
  });
}

function sharedCheckout(holdASteer: Promise<void> = Promise.resolve(), sameRule?: RerailRuleEntry) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "rr-checkout-runs-")));
  const rule = sameRule ?? { ...RULE, documents: RULE.documents.map(document => ({ ...document, path: join(root, "sample.rerail") })) };
  const steers: string[] = [];
  const a = checkoutRuns([rule], root, "a", async id => {
    steers.push(id);
    await holdASteer;
  });
  const b = checkoutRuns([rule], root, "b", async id => { steers.push(id); });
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
  return { root, rule, a, b, steers, edit, warm, close };
}

/** Whether `work` has settled once the work queued now has run. */
async function settledNow(work: Promise<unknown>): Promise<boolean> {
  return await Promise.race([work.then(() => true), settle().then(() => false)]);
}

/** Open without waiting for the cold run, then leave its measuring check held. */
async function openWithoutSample(runs: CheckoutRerailRuns, coldMs: number): Promise<void> {
  const before = Promise.withResolvers<RrRunOutcome>();
  try {
    void PROCESS_SLOTS.take(() => before.promise, 20_000);
    expect(await settledNow(runs.open())).toBe(true);
  } finally {
    before.resolve(ran(20_000));
  }
  await finishResident(coldMs);
}

describe("a session's .rerail runs of one checkout", () => {
  it("opens a second cold checkout without waiting for the first one's long run", async () => {
    vi.spyOn(performance, "now").mockReturnValue(0);
    const seed = sharedCheckout();
    const first = sharedCheckout(undefined, seed.rule);
    const second = sharedCheckout(undefined, seed.rule);
    try {
      const measured = seed.a.open();
      await finishResident(20_000);
      await finishResident(2_000);
      await measured;
      const firstOpen = first.a.open();
      const secondOpen = second.a.open();
      expect(await settledNow(secondOpen)).toBe(true);
      expect(await settledNow(firstOpen)).toBe(false);
      await finishResident(20_000);
      await finishResident(20_000);
      await finishResident(2_000);
      await firstOpen;
      await finishResident(2_000);
    } finally {
      await first.close();
      await second.close();
      await seed.close();
    }
  });

  it("waits at stop for its first unmeasured edit check when another checkout measured the same check", async () => {
    vi.spyOn(performance, "now").mockReturnValue(0);
    const seed = sharedCheckout();
    const fresh = sharedCheckout(undefined, seed.rule);
    try {
      await seed.warm(2_000);
      await openWithoutSample(fresh.a, 30_000);
      fresh.edit(fresh.a, "fresh.py");
      const stop = fresh.a.settleUnwaited(15_000);
      expect(await settledNow(stop)).toBe(false);
      await finishResident(2_000);
      expect(await settledNow(stop)).toBe(false);
      expect(fresh.steers).toEqual([]);
      await finishResident(2_000, "fresh.py");
      await stop;
      expect(fresh.steers).toEqual(["a"]);
    } finally {
      await fresh.close();
      await seed.close();
    }
  });

  it("ends the turn without an unmeasured check when only other rules or a cold run have a sample", async () => {
    vi.spyOn(performance, "now").mockReturnValue(0);
    const seed = sharedCheckout();
    const fresh = sharedCheckout();
    try {
      await seed.warm(2_000);
      await openWithoutSample(fresh.a, 2_000);
      fresh.edit(fresh.a, "fresh.py");
      expect(await settledNow(fresh.a.settleUnwaited(15_000))).toBe(true);
      expect(fresh.steers).toEqual([]);
      await finishResident(2_000);
      await finishResident(2_000, "fresh.py");
      expect(fresh.steers).toEqual(["a"]);
    } finally {
      await fresh.close();
      await seed.close();
    }
  });

  it("waits at open when an earlier checkout's successor cannot join the pool ahead of it", async () => {
    vi.spyOn(performance, "now").mockReturnValue(0);
    const first = sharedCheckout();
    const second = sharedCheckout(undefined, first.rule);
    try {
      await first.warm(3_000);
      first.edit(first.a, "first.py");
      await settle();
      first.edit(first.b, "later.py");
      const opening = second.a.open();
      expect(await settledNow(opening)).toBe(false);
      await finishResident(3_000, "first.py");
      expect(first.steers).toEqual(["a"]);
      // The second checkout's first run gets the turn before the first checkout's successor.
      await finishResident(1);
      expect(first.steers).toEqual(["a"]);
      await finishResident(3_000, "later.py");
      expect(first.steers).toEqual(["a", "b"]);
      await finishResident(1);
      await opening;
    } finally {
      await first.close();
      await second.close();
    }
  });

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

  it("counts the running check ahead of its own and waits only if both fit the stop's remaining wait", async () => {
    const clock = vi.spyOn(performance, "now").mockReturnValue(0);
    const { a, b, steers, edit, warm, close } = sharedCheckout();
    try {
      await warm(7_000);
      edit(a, "a.py");
      await settle();
      edit(b, "b.py");
      expect(await settledNow(b.settleUnwaited(12_000))).toBe(true);
      expect(steers).toEqual([]);
      clock.mockReturnValue(2_500);
      const stop = b.settleUnwaited(12_000);
      expect(await settledNow(stop)).toBe(false);
      await finishResident(7_000, "a.py");
      expect(await settledNow(stop)).toBe(false);
      await finishResident(7_000, "b.py");
      await stop;
      expect(steers).toEqual(["a", "b"]);
    } finally {
      await close();
    }
  });

  it("counts its active check, then waits for its steer without counting another agent's check", async () => {
    const delivery = Promise.withResolvers<void>();
    const { a, b, steers, edit, warm, close } = sharedCheckout(delivery.promise);
    try {
      await warm(9_000);
      edit(a, "a.py");
      await settle();
      expect(await settledNow(a.settleUnwaited(5_000))).toBe(true);
      edit(b, "b.py");
      await finishResident(9_000, "a.py");
      expect(steers).toEqual(["a"]);
      const stop = a.settleUnwaited(5_000);
      expect(await settledNow(stop)).toBe(false);
      delivery.resolve();
      expect(await settledNow(stop)).toBe(true);
      await finishResident(9_000, "b.py");
    } finally {
      delivery.resolve();
      await close();
    }
  });

  it("opens a checkout without .rerail policies without waiting for or joining the queue", async () => {
    const runs = checkoutRuns();
    const held = Promise.withResolvers<RrRunOutcome>();
    const predecessor = PROCESS_SLOTS.take(() => held.promise, 300);
    try {
      expect(await settledNow(runs.open())).toBe(true);
      expect(PROCESS_SLOTS.pending).toBe(1);
      expect(residentRuns).toHaveLength(0);
    } finally {
      held.resolve(NOTHING_RUN);
      await predecessor;
      await runs.close();
    }
  });

  it("opens without waiting behind a long turn but still runs the checkout's rules when its turn comes", async () => {
    const { a, close } = sharedCheckout();
    const first = Promise.withResolvers<RrRunOutcome>();
    try {
      void PROCESS_SLOTS.take(() => first.promise, 20_000);
      expect(await settledNow(a.open())).toBe(true);
      expect(residentRuns).toHaveLength(0);
      first.resolve(ran(20_000));
      await finishResident(1);
      await finishResident(1);
    } finally {
      first.resolve(NOTHING_RUN);
      await close();
    }
  });

  it("waits for the first run and its measuring check to open when the queue is clear", async () => {
    const { a, close } = sharedCheckout();
    try {
      const opening = a.open();
      expect(await settledNow(opening)).toBe(false);
      await finishResident(1);
      expect(await settledNow(opening)).toBe(false);
      await finishResident(1);
      await opening;
    } finally {
      await close();
    }
  });
});
