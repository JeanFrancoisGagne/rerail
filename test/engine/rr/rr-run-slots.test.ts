import { setImmediate as settle } from "node:timers/promises";
import { describe, expect, it } from "vitest";
import { NOTHING_RUN, PoolMemory, RrRunSlots } from "../../../src/engine/rr/rr-run-slots.js";

/** A pool whose clock the test moves (`at`), and jobs that end when the test says. */
function heldPool() {
  let now = 0;
  const slots = new RrRunSlots(async () => NOTHING_RUN, new PoolMemory(() => 1024 ** 3), () => now);
  const ends: (() => void)[] = [];
  /** A turn expected to take `expectedMs` (unknown when absent); it ends at the test's word. */
  const take = (expectedMs?: number): Promise<void> => {
    const job = (): Promise<void> => {
      const { promise, resolve } = Promise.withResolvers<void>();
      ends.push(resolve);
      return promise;
    };
    return expectedMs === undefined ? slots.take(job) : slots.take(job, expectedMs);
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
    ends[0]!();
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
    ends[0]!();
    await quick;
    await settle();
    ends[1]!();
    await unknown;
    void slots.run({ start: () => ({ root: "/other", policies: ["/packs/a.rerail"] }) });
    expect(slots.msToEnd()).toBe(Infinity);
  });
});
