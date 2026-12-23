import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { CheckoutCodeRuleRouter } from "../../../src/engine/code-rule/checkout-code-rule-router.js";
import { CodeRuleBridge } from "../../../src/engine/code-rule/code-rule-bridge.js";
import { BREAKS, RULE, scene } from "./support/attribution-scene.js";

/** The steer line for line `line` of `src/app.py`. */
const said = (line: number): string => `- \`src/app.py:${line}:1\` — No print [test:print]`;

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
  const steering = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  const steerTied = CodeRuleBridge.prototype.steerTied;
  const held = vi.spyOn(CodeRuleBridge.prototype, "steerTied").mockImplementationOnce(async function (this: CodeRuleBridge, ...args) {
    steering.resolve();
    await gate.promise;
    return await steerTied.apply(this, args);
  });
  const taken = Promise.withResolvers<void>();
  const adoptEdits = CheckoutCodeRuleRouter.prototype.adoptEdits;
  const adopting = vi.spyOn(CheckoutCodeRuleRouter.prototype, "adoptEdits").mockImplementationOnce(async function (this: CheckoutCodeRuleRouter, ...args) {
    await adoptEdits.apply(this, args);
    taken.resolve();
  });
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
    await Promise.all([taken.promise, steering.promise]);
    const replies = [await b.write(file, `${tied}print(3)\n`)];
    gate.resolve();
    await ended;
    replies.push(await b.next());
    expect(replies.flatMap(reply => reply.steers).sort()).toEqual([said(1), said(2), said(3)]);
  } finally {
    gate.resolve();
    held.mockRestore();
    adopting.mockRestore();
    await s.close();
  }
});
