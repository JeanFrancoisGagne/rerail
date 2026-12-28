import { scrubSecrets } from "../../engine/secret-scrub.js";
import type { LedgerEntry } from "../runtime.js";
import { SESSION_LEDGER } from "../session-records.js";

type Event = Extract<LedgerEntry, { type: "event" }>;
type Call = Extract<LedgerEntry, { type: "policy-call" }>;
const FULL_BLOCK = 3 * 1024;

/** Both replay and a live checkpoint pair a result with the last call of its kind and id. */
export function pairPolicyCall(pending: Map<string, Call>, entry: LedgerEntry): boolean {
  if (entry.type === "policy-call") pending.set(entry.toolCallId, entry);
  else if (entry.type === "policy-result") pending.delete(entry.toolCallId);
  else return false;
  return true;
}

export function pairSecretCall(pending: Set<string>, entry: LedgerEntry): boolean {
  if (entry.type === "secret-call") pending.add(entry.toolCallId);
  else if (entry.type === "secret-result") pending.delete(entry.toolCallId);
  else return false;
  return true;
}

export function turnAfter(turn: number, entry: LedgerEntry): number {
  if (entry.type === "turn") return turn + 1;
  return entry.type === "rule-match" ? Math.max(turn, entry.turn) : turn;
}

/** A full block never changes. Share its bytes with the writer instead of copying the history at every pause. */
function seal(block: string): SharedArrayBuffer {
  const bytes = new SharedArrayBuffer(Buffer.byteLength(block));
  Buffer.from(bytes).write(block);
  return bytes;
}

/** Flat triples keep event order, including repeated ids and legacy events without a kind or time. */
class Events {
  readonly #blocks: SharedArrayBuffer[] = [];
  readonly #pending: (string | number | null)[] = [];
  // not checkout-keyed: event kinds in one session
  readonly #kinds = new Set<string>();

  add(event: Event): void {
    this.#pending.push(event.eventId, event.kind ?? null, event.observedAt ?? null);
    if (event.kind !== undefined) this.#kinds.add(event.kind);
    if (this.#pending.length === FULL_BLOCK) {
      this.#blocks.push(seal(JSON.stringify(this.#pending)));
      this.#pending.length = 0;
    }
  }

  snapshot(): readonly (SharedArrayBuffer | string)[] {
    return this.#pending.length ? [...this.#blocks, JSON.stringify(this.#pending)] : this.#blocks;
  }

  /** Expand only the event triples for the open's duplicate and lost-row checks. */
  restore(blocks: readonly string[]): Event[] {
    const events: Event[] = [];
    for (const block of blocks) {
      const fields: unknown = JSON.parse(block);
      if (!Array.isArray(fields) || this.#pending.length) throw new Error("Invalid event block");
      this.#unpack(fields, block, events);
    }
    return events;
  }

  #unpack(fields: readonly unknown[], block: string, events: Event[]): void {
    // Reuse full blocks. Continue the last short block rather than adding a block per pause.
    const full = fields.length === FULL_BLOCK;
    if (full) this.#blocks.push(seal(block));
    for (let i = 0; i < fields.length; i += 3) {
      const event = eventOf(fields[i], fields[i + 1], fields[i + 2]);
      if (!full) this.add(event);
      else if (event.kind !== undefined) this.#kinds.add(event.kind);
      events.push(event);
    }
  }

  safe(): boolean {
    return [...this.#kinds].every(kind => scrubSecrets(kind) === kind);
  }
}

function eventOf(id: unknown, kind: unknown, time: unknown): Event {
  if (typeof id !== "string") throw new Error("Invalid event id");
  const event: Event = { type: "event", eventId: id };
  if (typeof kind === "string") event.kind = kind;
  else if (kind !== null) throw new Error("Invalid event kind");
  if (time !== null) event.observedAt = observedTime(time);
  return event;
}

function observedTime(time: unknown): number {
  if (typeof time !== "number" || !Number.isSafeInteger(time)) throw new Error("Invalid event time");
  return time;
}

/** Only the inputs to replay, never the rules or path bases that happened to be in effect last time. */
export class HookHistory {
  readonly events = new Events();
  readonly #rules: LedgerEntry[] = [];
  // not checkout-keyed: pending tool call ids in one session
  readonly #calls = new Map<string, Call>();
  // not checkout-keyed: secret tool call ids in one session
  readonly #secrets = new Set<string>();
  // not checkout-keyed: withheld event ids in one session
  readonly #results = new Map<string, Extract<LedgerEntry, { type: "secret-result" }>>();
  #owed: Extract<LedgerEntry, { type: "owed" }> | undefined;
  #tracking = false;
  samples = 0;
  edited = false;
  turn = 0;

  constructor(readonly isEdit: (call: Call) => boolean) {}

  add(entry: LedgerEntry): void {
    if (entry.type === "event") this.events.add(entry);
    else if (entry.type === "sample") this.samples += 1;
    else if (entry.type === "hud-tracking-start") this.#tracking = true;
    else if (entry.type === "owed") this.#owed = entry;
    else if (entry.type !== "delivery") this.#ruleOrCall(entry);
  }

  #ruleOrCall(entry: LedgerEntry): void {
    if (pairPolicyCall(this.#calls, entry)) {
      if (entry.type === "policy-call") this.edited ||= this.isEdit(entry);
    } else if (pairSecretCall(this.#secrets, entry)) {
      if (entry.type === "secret-result") this.#results.set(entry.eventId, entry);
    } else this.#rule(entry);
  }

  #rule(entry: LedgerEntry): void {
    this.turn = turnAfter(this.turn, entry);
    if (entry.type !== "turn") this.#rules.push(entry);
  }

  /** Completed secret results first: an open call can reuse a completed call's id. */
  entries(): LedgerEntry[] {
    const entries: LedgerEntry[] = [...this.#rules, ...this.#calls.values(), ...this.#results.values()];
    for (const toolCallId of this.#secrets) entries.push({ type: "secret-call", toolCallId });
    if (this.#tracking) entries.push({ type: "hud-tracking-start" });
    if (this.#owed) entries.push(this.#owed);
    return entries;
  }

  // The replay schema drops secretTarget. Check the original while its call is pending, not the stripped value.
  readonly #original = new WeakMap<Call, unknown>();

  take(entry: LedgerEntry, original: unknown): void {
    if (entry.type === "policy-call") this.#original.set(entry, original);
    this.add(entry);
  }

  #safe(entry: LedgerEntry): boolean {
    const value = entry.type === "policy-call" ? this.#original.get(entry) ?? entry : entry;
    return SESSION_LEDGER.form(value) === value;
  }

  /** An old ledger can predate a redaction. Never copy a secret or silently change what that ledger restores. */
  snapshot() {
    const entries = this.entries();
    if (!this.events.safe() || !entries.every(entry => this.#safe(entry))) return undefined;
    return { entries, events: this.events.snapshot(), turn: this.turn, samples: this.samples, edited: this.edited };
  }
}
