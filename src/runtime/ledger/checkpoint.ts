import { createHash, type Hash } from "node:crypto";
import { constants } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import { dirname, join } from "node:path";
import { Worker } from "node:worker_threads";
import { z } from "zod/v4";
import { PACKAGE_ROOT } from "../../engine/package-root.js";
import { eachLine } from "../../engine/storage/file-lines.js";
import { readLedgerFile, readLedgerLines } from "../../engine/storage/ledger-paths.js";
import { nameOnce } from "../../engine/storage/stored-list.js";
import type { LedgerEntry } from "../runtime.js";
import { LedgerCheckpoint, openRecordLines, SESSION_CHECKPOINT, SESSION_LEDGER, writeRecord } from "../session-records.js";
import { HookHistory } from "./history.js";

/** The line reader counts empty lines for diagnostics, but not for the HUD's history check. */
export function lineReader() {
  return { read: readLedgerLines, physical: 0, unread: { count: 0, first: 0 } };
}

const count = z.number().int().nonnegative();
const Header = z.object({
  version: z.literal(1), bytes: count, lines: count, physical: count,
  unread: z.object({ count, first: count }), samples: count, edited: z.boolean(), turn: count, entries: z.array(z.unknown()),
});
const File = z.object({ header: Header, events: z.array(z.string()), digest: z.string() });
type Data = Omit<z.infer<typeof File>, "digest">;
export interface Publication {
  path: string;
  prefix: string;
  data: { header: Data["header"]; events: readonly (SharedArrayBuffer | string)[] };
}

/** Bind both the ledger prefix and the saved state. A valid JSON edit of either invalidates the checkpoint. */
function digest(prefix: string, { header, events }: Data): string {
  // The schema gives the fields the same order on write and on read.
  const hash = createHash("sha256").update(prefix).update(JSON.stringify(Header.parse(header)));
  for (const block of events) hash.update(block);
  return hash.digest("hex");
}

export async function publish({ path, prefix, data: { header, events } }: Publication): Promise<void> {
  const data = { header, events: events.map(block => typeof block === "string" ? block : Buffer.from(block).toString()) };
  await writeRecord(SESSION_CHECKPOINT, path, new LedgerCheckpoint({ ...data, digest: digest(prefix, data) }));
}

/** A short session avoids starting a thread. Resolve the worker from the package even when the caller is bundled. */
async function replace(file: Publication): Promise<void> {
  if (file.data.events.length <= 1) return await publish(file);
  const worker = new Worker(join(PACKAGE_ROOT, "dist/runtime/ledger/checkpoint-worker.js"), { workerData: file });
  await new Promise<void>((resolve, reject) => {
    worker.once("error", reject);
    worker.once("exit", code => code === 0 ? resolve() : reject(new Error(`Checkpoint worker exited with ${code}`)));
  });
}

/** Read the covered bytes without decoding any lines. Keep hashing on the same descriptor for the tail. */
async function prefixHash(handle: FileHandle, end: number): Promise<Hash> {
  const hash = createHash("sha256");
  const chunk = Buffer.allocUnsafe(1024 * 1024);
  for (let at = 0; at < end;) {
    const { bytesRead } = await handle.read(chunk, 0, Math.min(chunk.length, end - at), at);
    if (!bytesRead) throw new Error("Shorter ledger");
    at += bytesRead;
    if (at === end && chunk[bytesRead - 1] !== 10) throw new Error("Not a line boundary");
    hash.update(chunk.subarray(0, bytesRead));
  }
  return hash;
}

type Parse = (value: unknown, unreadOwed?: () => void) => LedgerEntry | undefined;

/** One open and its subsequent writes. The checkpoint describes bytes read or successfully appended, never
 * the size seen at close. Another writer's append stays in the tail. A rewrite fails the next prefix check. */
export class LedgerReader {
  readonly source = lineReader();
  readonly #path: string;
  #history: HookHistory;
  readonly #parse: Parse;
  readonly #owedOnly: boolean;
  #hash = createHash("sha256");
  #bytes = 0;
  #lines = 0;
  #complete = true;
  #events: LedgerEntry[] = [];

  constructor(path: string, parse: Parse, isEdit: HookHistory["isEdit"], owedOnly: boolean) {
    this.#owedOnly = owedOnly;
    this.#path = join(dirname(path), SESSION_CHECKPOINT.file);
    this.#history = new HookHistory(isEdit);
    this.#parse = parse;
  }

  async open(path: string): Promise<void> {
    // readLedgerFile checks all the parent folders, including when the checkpoint is missing.
    const text = await readLedgerFile(this.#path, dirname(path)).catch(() => null);
    if (text === null) {
      this.#complete = false;
      return;
    }
    const file = await openRecordLines(SESSION_LEDGER, path, constants.O_RDONLY).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
      return undefined;
    });
    if (!file) {
      this.source.read = async () => undefined;
      return;
    }
    if (text) await this.#restore(file, text).catch(() => undefined);
    this.source.read = async (_path, _directory, onLine) => {
      this.source.read = readLedgerLines;
      try { return await this.#tail(file, onLine); } finally { await file.close(); }
    };
  }

  async #restore(file: FileHandle, text: string): Promise<void> {
    const saved = File.parse(JSON.parse(text));
    const { header } = saved;
    const hash = await prefixHash(file, header.bytes);
    if (digest(hash.copy().digest("hex"), saved) !== saved.digest) return;
    // Validate into a separate history. A bad last block must leave no part of the prefix in the fallback.
    const history = new HookHistory(this.#history.isEdit);
    for (const value of header.entries) {
      const entry = this.#parse(value);
      if (!entry) return;
      history.add(entry);
    }
    history.samples = header.samples;
    history.edited = header.edited;
    history.turn = header.turn;
    this.#events = this.#owedOnly ? [] : history.events.restore(saved.events);
    this.#history = history;
    this.#hash = hash;
    this.#bytes = header.bytes;
    this.#lines = header.lines;
    this.source.physical = header.physical;
    this.source.unread = header.unread;
  }

  async #tail(file: FileHandle, onLine: (line: string) => void) {
    const start = this.#bytes;
    const last = await eachLine({
      read: async (buffer, offset, length, position) => {
        const read = await file.read(buffer, offset, length, start + position);
        this.#hash.update(buffer.subarray(offset, offset + read.bytesRead));
        return read;
      },
    }, onLine);
    this.#bytes += last.end;
    this.#complete &&= last.start === last.end;
    return { text: last.text, start: start + last.start, end: start + last.end };
  }

  take(value: unknown): void {
    this.#lines += 1;
    // A future owed format warns on each read. Leave it in the tail so the warning survives a pause.
    const entry = this.#parse(value, () => { this.#complete = false; });
    if (!entry || (this.#owedOnly && entry.type !== "owed")) return;
    this.#history.take(entry, value);
    if (entry.type === "event") this.#events.push(entry);
  }

  result() {
    const entries = this.#events.concat(this.#history.entries());
    this.#events = [];
    const { samples, edited, turn } = this.#history;
    return { entries, lines: this.#lines + this.source.unread.count, samples, edited, turn };
  }

  appended(size: number, line: string, entry: LedgerEntry): void {
    if (!this.#complete || size !== this.#bytes) return;
    try {
      this.#hash.update(line).update("\n");
      this.#bytes += Buffer.byteLength(line) + 1;
      this.source.physical += 1;
      this.#lines += 1;
      this.#history.add(entry);
    } catch {
      this.#complete = false;
    }
  }

  async save(): Promise<void> {
    if (!this.#complete) return;
    try {
      const snapshot = this.#history.snapshot();
      if (!snapshot) return;
      const { physical, unread } = this.source;
      const { events, ...state } = snapshot;
      const header = { version: 1 as const, bytes: this.#bytes, lines: this.#lines, physical, unread, ...state };
      await replace({ path: this.#path, prefix: this.#hash.copy().digest("hex"), data: { header, events } });
    } catch {
      nameOnce(process.stderr, { file: this.#path, place: "checkpoint" },
        `rerail: could not save ${this.#path}; the session can still read its ledger\n`);
    }
  }
}
