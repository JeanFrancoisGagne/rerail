import { setImmediate as settle } from "node:timers/promises";
import { describe, expect, it } from "vitest";
import { LEFT_RUN, leftRun, NOTHING_RUN, PoolMemory, type RrRunEnd, RrRunSlots, runLike } from "../../../src/engine/rr/rr-run-slots.js";
import type { RrRunOutcome } from "../../../src/engine/rr/rr-runner.js";

const RULES = { policies: ["/packs/a.rerail"], options: {} };
const OTHER_RULES = { policies: ["/packs/a.rerail", "/packs/b.rerail"], options: {} };

/** A run that completed in `wallMs`. */
const ran = (wallMs: number): RrRunOutcome => ({ status: "completed", findings: [], failures: [], files: 1, wallMs, peakRssBytes: 1 });

/** A pool whose clock the test moves (`at`), and jobs that end when the test says, with the end it gives. */
function heldPool(run: () => Promise<RrRunOutcome> = async () => NOTHING_RUN) {
  let now = 0;
  const slots = new RrRunSlots(run, new PoolMemory(() => 1024 ** 3), () => now);
  const ends: ((end: RrRunEnd) => void)[] = [];
  /** A turn expected to take `expectedMs` (unknown when absent), its run like `like`; it ends at the test's word. */
  const take = (expectedMs?: number, like?: string): Promise<RrRunEnd> => {
    const job = (): Promise<RrRunEnd> => {
      const { promise, resolve } = Promise.withResolvers<RrRunEnd>();
      ends.push(resolve);
      return promise;
    };
    return slots.take(job, expectedMs, like);
  };
  return { slots, take, ends, at: (ms: number) => { now = ms; } };
}

describe("the .rerail pool's queue", () => {
  it("expects a turn asked for now to wait for each turn going on or waiting: what each takes, the one going on what is left of it", async () => {
    const { slots, take, ends, at } = heldPool();
    expect(slots.msToEnd()).toBe(0);
    const first = take(5_000);
    void take(5_000);
    await settle();
    expect(slots.msToEnd()).toBe(10_000);
    // Two seconds into the first check: three are left of it, and the second waits its five.
    at(2_000);
    expect(slots.msToEnd()).toBe(8_000);
    // A check that runs longer than the last one took is expected to end at once, not to have ended.
    at(7_000);
    expect(slots.msToEnd()).toBe(5_000);
    ends[0]!(NOTHING_RUN);
    await first;
    await settle();
    expect(slots.msToEnd()).toBe(5_000);
  });

  it("counts the turns up to a given one only, its own expected time replaced where told", async () => {
    const { slots, take } = heldPool();
    void take(1_000);
    const own = take(2_000);
    void take(4_000);
    await settle();
    expect([slots.msToEnd(own), slots.msToEnd(own, 500), slots.msToEnd()]).toEqual([3_000, 1_500, 7_000]);
  });

  it("has no expected end while a turn with no expected time goes on or waits ahead: a first run, a run after edits, an audit's", async () => {
    const { slots, take, ends } = heldPool();
    const quick = take(300);
    const unknown = take();
    await settle();
    expect([slots.msToEnd(quick), slots.msToEnd(unknown), slots.msToEnd()]).toEqual([300, Infinity, Infinity]);
    // A run after edits or an audit's turn (`run`) gives no expected time either.
    ends[0]!(NOTHING_RUN);
    await quick;
    await settle();
    ends[1]!(NOTHING_RUN);
    await unknown;
    void slots.run({ start: () => ({ root: "/other", policies: ["/packs/a.rerail"] }) });
    expect(slots.msToEnd()).toBe(Infinity);
  });

  // A turn's end waited 13.3 to 14.6 s for a check queued behind another worktree's first run, and its steer came in
  // that wait: the checkout's own first run of the same rules had taken 10.8 s in the same daemon.
  it("counts a first run at what the last completed first run of the same rules took in the pool, and as unknown before one has", async () => {
    const { slots, take, ends, at } = heldPool();
    const first = take(undefined, runLike("first", RULES));
    await settle();
    expect(slots.msToEnd()).toBe(Infinity);
    ends[0]!(ran(10_800));
    await first;
    // A second checkout's first run of the same rules goes on: 10.8 s, 9.3 s of it left 1.5 s in; a turn behind it
    // that takes 2.4 s by a time of its own, whatever a run like it took, ends 11.7 s from now.
    void take(undefined, runLike("first", RULES));
    const check = take(2_400, runLike("first", RULES));
    await settle();
    at(1_500);
    expect([slots.msToEnd(check), slots.msToEnd(check, 500)]).toEqual([11_700, 9_800]);
    // Other rules have no history; a check of these rules must not borrow a first run's time either.
    const other = take(undefined, runLike("first", OTHER_RULES));
    expect([slots.msToEnd(check), slots.msToEnd(other)]).toEqual([11_700, Infinity]);
    await settle();
    ends[1]!(ran(10_800));
    await settle();
    ends[2]!(ran(2_400));
    await settle();
    ends[3]!(LEFT_RUN);
    await other;
    const unmeasured = take(undefined, runLike("check", RULES));
    expect(slots.msToEnd(unmeasured)).toBe(Infinity);
    expect(slots.msToEnd(other)).toBe(0);
  });

  it("counts an aborted turn that already started until its child leaves the queue", async () => {
    const running = Promise.withResolvers<RrRunOutcome>();
    const work = { root: "/other", ...RULES, policies: [...RULES.policies] };
    const { slots, take, ends } = heldPool(() => running.promise);
    await slots.take(async () => ran(800), 800, runLike("alone", work));
    const controller = new AbortController();
    const finished = slots.run({ signal: controller.signal, start: () => work });
    const check = take(200);
    await settle();
    controller.abort();
    try {
      expect(leftRun(await finished)).toBe(true);
      expect(slots.msToEnd(check)).toBe(1_000);
      await settle();
      expect(ends).toHaveLength(0);
    } finally {
      running.resolve(NOTHING_RUN);
    }
    await settle();
    expect(slots.msToEnd(check)).toBe(200);
    ends[0]!(NOTHING_RUN);
    await check;
  });

  it("learns a run's time from completed runs only, the last one like it, and a run after edits or an audit's once its rules are decided", async () => {
    const alone: ((outcome: RrRunOutcome) => void)[] = [];
    const { slots, take, ends } = heldPool(() => {
      const { promise, resolve } = Promise.withResolvers<RrRunOutcome>();
      alone.push(resolve);
      return promise;
    });
    const like = runLike("first", RULES);
    const runs = [take(undefined, like), take(undefined, like), take(undefined, like)];
    await settle();
    ends[0]!(ran(10_000));
    await runs[0];
    await settle();
    // Stopped at its deadline: no completed run, and the last completed one still counts.
    ends[1]!({ status: "killed", reason: "deadline", wallMs: 300_000, peakRssBytes: 1, budgets: { deadlineMs: 300_000, threads: 2, memoryBytes: 1, store: false } });
    await runs[1];
    await settle();
    expect(slots.msToEnd()).toBe(10_000);
    ends[2]!(ran(8_000));
    await runs[2];
    await settle();
    void take(undefined, like);
    expect(slots.msToEnd()).toBe(8_000);
    await settle();
    ends[3]!(LEFT_RUN);
    await settle();
    // A run in a child of its own (after edits, an audit's): unknown before one like it completed, then what it took,
    // once its turn has come; one still waiting has no rules decided yet.
    const start = () => ({ root: "/other", policies: [...RULES.policies], options: RULES.options });
    const first = slots.run({ start });
    await settle();
    expect(slots.msToEnd()).toBe(Infinity);
    alone[0]!(ran(20_000));
    await first;
    void slots.run({ start });
    await settle();
    expect(slots.msToEnd()).toBe(20_000);
    void slots.run({ start });
    expect(slots.msToEnd()).toBe(Infinity);
  });
});
