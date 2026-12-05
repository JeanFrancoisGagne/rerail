/**
 * The `.rerail` pool of this process: one queue and one memory budget for every `.rerail` child it holds (decision
 * 0727). Together they take half the machine: one child computes at a time, on half the cores, and the children
 * together hold half the memory.
 *
 * The queue: one turn at a time, whatever asked for it: a checkout's run after edits (`rr-run-queue.ts`), an audit's
 * run (`rr-audit-run.ts`), a check of a checkout's resident session (`rr-checkout-session.ts`), or runs of two
 * checkouts. Each child may take half the machine's threads, so two computing side by side would take all of them.
 * Turns are taken in the order they are asked for. A run is made only when its turn comes (`RrTurn.start`), so what
 * it carries is decided then, not when it asked; its deadline counts from its child's start; and a run aborted before
 * its turn starts no child.
 *
 * The memory (`PoolMemory`): the resident session children, which live between their turns, and the child of the
 * turn going on, summed from their memory reports. Past the budget the least recently used resident session is
 * ended, then the next, until the rest fit or only the turn's child is left, which its own cap (the same budget)
 * bounds.
 */
import { rrMemoryBytes } from "./rr-budgets.js";
import { type RrRun, type RrRunOutcome, runRerailPolicies } from "./rr-runner.js";

/** How a run ended for its owner: the runner's outcome, or `left` when the owner left it before it ended or began. */
export type RrRunEnd = RrRunOutcome | { status: "left" };

/** A run its owner left: no child ran for it, or the one that did gave it nothing. */
export const LEFT_RUN: RrRunEnd = { status: "left" };

/** The outcome of a turn with nothing left to run: nothing found, no child started. */
export const NOTHING_RUN: RrRunOutcome = { status: "completed", findings: [], failures: [], files: 0, wallMs: 0, peakRssBytes: 0 };

/** Whether `end` is that of a run its owner left, or whose child was stopped on purpose: no outcome of its rules. */
export function leftRun(end: RrRunEnd): end is { status: "left" } | Extract<RrRunOutcome, { status: "killed" }> & { reason: "aborted" } {
  return end.status === "left" || (end.status === "killed" && end.reason === "aborted");
}

/**
 * A kind of run whose time the pool learns from the last completed one of the same kind and rules (`runLike`): a
 * checkout session's first run of a rule set (`first`), a session's run after an earlier one (`check`), and a run in a
 * child started for it alone (`alone`: a run after edits, an audit's), which reads the whole checkout cold.
 */
export type RunKind = "first" | "check" | "alone";

/** What a run is like: its kind and the rules it carries (their files, their option values, the files it reads alone). */
export function runLike(kind: RunKind, rules: { readonly policies: readonly string[]; readonly options?: RrRun["options"]; readonly inputFiles?: readonly string[] }): string {
  return JSON.stringify([kind, rules.policies, rules.options ?? {}, rules.inputFiles ?? null]);
}

/** A run waiting for its turn: what stops it, and how to make it once its turn comes (undefined: nothing to run). */
export interface RrTurn {
  readonly signal?: AbortSignal | undefined;
  start(): RrRun | undefined;
}

/** What the pool's memory budget needs of a child it counts: a checkout's resident session, or the turn's child. */
export interface PoolMember {
  /** Whether its child lives: started, and neither lost nor closed. */
  readonly live: boolean;
  /** Whether it holds the pool's turn: its child computes, and is never ended for the budget. */
  readonly busy: boolean;
  /** Ends its child, which the budget no longer counts. */
  evict(): void;
}

/**
 * The memory budget of the pool's children together (`rrMemoryBytes`: half the physical memory, or
 * `RERAIL_RR_MEMORY_MB`). Each child's memory reports (every 200 ms) are summed, and when the sum passes the budget
 * the least recently used member not holding the turn is ended, then the next, until the rest fit or only the turn's
 * child is left.
 */
export class PoolMemory {
  readonly #budget: () => number;
  /** Each member's last reported memory, the least recently used first. */
  readonly #held = new Map<PoolMember, number>();

  constructor(budget: () => number = rrMemoryBytes) {
    this.#budget = budget;
  }

  /** `member` starts a run: it is the most recently used. */
  used(member: PoolMember): void {
    const bytes = this.#held.get(member) ?? 0;
    this.#held.delete(member);
    this.#held.set(member, bytes);
  }

  /** `member`'s child holds `bytes` now: past the budget, the least recently used members not busy are ended. */
  measured(member: PoolMember, bytes: number): void {
    this.#held.set(member, bytes);
    let over = this.#total() - this.#budget();
    for (const [held, heldBytes] of this.#held) {
      if (over <= 0) return;
      if (held.busy) continue;
      this.#held.delete(held);
      over -= heldBytes;
      held.evict();
    }
  }

  /** `member`'s child is gone: its memory no longer counts. */
  left(member: PoolMember): void {
    this.#held.delete(member);
  }

  /** Whether a child of `bytes` fits beside what the members' children hold now. */
  fits(bytes: number): boolean {
    return this.#total() + bytes <= this.#budget();
  }

  /** What the live members' children hold together; a member whose child is gone is dropped. */
  #total(): number {
    let total = 0;
    for (const [member, bytes] of this.#held) {
      if (member.live) total += bytes;
      else this.#held.delete(member);
    }
    return total;
  }
}

/** A turn's measured cost (`Infinity` if unknown) and the runs whose timing it can use. */
export interface RunEstimate {
  readonly ms: number;
  like: string | undefined;
}

interface Expected {
  readonly estimate: () => RunEstimate;
  readonly signal?: AbortSignal | undefined;
  startedAt: number | undefined;
}

/** What is left of a turn expected to take `ms` that started at `startedAt` (still waiting when undefined): none once it ran longer. */
function msLeft(ms: number, startedAt: number | undefined, now: number): number {
  return startedAt === undefined ? ms : Math.max(0, ms - (now - startedAt));
}

/** The pool's queue and memory: runs with `run`, one turn at a time, in the order they are asked for. */
export class RrRunSlots {
  readonly memory: PoolMemory;
  readonly #run: (run: RrRun) => Promise<RrRunOutcome>;
  readonly #now: () => number;
  /** The last turn asked for, settled once it has ended: the next waits for it. */
  #tail: Promise<unknown> = Promise.resolve();
  /** Each turn that goes on or waits, by what `take` gave for it, in the order asked: the first goes on. */
  readonly #turns = new Map<Promise<unknown>, Expected>();
  /** What the last completed run like each (`runLike`) took in this pool, its `wallMs`. */
  readonly #took = new Map<string, number>();

  constructor(
    run: (run: RrRun) => Promise<RrRunOutcome> = runRerailPolicies,
    memory: PoolMemory = new PoolMemory(),
    now: () => number = () => performance.now(),
  ) {
    this.#run = run;
    this.memory = memory;
    this.#now = now;
  }

  /** How many turns go on or wait: none, and a turn asked for now starts at once. */
  get pending(): number {
    return this.#turns.size;
  }

  /**
   * How long, in ms, until the turn `turn` (one `take` gave) and every turn asked for before it are expected to have
   * ended; with no `turn`, every turn that goes on or waits now, which a turn asked for now waits for. A turn waiting
   * counts what it is expected to take, the one going on what is left of it (none once it ran longer); `turnMs`
   * replaces what `turn` itself is expected to take. A turn with no time of its own (a checkout's first run of its
   * rules, a check its session has not measured, a run after edits, an audit's) counts what the last completed run
   * like it took in this pool. Infinite where one of them has neither: no such run has completed yet, or a run after
   * edits or an audit's still waits and its rules are not decided, and it may hold the pool for minutes. An ended
   * target counts zero, as does a turn cancelled before it started.
   */
  msToEnd(turn?: Promise<unknown>, turnMs?: number): number {
    if (turn !== undefined && !this.#turns.has(turn)) return 0;
    const now = this.#now();
    let total = 0;
    for (const [taken, expected] of this.#turns) {
      const own = taken === turn;
      total += this.#remainingMs(expected, now, own ? turnMs : undefined);
      if (own) break;
    }
    return total;
  }

  /** An aborted turn takes no time if it never started. A child already running can still hold the queue. */
  #remainingMs(expected: Expected, now: number, overrideMs: number | undefined): number {
    if (expected.startedAt === undefined && expected.signal?.aborted === true) return 0;
    return msLeft(overrideMs ?? this.expectedMs(expected.estimate()), expected.startedAt, now);
  }

  /** The run's own time, else what the last completed run like it took, else unknown. */
  expectedMs(expected: RunEstimate): number {
    if (Number.isFinite(expected.ms) || expected.like === undefined) return expected.ms;
    return this.#took.get(expected.like) ?? expected.ms;
  }

  /**
   * `turn`'s run, made and started once every turn asked for before it has ended. A turn aborted before then settles
   * at once as `left` and starts no child; the turns behind it still wait for the turn ahead of it.
   */
  async run(turn: RrTurn): Promise<RrRunEnd> {
    if (turn.signal?.aborted === true) return LEFT_RUN;
    const { promise: aborted, resolve: abort } = Promise.withResolvers<RrRunEnd>();
    turn.signal?.addEventListener("abort", () => abort(LEFT_RUN), { once: true });
    // Its rules are decided as its turn comes (`#runTurn`): until then nothing tells what it is like.
    const estimate: RunEstimate = { ms: Number.POSITIVE_INFINITY, like: undefined };
    const expected: Expected = { estimate: () => estimate, signal: turn.signal, startedAt: undefined };
    return await Promise.race([this.#take(() => this.#runTurn(turn, estimate), expected), aborted]);
  }

  /**
   * `job` once every turn asked for before it has ended: the turns asked for after it wait for its end. `expectedMs` is
   * what it is expected to take (`msToEnd`); unknown by default, and then what the last completed run `like` it took.
   * A function can update the estimate until the job prepares its rules. On completion its time is kept for the
   * next run like it.
   */
  take<T extends RrRunEnd>(job: () => Promise<T>, expectedMs: number | (() => RunEstimate) = Number.POSITIVE_INFINITY, like?: string): Promise<T> {
    const estimate = typeof expectedMs === "function" ? expectedMs : () => ({ ms: expectedMs, like });
    return this.#take(job, { estimate, startedAt: undefined });
  }

  /** `job` in its turn, `expected` what the queue counts for it meanwhile. */
  #take<T extends RrRunEnd>(job: () => Promise<T>, expected: Expected): Promise<T> {
    const taken = this.#tail
      .then(async () => {
        expected.startedAt = this.#now();
        const end = await job();
        if (end.status === "completed") this.#remember(expected.estimate(), end.wallMs);
        return end;
      })
      .finally(() => this.#turns.delete(taken));
    this.#turns.set(taken, expected);
    this.#tail = taken.catch(() => undefined);
    return taken;
  }

  #remember(estimate: RunEstimate, wallMs: number): void {
    if (estimate.like !== undefined) this.#took.set(estimate.like, wallMs);
  }

  /**
   * `turn`'s run, its turn come, its child counted in the pool's memory: none when it was aborted meanwhile or has
   * nothing left to run. The run made, `estimate` says what it is like.
   */
  async #runTurn(turn: RrTurn, estimate: RunEstimate): Promise<RrRunEnd> {
    if (turn.signal?.aborted === true) return LEFT_RUN;
    const run = turn.start();
    if (run === undefined) return NOTHING_RUN;
    estimate.like = runLike("alone", run);
    const child: PoolMember = { live: true, busy: true, evict: () => undefined };
    try {
      return await this.#run({ ...run, reported: bytes => this.memory.measured(child, bytes) });
    } finally {
      this.memory.left(child);
    }
  }
}

/** The pool of this process: every `.rerail` run of the process takes its turn here. */
export const PROCESS_SLOTS = new RrRunSlots();
