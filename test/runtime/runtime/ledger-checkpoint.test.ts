import { appendFile, mkdir, mkdtemp, readFile, realpath, stat, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { expect, it, onTestFinished, vi } from "vitest";
import { CodeRuleBridge, ConversationRuleRegistry } from "../../../src/engine/index.js";
import * as sessions from "../../../src/runtime/runtime.js";
import { sessionDirectory } from "../../../src/runtime/session-paths.js";
import * as records from "../../../src/runtime/session-records.js";
import { SqliteSessionReader } from "../../../src/runtime/session-store.js";
import { withExperiments } from "../../support/environment/experiments.js";
import { watchFileCalls } from "../../support/platform/durable-writes.js";
import { removeFolder } from "../../support/platform/remove-folder.js";
import { setUpTestRepository } from "../../support/repository-rules.js";

withExperiments("CONVERSATION_RULES");
vi.mock("node:fs/promises", async original => {
  const { observingPromises } = await import("../../support/platform/durable-writes.js");
  const fs = observingPromises(await original<typeof import("node:fs/promises")>());
  return { ...fs, default: fs };
});

const ignoreRead = vi.hoisted(() => vi.fn<(signal?: AbortSignal) => Promise<undefined> | undefined>());
vi.mock("../../../src/engine/git.js", async () => {
  const git = await vi.importActual<typeof import("../../../src/engine/git.js")>("../../../src/engine/git.js");
  return { ...git, gitIgnoreAndConfigFiles: (...args: Parameters<typeof git.gitIgnoreAndConfigFiles>) =>
    ignoreRead(args[1]?.signal) ?? git.gitIgnoreAndConfigFiles(...args) };
});

async function ledgerWith(history: string) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "rerail-reopen-")));
  onTestFinished(() => removeFolder(root));
  const session = { host: "claude-code" as const, sessionId: "long", cwd: root };
  const storageRoot = join(root, ".rerail", "sessions");
  const path = join(sessionDirectory(storageRoot, session.sessionId), "events.jsonl");
  const checkpoint = join(dirname(path), "checkpoint.json");
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, history);
  const open = () => sessions.readOpeningLedger(path, session.host);
  async function save() { await (await open()).appendState.checkpoint?.save(); }
  return { root, session, storageRoot, path, checkpoint, open, save };
}

async function sessionWith(history: string, openWorkspace: () => Promise<void> = async () => undefined) {
  const { root, session, storageRoot, path, checkpoint } = await ledgerWith(history);
  const databasePath = join(root, "rerail.sqlite");
  const live = new Set<sessions.RerailRuntime>();
  onTestFinished(async () => { for (const held of live) await held.dispose(); });
  function start(startGate = false) {
    let kept: sessions.SessionSuspension | undefined;
    const runtime = new sessions.RerailRuntime({
      workspaceRoot: root, storageRoot, databasePath, autostart: false, modelPath: resolve("model"), startGate,
      suspendedSessions: {
        keep: suspension => { kept = suspension; }, get: () => kept,
        take: () => { const taken = kept; kept = undefined; return taken; },
      },
      createAuditor: () => ({
        openWorkspace,
        acceptsPath: () => false,
        auditGeneratedEdits: async (_id, batch) => ({ revision: batch.revision, disposition: "continue", violations: [], failures: [] }),
        close: async () => undefined,
      }),
    });
    live.add(runtime);
    return runtime;
  }
  const runtime = start();
  let held: sessions.SessionSuspension | undefined;
  /** Stops the daemon after a pause. It gives up the owner the pause kept, or the next one could not open the session. */
  async function stop() {
    await runtime.dispose();
    live.delete(runtime);
    if (held) sessions.endSuspendedSessions(databasePath, [held]);
  }
  async function pause() {
    await runtime.openSession(session);
    const close = await runtime.closeIdleSession(session.sessionId, { evenIfOwing: true });
    if (close.kind !== "suspended") throw new Error(close.kind);
    held = close.suspension;
    return held;
  }
  return { session, path, checkpoint, runtime, start, stop, pause, databasePath };
}

// Leading whitespace distinguishes the original lines from any JSON round trips after validation.
const event = (eventId: string) => `  ${JSON.stringify({ type: "event", eventId })}\n`;
const linesOf = (...rows: unknown[]) => rows.map(row => `${JSON.stringify(row)}\n`).join("");
// history.ts keeps FULL_BLOCK private and counts three fields per event.
const eventsPerBlock = 1_024;
const eventBlock = Array.from({ length: eventsPerBlock }, (_, i) => event(String(i))).join("");

it("waits for checkout Git to exit when the reader opens during close", async () => {
  const at = await sessionWith(event("prior"));
  const reading = Promise.withResolvers<void>();
  const opened = Promise.withResolvers<void>();
  const order: string[] = [];
  ignoreRead.mockImplementationOnce(async signal => {
    reading.resolve();
    await new Promise(done => signal?.addEventListener("abort", done, { once: true }));
    await new Promise(done => setImmediate(done));
    order.push("Git stopped");
    return undefined;
  });
  // The reader has started Git but has not handed the evaluator back to the runtime yet.
  const open = CodeRuleBridge.prototype.openWorkspace;
  const opening = vi.spyOn(CodeRuleBridge.prototype, "openWorkspace").mockImplementationOnce(async function (this: CodeRuleBridge, id) {
    await open.call(this, id);
    await opened.promise;
  });
  try {
    // A native session has no checkpoint write to keep close pending on its own.
    await at.runtime.openSession({ ...at.session, host: "omp" });
    await reading.promise;
    const closing = at.runtime.closeSession(at.session.sessionId).then(() => order.push("closed"));
    await new Promise(done => setImmediate(done));
    expect(order).toEqual([]);
    opened.resolve();
    await closing;
    expect(order).toEqual(["Git stopped", "closed"]);
  } finally {
    opened.resolve();
    opening.mockRestore();
    ignoreRead.mockReset();
  }
});

it("parses only the ledger bytes added after an idle close", async () => {
  const ids = Array.from({ length: 2_048 }, (_, index) => `événement-${index}`);
  const { session, path, runtime } = await sessionWith(ids.map(event).join(""));
  await runtime.openSession(session);
  expect((await runtime.closeIdleSession(session.sessionId)).kind).toBe("suspended");
  const added = event("later");
  await appendFile(path, added);
  const parsed = vi.spyOn(JSON, "parse");
  onTestFinished(() => parsed.mockRestore());
  expect((await runtime.openSession(session)).processedEventIds).toEqual([...ids, "later"]);
  const lines = parsed.mock.calls.map(([text]) => text).filter(text => text.startsWith('  {"type":"event"'));
  expect(lines.reduce((sum, line) => sum + Buffer.byteLength(line), 0)).toBe(Buffer.byteLength(added) - 1);
});

it("keeps every event ID across two pauses without replaying the first block", async () => {
  const at = await sessionWith(eventBlock + event("tail"));
  await at.pause();
  const parsed = vi.spyOn(JSON, "parse");
  onTestFinished(() => parsed.mockRestore());
  const added = ["next", "last"];
  for (const eventId of added) {
    await at.runtime.ingest({ kind: "user-prompt", session: at.session, sessionId: at.session.sessionId, eventId, text: eventId });
  }
  await at.pause();
  const reopened = await at.runtime.openSession(at.session);
  expect(parsed.mock.calls.map(([line]) => line)).not.toContain(event("0").trimEnd());
  const full = await sessions.readSessionLedger(at.path, { sampleText: false });
  const ids = full.entries.filter(row => row.type === "event").map(row => row.eventId);
  expect(ids.slice(eventsPerBlock)).toEqual(["tail", ...added]);
  expect(reopened.processedEventIds).toEqual(ids);
});

function pending(entries: readonly sessions.LedgerEntry[], type: "policy" | "secret") {
  const calls = new Map<string, sessions.LedgerEntry>();
  for (const entry of entries) {
    if (!("toolCallId" in entry)) continue;
    if (entry.type === `${type}-call`) calls.set(entry.toolCallId, entry);
    if (entry.type === `${type}-result`) calls.delete(entry.toolCallId);
  }
  return [...calls.values()];
}

// Compare each replay input with the full reader. Interleaving an event with a rule or a call affects neither.
async function compareWithFull(path: string) {
  const full = await sessions.readSessionLedger(path, { sampleText: false });
  const opened = await sessions.readOpeningLedger(path, "claude-code");
  const rows = (entries: readonly sessions.LedgerEntry[], ...types: string[]) => entries.filter(row => types.includes(row.type));
  for (const group of [["event"], ["rule-mutation", "rule-match"], ["hud-tracking-start"], ["secret-result"]]) {
    expect(rows(opened.entries, ...group)).toEqual(rows(full.entries, ...group));
  }
  expect(rows(opened.entries, "policy-call")).toEqual(pending(full.entries, "policy"));
  expect(rows(opened.entries, "secret-call")).toEqual(pending(full.entries, "secret"));
  expect(pending(opened.entries, "secret")).toEqual(pending(full.entries, "secret"));
  expect(rows(opened.entries, "owed")).toEqual(rows(full.entries, "owed").slice(-1));
  const registry = new ConversationRuleRegistry({ modelPath: resolve("model") });
  expect(opened.turn).toBe(sessions.replayLedger(registry, full.entries));
  expect(opened.edited).toBe(full.entries.some(row => row.type === "policy-call" && sessions.restoredEffect(row).kind === "edit"));
  expect(opened.samples).toBe(rows(full.entries, "sample").length);
  expect(opened.lines).toBe(full.lines);
  expect(opened.appendState.cut).toEqual(full.appendState.cut);
  return opened;
}

const rule = (id: string) => ({
  id, mode: "steer" as const, reference: "Guest checkout remains available.", match: { operator: "gte" as const, threshold: 0.99 },
  sample: { source: "assistant-text" as const, boundary: "message" as const }, action: { content: "Check checkout." },
});
const owed = (content: string) => ({
  type: "owed", findings: [], steers: [{ scope: [], digests: {}, delivery: {
    sessionId: "long", requested: "steer", mechanism: "additional-context", content, ruleIds: [], rules: [],
  } }],
});

it("restores calls and rule changes against today's catalog and takes an older writer's replacement steer", async () => {
  const call = (toolCallId: string, text: string) => ({ type: "policy-call", toolCallId, toolName: "Edit", paths: ["a.py"], preimages: { "a.py": { text } } });
  const history = linesOf(
    { type: "sample", item: { ref: { source: "host:event", id: "p" }, text: "private prompt", metadata: { owner: "user", session: "long" } } },
    call("closed", "discarded preimage"), { type: "policy-result", toolCallId: "closed" }, call("open", "old text"),
    { type: "secret-call", toolCallId: "closed" }, { type: "secret-result", toolCallId: "closed", eventId: "withheld" },
    { type: "secret-call", toolCallId: "waiting" }, { type: "rule-mutation", mutation: { operation: "upsert", rule: rule("local"), replace: false } },
    { type: "rule-match", ruleId: "local", turn: 4 }, { type: "turn", eventId: "old" }, owed("before"),
  );
  const at = await sessionWith(event("prefix") + history);
  await at.pause();
  await at.stop();
  const saved = await readFile(at.checkpoint, "utf8");
  expect(saved).not.toContain("private prompt");
  expect(saved).not.toContain("discarded preimage");
  if (process.platform !== "win32") expect((await stat(at.checkpoint)).mode & 0o777).toBe(0o600);
  expect(await compareWithFull(at.path)).toMatchObject({ turn: 5, samples: 1, edited: true });
  setUpTestRepository(at.session.cwd, { library: [{ kind: "conversation", rule: rule("new-rule") }] }, at.databasePath);
  await appendFile(at.path, linesOf(
    { type: "turn", eventId: "later" }, { type: "policy-result", toolCallId: "open" },
    { type: "secret-call", toolCallId: "closed" }, owed("after"),
  ));
  expect((await compareWithFull(at.path)).turn).toBe(6);
  const restarted = at.start();
  const parsed = vi.spyOn(JSON, "parse");
  onTestFinished(() => parsed.mockRestore());
  await restarted.openSession(at.session);
  expect(parsed.mock.calls.map(([text]) => text)).not.toContain(event("prefix").trimEnd());
  expect(await restarted.manageRules("long", { action: "list" })).toMatchObject({ rules: expect.arrayContaining([
    expect.objectContaining({ rule: expect.objectContaining({ id: "new-rule" }) }),
    expect.objectContaining({ rule: expect.objectContaining({ id: "local" }), lastDeliveredTurn: 4 }),
  ]) });
  expect(await restarted.collectDeliveries("long")).toMatchObject([{ content: "after" }]);
});

it("counts lost events from the last recorded id and ignores an old Stop after restart", async () => {
  const at = await sessionWith("");
  const stop = { kind: "turn-end" as const, session: at.session, sessionId: "long", eventId: "stop", text: "done" };
  await at.runtime.ingest(stop);
  await at.pause();
  await at.stop();
  const dated = (eventId: string) => ({ type: "event", eventId, kind: "turn-end", observedAt: 41 });
  await appendFile(at.path, event("legacy") + linesOf(dated("before"), dated("stop"), dated("missing")));
  const writer = await sessions.readOpeningLedger(at.path, "claude-code");
  await writer.appendState.checkpoint?.save();
  await appendFile(at.path, linesOf(dated("newest")));
  await compareWithFull(at.path);
  const before = await readFile(at.path, "utf8");
  const restarted = at.start();
  await restarted.ingest(stop);
  expect(await readFile(at.path, "utf8")).toBe(before);
  expect((await restarted.openSession(at.session)).processedEventIds).toEqual(["stop", "legacy", "before", "missing", "newest"]);
  const reader = new SqliteSessionReader(at.databasePath);
  try { expect(reader.gaps("long").lostEvents).toBe(2); } finally { reader.close(); }
});

it("extends the checkpoint with the ledger's disk values without parsing writes", async () => {
  const at = await ledgerWith("");
  const { appendState } = await at.open();
  const parsed = vi.spyOn(JSON, "parse");
  onTestFinished(() => parsed.mockRestore());
  await records.appendRecordLine(records.SESSION_LEDGER, at.path, { type: "event", eventId: "write" }, appendState);
  await records.appendRecordLine(records.SESSION_LEDGER, at.path, {
    type: "policy-call", toolName: "Edit", toolCallId: "open", paths: ["a.py", "b.py"],
    preimages: { "a.py": { text: "before" }, "b.py": { text: "private", secretTarget: true } },
  }, appendState);
  expect(parsed.mock.calls).toHaveLength(0);
  await appendState.checkpoint?.save();
  const call = (await readFile(at.path, "utf8")).split("\n")[1]!;
  expect(call).toContain('"withheld":');
  const saved = readFile(at.checkpoint, "utf8");
  await expect(saved).resolves.toContain(call);
  await expect(saved).resolves.not.toContain("private");
  await compareWithFull(at.path);
});

it("starts the built worker when a short block fills and a second block begins", async () => {
  const at = await ledgerWith(event("first"));
  const built: typeof sessions = await import(pathToFileURL(resolve("dist/runtime/runtime.js")).href);
  let writes = 0;
  watchFileCalls(dirname(at.path), call => {
    if (call.kind === "write" && call.path.startsWith(`${at.checkpoint}.`)) writes++;
  });
  const save = async () => (await built.readOpeningLedger(at.path, "claude-code")).appendState.checkpoint?.save();
  await save();
  expect(writes).toBeGreaterThan(0);
  await appendFile(at.path, eventBlock);
  writes = 0;
  await save();
  expect(writes).toBe(0);
  const parsed = vi.spyOn(JSON, "parse");
  onTestFinished(() => parsed.mockRestore());
  expect((await at.open()).entries).toHaveLength(eventsPerBlock + 1);
  expect(parsed.mock.calls.map(([line]) => line)).not.toContain(event(String(eventsPerBlock - 1)).trimEnd());
});

it("warns once for the session when the worker cannot replace the checkpoint and still closes", { timeout: 30_000 }, async () => {
  const at = await sessionWith(event("again").repeat(eventsPerBlock + 1));
  const warnings = vi.spyOn(process.stderr, "write").mockReturnValue(true);
  onTestFinished(() => warnings.mockRestore());
  for (let close = 0; close < 2; close += 1) {
    await at.runtime.openSession(at.session);
    // The worker has started and written its copy by the time the rename meets a folder.
    await mkdir(at.checkpoint);
    await at.pause();
    await removeFolder(at.checkpoint);
  }
  expect(warnings.mock.calls).toEqual([[`rerail: could not save ${at.checkpoint}; the session can still read its ledger\n`]]);
});

it("keeps the previous checkpoint when a short session's in-thread write stops before rename", async () => {
  const at = await sessionWith(event("first"));
  await at.pause();
  const previous = await readFile(at.checkpoint);
  await appendFile(at.path, event("added"));
  let interrupted = false;
  watchFileCalls(dirname(at.path), call => {
    if (call.kind === "publish" && call.path === at.checkpoint) {
      interrupted = true;
      throw new Error("interrupted before rename");
    }
  });
  await at.pause();
  expect(interrupted).toBe(true);
  expect(await readFile(at.checkpoint)).toEqual(previous);
  await compareWithFull(at.path);
});

it("uses the ledger after Scrub clears the checkpoint, even if the old file returns after an equal-size rewrite", async () => {
  const at = await ledgerWith(event("before"));
  await at.save();
  const saved = await readFile(at.checkpoint, "utf8");
  // Scrub passes the parsed record to its registered writer. An older daemon can still publish its own copy.
  await records.writeRecord(records.SESSION_CHECKPOINT, at.checkpoint, JSON.parse(saved));
  await writeFile(at.path, (await readFile(at.path, "utf8")).replace("before", "edited"));
  await compareWithFull(at.path);
  await writeFile(at.checkpoint, saved);
  await compareWithFull(at.path);
});

it("reads through a missing, torn, newer, changed or unreadable checkpoint and keeps the cut byte offset", async () => {
  const warnings = vi.spyOn(process.stderr, "write").mockReturnValue(true);
  onTestFinished(() => warnings.mockRestore());
  const at = await ledgerWith(`\nbroken\n${event("é")}${linesOf({ type: "secret-call", toolCallId: "waiting" })}`);
  await at.save();
  const saved = await readFile(at.checkpoint, "utf8");
  await appendFile(at.path, event("tail") + '{"type":');
  const parsed = vi.spyOn(JSON, "parse");
  onTestFinished(() => parsed.mockRestore());
  const changed = [saved.slice(0, -1), saved.replace('"version":1', '"version":2'), saved.replace("é", "x"),
    saved.replace('"edited":false', '"edited":true'), saved.replace('"waiting"', '"other"')];
  expect(changed).not.toContain(saved);
  for (const text of [saved, ...changed]) {
    await writeFile(at.checkpoint, text);
    parsed.mockClear();
    warnings.mockClear();
    await compareWithFull(at.path);
    const note = `rerail: line 2 of ${at.path} is no JSON: Rerail read the file's other lines and left the file as it is\n`;
    expect(warnings.mock.calls).toEqual([[note], [note]]);
    // The full reader always parses this line. The opening reader must do so only on fallback.
    expect(parsed.mock.calls.filter(([line]) => line === event("é").trimEnd())).toHaveLength(text === saved ? 1 : 2);
  }
  await unlink(at.checkpoint);
  await compareWithFull(at.path);
  await mkdir(at.checkpoint);
  await compareWithFull(at.path);
});

it.each([
  { reason: "secret in text", image: { text: `ghp_${"a1b2c3d4e".repeat(4)}` } },
  { reason: "secret target", image: { text: "ordinary text", secretTarget: true } },
])("leaves a legacy preimage in the ledger alone: $reason", async ({ image }) => {
  const at = await ledgerWith(linesOf({
    type: "policy-call", toolName: "Edit", toolCallId: "waiting", paths: ["a.py"], preimages: { "a.py": image },
  }));
  await at.save();
  await expect(stat(at.checkpoint)).rejects.toMatchObject({ code: "ENOENT" });
  await compareWithFull(at.path);
});

it("leaves a second writer's bytes in the tail even when the first writer appends again", async () => {
  const at = await ledgerWith(event("first"));
  const { open } = at;
  const [a, b] = await Promise.all([open(), open()]);
  await records.appendRecordLine(records.SESSION_LEDGER, at.path, { type: "event", eventId: "other" }, b.appendState);
  await b.appendState.checkpoint?.save();
  const other = JSON.stringify({ type: "event", eventId: "other" });
  const parsed = vi.spyOn(JSON, "parse");
  onTestFinished(() => parsed.mockRestore());
  expect((await open()).entries).toEqual(["first", "other"].map(eventId => ({ type: "event", eventId })));
  expect(parsed.mock.calls.map(([text]) => text)).not.toContain(other);
  await records.appendRecordLine(records.SESSION_LEDGER, at.path, { type: "event", eventId: "last" }, a.appendState);
  await a.appendState.checkpoint?.save();
  parsed.mockClear();
  await open();
  expect(parsed.mock.calls.map(([text]) => text)).not.toContain(event("first").trimEnd());
  await compareWithFull(at.path);
});

it("adds to and clears the latest owed entry without parsing earlier events while suspended", async () => {
  const at = await sessionWith(event("prior"));
  const held = await at.pause();
  const parsed = vi.spyOn(JSON, "parse");
  onTestFinished(() => parsed.mockRestore());
  await appendFile(at.path, linesOf(owed("later")));
  await held.steerOwner({ files: [], agents: [undefined], content: "added", metadata: { revision: 1, scope: [] } });
  const restarted = at.start(true);
  await restarted.ingest({ kind: "session-end", sessionId: "long", eventId: "end", session: at.session });
  expect(parsed.mock.calls.map(([text]) => text)).not.toContain(event("prior").trimEnd());
  const { entries } = await sessions.readSessionLedger(at.path, { sampleText: false });
  expect(entries.filter(row => row.type === "owed").map(row => row.steers.map(item => item.delivery.content)))
    .toEqual([["later"], ["later", "added"], []]);
});

it("starts no checkout Git after the pause when the evaluator has not yet joined the reader", async () => {
  const opening = Promise.withResolvers<void>();
  const at = await sessionWith(event("prior"), () => opening.promise);
  try {
    await at.pause();
    // A rename can finish before the pause returns. Release the evaluator only after suspension.
    ignoreRead.mockClear();
    opening.resolve();
    await at.stop();
    expect(ignoreRead).not.toHaveBeenCalled();
  } finally {
    opening.resolve();
  }
});

it("ends an idle session while its rules are opening and refuses their checkout reader", async () => {
  const entered = Promise.withResolvers<void>();
  const opening = Promise.withResolvers<void>();
  const at = await sessionWith(event("prior"), async () => { entered.resolve(); await opening.promise; });
  ignoreRead.mockClear();
  try {
    await at.runtime.openSession(at.session);
    await entered.promise;
    const close = await at.runtime.closeIdleSession(at.session.sessionId, { end: true });
    expect(close.kind).toBe("ended");
    opening.resolve();
    await at.stop();
    expect(ignoreRead).not.toHaveBeenCalled();
  } finally {
    opening.resolve();
  }
});
