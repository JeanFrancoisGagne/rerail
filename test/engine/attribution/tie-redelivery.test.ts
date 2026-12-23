import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { CheckoutCodeRuleRouter } from "../../../src/engine/code-rule/checkout-code-rule-router.js";
import { CodeRuleBridge } from "../../../src/engine/code-rule/code-rule-bridge.js";
import { BREAKS, RULE, scene } from "./support/attribution-scene.js";

/** The steer line for line `line` of `src/app.py`. */
const said = (line: number): string => `- \`src/app.py:${line}:1\` — No print [test:print]`;

/**
 * Holds the first steer a tie's check hands another session (`CodeRuleBridge.steerTied`) until `release`: `steering`
 * resolves as it is held, and `taken` once a session took the tie as its own (`adoptEdits`).
 */
function holdTieSteer() {
  const steering = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  const taken = Promise.withResolvers<void>();
  const steerTied = CodeRuleBridge.prototype.steerTied;
  const held = vi.spyOn(CodeRuleBridge.prototype, "steerTied").mockImplementationOnce(async function (this: CodeRuleBridge, ...args) {
    steering.resolve();
    await gate.promise;
    return await steerTied.apply(this, args);
  });
  const adoptEdits = CheckoutCodeRuleRouter.prototype.adoptEdits;
  const adopting = vi.spyOn(CheckoutCodeRuleRouter.prototype, "adoptEdits").mockImplementationOnce(async function (this: CheckoutCodeRuleRouter, ...args) {
    await adoptEdits.apply(this, args);
    taken.resolve();
  });
  const restore = () => {
    gate.resolve();
    held.mockRestore();
    adopting.mockRestore();
  };
  return { steering: steering.promise, taken: taken.promise, release: () => gate.resolve(), restore };
}

it("delivers a writer's earlier finding and a tie's own once after the tie", { timeout: 60_000 }, async () => {
  const s = await scene();
  try {
    const a = await s.session("a", s.main);
    const b = await s.session("b", s.main);
    const file = join(s.main, "src", "app.py");
    await s.declare({ sessionId: "b", paths: [file] });
    await s.writes(file, BREAKS);
    await a.turnEnd();
    await s.settle();
    expect(s.auditsOf(file)).toMatchObject([{ sessionId: "b", mode: "steer", ruleIds: [RULE] }]);

    // B has had no answer yet. A's command and B's claim tie on an addition that breaks the rule too.
    const make = await a.shell("make");
    const tied = `${BREAKS}print(2)\n`;
    await s.writes(file, tied);
    await make.end();
    await s.settle();
    expect(s.auditsOf(file)).toMatchObject([{ sessionId: "b" }, { attribution: "tie", ruleIds: [RULE] }]);

    const replies = [await b.write(file, `${tied}print(3)\n`), await b.next()];
    expect(replies.flatMap(reply => reply.steers).sort()).toEqual([said(1), said(2), said(3)]);
  } finally {
    await s.close();
  }
});

it("delivers a tie's finding once when the writer's change moves the file on before it hears it", { timeout: 60_000 }, async () => {
  const s = await scene();
  try {
    const a = await s.session("a", s.main);
    const b = await s.session("b", s.main);
    const file = join(s.main, "src", "app.py");
    await s.declare({ sessionId: "b", paths: [file] });
    await s.writes(file, BREAKS);
    await a.turnEnd();
    await s.settle();
    expect((await b.next()).steers).toEqual([said(1)]);

    const make = await a.shell("make");
    const tied = `${BREAKS}print(2)\n`;
    await s.writes(file, tied);
    await make.end();
    await s.settle();
    // B's claim takes a clean addition before any answer brings B the tie's finding.
    await s.writes(file, `${tied}y = 4\n`);
    const replies = [await b.next(), await b.turnEnd(), await b.next()];
    expect(replies.flatMap(reply => reply.steers)).toEqual([said(2)]);
  } finally {
    await s.close();
  }
});

it("delivers a tie's finding once when the writer writes again before the tie's check steers it", { timeout: 60_000 }, async () => {
  const s = await scene();
  const hold = holdTieSteer();
  try {
    const a = await s.session("a", s.main);
    const b = await s.session("b", s.main);
    const file = join(s.main, "src", "app.py");
    await s.declare({ sessionId: "b", paths: [file] });
    await s.writes(file, BREAKS);
    await a.turnEnd();
    await s.settle();

    // B has had no answer yet. B takes the tie of A's command and B's claim, then writes again before A's check of the
    // tie steers B.
    const make = await a.shell("make");
    const tied = `${BREAKS}print(2)\n`;
    await s.writes(file, tied);
    const ended = make.end();
    await Promise.all([hold.taken, hold.steering]);
    const replies = [await b.write(file, `${tied}print(3)\n`)];
    hold.release();
    await ended;
    replies.push(await b.next());
    expect(replies.flatMap(reply => reply.steers).sort()).toEqual([said(1), said(2), said(3)]);
  } finally {
    hold.restore();
    await s.close();
  }
});

// The tie dropped B's warning of its own line before B heard it, so B's check of that line runs again at the tie's
// revision, and B hears it. A's check of the tie steers B only after that answer, at the same revision, and B's claim
// then takes a change that drops that steer: B's own line, heard, is not said again, and the tie's, dropped, is.
it("delivers a tie's finding once when the writer's change drops it after the writer heard its own line again", { timeout: 60_000 }, async () => {
  const s = await scene();
  const hold = holdTieSteer();
  try {
    const a = await s.session("a", s.main);
    const b = await s.session("b", s.main);
    const file = join(s.main, "src", "app.py");
    await s.declare({ sessionId: "b", paths: [file] });
    await s.writes(file, BREAKS);
    await a.turnEnd();
    await s.settle();

    const make = await a.shell("make");
    const tied = `${BREAKS}print(2)\n`;
    await s.writes(file, tied);
    const ended = make.end();
    await Promise.all([hold.taken, hold.steering]);
    // A turn's end answers without waiting for A's check, which waits for the held steer.
    const heard: string[] = [];
    await vi.waitFor(async () => {
      heard.push(...(await b.turnEnd()).steers);
      expect(heard).toEqual([said(1)]);
    }, { timeout: 20_000, interval: 100 });
    hold.release();
    await ended;
    // B's claim takes a clean addition, which A's next call finds, before any answer brings B the tie's finding.
    await s.writes(file, `${tied}y = 4\n`);
    await a.next();
    const replies = [await b.next(), await b.turnEnd(), await b.next()];
    expect(replies.flatMap(reply => reply.steers)).toEqual([said(2)]);
  } finally {
    hold.restore();
    await s.close();
  }
});
