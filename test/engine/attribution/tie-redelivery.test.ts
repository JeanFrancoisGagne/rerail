import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { CheckoutCodeRuleRouter } from "../../../src/engine/code-rule/checkout-code-rule-router.js";
import { CodeRuleBridge } from "../../../src/engine/code-rule/code-rule-bridge.js";
import { BREAKS, CLEAN, RULE, scene, type SceneSession } from "./support/attribution-scene.js";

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

// A program declared both A and B write the file. C's turn ends find two of its changes, each a tie checked by one
// claimant's evaluator: the first adds a line that breaks the rule, the second another, or a clean one. Neither A nor B
// makes a call between them, so neither agent hears the first tie's finding before the second tie takes the file on.
it.each([
  { second: "print(3)", lines: [2, 3] },
  { second: "y = 3", lines: [2] },
])("delivers each tie's finding once to both sessions when a second tie, $second, comes before either hears the first one's", { timeout: 60_000 }, async ({ second, lines }) => {
  const s = await scene();
  try {
    const a = await s.session("a", s.main);
    const b = await s.session("b", s.main);
    const c = await s.session("c", s.main);
    const file = join(s.main, "src", "app.py");
    await s.declare({ sessionId: "a", paths: [file] });
    await s.declare({ sessionId: "b", paths: [file] });
    const first = `${CLEAN}print(2)\n`;
    await s.writes(file, first);
    await c.turnEnd();
    await s.settle();
    await s.writes(file, `${first}${second}\n`);
    await c.turnEnd();
    await s.settle();
    expect(s.auditsOf(file)).toMatchObject([{ attribution: "tie" }, { attribution: "tie" }]);

    const heard = async (session: SceneSession) => [await session.next(), await session.turnEnd(), await session.next()].flatMap(reply => reply.steers).sort();
    expect({ a: await heard(a), b: await heard(b) }).toEqual({ a: lines.map(said), b: lines.map(said) });
  } finally {
    await s.close();
  }
});

/** Runs `before` as the first check of a tie (`auditGeneratedEdits`) begins: the check goes on once it resolves. */
function atFirstTieCheck(before: () => Promise<void>) {
  const audit = CheckoutCodeRuleRouter.prototype.auditGeneratedEdits;
  let reached = false;
  return vi.spyOn(CheckoutCodeRuleRouter.prototype, "auditGeneratedEdits").mockImplementation(async function (this: CheckoutCodeRuleRouter, ...args) {
    if (!reached && args[1].attributed?.attribution === "tie") {
      reached = true;
      await before();
    }
    return await audit.apply(this, args);
  });
}

// A program declared both A and B write the file and adds a line that breaks the rule: a tie, found at C's turn end.
// A's check of it throws once, so the walk hands the change to both again, and A's next check of it steers B.
it("delivers a tie's finding once when the tie is handed again after its first check threw", { timeout: 60_000 }, async () => {
  const s = await scene();
  let threw = false;
  const failing = atFirstTieCheck(async () => {
    threw = true;
    throw new Error("the check failed");
  });
  try {
    await s.session("a", s.main);
    const b = await s.session("b", s.main);
    const c = await s.session("c", s.main);
    const file = join(s.main, "src", "app.py");
    await s.declare({ sessionId: "a", paths: [file] });
    await s.declare({ sessionId: "b", paths: [file] });
    await s.writes(file, `${CLEAN}print(2)\n`);
    await c.turnEnd();
    await s.settle();
    const heard = [await b.next(), await b.turnEnd(), await b.next()].flatMap(reply => reply.steers);
    expect({ threw, heard }).toEqual({ threw: true, heard: [said(2)] });
  } finally {
    failing.mockRestore();
    await s.close();
  }
});

// A program declared that A wrote line 1, which A's agent has not heard yet. It declares B too and adds line 2: a tie A's
// evaluator checks while B's session is suspended, which keeps A's warning for B. A person then adds a clean line, a
// tie again, and B comes back: the kept warning no longer speaks for the file, and A's warning of the person's change,
// handed to B whole, tells B of line 2, and of line 1, which only A wrote, as the warning A still owes says it.
it("delivers a tie's finding to a session suspended as it was checked, back after a person's change", { timeout: 60_000 }, async () => {
  const s = await scene();
  const checking = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  const holding = atFirstTieCheck(async () => {
    checking.resolve();
    await gate.promise;
  });
  try {
    await s.session("a", s.main);
    const b = await s.session("b", s.main);
    const c = await s.session("c", s.main);
    const file = join(s.main, "src", "app.py");
    await s.declare({ sessionId: "a", paths: [file] });
    await s.writes(file, BREAKS);
    await c.turnEnd();
    await s.settle();
    await s.declare({ sessionId: "b", paths: [file] });
    const tied = `${BREAKS}print(2)\n`;
    await s.writes(file, tied);
    const walked = c.turnEnd();
    await checking.promise;
    await b.suspend();
    gate.resolve();
    await walked;
    await s.settle();
    const heard = async (text: string) => {
      await s.personWrites(file, text);
      return [await b.next(), await b.turnEnd(), await b.next()].flatMap(reply => reply.steers);
    };
    // A person's second clean line is a third tie: B, back already, is handed only that tie's own lines.
    expect({ back: await heard(`${tied}y = 3\n`), again: await heard(`${tied}y = 3\nw = 4\n`) }).toEqual({ back: [said(1), said(2)], again: [] });
  } finally {
    gate.resolve();
    holding.mockRestore();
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
