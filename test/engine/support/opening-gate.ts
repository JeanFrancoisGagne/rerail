import { vi } from "vitest";
import { NativeCodeRuleEnforcer } from "../../../src/engine/code-rule/code-rule-enforcer.js";

export interface HeldOpening {
  /** Lets this evaluator's opening go on: it compiles its rules and opens. */
  release(): void;
}

export interface OpeningGate {
  /** Whether evaluators that open from now on wait for `release()` before they compile their rules. */
  gated: boolean;
  /** Every evaluator opening since the gate was installed, in the order they started. */
  readonly openings: HeldOpening[];
  restore(): void;
}

/**
 * Real code-rule evaluators whose opening goes on only once the test releases it, as rules that take seconds to compile
 * do: what a session's boundaries meet while its rules open, whatever the opening holds.
 */
export function gateOpenings(): OpeningGate {
  const open = NativeCodeRuleEnforcer.prototype.openWorkspace;
  const openings: HeldOpening[] = [];
  const gate: OpeningGate = { gated: true, openings, restore: () => spy.mockRestore() };
  const spy = vi.spyOn(NativeCodeRuleEnforcer.prototype, "openWorkspace").mockImplementation(async function (this: NativeCodeRuleEnforcer, ...args) {
    const start = Promise.withResolvers<void>();
    if (!gate.gated) start.resolve();
    openings.push({ release: () => start.resolve() });
    await start.promise;
    await open.apply(this, args);
  });
  return gate;
}
