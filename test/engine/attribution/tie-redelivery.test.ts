import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { CheckoutCodeRuleRouter } from "../../../src/engine/code-rule/checkout-code-rule-router.js";
import { CodeRuleBridge } from "../../../src/engine/code-rule/code-rule-bridge.js";
import { BREAKS, CLEAN, RULE, scene } from "./support/attribution-scene.js";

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

    const replies = [await b.write(file, `${tied}print(3)\n`), await b.next(), await b.turnEnd(), await b.next()];
    expect(replies.flatMap(reply => reply.steers).sort()).toEqual([said(1), said(2), said(3)]);
  } finally {
    await s.close();
  }
});

it("delivers each line once when a second tie comes before either session hears the first one's warning", { timeout: 60_000 }, async () => {
  const s = await scene();
  try {
    const a = await s.session("a", s.main);
    const b = await s.session("b", s.main);
    const c = await s.session("c", s.main);
    const file = join(s.main, "src", "app.py");
    await s.declare({ sessionId: "b", paths: [file] });
    await s.writes(file, BREAKS);
    await a.turnEnd();
    await s.settle();

    // While A's command runs, C's turn ends find two changes of the file, each one A's command and B's claim tie on and
    // each adding a line that breaks the rule. Neither A nor B makes a call in between, so neither agent hears the first
    // tie's warning before the second tie takes the file on.
    const make = await a.shell("make");
    const first = `${BREAKS}print(2)\n`;
    await s.writes(file, first);
    await c.turnEnd();
    await s.settle();
    await s.declare({ sessionId: "b", paths: [file] });
    await s.writes(file, `${first}print(3)\n`);
    await c.turnEnd();
    await s.settle();
    expect(s.auditsOf(file)).toMatchObject([{ sessionId: "b" }, { sessionId: "a", attribution: "tie" }, { sessionId: "a", attribution: "tie" }]);
    await make.end();

    const replies = [await b.next(), await b.turnEnd(), await b.next()];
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
    replies.push(await b.next(), await b.turnEnd(), await b.next());
    expect(replies.flatMap(reply => reply.steers).sort()).toEqual([said(1), said(2), said(3)]);
  } finally {
    hold.restore();
    await s.close();
  }
});

it("delivers a tie's finding once at the writer's turn end when another agent's command refuses the tie's steer", { timeout: 60_000 }, async () => {
  const s = await scene();
  const hold = holdTieSteer();
  try {
    const a = await s.session("a", s.main);
    const b = await s.session("b", s.main);
    const c = await s.session("c", s.main);
    const file = join(s.main, "src", "app.py");
    await s.declare({ sessionId: "b", paths: [file] });

    // A's command and B's claim tie on an addition that breaks the rule. Before A's check of the tie steers B, C's
    // command, which names the file, writes a clean line above it: the change is C's alone, B takes it as another
    // writer's by the time C's command ends, and B's session refuses the tie's steer when it comes. Nothing waits for
    // the scene to settle before then: A's check waits for the held steer.
    const make = await a.shell("make");
    const tied = `${CLEAN}print(2)\n`;
    await s.writes(file, tied);
    const ended = make.end();
    await Promise.all([hold.taken, hold.steering]);
    await c.run("python3 gen.py > src/app.py", () => writeFile(file, `y = 0\n${tied}`), { touches: file });
    hold.release();
    await ended;
    const replies = [await b.turnEnd(), await b.next()];
    expect(replies.map(reply => reply.steers)).toEqual([[said(3)], []]);
  } finally {
    hold.restore();
    await s.close();
  }
});
