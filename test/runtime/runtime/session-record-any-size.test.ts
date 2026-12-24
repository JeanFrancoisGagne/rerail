/**
 * A session's record (`events.jsonl`) is appended to for as long as the session lives, and read back whole each time a
 * daemon opens the session: after an update, a `rerail daemon stop` or a restart. These cases open sessions from records
 * a session could have left, of any size, and check what the open gives back and where the session's next line goes.
 */
import { constants as bufferConstants } from "node:buffer";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, open, readFile, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { historyKeeper } from "../../../src/daemon/index.js";
import { keepHistoryWithin, ledgerFolders, openRerailDatabase, sessions as sessionRows } from "../../../src/engine/index.js";
import { readSessionLedger, RerailRuntime } from "../../../src/runtime/runtime.js";
import { SqliteSessionReader } from "../../../src/runtime/session-store.js";
import { withExperiments } from "../../support/environment/experiments.js";
import { removeFolder } from "../../support/platform/remove-folder.js";
import { symlinkOrSkip } from "../../support/platform/links.js";

// The cases read what an open restored through the session's conversation rules, which `manageRules` lists.
withExperiments("CONVERSATION_RULES");

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map(root => removeFolder(root)));
});

const SESSION = { host: "claude-code" as const, sessionId: "weeks-long", cwd: "" };
/** The first line an open writes to a record that has none, which these cases read back as the session's next line. */
const TRACKING = { type: "hud-tracking-start" };

/** What the record at `path` holds past its first `bytes` bytes, line by line, each parsed: what the session wrote since it opened. */
async function linesAfter(path: string, bytes: number): Promise<unknown[]> {
  const handle = await open(path, "r");
  try {
    const after = Buffer.alloc((await handle.stat()).size - bytes);
    await handle.read(after, 0, after.length, bytes);
    const text = after.toString("utf8");
    expect(text.endsWith("\n")).toBe(true);
    return text.slice(0, -1).split("\n").map(line => JSON.parse(line) as unknown);
  } finally {
    await handle.close();
  }
}

interface World {
  readonly root: string;
  readonly storageRoot: string;
  readonly record: string;
}

async function world(): Promise<World> {
  const root = await mkdtemp(join(tmpdir(), "rerail-record-size-"));
  roots.push(root);
  const storageRoot = join(root, "sessions");
  const record = join(storageRoot, createHash("sha256").update(SESSION.sessionId).digest("hex"), "events.jsonl");
  await mkdir(dirname(record), { recursive: true });
  return { root, storageRoot, record };
}

function runtimeIn({ root, storageRoot }: World): RerailRuntime {
  return new RerailRuntime({
    autostart: false,
    workspaceRoot: root,
    storageRoot,
    modelPath: resolve("model"),
    databasePath: join(root, "rerail.sqlite"),
    createAuditor: () => ({
      openWorkspace: async () => undefined,
      acceptsPath: () => false,
      auditGeneratedEdits: async (_sessionId, batch) => ({ revision: batch.revision, disposition: "continue", violations: [], failures: [] }),
      close: async () => undefined,
    }),
  });
}

/** Opens the session from its record, then the ids of the conversation rules the record restored. */
async function openedRules(at: World): Promise<string[]> {
  const runtime = runtimeIn(at);
  try {
    await runtime.ingest({ kind: "session-start", eventId: "start", session: { ...SESSION, cwd: at.root } });
    const listed = await runtime.manageRules(SESSION.sessionId, { action: "list" }) as { rules: Array<{ rule: { id: string } }> };
    return listed.rules.map(inspection => inspection.rule.id);
  } finally {
    await runtime.dispose();
  }
}

/** A record line that adds the conversation rule `id`, which an open replays. */
function ruleLine(id: string): string {
  const rule = {
    id, mode: "block", reference: "Guest checkout remains available.", match: { operator: "gte", threshold: 0.99 },
    sample: { source: "assistant-text", boundary: "message" }, action: { content: "Check checkout." },
  };
  return `${JSON.stringify({ type: "rule-mutation", mutation: { operation: "upsert", rule, replace: false } })}\n`;
}

/** A session's `watermarks.jsonl`, a line a revision: revision 1 assigns the watermark `first`, revision 2 only `second`. */
const WATERMARKS = ["first", "second"].map((id, index) => {
  const watermark = { namespace: "review", key: "seen", value: true, owner: "agent", visibility: "private", createdAt: 1 };
  return `${JSON.stringify({ revision: index + 1, assignments: [{ id, target: { source: "host:event", id: "prompt" }, watermark }] })}\n`;
}).join("");

function watermarksOf(at: World): string {
  return join(dirname(at.record), "watermarks.jsonl");
}

/** Opens the session, then what detaching the assignments `first` and `second` gives: its revision and the ids it found. */
async function detachedAtOpen(at: World): Promise<unknown> {
  const runtime = runtimeIn(at);
  try {
    await runtime.ingest({ kind: "session-start", eventId: "start", session: { ...SESSION, cwd: at.root } });
    return await runtime.mark(SESSION.sessionId, { kind: "detach", assignmentIds: ["first", "second"] });
  } finally {
    await runtime.dispose();
  }
}

/** A padded line of `PADDED_LINE_BYTES`: an event entry and spaces after it, as `rerail scrub` pads a line it shortens. */
const PADDED_LINE_BYTES = 1024 * 1024;
function paddedLine(index: number): string {
  const entry = JSON.stringify({ type: "event", eventId: `bulk-${index}`, kind: "call", observedAt: index });
  return `${entry}${" ".repeat(PADDED_LINE_BYTES - entry.length - 1)}\n`;
}

describe("a session record of any size", () => {
  // More text than Node's longest string, in lines `rerail scrub` writes (JSON and spaces after it): its size is all the
  // case needs, and those lines keep the memory of the open small. A rule added before them and one after them come back.
  it("opens with every entry of a record that holds more text than one string can, and takes its next line after the last", async () => {
    const at = await world();
    const lines = Math.ceil(bufferConstants.MAX_STRING_LENGTH / PADDED_LINE_BYTES) + 1;
    const handle = await open(at.record, "w");
    try {
      await handle.write(ruleLine("before-the-bulk"));
      for (let index = 0; index < lines; index += 1) await handle.write(paddedLine(index));
      await handle.write(ruleLine("after-the-bulk"));
    } finally {
      await handle.close();
    }
    const written = (await stat(at.record)).size;
    expect(written).toBeGreaterThan(bufferConstants.MAX_STRING_LENGTH);

    expect(await openedRules(at)).toEqual(expect.arrayContaining(["before-the-bulk", "after-the-bulk"]));
    expect((await linesAfter(at.record, written))[0]).toEqual(TRACKING);
  }, 180_000);

  it("cuts a last line a write left unfinished off at its first byte, after more than a read's worth of multi-byte text, before the next line", async () => {
    const at = await world();
    // Two bytes a character, so the cut is at a byte offset no character count gives, and past the first read (1 MiB).
    const whole = Buffer.from(`${JSON.stringify({ type: "event", eventId: "é".repeat(700_000) })}\n${ruleLine("kept")}`);
    await writeFile(at.record, Buffer.concat([whole, Buffer.from('{"type":"event","eventId":"cut sh')]));
    expect(await openedRules(at)).toContain("kept");
    expect((await readFile(at.record)).subarray(0, whole.length).equals(whole)).toBe(true);
    expect((await linesAfter(at.record, whole.length))[0]).toEqual(TRACKING);
  });

  it("gives a whole last line with no newline its newline before the next line", async () => {
    const at = await world();
    const last = ruleLine("last").trimEnd();
    await writeFile(at.record, last);
    expect(await openedRules(at)).toContain("last");
    expect((await readFile(at.record, "utf8")).startsWith(`${last}\n`)).toBe(true);
    expect((await linesAfter(at.record, Buffer.byteLength(last) + 1))[0]).toEqual(TRACKING);
  });

  it("opens a record with empty lines among its lines", async () => {
    const at = await world();
    await writeFile(at.record, `${ruleLine("first")}\n\n${ruleLine("second")}`);
    expect(await openedRules(at)).toEqual(expect.arrayContaining(["first", "second"]));
  });

  // A sample entry a write cut short, which the session's next entry ended (as a full disk leaves it), and a hand edit.
  // The cut entry holds a token, so the note names the record and a line number, never a line's text, and nothing the
  // open writes to stderr holds the token. The empty line before it counts: the number is the line's in the file.
  it("opens a record with whole lines that are no JSON, with every other entry, names the record and its first such line once, and leaves the lines", async () => {
    const at = await world();
    const token = `ghp_${randomUUID().replaceAll("-", "")}abcd`;
    const cut = `{"type":"sample","item":{"text":"token ${token} here`;
    const text = `${ruleLine("first")}\n${cut}\n${ruleLine("second")}not json\n${ruleLine("third")}`;
    await writeFile(at.record, text);
    const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    try {
      expect(await openedRules(at)).toEqual(expect.arrayContaining(["first", "second", "third"]));
      const written = stderr.mock.calls.map(([chunk]) => String(chunk));
      expect(written.filter(line => line.includes("no JSON"))).toEqual([
        `rerail: 2 lines of ${at.record} are, the first line 3, no JSON: Rerail read the file's other lines and left the file as it is\n`,
      ]);
      expect(written.join("")).not.toContain(token);
    } finally {
      stderr.mockRestore();
    }
    expect((await readFile(at.record, "utf8")).startsWith(text)).toBe(true);
    expect((await linesAfter(at.record, Buffer.byteLength(text)))[0]).toEqual(TRACKING);
  });

  // An open counted only the lines that held a value, so a record whose every line is no JSON, with no database record,
  // read as a session the HUD had tracked from its start, and its steered count left out the steers those lines held.
  it("never takes a record whose every line is no JSON for a new session's, so the HUD gives no steered count", async () => {
    const at = await world();
    await writeFile(at.record, `not json\n{"type":"event","eventId":"cut sh\n`);
    await openedRules(at);
    const sessions = new SqliteSessionReader(join(at.root, "rerail.sqlite"));
    try {
      expect(sessions.hud(SESSION.sessionId).steeringCount).toBeNull();
    } finally {
      sessions.close();
    }
  });

  // The day limit took a session's record and then its ledger: the id the upkeep keeps for Since install still tells
  // its resume from a new session's start, and a new session from one it removed. `other-19` is kept in the same part of
  // `kept_sessions` as the session's id (`kept-history.ts`: the id's CRC-32 modulo 32).
  it.each([
    { what: "resumes with no ledger, so the HUD gives no steered count", removed: SESSION.sessionId, count: null },
    { what: "starts while the upkeep keeps another one's id, so the HUD counts its steers", removed: "other-19", count: 0 },
  ])("never takes a session the history upkeep removed for a new one, nor a new one for it: $what", async ({ removed, count }) => {
    const at = await world();
    const databasePath = join(at.root, "rerail.sqlite");
    const database = openRerailDatabase(databasePath);
    try {
      const ended = Date.now() - 40 * 86_400_000;
      database.insert(sessionRows).values({ sessionId: removed, host: SESSION.host, cwd: at.root, startedAt: ended - 1, endedAt: ended }).run();
      await keepHistoryWithin(database, { keeper: historyKeeper, pause: async () => {}, quietSpell: async () => {} });
    } finally {
      database.$client.close();
    }
    await openedRules(at);
    const reader = new SqliteSessionReader(databasePath);
    try {
      expect(reader.hud(SESSION.sessionId).steeringCount).toBe(count);
    } finally {
      reader.close();
    }
  });

  it("keeps the preimages of the calls still open and lets go of those of a call whose result came or whose id a later call took", async () => {
    const at = await world();
    const call = (toolCallId: string, text: string) => ({ type: "policy-call", toolCallId, toolName: "Edit", paths: ["a.py"], preimages: { "a.py": { text } } });
    const [closedCall, open, firstTaken, secondTaken] = [
      call("closed", "before the closed call"), call("open", "before the open call"),
      call("taken", "before the first call of the id"), call("taken", "before the second call of the id"),
    ] as const;
    const result = { type: "policy-result", toolCallId: "closed" };
    const lines = [closedCall, result, open, firstTaken, secondTaken];
    await writeFile(at.record, lines.map(line => `${JSON.stringify(line)}\n`).join(""));
    const { preimages: _closed, ...closed } = closedCall;
    const { preimages: _first, ...first } = firstTaken;
    expect(await readSessionLedger(at.record, { sampleText: true })).toEqual({
      entries: [closed, result, open, first, secondTaken], lines: 5, appendState: { cut: null },
    });
  });

  it("keeps a sample's text only for a session whose content source keeps samples, and counts every sample", async () => {
    const at = await world();
    const sample = (id: string, text: string) => ({
      type: "sample", item: { ref: { source: "host:event", id }, text, metadata: { owner: "tool", session: SESSION.sessionId } },
    });
    const samples = [sample("read", "the whole text of a file the agent read"), sample("prompt", "the person's prompt")];
    await writeFile(at.record, samples.map(line => `${JSON.stringify(line)}\n`).join(""));
    expect((await readSessionLedger(at.record, { sampleText: true })).entries).toEqual(samples);
    expect((await readSessionLedger(at.record, { sampleText: false })).entries).toEqual([sample("read", ""), sample("prompt", "")]);
  });

  it("gives a session whose content source keeps samples, as OMP's does, their text back when it opens", async () => {
    const at = await world();
    const item = { ref: { source: "host:event", id: "prompt" }, text: "Keep the guest checkout.", metadata: { owner: "user", session: SESSION.sessionId } };
    await writeFile(at.record, `${JSON.stringify({ type: "sample", item })}\n`);
    const runtime = runtimeIn(at);
    try {
      await runtime.ingest({ kind: "session-start", eventId: "start", session: { host: "omp", sessionId: SESSION.sessionId, cwd: at.root } });
      const selected = await runtime.select(SESSION.sessionId, {}) as { items: Array<{ text: string }> };
      expect(selected.items.map(restored => restored.text)).toEqual(["Keep the guest checkout."]);
    } finally {
      await runtime.dispose();
    }
  });

  // A hook host's session reads no sample's text back (`keepsSamples`): its record keeps each sample without it, and an
  // open still counts them, so the next sample after it takes the number it took before.
  it.each([
    { host: "claude-code" as const, texts: ["", "", ""] },
    { host: "codex" as const, texts: ["", "", ""] },
    { host: "cursor" as const, texts: ["", "", ""] },
    { host: "omp" as const, texts: ["Keep the guest checkout.", "Kept.", "Kept again."] },
  ])("writes a sample's text to the record only for a session that reads it back, and counts every sample at an open: $host", async ({ host, texts }) => {
    const at = await world();
    const session = { host, sessionId: SESSION.sessionId, cwd: at.root };
    const prompt = (eventId: string, text: string) => ({ kind: "user-prompt" as const, eventId, sessionId: session.sessionId, text });
    const reply = (eventId: string, text: string) => ({ kind: "assistant-message" as const, eventId, sessionId: session.sessionId, messageId: eventId, text });
    for (const [index, events] of [
      [prompt("prompt", "Keep the guest checkout."), reply("reply", "Kept.")],
      [reply("again", "Kept again.")],
    ].entries()) {
      const runtime = runtimeIn(at);
      try {
        await runtime.ingest({ kind: "session-start", eventId: `start-${index}`, session });
        for (const event of events) await runtime.ingest(event);
      } finally {
        await runtime.dispose();
      }
    }
    const samples = (await linesAfter(at.record, 0) as Array<{ type: string; item: { ref: { id: string }; text: string } }>)
      .filter(line => line.type === "sample").map(({ item }) => [item.ref.id, item.text]);
    expect(samples).toEqual([["prompt", texts[0]], ["reply:message:0", texts[1]], ["again:message:2", texts[2]]]);
  });

  it("writes no text to the record for the result of a call that names a secret-like path, though the session reads sample text back", async () => {
    const at = await world();
    const session = { host: "omp" as const, sessionId: SESSION.sessionId, cwd: at.root };
    const tool = { sessionId: session.sessionId, toolCallId: "env", toolName: "read" };
    const runtime = runtimeIn(at);
    try {
      await runtime.ingest({ kind: "session-start", eventId: "start", session });
      await runtime.ingest({ kind: "call", eventId: "env-call", ...tool, input: { path: ".env" } });
      await runtime.ingest({ kind: "result", eventId: "env-result", ...tool, output: "MODE=development" });
    } finally {
      await runtime.dispose();
    }
    const texts = (await linesAfter(at.record, 0) as Array<{ type: string; item: { metadata: { fields: { eventId: string } }; text: string } }>)
      .filter(line => line.type === "sample" && line.item.metadata.fields.eventId === "env-result").map(({ item }) => item.text);
    expect(texts).toEqual([""]);
  });

  it("records the session's folder as it opens, which the history upkeep reads after the session's row is gone", async () => {
    const at = await world();
    const runtime = runtimeIn(at);
    try {
      await runtime.ingest({ kind: "session-start", eventId: "start", session: { ...SESSION, cwd: at.root } });
    } finally {
      await runtime.dispose();
    }
    const database = openRerailDatabase(join(at.root, "rerail.sqlite"), { readonly: true });
    try {
      expect(database.select().from(ledgerFolders).all()).toEqual([{ folder: dirname(at.record) }]);
    } finally {
      database.$client.close();
    }
  });

  it("takes the watermarks file's last snapshot back at an open, each line holding every assignment of its revision", async () => {
    const at = await world();
    await writeFile(watermarksOf(at), WATERMARKS);
    expect(await detachedAtOpen(at)).toEqual({ revision: "3", assignmentIds: ["second"] });
  });

  // The newest snapshot is a write cut short (its last brace) that a later line ended: the one before it stands, with
  // its revision and its assignments, and the next change takes the lost revision's number again.
  it("takes the watermarks file's snapshot before a newest line that is no JSON back at an open", async () => {
    const at = await world();
    await writeFile(watermarksOf(at), `${WATERMARKS.slice(0, -2)}\n`);
    expect(await detachedAtOpen(at)).toEqual({ revision: "2", assignmentIds: ["first"] });
  });

  it("reads no line of a record that is a symbolic link", async context => {
    const at = await world();
    const elsewhere = join(at.root, "elsewhere.jsonl");
    await writeFile(elsewhere, ruleLine("planted"));
    symlinkOrSkip(context, elsewhere, at.record, "file");
    await expect(readSessionLedger(at.record, { sampleText: true })).rejects.toThrow(`through ${at.record}: it is a symbolic link`);
  });

  it("refuses a record that is a symbolic link and writes nothing where it leads", async context => {
    const at = await world();
    const elsewhere = join(at.root, "elsewhere.jsonl");
    await writeFile(elsewhere, ruleLine("planted"));
    symlinkOrSkip(context, elsewhere, at.record, "file");
    await expect(openedRules(at)).rejects.toThrow(`through ${at.record}: it is a symbolic link`);
    expect(await readFile(elsewhere, "utf8")).toBe(ruleLine("planted"));
  });
});
