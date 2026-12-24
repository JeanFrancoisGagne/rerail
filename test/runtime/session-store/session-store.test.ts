import { createHash } from "node:crypto";
import { type EncodingOption, mkdirSync, type PathLike, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { chmod, mkdtemp, mkdir, readFile, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import Database from "better-sqlite3";
import { is } from "drizzle-orm";
import { getTableConfig, SQLiteTable } from "drizzle-orm/sqlite-core";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { createConversationRulesExtension } from "../../../src/hosts/omp/index.js";
import { RerailRuntime } from "../../../src/runtime/runtime.js";
import {
  defaultRerailDatabasePath,
  SqliteAuditReader,
  openRerailDatabase,
  resetRepositoryHistory,
  loadRuleCatalog,
  addAttachment,
  removeAttachment,
  ruleConfigurationSignature,
  setRuleSetting,
  listLibraryRules,
  upsertLibraryRule,
  worktreeRuleCatalog,
} from "../../../src/engine/index.js";
import { SqlitePresentationPreferenceStore } from "../../../src/runtime/presentation-preference-store.js";
import { MOCK_CONVERSATION_RULES, MOCK_CODE_RULES } from "../../../src/cli/index.js";
import { decodeEventPayload, SqliteSessionReader, SqliteSessionStore, violationOutcomeQuery } from "../../../src/runtime/session-store.js";
import { NativeSessionClient } from "../../../src/harness/index.js";
import { databaseInstalledAt, resetRepositoryHistoryIn, schema } from "../../../src/engine/index.js";
import { testEmbedder } from "../../support/hook-events.js";
import { closeNativeTestDaemons, startNativeTestDaemon } from "../../support/native-daemon.js";
import { startTestRepository } from "../../support/started-repository.js";
import { setUpTestRepository } from "../../support/repository-rules.js";
import { NO_POSIX_MODES, POSIX_MODES } from "../../support/platform/file-mode.js";
import { removeFolder, removeFolderSync } from "../../support/platform/remove-folder.js";
import { withExperiments } from "../../support/environment/experiments.js";

withExperiments("CONVERSATION_RULES", "SEMANTIC_TOOLS");

const temporaryDirectories: string[] = [];
const temporaryConnections: Array<{ close(): void }> = [];

const originalRerailHome = process.env.RERAIL_HOME;

afterEach(async () => {
  await closeNativeTestDaemons();
  if (originalRerailHome === undefined) delete process.env.RERAIL_HOME;
  else process.env.RERAIL_HOME = originalRerailHome;
  await Promise.all(temporaryConnections.splice(0).reverse().map(async connection => connection.close()));
  await Promise.all(temporaryDirectories.splice(0).map(async path => await removeFolder(path)));
});

async function temporaryDirectory(): Promise<string> {
  const path = await mkdtemp(join(tmpdir(), "rerail-transcripts-"));
  process.env.RERAIL_HOME = join(path, "home");
  temporaryDirectories.push(path);
  startTestRepository(path);
  return path;
}

function closeAfterTest<T extends { close(): void }>(connection: T): T {
  temporaryConnections.push(connection);
  return connection;
}

/** The owner (`dbstat`) of each page `path`'s WAL holds, sorted: the pages the commits since its last reset wrote. */
function walPageOwners(database: Database.Database, path: string): string[] {
  const owners = new Map((database.prepare("SELECT pageno, name FROM dbstat").all() as Array<{ pageno: number; name: string }>).map(row => [row.pageno, row.name]));
  const pageSize = database.pragma("page_size", { simple: true }) as number;
  const wal = readFileSync(`${path}-wal`);
  const pages: string[] = [];
  // A 32-byte header, then each frame: 24 bytes whose first four name its page, then the page.
  for (let at = 32; at < wal.length; at += 24 + pageSize) pages.push(owners.get(wal.readUInt32BE(at)) ?? `page ${wal.readUInt32BE(at)}`);
  return pages.sort();
}

async function hudFixture(sessionId: string) {
  const root = await temporaryDirectory();
  const path = defaultRerailDatabasePath();
  const repositoryId = "hud-repository";
  const store = closeAfterTest(new SqliteSessionStore(path, { repositoryId }));
  const reader = closeAfterTest(new SqliteSessionReader(path));
  const session = { host: "omp" as const, sessionId, cwd: "/workspace" };
  return { root, path, repositoryId, store, reader, session };
}

describe("SQLite session persistence", () => {
  // Each page a commit writes is a WAL frame. The session list keeps a session's ten-minute interval, so an event or a
  // receipt inside the interval of the session's last one writes the event's own pages and none of the list's.
  it.each([["an event", "result"], ["a steer receipt", "steering-delivered"]])(
    "writes no page of the session list for %s in its session's interval", async (_, kind) => {
      const root = await temporaryDirectory();
      const path = join(root, "rerail.sqlite");
      const store = closeAfterTest(new SqliteSessionStore(path, { repositoryId: "repo" }));
      store.openSession({ host: "omp", sessionId: "session-1", cwd: "/workspace" }, 100);
      store.append({ sessionId: "session-1", eventId: "event-1", kind, observedAt: 110, payload: { ruleIds: ["a"] } });
      const database = closeAfterTest(new Database(path));
      database.pragma("wal_checkpoint(TRUNCATE)");
      store.append({ sessionId: "session-1", eventId: "event-2", kind, observedAt: 120, payload: { ruleIds: ["a"] } });
      expect(walPageOwners(database, path).filter(owner => !/^(events|sqlite_)/u.test(owner))).toEqual([]);
      // The session row counts the first event only; the page counts the second from the events after it.
      expect(closeAfterTest(new SqliteSessionReader(path)).sessionPage({ limit: 1 }).sessions[0])
        .toMatchObject({ eventCount: 2, steers: kind === "result" ? 0 : 2 });
    },
  );

  it("stores ordered full-fidelity events idempotently in a private database", async () => {
    const root = await temporaryDirectory();
    const path = join(root, "private", "rerail.sqlite");
    const store = new SqliteSessionStore(path);
    store.openSession({ host: "omp", sessionId: "session-1", cwd: "/workspace" }, 100);
    store.append({ sessionId: "session-1", eventId: "event-1", kind: "user-prompt", observedAt: 110, payload: { text: "hello" } });
    store.append({ sessionId: "session-1", eventId: "event-1", kind: "user-prompt", observedAt: 120, payload: { text: "duplicate" } });
    store.append({ sessionId: "session-1", eventId: "event-2", kind: "assistant-message", observedAt: 130, payload: { text: "world" } });
    const circular: { count: bigint; self?: unknown } = { count: 1n };
    circular.self = circular;
    store.append({ sessionId: "session-1", eventId: "event-3", kind: "result", observedAt: 135, payload: circular });
    store.closeSession("session-1", 140);
    expect(store.sessions()).toEqual([{
      repositoryId: null,
      sessionId: "session-1",
      host: "omp",
      cwd: "/workspace",
      startedAt: 100,
      endedAt: 140,
      eventCount: 3,
      dispatchedBy: null,
    }]);
    store.close();

    if (POSIX_MODES) {
      expect((await stat(path)).mode & 0o777).toBe(0o600);
      expect((await stat(join(root, "private"))).mode & 0o777).toBe(0o700);
    }
    const database = new Database(path, { readonly: true });
    expect(database.prepare("SELECT kind, observed_at AS observedAt, payload_json AS payloadJson FROM events WHERE event_id != 'event-3' ORDER BY sequence").all()).toEqual([
      { kind: "user-prompt", observedAt: 110, payloadJson: JSON.stringify({ text: "hello" }) },
      { kind: "assistant-message", observedAt: 130, payloadJson: JSON.stringify({ text: "world" }) },
    ]);
    const encoded = database.prepare("SELECT payload_json AS payloadJson, payload_v8 AS payloadV8 FROM events WHERE event_id = 'event-3'").get() as {
      payloadJson: string;
      payloadV8: Buffer;
    };
    expect(JSON.parse(encoded.payloadJson)).toEqual({ encoding: "node:v8" });
    const decoded = decodeEventPayload(encoded.payloadV8) as { count: bigint; self: unknown };
    expect(decoded.count).toBe(1n);
    expect(decoded.self).toBe(decoded);
    database.close();
  });

  it("creates a private session store directory without changing caller-owned parent permissions", async ({ skip }) => {
    skip(!POSIX_MODES, NO_POSIX_MODES);
    const root = await temporaryDirectory();
    const callerDirectory = join(root, "configured");
    const databaseDirectory = join(callerDirectory, "transcripts");
    const path = join(databaseDirectory, "events.sqlite");
    await mkdir(callerDirectory, { recursive: true });
    await chmod(callerDirectory, 0o755);

    const store = new SqliteSessionStore(path);
    store.close();

    expect((await stat(callerDirectory)).mode & 0o777).toBe(0o755);
    expect((await stat(databaseDirectory)).mode & 0o777).toBe(0o700);
    expect((await stat(path)).mode & 0o777).toBe(0o600);
  });

  it("captures the complete normalized MCP event stream as it is ingested", async () => {
    const root = await temporaryDirectory();
    const databasePath = defaultRerailDatabasePath();
    const runtime = new RerailRuntime({
      storageRoot: join(root, "sessions"),
      databasePath,
      workspaceRoot: root,
      embedder: testEmbedder,
    });
    const session = { host: "claude-code" as const, sessionId: "live-session", cwd: root };
    await runtime.ingest({ kind: "session-start", eventId: "start", session });
    // A first start does not wait for its evaluator: each tool call or turn end answered while it still opens records a
    // `code-rules-pending` event, which this stream does not hold.
    await runtime.codeRulesOpened(session.sessionId);
    await runtime.ingest({ kind: "user-prompt", eventId: "user", sessionId: session.sessionId, text: "inspect this" });
    await runtime.ingest({ kind: "assistant-message", eventId: "assistant", sessionId: session.sessionId, messageId: "message-1", text: "checking" });
    await runtime.ingest({ kind: "call", eventId: "call", toolCallId: "call-1", sessionId: session.sessionId, toolName: "read", input: { path: "src/a.ts" } });
    await runtime.ingest({ kind: "result", eventId: "result", toolCallId: "call-1", sessionId: session.sessionId, toolName: "read", output: { text: "contents" } });
    await runtime.ingest({ kind: "turn-end", eventId: "turn", sessionId: session.sessionId, text: "done" });
    await runtime.ingest({ kind: "session-end", eventId: "end", sessionId: session.sessionId });
    await runtime.dispose();

    const database = new Database(databasePath, { readonly: true });
    const events = database.prepare("SELECT event_id AS eventId, kind, payload_json AS payloadJson FROM events WHERE kind NOT IN ('hud-tracking-start', 'rule-coverage') ORDER BY sequence").all() as Array<{
      eventId: string;
      kind: string;
      payloadJson: string;
    }>;
    expect(events.map(event => [event.eventId, event.kind])).toEqual([
      ["start", "session-start"],
      ["user", "user-prompt"],
      ["assistant", "assistant-message"],
      ["call", "call"],
      ["result", "result"],
      ["turn", "turn-end"],
      ["end", "session-end"],
    ]);
    expect(JSON.parse(events[3]!.payloadJson)).toMatchObject({ toolCallId: "call-1", toolName: "read", input: { path: "src/a.ts" } });
    expect(JSON.parse(events[4]!.payloadJson)).toMatchObject({ toolCallId: "call-1", toolName: "read", output: { text: "contents" } });
    expect(database.prepare("SELECT ended_at AS endedAt FROM sessions WHERE session_id = ?").get(session.sessionId)).toEqual({
      endedAt: expect.any(Number),
    });
    database.close();
  });

  it("stores no output of a call that names a secret-like path, in the database or the session ledger", async () => {
    const root = await temporaryDirectory();
    const databasePath = defaultRerailDatabasePath();
    const storageRoot = join(root, "sessions");
    const runtime = new RerailRuntime({ storageRoot, databasePath, workspaceRoot: root, embedder: testEmbedder });
    const session = { host: "claude-code" as const, sessionId: "secret-session", cwd: root };
    const secret = "API_TOKEN=sk-live-0123456789";
    await runtime.ingest({ kind: "session-start", eventId: "start", session });
    await runtime.ingest({
      kind: "call", eventId: "env-call", toolCallId: "env", sessionId: session.sessionId, toolName: "Bash", input: { command: "cat .env" },
      effect: { kind: "command", command: "cat .env", shell: "posix", background: false },
    });
    await runtime.ingest({ kind: "result", eventId: "env-result", toolCallId: "env", sessionId: session.sessionId, toolName: "Bash", output: secret });
    await runtime.ingest({ kind: "call", eventId: "ci-call", toolCallId: "ci", sessionId: session.sessionId, toolName: "Read", input: { file_path: ".github/workflows/ci.yml" } });
    await runtime.ingest({ kind: "result", eventId: "ci-result", toolCallId: "ci", sessionId: session.sessionId, toolName: "Read", output: "on: push" });
    await runtime.dispose();

    const database = new Database(databasePath, { readonly: true });
    const read = database.prepare("SELECT payload_json FROM events WHERE event_id = ?").pluck();
    const payload = (eventId: string): unknown => JSON.parse(String(read.get(eventId)));
    expect(payload("env-call")).toMatchObject({ input: { command: "cat .env" } });
    expect(payload("env-result")).toMatchObject({ toolCallId: "env", output: { withheld: "tool output", bytes: secret.length } });
    // A hidden path that is not secret-like keeps its output.
    expect(payload("ci-result")).toMatchObject({ output: "on: push" });
    const stored = database.prepare("SELECT payload_json AS payloadJson FROM events").pluck().all() as string[];
    database.close();
    expect(stored.join("\n")).not.toContain(secret);
    const sessionFolder = createHash("sha256").update(session.sessionId).digest("hex");
    expect(await readFile(join(storageRoot, sessionFolder, "events.jsonl"), "utf8")).not.toContain(secret);
  });

  it("stores no output of a secret call's result that arrives after the daemon restarted", async () => {
    const root = await temporaryDirectory();
    const databasePath = defaultRerailDatabasePath();
    const storageRoot = join(root, "sessions");
    const session = { host: "claude-code" as const, sessionId: "restarted-session", cwd: root };
    const secret = "API_TOKEN=sk-live-0123456789";
    const before = new RerailRuntime({ storageRoot, databasePath, workspaceRoot: root, embedder: testEmbedder });
    await before.ingest({ kind: "session-start", eventId: "start", session });
    await before.ingest({
      kind: "call", eventId: "env-call", toolCallId: "env", sessionId: session.sessionId, toolName: "Bash", input: { command: "cat .env" },
      effect: { kind: "command", command: "cat .env", shell: "posix", background: false },
    });
    await before.ingest({ kind: "call", eventId: "src-call", toolCallId: "src", sessionId: session.sessionId, toolName: "Read", input: { file_path: "src/a.ts" } });
    await before.dispose();

    const after = new RerailRuntime({ storageRoot, databasePath, workspaceRoot: root, embedder: testEmbedder });
    await after.ingest({ kind: "session-start", eventId: "start-again", session });
    await after.ingest({ kind: "result", eventId: "env-result", toolCallId: "env", sessionId: session.sessionId, toolName: "Bash", output: secret });
    await after.ingest({ kind: "result", eventId: "src-result", toolCallId: "src", sessionId: session.sessionId, toolName: "Read", output: "export {};" });
    await after.dispose();

    const database = new Database(databasePath, { readonly: true });
    const read = database.prepare("SELECT payload_json FROM events WHERE event_id = ?").pluck();
    const payload = (eventId: string): unknown => JSON.parse(String(read.get(eventId)));
    expect(payload("env-result")).toMatchObject({ toolCallId: "env", output: { withheld: "tool output", bytes: secret.length } });
    expect(payload("src-result")).toMatchObject({ output: "export {};" });
    const stored = database.prepare("SELECT payload_json AS payloadJson FROM events").pluck().all() as string[];
    database.close();
    expect(stored.join("\n")).not.toContain(secret);
    const sessionFolder = createHash("sha256").update(session.sessionId).digest("hex");
    expect(await readFile(join(storageRoot, sessionFolder, "events.jsonl"), "utf8")).not.toContain(secret);
  });

  it("stores a call that names a web URL without looking its host and path up on another machine", async () => {
    const root = await temporaryDirectory();
    const databasePath = defaultRerailDatabasePath();
    const runtime = new RerailRuntime({ storageRoot: join(root, "sessions"), databasePath, workspaceRoot: root, embedder: testEmbedder });
    const session = { host: "claude-code" as const, sessionId: "url-session", cwd: root };
    // 192.0.2.1 is a documentation address (RFC 5737). `//net/192.0.2.1/api/v1`, cut from the URL at its `:`, names the
    // share `\\net\192.0.2.1\api\v1` on Windows, whose lookup opens a connection to the host `net`, and on Linux and
    // macOS a path under the automount root `/net`, which an automounter may mount from 192.0.2.1. Each such lookup is
    // recorded and refused here, not made, so the test reaches no host.
    const lookUp = realpathSync.native;
    const shares: string[] = [];
    onTestFinished(() => {
      vi.restoreAllMocks();
    });
    vi.spyOn(realpathSync, "native").mockImplementation((path: PathLike, options?: EncodingOption) => {
      if (!/^(?:\\\\[^.?\\]|\/net\/)/u.test(String(path))) return lookUp(path, options);
      shares.push(String(path));
      throw Object.assign(new Error(`ENOENT: no such file or directory, realpath '${String(path)}'`), { code: "ENOENT" });
    });
    const command = "curl -s https://net/192.0.2.1/api/v1 | jq .";
    await runtime.ingest({ kind: "session-start", eventId: "start", session });
    await runtime.ingest({
      kind: "call", eventId: "url-call", toolCallId: "url", sessionId: session.sessionId, toolName: "Bash", input: { command },
      effect: { kind: "command", command, shell: "posix", background: false },
    });
    await runtime.ingest({ kind: "result", eventId: "url-result", toolCallId: "url", sessionId: session.sessionId, toolName: "Bash", output: "{\"ok\":true}" });
    await runtime.dispose();

    expect(shares).toEqual([]);
    const database = new Database(databasePath, { readonly: true });
    const read = database.prepare("SELECT payload_json FROM events WHERE event_id = ?").pluck();
    expect(JSON.parse(String(read.get("url-call")))).toMatchObject({ input: { command } });
    expect(JSON.parse(String(read.get("url-result")))).toMatchObject({ output: "{\"ok\":true}" });
    database.close();
  });

  it("preserves circular and BigInt call payloads across the native daemon boundary", async () => {
    const root = await temporaryDirectory();
    const daemon = await startNativeTestDaemon(root);
    const client = new NativeSessionClient({
      instance: { workspaceRoot: root, url: new URL(daemon.url), accessToken: daemon.state().accessToken! },
      token: daemon.state().nativeToken!,
      host: "omp", sessionId: "non-json", entries: () => [],
      appendEntry() {}, deliver() {},
    });
    const input: { count: bigint; self?: unknown } = { count: 7n };
    input.self = input;
    try {
      await client.initialize({ cwd: root, modelPath: resolve("model"), rules: [] });
      client.activate();
      await client.ingest({
        kind: "call", eventId: "non-json-call", sessionId: "non-json",
        toolCallId: "call", toolName: "submit", input,
      });
      const reader = new Database(defaultRerailDatabasePath(), { readonly: true });
      try {
        const event = reader.prepare("SELECT payload_v8 AS payloadV8 FROM events WHERE event_id = 'non-json-call'").get() as { payloadV8: Buffer };
        const payload = decodeEventPayload(event.payloadV8) as { input: typeof input };
        expect(payload.input.count).toBe(7n);
        expect(payload.input.self).toBe(payload.input);
      } finally {
        reader.close();
      }
    } finally {
      await client.close();
    }
  });

  it("returns the host-assigned revision for a remotely committed watermark", async () => {
    const root = await temporaryDirectory();
    const daemon = await startNativeTestDaemon(root);
    const branch: Array<{ type: string; id: string; timestamp: string; customType: string; data: unknown }> = [];
    let nextEntry = 1;
    const client = new NativeSessionClient({
      instance: { workspaceRoot: root, url: new URL(daemon.url), accessToken: daemon.state().accessToken! },
      token: daemon.state().nativeToken!,
      host: "omp",
      sessionId: "watermark-receipt",
      entries: () => branch,
      appendEntry(customType, data) {
        branch.push({
          type: "custom",
          id: `custom-${nextEntry++}`,
          timestamp: new Date().toISOString(),
          customType,
          data,
        });
      },
      deliver() {},
    });
    try {
      await client.initialize({ cwd: root, modelPath: resolve("model"), rules: [] });
      client.activate();
      const receipt = await client.mark({
        kind: "attach",
        targets: [{ source: "omp:message", id: "message-1" }],
        watermarks: [{
          namespace: "review",
          key: "approved",
          value: true,
          owner: "reviewer",
          visibility: "project",
          createdAt: 1,
        }],
      });

      expect(receipt).toMatchObject({
        revision: branch.at(-1)?.id,
        assignmentIds: [expect.any(String)],
      });
    } finally {
      await client.close();
    }
  });

  it("persists OMP events automatically through the live extension surface", async () => {
    const root = await temporaryDirectory();
    await startNativeTestDaemon(root);
    const databasePath = defaultRerailDatabasePath();
    const handlers = new Map<string, (event: unknown, context: ExtensionContext) => unknown>();
    const extensionApi = {
      on(event: string, handler: (event: unknown, context: ExtensionContext) => unknown) {
        handlers.set(event, handler);
      },
      setLabel() {},
      registerTool() {},
      registerCommand() {},
      registerMessageRenderer() {},
      appendEntry() {},
      sendMessage() {},
    } as unknown as ExtensionAPI;
    const context = {
      cwd: root,
      sessionManager: { getSessionId: () => "omp-live", getBranch: () => [] },
    } as unknown as ExtensionContext;
    // Only rules the repository adds run: one conversation rule now, a code rule added mid-session.
    const repositoryKey = setUpTestRepository(root, {
      library: [{ kind: "conversation", rule: { ...MOCK_CONVERSATION_RULES[0]!, id: "host-only", mode: "log", action: { content: "Host rule" } } }],
    });
    createConversationRulesExtension({
      modelPath: resolve("model"),
      registerTool: false,
      registerCommand: false,
    })(extensionApi);

    await handlers.get("session_start")?.({ type: "session_start", reason: "startup" }, context);
    const reader = new SqliteSessionReader(databasePath);
    await handlers.get("before_agent_start")?.({ type: "before_agent_start", prompt: "hello" }, context);
    expect(reader.hud("omp-live")).toEqual({ activeRuleCount: 1, steeringCount: 0, overlays: [] });
    const configuration = openRerailDatabase(databasePath);
    upsertLibraryRule(configuration, loadRuleCatalog(), MOCK_CODE_RULES[0]!, "code");
    addAttachment(configuration, { repositoryKey, folder: "", sourceKind: "library_rule", sourceId: MOCK_CODE_RULES[0]!.id });
    configuration.$client.close();
    expect(reader.hud("omp-live").activeRuleCount).toBeNull();
    await handlers.get("message_end")?.({
      type: "message_end",
      message: {
        role: "assistant",
        timestamp: 1,
        responseId: "response-1",
        provider: "test",
        model: "test",
        stopReason: "stop",
        content: [{ type: "text", text: "world" }],
      },
    }, context);
    expect(reader.hud("omp-live").activeRuleCount).toBe(2);
    reader.close();
    await Promise.all([
      handlers.get("tool_call")?.({
        type: "tool_call",
        toolCallId: "call-1",
        toolName: "read",
        input: { path: "src/a.ts" },
      }, context),
      handlers.get("tool_result")?.({
        type: "tool_result",
        toolCallId: "call-1",
        toolName: "read",
        input: { path: "src/a.ts" },
        content: [{ type: "text", text: "contents" }],
        details: undefined,
        isError: false,
      }, context),
      handlers.get("tool_call")?.({
        type: "tool_call",
        toolCallId: "call-2",
        toolName: "read",
        input: { path: "src/b.ts" },
      }, context),
      handlers.get("tool_result")?.({
        type: "tool_result",
        toolCallId: "call-2",
        toolName: "read",
        input: { path: "src/b.ts" },
        content: [{ type: "text", text: "other contents" }],
        details: undefined,
        isError: false,
      }, context),
    ]);
    await handlers.get("session_shutdown")?.({ type: "session_shutdown" }, context);

    const database = new Database(databasePath, { readonly: true });
    const events = database.prepare(
      "SELECT event_id AS eventId, kind FROM events WHERE kind NOT IN ('hud-tracking-start', 'rule-coverage', 'code-rules-pending') ORDER BY sequence",
    ).all() as Array<{ eventId: string; kind: string }>;
    expect(events.map(event => event.kind)).toEqual([
      "session-start",
      "user-prompt",
      "assistant-delta",
      "call",
      "result",
      "call",
      "result",
      "session-end",
    ]);
    database.close();
  });

  // contract: OMP fires session_switch / session_branch / session_tree for navigation inside the SAME session
  // (and for print-mode responses). Those must not tear the runtime down, and a streaming delta that lands
  // during a genuine switch must meet a session, never a gap.
  it("keeps recording through same-session navigation and across a real switch with a delta in flight", async () => {
    const root = await temporaryDirectory();
    await startNativeTestDaemon(root);
    const databasePath = defaultRerailDatabasePath();
    const handlers = new Map<string, (event: unknown, context: ExtensionContext) => unknown>();
    const extensionApi = {
      on(event: string, handler: (event: unknown, context: ExtensionContext) => unknown) { handlers.set(event, handler); },
      setLabel() {}, registerTool() {}, registerCommand() {}, registerMessageRenderer() {}, appendEntry() {}, sendMessage() {},
    } as unknown as ExtensionAPI;
    const contextFor = (sessionId: string) => ({ cwd: root, sessionManager: { getSessionId: () => sessionId, getBranch: () => [] } }) as unknown as ExtensionContext;
    createConversationRulesExtension({
      modelPath: resolve("model"),
      registerTool: false,
      registerCommand: false,
    })(extensionApi);
    const delta = (text: string, context: ExtensionContext) =>
      handlers.get("message_update")?.({
        type: "message_update",
        message: { role: "assistant", timestamp: 1, responseId: "r", provider: "test", model: "test", content: [{ type: "text", text }] },
        assistantMessageEvent: { type: "text_delta", delta: text },
      }, context);
    const kinds = (sessionId: string) => {
      const database = new Database(databasePath, { readonly: true });
      try {
        return (database.prepare("SELECT kind FROM events WHERE session_id = ? AND kind NOT IN ('hud-tracking-start', 'rule-coverage') ORDER BY sequence").all(sessionId) as Array<{ kind: string }>).map(row => row.kind);
      } finally {
        database.close();
      }
    };

    const first = contextFor("omp-first");
    // An instance that owns no session (OMP's secondary agent in print mode) ignores stream events: no throw,
    // nothing recorded. Once session_start is dispatched, a delta racing its completion waits and is recorded.
    await expect(delta("orphan", first)).resolves.toBeUndefined();
    const starting = handlers.get("session_start")?.({ type: "session_start" }, first);
    await delta("one", first);
    await starting;
    // Same session: branch / tree / switch(resume) must be no-ops for the runtime — no session-end, no restart.
    await handlers.get("session_branch")?.({ type: "session_branch", previousSessionFile: undefined }, first);
    await handlers.get("session_tree")?.({ type: "session_tree", newLeafId: "x", oldLeafId: null }, first);
    await handlers.get("session_switch")?.({ type: "session_switch", reason: "resume", previousSessionFile: undefined }, first);
    await delta("two", first);
    expect(kinds("omp-first")).toEqual(["session-start", "assistant-delta", "assistant-delta"]);

    // A real switch: a delta fired after the switch began belongs to the session being switched to, and is
    // recorded there once that session is up — never dropped, never an error, never on the old session.
    const second = contextFor("omp-second");
    const switching = handlers.get("session_switch")?.({ type: "session_switch", reason: "new", previousSessionFile: "first.jsonl" }, second);
    await delta("during", second);
    await switching;
    await delta("after", second);
    await handlers.get("session_shutdown")?.({ type: "session_shutdown" }, second);

    expect(kinds("omp-first")).toEqual(["session-start", "assistant-delta", "assistant-delta", "session-end"]);
    expect(kinds("omp-second")).toEqual(["session-start", "assistant-delta", "assistant-delta", "session-end"]);
  });

  it("lets a viewer open before recording begins and page decoded events after the writer closes", async () => {
    const root = await temporaryDirectory();
    const path = defaultRerailDatabasePath();
    const reader = new SqliteSessionReader(path);
    expect(reader.sessions()).toEqual([]);
    expect(reader.events("session-1")).toEqual([]);
    expect(reader.hud("session-1")).toEqual({ activeRuleCount: null, steeringCount: null, overlays: [] });

    const store = new SqliteSessionStore(path);
    store.openSession({ host: "codex", sessionId: "session-1", cwd: "/workspace" }, 10);
    store.append({ sessionId: "session-1", eventId: "event-1", kind: "user-prompt", observedAt: 11, payload: { text: "first" } });
    store.append({ sessionId: "session-1", eventId: "event-2", kind: "turn-end", observedAt: 12, payload: { text: "second" } });
    store.closeSession("session-1", 13);
    store.close();

    expect(reader.sessions()).toEqual([{
      repositoryId: null,
      sessionId: "session-1",
      host: "codex",
      cwd: "/workspace",
      startedAt: 10,
      endedAt: 13,
      eventCount: 2,
      dispatchedBy: null,
    }]);
    expect(reader.events("session-1", { limit: 1 })).toEqual([{
      sequence: 1,
      sessionId: "session-1",
      eventId: "event-1",
      kind: "user-prompt",
      observedAt: 11,
      payload: { text: "first" },
    }]);
    expect(reader.events("session-1", { after: 1, limit: 1 })).toEqual([{
      sequence: 2,
      sessionId: "session-1",
      eventId: "event-2",
      kind: "turn-end",
      observedAt: 12,
      payload: { text: "second" },
    }]);
    reader.close();
  });

  it("counts successful steers across the full session history, deduplicating only receipt retries", async () => {
    const { store, reader, session: first } = await hudFixture("first");
    const second = { ...first, sessionId: "second" };
    for (const session of [first, second]) {
      store.openSession(session);
      store.startHudTracking(session, true);
    }
    expect(reader.hud(first.sessionId).steeringCount).toBe(0);
    for (let index = 0; index < 501; index += 1) {
      store.recordSteer(first, `receipt-${index}`);
    }
    store.recordSteer(first, "receipt-0");
    store.recordSteer(second, "receipt-0");
    store.append({ sessionId: first.sessionId, kind: "delivery", payload: { requested: "steer" } });
    store.append({ sessionId: first.sessionId, kind: "rule-match", payload: { ruleId: "matched" } });
    expect(reader.hud(first.sessionId).steeringCount).toBe(501);
    expect(reader.hud(second.sessionId).steeringCount).toBe(1);
    store.closeSession(first.sessionId);
    store.openSession(first);
    store.startHudTracking(first, false);
    expect(reader.hud(first.sessionId).steeringCount).toBe(501);
  });

  it("counts one steer per rule a receipt carried, so two rules in one edit read twice", async () => {
    const { store, reader, session } = await hudFixture("per-rule");
    store.openSession(session);
    store.startHudTracking(session, true);
    store.recordSteer(session, "two-rules", ["a:one", "a:two"]);
    expect(reader.hud(session.sessionId).steeringCount).toBe(2);
    store.recordSteer(session, "one-rule", ["a:one"]);
    expect(reader.hud(session.sessionId).steeringCount).toBe(3);
  });

  it("keeps untracked and reset totals unknown rather than counting only surviving receipts", async () => {
    const { path, repositoryId, store, reader, session } = await hudFixture("untracked");
    store.openSession(session);
    store.recordSteer(session, "new-receipt");
    expect(reader.hud(session.sessionId)).toEqual({ activeRuleCount: null, steeringCount: null, overlays: [] });
    store.startHudTracking(session, false);
    store.startHudTracking(session, true);
    expect(reader.hud(session.sessionId).steeringCount).toBeNull();
    const fresh = { ...session, sessionId: "fresh" };
    store.openSession(fresh);
    store.startHudTracking(fresh, true);
    store.recordSteer(fresh, "before-reset");
    expect(reader.hud(fresh.sessionId).steeringCount).toBe(1);
    resetRepositoryHistory(path, repositoryId);
    store.recordSteer(fresh, "after-reset");
    expect(reader.hud(fresh.sessionId).steeringCount).toBeNull();
  });

  it("credits a steer receipt to the rules whose violations it carried", async () => {
    const { path, store, reader, session } = await hudFixture("attributed");
    store.openSession(session);
    store.startHudTracking(session, true);
    store.recordSteer(session, "attributed-receipt", ["rerail:no-raw-sql", "team:api-auth"]);
    store.recordSteer(session, "unattributed-receipt");

    expect(reader.events(session.sessionId).filter(event => event.kind === "steering-delivered")).toEqual([
      expect.objectContaining({
        eventId: "steering-delivered:attributed-receipt",
        payload: { ruleIds: ["rerail:no-raw-sql", "team:api-auth"] },
      }),
      expect.objectContaining({ eventId: "steering-delivered:unattributed-receipt", payload: { ruleIds: [] } }),
    ]);
    const database = closeAfterTest(new Database(path, { readonly: true }));
    expect(database.prepare("SELECT payload_json AS payloadJson FROM events WHERE event_id = ?").get("steering-delivered:attributed-receipt"))
      .toEqual({ payloadJson: '{"ruleIds":["rerail:no-raw-sql","team:api-auth"]}' });
  });

  it("serves the latest effective coverage only while its repository configuration is unchanged", async () => {
    const { root, store, reader, session } = await hudFixture("covered");
    const repositoryKey = setUpTestRepository(root, { library: [{ kind: "conversation", rule: MOCK_CONVERSATION_RULES[0]! }] });
    const database = openRerailDatabase(defaultRerailDatabasePath());
    closeAfterTest({ close: () => database.$client.close() });
    const ownerCheckoutPaths = [realpathSync(root)];
    const signature = () => ruleConfigurationSignature(database, loadRuleCatalog(), repositoryKey, ownerCheckoutPaths);
    store.openSession(session);
    store.startHudTracking(session, true);
    const coverage = { repositoryId: repositoryKey, ownerCheckoutPaths, activeRuleCount: 3, ruleSignature: signature() };
    store.recordRuleCoverage(session, coverage);
    expect(reader.hud(session.sessionId)).toEqual({ activeRuleCount: 3, steeringCount: 0, overlays: [] });
    setRuleSetting(database, {
      owner: { kind: "repository", repositoryKey }, folder: "", targetKind: "rule", targetId: MOCK_CONVERSATION_RULES[0]!.id, on: false, mode: null,
    });
    expect(reader.hud(session.sessionId).activeRuleCount).toBeNull();
    // A local registry mutation does not establish synchronization with a changed configuration.
    store.recordRuleCoverage(session, { ...coverage, activeRuleCount: 4 });
    expect(reader.hud(session.sessionId).activeRuleCount).toBeNull();
    store.recordRuleCoverage(session, { ...coverage, activeRuleCount: 2, ruleSignature: signature() });
    expect(reader.hud(session.sessionId).activeRuleCount).toBe(2);
    removeAttachment(database, { repositoryKey, folder: "", sourceKind: "library_rule", sourceId: MOCK_CONVERSATION_RULES[0]!.id });
    expect(reader.hud(session.sessionId).activeRuleCount).toBeNull();
  });

  it("names the worktree's own rules as an overlay while the coverage counting them is current", async () => {
    const { root, store, reader, session } = await hudFixture("worktree-overlay");
    const repositoryKey = setUpTestRepository(root, {});
    const checkoutPath = realpathSync(root);
    mkdirSync(join(checkoutPath, ".rerail", "rules"), { recursive: true });
    writeFileSync(join(checkoutPath, ".rerail", "rules", "no-todo.json"), JSON.stringify({
      format: "rerail.policy/v1", id: "local:no-todo", revision: 1, mode: "steer",
      clauses: [{ id: "todo", violation: { code: "TODO", anchor: "witness.span", message: "Resolve it." }, forbid: { regex: { pattern: "TODO", source: "file.content" } } }],
    }));
    const database = openRerailDatabase(defaultRerailDatabasePath());
    closeAfterTest({ close: () => database.$client.close() });
    const signature = ruleConfigurationSignature(database, worktreeRuleCatalog(loadRuleCatalog(), checkoutPath), repositoryKey, [checkoutPath]);
    store.openSession(session);
    store.startHudTracking(session, true);
    store.recordRuleCoverage(session, { repositoryId: repositoryKey, ownerCheckoutPaths: [checkoutPath], activeRuleCount: 1, ruleSignature: signature });

    expect(reader.hud(session.sessionId)).toEqual({ activeRuleCount: 1, steeringCount: 0, overlays: ["worktree"] });
    // The folder gone, the count it was taken with is stale, and nothing is named until coverage is taken again.
    removeFolderSync(join(checkoutPath, ".rerail"));
    expect(reader.hud(session.sessionId)).toEqual({ activeRuleCount: null, steeringCount: 0, overlays: [] });
  });

  it("preserves a runtime's complete baseline across reopen but not across a database reset", async () => {
    const root = await temporaryDirectory();
    const path = defaultRerailDatabasePath();
    const repositoryKey = setUpTestRepository(root);
    const options = { storageRoot: join(root, "sessions"), workspaceRoot: root, databasePath: path, modelPath: resolve("model"), autostart: false };
    const reader = new SqliteSessionReader(path);
    const session = { host: "claude-code" as const, sessionId: "runtime-hud", cwd: root };
    const legacy = { ...session, sessionId: "pre-tracking" };
    const oldStore = new SqliteSessionStore(path);
    oldStore.openSession(legacy);
    oldStore.append({ sessionId: legacy.sessionId, kind: "delivery", payload: { requested: "steer" } });
    oldStore.close();
    let runtime = new RerailRuntime(options);
    try {
      await runtime.ingest({ kind: "session-start", session: legacy, eventId: "legacy-resume" });
      runtime.recordSteer(legacy.sessionId, "new-only");
      expect(reader.hud(legacy.sessionId).steeringCount).toBeNull();
      await runtime.ingest({ kind: "session-start", session, eventId: "start" });
      // The evaluator, whose catalog the coverage reads, opens behind the session start, and a first start's turn
      // boundary does not wait for it.
      await runtime.codeRulesOpened(session.sessionId);
      await runtime.ingest({ kind: "turn-end", sessionId: session.sessionId, eventId: "opened", text: "" });
      expect(reader.hud(session.sessionId).steeringCount).toBe(0);
      const baseline = reader.hud(session.sessionId).activeRuleCount;
      expect(baseline).not.toBeNull();
      const database = openRerailDatabase(path);
      try {
        upsertLibraryRule(database, loadRuleCatalog(), { ...MOCK_CONVERSATION_RULES[0]!, id: "late-source" }, "conversation");
        addAttachment(database, { repositoryKey, folder: "", sourceKind: "library_rule", sourceId: "late-source" });
      } finally {
        database.$client.close();
      }
      // Accounting cannot claim a mutation until the source actually loads it.
      runtime.recordRuleCoverage(session.sessionId);
      expect(reader.hud(session.sessionId).activeRuleCount).toBeNull();
      await runtime.ingest({ kind: "assistant-delta", sessionId: session.sessionId, eventId: "sync", messageId: "stream", delta: "Continue", final: false });
      expect(reader.hud(session.sessionId).activeRuleCount).toBe(baseline! + 1);
      runtime.recordSteer(session.sessionId, "sent");
      await runtime.dispose();
      const endedSession = reader.session(session.sessionId)!;
      runtime.recordSteer(session.sessionId, "late-send");
      expect(reader.hud(session.sessionId).steeringCount).toBe(2);
      expect(reader.session(session.sessionId)).toMatchObject({ startedAt: endedSession.startedAt, endedAt: endedSession.endedAt });
      runtime = new RerailRuntime(options);
      await runtime.ingest({ kind: "session-start", session, eventId: "resume" });
      expect(reader.hud(session.sessionId).steeringCount).toBe(2);
      runtime.recordSteer(session.sessionId, "sent");
      expect(reader.hud(session.sessionId).steeringCount).toBe(2);
      await runtime.dispose();
      const closedSession = reader.session(session.sessionId)!;
      resetRepositoryHistory(path, repositoryKey);
      runtime.recordSteer(session.sessionId, "late-after-reset");
      expect(reader.session(session.sessionId)).toMatchObject({
        startedAt: closedSession.startedAt, endedAt: closedSession.endedAt,
      });
      expect(reader.hud(session.sessionId).steeringCount).toBeNull();
      runtime = new RerailRuntime(options);
      await runtime.ingest({ kind: "session-start", session, eventId: "resume-after-reset" });
      runtime.recordSteer(session.sessionId, "after-reset");
      expect(reader.hud(session.sessionId).steeringCount).toBeNull();
    } finally {
      await runtime.dispose();
      reader.close();
    }
  });

});

// Find the connection on first open. A refresh can reuse an already prepared statement.
function readerConnection(open: () => void): Database.Database {
  const watch = vi.spyOn(Database.prototype, "prepare");
  try {
    open();
    const db = watch.mock.contexts.at(-1);
    if (!(db instanceof Database)) throw new Error("Reader did not open the database");
    return db;
  } finally {
    watch.mockRestore();
  }
}

/** A seeded generator (mulberry32): a failing history replays from its seed. */
function seeded(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), state | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Writes picked at random over twelve sessions, each call going on from the last: events inside and across intervals,
 * replays with an older time, steer receipts, ends with and without events, moves to another repository, and, as a
 * scrub and the ageing of old events do, an event's update and the deletion of a session's oldest or newest events,
 * and a start moved earlier, which no build writes but the stored lower bound of every start must follow.
 * Times fall on a one-minute grid, so sessions tie on their last activity and a cutoff falls on an event.
 */
function randomHistory(path: string, random: () => number) {
  const store = closeAfterTest(new SqliteSessionStore(path, { repositoryId: "repo" }));
  const raw = closeAfterTest(new Database(path));
  const pick = <T,>(items: readonly T[]): T => items[Math.floor(random() * items.length)]!;
  const cwds = ["/w/a", "/w/a/src", "/w/b"];
  const opened: string[] = [];
  let [at, step] = [6_000_000, 0];
  const event = (sessionId: string, kind: string, observedAt: number, payload: unknown = {}) =>
    store.append({ sessionId, eventId: `e${step}`, kind, observedAt, payload });
  const writes: Array<(sessionId: string) => unknown> = [
    sessionId => event(sessionId, pick(["call", "result", "turn-end"]), at),
    sessionId => event(sessionId, "turn-end", at),
    sessionId => event(sessionId, "user-prompt", at - 60_000 * Math.floor(random() * 25)),
    sessionId => event(sessionId, "steering-delivered", at, { ruleIds: pick([[], ["a"], ["a", "b"]]) }),
    sessionId => store.closeSession(sessionId, at),
    sessionId => store.openSession({ host: "omp", sessionId, cwd: pick(cwds) }, at - 100_000, pick(["repo", "alias"])),
    sessionId => raw.prepare(`UPDATE events SET observed_at = observed_at - ?, payload_json = ? WHERE sequence =
      (SELECT sequence FROM events WHERE session_id = ? ORDER BY sequence DESC LIMIT 1 OFFSET ?)`)
      .run(60_000 * Math.floor(random() * 15), pick(["{}", '{"ruleIds":["a","b","c"]}']), sessionId, Math.floor(random() * 3)),
    sessionId => raw.prepare(`DELETE FROM events WHERE sequence IN (SELECT sequence FROM events WHERE session_id = ?
      ORDER BY sequence ${pick(["", "DESC"])} LIMIT ?)`).run(sessionId, 1 + Math.floor(random() * 3)),
    sessionId => raw.prepare("UPDATE sessions SET started_at = started_at - ? WHERE session_id = ?").run(60_000 * (1 + Math.floor(random() * 30)), sessionId),
  ];
  const open = () => {
    opened.push(`s${opened.length}`);
    store.openSession({ host: "omp", sessionId: opened.at(-1)!, cwd: pick(cwds) }, at, pick(["repo", "alias", null]));
  };
  const history = (steps: number) => {
    for (const end = step + steps; step < end; step += 1) {
      at += 60_000 * Math.floor(random() * 5);
      if (opened.length === 0 || (opened.length < 12 && random() < 0.1)) open();
      else pick(writes)(pick(opened));
    }
    return at;
  };
  return Object.assign(history, { raw });
}

const RECEIPT_SIZE = "CASE WHEN json_valid(payload_json) THEN max(1, coalesce(json_array_length(payload_json, '$.ruleIds'), 0)) ELSE 0 END";

/** Main's read-time checkout filter (`sessionInCheckout` at the base), independent of the triggers and the stored rows:
 * a recorded root, an unrooted path under `root` and no deeper registered checkout, an own ongoing audit, a claim. */
function checkoutMembersByMain(root: string): string {
  const at = `'${root}'`;
  return `SELECT session_id FROM (SELECT *, coalesce(canonical_cwd, cwd) AS path FROM sessions) s WHERE checkout_path = ${at}
    OR (checkout_path IS NULL AND (path = ${at} OR substr(path, 1, length(${at})+1) IN (${at}||'/', ${at}||'\\'))
      AND NOT EXISTS (SELECT 1 FROM checkouts nested WHERE length(nested.checkout_path) > length(${at})
        AND substr(nested.checkout_path, 1, length(${at})+1) IN (${at}||'/', ${at}||'\\')
        AND (path = nested.checkout_path OR substr(path, 1, length(nested.checkout_path)+1)
          IN (nested.checkout_path||'/', nested.checkout_path||'\\'))))
    OR EXISTS (SELECT 1 FROM audits a WHERE a.session_id = s.session_id AND origin = 'ongoing' AND workspace_root = ${at})
    OR EXISTS (SELECT 1 FROM audit_claimants c JOIN audits a USING (audit_id) WHERE c.session_id = s.session_id
      AND a.session_id IS NULL AND origin = 'ongoing' AND workspace_root = ${at})`;
}

/** The rows of `sessions` in `scope` and `checkout`, the checkout's members taken by main's rule. */
function scopeFilter(scope: readonly string[] | undefined, checkout: string | undefined): { where: string; params: string[] } {
  const repositories = scope === undefined ? "1" : `repository_id IN (${scope.map(() => "?").join(", ")})`;
  const members = checkout === undefined ? "1" : `session_id IN (${checkoutMembersByMain(checkout)})`;
  return { where: `${repositories} AND ${members}`, params: [...(scope ?? [])] };
}

/** Main's answer for a session page, recounted from the events: newest event by sequence, else end, else start. */
function recountedSessions(raw: Database.Database, scope: readonly string[] | undefined, checkout: string | undefined, since: number | undefined) {
  const { where, params } = scopeFilter(scope, checkout);
  return raw.prepare(`SELECT sessionId, lastEventAt, eventCount, steers FROM (
      SELECT s.session_id, s.session_id AS sessionId, s.repository_id, s.ended_at, s.started_at,
        (SELECT observed_at FROM events e WHERE e.session_id = s.session_id ORDER BY sequence DESC LIMIT 1) AS lastEventAt,
        (SELECT count(*) FROM events e WHERE e.session_id = s.session_id) AS eventCount,
        (SELECT coalesce(sum(${RECEIPT_SIZE}), 0) FROM events e WHERE e.session_id = s.session_id AND kind = 'steering-delivered') AS steers
      FROM sessions s)
    WHERE ${where} AND coalesce(lastEventAt, ended_at, started_at) >= ?
    ORDER BY coalesce(lastEventAt, ended_at, started_at) DESC, sessionId`).all(...params, since ?? Number.MIN_SAFE_INTEGER);
}

function recountedStarts(raw: Database.Database, scope: readonly string[] | undefined, checkout: string | undefined, since: number): number {
  const { where, params } = scopeFilter(scope, checkout);
  return (raw.prepare(`SELECT count(*) AS n FROM sessions WHERE ${where} AND started_at >= ?`).get(...params, since) as { n: number }).n;
}

function recountedSteers(raw: Database.Database, scope: readonly string[] | undefined, checkout: string | undefined, since: number): number {
  const { where, params } = scopeFilter(scope, checkout);
  return (raw.prepare(`SELECT coalesce(sum(${RECEIPT_SIZE}), 0) AS n FROM events JOIN sessions USING (session_id)
    WHERE kind = 'steering-delivered' AND observed_at >= ? AND ${where}`).get(since, ...params) as { n: number }).n;
}

function recountedEvents(raw: Database.Database, scope: readonly string[] | undefined): Array<[string, number]> {
  const { where, params } = scopeFilter(scope, undefined);
  return raw.prepare(`SELECT session_id, (SELECT count(*) FROM events e WHERE e.session_id = s.session_id) FROM sessions s
    WHERE ${where} ORDER BY started_at, session_id`).raw().all(...params) as Array<[string, number]>;
}

function pageQuery(since: number | undefined, checkout: string | undefined, cursor: string | undefined) {
  return { limit: 3, ...(since === undefined ? {} : { since }), ...(checkout === undefined ? {} : { checkout }), ...(cursor === undefined ? {} : { cursor }) };
}

/** Every page of a query, three sessions a page, walked by its cursors. */
function pagedSessions(reader: SqliteSessionReader, scope: readonly string[] | undefined, checkout: string | undefined, since: number | undefined) {
  const rows: unknown[] = [];
  const totals = new Set<number>();
  let cursor: string | undefined;
  do {
    const page = reader.sessionPage(pageQuery(since, checkout, cursor), scope);
    rows.push(...page.sessions.map(({ sessionId, lastEventAt, eventCount, steers }) => ({ sessionId, lastEventAt, eventCount, steers })));
    totals.add(page.total);
    cursor = page.nextCursor ?? undefined;
  } while (cursor !== undefined);
  return { rows, total: totals.size === 1 ? [...totals][0] : [...totals] };
}

/** Each read of the session list at one scope, checkout and cutoff against a recount of the rows. */
function expectRecounted(reader: SqliteSessionReader, raw: Database.Database, read: string, [scope, checkout, since]: readonly [string[] | undefined, string | undefined, number | undefined]) {
  const recounted = recountedSessions(raw, scope, checkout, since);
  expect(pagedSessions(reader, scope, checkout, since), read).toEqual({ rows: recounted, total: recounted.length });
  const at = since ?? 0;
  expect(reader.activeSessionCount(at, scope, checkout), read).toBe(recountedSessions(raw, scope, checkout, at).length);
  expect(reader.sessionCount(at, scope, checkout), read).toBe(recountedStarts(raw, scope, checkout, at));
  expect(reader.steerCount(at, scope, checkout), read).toBe(recountedSteers(raw, scope, checkout, at));
}

/** A visit count without the walk a kept all-time read makes once after a write: the events written since and the
 * owner of each receipt among them, and the scope and the claims of each audit written since. */
function withoutWalk({ events: _events, steer_sessions: _owners, audit_scopes: _scopes, audit_claimants: _claims, ...visits }: Record<string, number>): Record<string, number> {
  return visits;
}

/** The repository, its checkout `/w/sub` and the whole machine, as the dashboard's all-time request scopes them. */
const ACTIVITY_SCOPES = [[["repo"], undefined], [["repo"], "/w/sub"], [undefined, undefined]] as const;

/** Every all-time figure of the dashboard's activity request for each scope, or each figure from `since`. */
function allTimeActivity(reader: SqliteSessionReader, audits: SqliteAuditReader, scopes: readonly (typeof ACTIVITY_SCOPES)[number][] = ACTIVITY_SCOPES, since = 0) {
  return scopes.map(([scope, checkout]) => ({
    started: reader.sessionCount(since, scope, checkout),
    active: reader.activeSessionCount(since, scope, checkout),
    steers: reader.steerCount(since, scope, checkout),
    byRule: Object.fromEntries(reader.steersByRule(since, scope, checkout)),
    delivered: Object.fromEntries(reader.deliveredByRule(since, scope, checkout)),
    declined: Object.fromEntries(reader.declinedByRule(since, scope, checkout)),
    rules: Object.fromEntries(audits.ruleActivity(since, scope, checkout)),
    withViolations: audits.sessionsWithViolations(since, scope, checkout),
  }));
}

/**
 * An agent's audit in the checkout as the daemon writes one, in `session`: running with a finding so far and claimed by
 * its session, then finished with one more, and the receipt of its steer, dated after the finish whichever is written first.
 */
const runningAudit = (session: string) => `INSERT INTO audits (audit_id, session_id, workspace_root, scope, mode, revision,
  rule_revisions_json, rule_provenance_json, paths_json, started_at, finished_at, status, violations_json, failures_json)
  VALUES ('agent', '${session}', '/w/sub', 'repository', 'steer', 1, '[{"ruleId":"a","revision":1}]', '[]', '[]', 13, NULL,
    'running', '[{"ruleId":"a","path":"agent.ts","code":"x"}]', '[]');
  INSERT INTO audit_claimants (audit_id, session_id) VALUES ('agent', '${session}')`;
const FINISHED_AUDIT = `UPDATE audits SET status = 'completed', finished_at = 14,
    violations_json = '[{"ruleId":"a","path":"agent.ts","code":"x"},{"ruleId":"a","path":"last.ts","code":"x"}]' WHERE audit_id = 'agent'`;
const agentSteer = (session: string) => `INSERT INTO events (session_id, event_id, kind, observed_at, payload_json)
  VALUES ('${session}', 'agent', 'steering-delivered', 15, '{"ruleIds":["a"]}')`;
const RUNNING_AUDIT = runningAudit("fallback");
const AGENT_STEER = agentSteer("fallback");

const auditColumns = `INSERT INTO audits (audit_id, session_id, workspace_root, scope, mode, revision, rule_revisions_json,
  rule_provenance_json, paths_json, started_at, finished_at, status, violations_json, failures_json)`;

async function activityFixture() {
  await temporaryDirectory();
  const path = defaultRerailDatabasePath();
  const writer = closeAfterTest(openRerailDatabase(path).$client);
  // Only the first two sessions are in this checkout by location. Register the nested checkout after they open.
  writer.exec(`INSERT INTO sessions (session_id, host, repository_id, started_at, cwd, checkout_path) VALUES
      ('root', 'omp', 'repo', 1, '/else', '/w/sub'), ('fallback', 'omp', 'repo', 2, '/w/sub/src', NULL),
      ('owner', 'omp', 'repo', 3, '/else', '/else'), ('claimant', 'omp', 'repo', 4, '/else', '/else'),
      ('sibling', 'omp', 'repo', 5, '/w', '/w'), ('other', 'omp', 'other', 6, '/w/sub', '/w/sub');
    INSERT INTO repositories (repository_key, display_name, created_at, updated_at) VALUES ('repo', 'repo', 0, 0);
    INSERT INTO checkouts (checkout_path, repository_key, clone_id, created_at, last_seen_at) VALUES ('/w/sub', 'repo', 'c', 0, 0);
    INSERT INTO audits (audit_id, session_id, repository_id, attribution, workspace_root, scope, mode, revision,
      rule_provenance_json, paths_json, started_at, finished_at, status, violations_json, failures_json) VALUES
      ('own', 'owner', NULL, 'writer', '/w/sub', 'repository', 'steer', 1, '[]', '[]', 7, 8, 'completed',
        '[{"ruleId":"a","path":"a.ts","code":"x"}]', '[]'),
      ('tie', NULL, 'repo', 'tie', '/w/sub', 'repository', 'steer', 1, '[]', '[]', 7, 8, 'completed',
        '[{"ruleId":"a","path":"b.ts","code":"x"}]', '[]');
    INSERT INTO audit_claimants (audit_id, session_id) VALUES ('tie', 'claimant');
    INSERT INTO events (session_id, event_id, kind, observed_at, payload_json)
      SELECT session_id, 'receipt', 'steering-delivered', 9, '{"ruleIds":["a"]}' FROM sessions;
    INSERT INTO steer_feedback (id, rule_id, session_id, repository_id, reason, rerail_version, recorded_at)
      VALUES ('note', 'a', 'claimant', 'repo', 'wrong', '1', 10)`);
  return { path, writer, reader: closeAfterTest(new SqliteSessionReader(path)) };
}

describe("one database for every repository", () => {
  it("lists and aggregates only the scoped repository while by-id reads find any session", async () => {
    const root = await temporaryDirectory();
    const path = defaultRerailDatabasePath();
    const alpha = closeAfterTest(new SqliteSessionStore(path, { repositoryId: "alpha" }));
    const beta = closeAfterTest(new SqliteSessionStore(path, { repositoryId: "beta" }));
    alpha.openSession({ host: "omp", sessionId: "alpha-session", cwd: join(root, "alpha") }, 100);
    beta.openSession({ host: "pi", sessionId: "beta-session", cwd: join(root, "beta") }, 200);
    alpha.recordSteer({ host: "omp", sessionId: "alpha-session", cwd: join(root, "alpha") }, "a", ["shared-rule"]);
    beta.recordSteer({ host: "pi", sessionId: "beta-session", cwd: join(root, "beta") }, "b", ["shared-rule"]);
    beta.recordSteer({ host: "pi", sessionId: "beta-session", cwd: join(root, "beta") }, "c", ["shared-rule"]);

    const alphaView = closeAfterTest(new SqliteSessionReader(path, { repositoryId: "alpha" }));
    const machineView = closeAfterTest(new SqliteSessionReader(path));
    expect(alphaView.sessions().map(session => [session.sessionId, session.repositoryId])).toEqual([["alpha-session", "alpha"]]);
    expect(alphaView.sessionPage({ since: 0, limit: 50 }).sessions.map(session => session.sessionId)).toEqual(["alpha-session"]);
    expect(alphaView.steersByRule(0)).toEqual(new Map([["shared-rule", 1]]));
    expect(machineView.sessions().map(session => session.sessionId)).toEqual(["alpha-session", "beta-session"]);
    expect(machineView.steersByRule(0)).toEqual(new Map([["shared-rule", 3]]));
    expect(alphaView.session("beta-session")).toMatchObject({ repositoryId: "beta" });
    expect(alpha.sessions().map(session => session.sessionId)).toEqual(["alpha-session"]);
  });

  it("keeps recorded roots, nested fallbacks, own audits and claims consistent with the original checkout filter", async () => {
    const { writer } = await activityFixture();
    const original = (root: string) => writer.prepare(`${checkoutMembersByMain(root)} ORDER BY session_id`).pluck().all();
    const stored = writer.prepare("SELECT session_id FROM session_checkouts WHERE checkout_path = ? ORDER BY session_id").pluck();
    const differ = () => ["/w", "/w/sub", "/w/sub/src", "/else"].map(root => [root, stored.all(root), original(root)])
      .filter(([, mine, theirs]) => JSON.stringify(mine) !== JSON.stringify(theirs));
    expect(differ()).toEqual([]);
    // An audit moved to another checkout, a claim handed to another session and then withdrawn take back the
    // memberships they gave; a checkout moved deeper and then forgotten moves the unrooted session under it.
    for (const write of [`UPDATE audits SET workspace_root = '/w' WHERE audit_id = 'own';
      UPDATE audit_claimants SET session_id = 'sibling' WHERE audit_id = 'tie'`, "DELETE FROM audit_claimants WHERE audit_id = 'tie'",
    "UPDATE checkouts SET checkout_path = '/w/sub/src' WHERE checkout_path = '/w/sub'", "DELETE FROM checkouts WHERE checkout_path = '/w/sub/src'"]) {
      writer.exec(write);
      expect(differ(), write).toEqual([]);
    }
  });

  it.each([["repository", undefined, 5], ["checkout", "/w/sub", 4]] as const)(
    "reads rule activity for a %s without visiting quiet sessions, older notes or another repository's history",
    async (_, checkout, count) => {
      const { reader, writer, path } = await activityFixture();
      const audits = closeAfterTest(new SqliteAuditReader(path));
      const history = writer.transaction((id: string, at: number) => {
        writer.prepare(`INSERT INTO audits (audit_id, session_id, workspace_root, scope, mode, revision,
          rule_provenance_json, paths_json, started_at, finished_at, status, violations_json, failures_json)
          VALUES (?, ?, '/w/sub', 'repository', 'steer', 1, '[]', '[]', ?, ?, 'completed',
            '[{"ruleId":"a","path":"c.ts","code":"x"}]', '[]')`).run(id, id, at, at);
        writer.prepare(`INSERT INTO events (session_id, event_id, kind, observed_at, payload_json)
          VALUES (?, 'extra', 'steering-delivered', ?, '{"ruleIds":["a"]}')`).run(id, at);
      });
      history("root", 4);
      const tables = ["sessions", "session_checkouts", "steer_sessions", "events", "steer_feedback", "audit_scopes",
        "audit_claimants", "audit_violations", "rule_violation_rollup", "audit_rule_set_uses", "repository_session_totals",
        "checkout_session_totals"];
      let visits: Record<string, number> = {};
      for (const db of [readerConnection(() => reader.session("root")), readerConnection(() => audits.ruleActivity(0))]) {
        for (const table of tables) {
          db.function(`visit_${table}`, () => visits[table] = (visits[table] ?? 0) + 1);
          db.exec(`CREATE TEMP VIEW ${table} AS SELECT rowid AS rowid, * FROM main.${table} WHERE visit_${table}()`);
        }
      }
      const refresh = (since: number, extra = 0) => {
        visits = {};
        const scope = [since, ["repo"], checkout] as const;
        if (since === 0) {
          expect(reader.sessionCount(...scope)).toBe(count + extra);
          expect(reader.activeSessionCount(...scope)).toBe(count + extra);
        }
        const earlier = since === 0 ? 1 : 0;
        expect(reader.steerCount(...scope)).toBe(count + earlier);
        expect(reader.steersByRule(...scope).get("a")).toBe(count + earlier);
        expect(reader.deliveredByRule(...scope).get("a")).toEqual({ delivered: 2 + earlier, alsoDeclined: 1 });
        expect(reader.declinedByRule(...scope).get("a")).toBe(1);
        expect(audits.ruleActivity(...scope).get("a")).toMatchObject({ sessions: 2 + earlier, violations: 2 + earlier });
        expect(audits.sessionsWithViolations(...scope)).toBe(2 + earlier);
        return visits;
      };
      const first = refresh(0);
      expect(first.events).toBeGreaterThan(0);
      expect(first.audit_violations).toBeGreaterThan(0);
      const [before, recent] = [refresh(0), refresh(7)];
      // Quiet sessions on three later days: each starts and ends in an interval of its own.
      writer.exec(`INSERT INTO sessions (session_id, host, repository_id, started_at, cwd, checkout_path)
        SELECT 'quiet-' || session_id, host, 'repo', 86400000 * (1 + rowid % 3), '/w/sub', '/w/sub' FROM sessions;
        INSERT INTO events (session_id, event_id, kind, observed_at, payload_json)
        SELECT session_id, 'turn', 'turn-end', started_at + 900000, '{}' FROM sessions WHERE session_id LIKE 'quiet-%'`);
      // The first all-time refresh after a write reads the events written since and their receipts' owners; the next none.
      expect(withoutWalk(refresh(0, 6))).toEqual(withoutWalk(before));
      expect([refresh(0, 6), refresh(7)]).toEqual([before, recent]);
      // Another repository's new session at the same path, with a steer, a finding, a note and a tie it claimed.
      writer.exec(`INSERT INTO sessions (session_id, host, repository_id, started_at, cwd, checkout_path)
          VALUES ('elsewhere', 'omp', 'other', 11, '/w/sub', '/w/sub');
        INSERT INTO steer_feedback (id, rule_id, session_id, repository_id, reason, rerail_version, recorded_at)
          VALUES ('elsewhere', 'a', 'elsewhere', 'other', 'wrong', '1', 12);
        INSERT INTO audits (audit_id, session_id, repository_id, attribution, workspace_root, scope, mode, revision,
          rule_provenance_json, paths_json, started_at, finished_at, status, violations_json, failures_json)
          VALUES ('away', NULL, 'other', 'tie', '/w/sub', 'repository', 'steer', 1, '[]', '[]', 11, 11, 'completed',
            '[{"ruleId":"a","path":"away.ts","code":"x"}]', '[]');
        INSERT INTO audit_claimants (audit_id, session_id) VALUES ('away', 'elsewhere')`);
      history("elsewhere", 11);
      // The first refresh reads the note written since, its one row, as it reads the events written since.
      expect(withoutWalk(refresh(0, 6))).toEqual(withoutWalk({ ...before, steer_feedback: (before.steer_feedback ?? 0) + 1 }));
      expect([refresh(0, 6), refresh(7)]).toEqual([before, recent]);
      // Steers in an interval before the cutoff's, in the repository's sessions, quiet ones included: a session is read
      // for the receipts of its newest receipt's interval. The note's own session reads its earlier steers to place the
      // note, so it gets none.
      writer.exec(`INSERT INTO events (session_id, event_id, kind, observed_at, payload_json)
        SELECT session_id, 'expired', 'steering-delivered', -599999, '{"ruleIds":["a"]}' FROM sessions
        WHERE repository_id = 'repo' AND session_id <> 'claimant'`);
      expect(refresh(7)).toEqual(recent);
      // 300 sessions of the checkout, each steered for a tie it claimed and noted in an interval before the cutoff's, and
      // notes the note's own session wrote before the cutoff: a read from the cutoff reads none of them.
      writer.exec(`WITH RECURSIVE n(v) AS (SELECT 1 UNION ALL SELECT v + 1 FROM n WHERE v < 300)
        INSERT INTO sessions (session_id, host, repository_id, started_at, cwd, checkout_path)
          SELECT 'noted-' || v, 'omp', 'repo', -600000 * v, '/w/sub', '/w/sub' FROM n;
        INSERT INTO audits (audit_id, session_id, repository_id, attribution, workspace_root, scope, mode, revision,
          rule_provenance_json, paths_json, started_at, finished_at, status, violations_json, failures_json)
          SELECT 'tie-' || session_id, NULL, 'repo', 'tie', '/w/sub', 'repository', 'steer', 1, '[]', '[]', started_at + 1,
            started_at + 2, 'completed', json_array(json_object('ruleId', 'a', 'path', session_id || '.ts', 'code', 'x')), '[]'
          FROM sessions WHERE session_id LIKE 'noted-%';
        INSERT INTO audit_claimants (audit_id, session_id) SELECT 'tie-' || session_id, session_id FROM sessions WHERE session_id LIKE 'noted-%';
        INSERT INTO events (session_id, event_id, kind, observed_at, payload_json)
          SELECT session_id, 'noted', 'steering-delivered', started_at + 3, '{"ruleIds":["a"]}' FROM sessions WHERE session_id LIKE 'noted-%';
        INSERT INTO steer_feedback (id, rule_id, session_id, repository_id, reason, rerail_version, recorded_at)
          SELECT session_id, 'a', session_id, 'repo', 'wrong', '1', started_at + 4 FROM sessions WHERE session_id LIKE 'noted-%'
          UNION ALL SELECT 'earlier-' || session_id, 'a', 'claimant', 'repo', 'wrong', '1', started_at + 4 FROM sessions WHERE session_id LIKE 'noted-%'`);
      expect(refresh(7)).toEqual(recent);
      // A change to an older note places the session by its newest note again, which is after the cutoff.
      writer.exec("UPDATE steer_feedback SET recorded_at = recorded_at - 1 WHERE id = 'earlier-noted-1'");
      expect(refresh(7)).toEqual(recent);
      // Those steers and an audit started before 0 are no part of the figures from 0, kept or read whole.
      writer.exec(`${auditColumns} VALUES ('before', 'root', '/w/sub', 'repository', 'steer', 1, '[{"ruleId":"a","revision":1}]',
        '[]', '[]', -1, NULL, 'running', '[{"ruleId":"a","path":"before.ts","code":"x"}]', '[]')`);
      // Those steers are now the sessions' last activity, so only the note's session is active from 0, as from 1.
      const ranged = () => allTimeActivity(closeAfterTest(new SqliteSessionReader(path)), closeAfterTest(new SqliteAuditReader(path)), ACTIVITY_SCOPES, 1);
      expect(allTimeActivity(reader, audits)).toEqual(ranged());
      expect(allTimeActivity(closeAfterTest(new SqliteSessionReader(path)), closeAfterTest(new SqliteAuditReader(path)))).toEqual(ranged());
    },
  );

  it("does not revisit expired receipts for machine activity", async () => {
    const { reader, writer } = await activityFixture();
    const db = readerConnection(() => reader.session("root"));
    let visits = 0;
    db.function("visit_events", () => ++visits);
    db.exec("CREATE TEMP VIEW events AS SELECT rowid AS rowid, * FROM main.events WHERE visit_events()");
    const recent = () => {
      visits = 0;
      expect(reader.steerCount(7)).toBe(6);
      const count = visits;
      expect(reader.deliveredByRule(7).get("a")).toEqual({ delivered: 2, alsoDeclined: 1 });
      return { count, deliveries: visits - count };
    };
    const before = recent();
    expect(before.count).toBeGreaterThan(0);
    expect(before.deliveries).toBeGreaterThan(0);
    writer.exec(`INSERT INTO events (session_id, event_id, kind, observed_at, payload_json)
      SELECT session_id, 'early', 'steering-delivered', 1, '{"ruleIds":["a"]}' FROM sessions WHERE session_id <> 'claimant'`);
    expect(recent()).toEqual(before);
  });

  // A selected session's detail and a page of violations place notes and receipts against the ties their sessions claimed.
  it.each([
    ["a session's declines", (reader: SqliteSessionReader) => reader.declines("claimant")],
    ["the notes a page of violations shows", (reader: SqliteSessionReader) => reader.placedDeclineNotes(["claimant"])],
    ["the steers a page of violations marks delivered", (reader: SqliteSessionReader) => reader.deliveredSteers(["claimant"])],
  ])("reads %s without visiting the ties of unrelated sessions", async (_, read) => {
    const { reader, writer } = await activityFixture();
    const db = readerConnection(() => reader.session("root"));
    const visits: Record<string, number> = {};
    for (const table of ["audit_violations", "audit_claimants"]) {
      db.function(`visit_${table}`, () => visits[table] = (visits[table] ?? 0) + 1);
      db.exec(`CREATE TEMP VIEW ${table} AS SELECT rowid AS rowid, * FROM main.${table} WHERE visit_${table}()`);
    }
    const counted = () => {
      for (const table of Object.keys(visits)) visits[table] = 0;
      return { answer: read(reader), visits: { ...visits } };
    };
    const before = counted();
    expect(before.visits.audit_violations).toBeGreaterThan(0);
    writer.exec(`WITH RECURSIVE n(v) AS (SELECT 1 UNION ALL SELECT v + 1 FROM n WHERE v < 5)
      INSERT INTO audits (audit_id, session_id, repository_id, attribution, workspace_root, scope, mode, revision,
        rule_provenance_json, paths_json, started_at, finished_at, status, violations_json, failures_json)
      SELECT 'unrelated-' || v, NULL, 'repo', 'tie', '/w/sub', 'repository', 'steer', 1, '[]', '[]', 7, 8, 'completed',
        json_array(json_object('ruleId', 'a', 'path', v || '.ts', 'code', 'x')), '[]' FROM n;
      INSERT INTO audit_claimants (audit_id, session_id) SELECT audit_id, 'sibling' FROM audits WHERE audit_id LIKE 'unrelated-%'`);
    expect(counted()).toEqual(before);
  });

  // A rule's History, filtered by outcome, places the repository's notes and receipts against the ties their own
  // sessions claimed and seeks those sessions' notes. Declined reads a finding's session only for a violation a
  // declined steer names. Steered takes no list of the steers before a finding's own terms, as on main, so a finding no
  // steer names may cost its session at most twice in each of the page and the total (its own scope test, then its
  // delivered steer's): 4 for each of the 300 quiet findings and `idle`'s finding in /w, and in the checkout 4 for each
  // quiet one, since the checkout's term drops /w. Every other table is read as before. What it shows, from the
  // fixture: each session's receipt at 9 follows both audits' finish at 8, so `own` (its owner's) and `tie` (claimed by
  // `claimant`) were delivered; the claimant's note at 10 declines its latest audit finished by its receipt, the tie.
  // Declined shows the tie, Steered `own`, delivered and not declined, each once; both audits ran in /w/sub, so the
  // checkout shows the same.
  it.each([
    ["declined", "a repository", ["tie"], 0], ["declined", "a checkout", ["tie"], 0],
    ["steered", "a repository", ["own"], 4 * 301], ["steered", "a checkout", ["own"], 4 * 300],
  ] as const)(
    "filters a rule's History by %s for %s without visiting unrelated ties or another repository's receipts and notes",
    async (outcome, scope, shown, mostSessionsMore) => {
      const { writer, path } = await activityFixture();
      const audits = closeAfterTest(new SqliteAuditReader(path));
      const db = readerConnection(() => audits.workspaceRoots(["own"]));
      const visits: Record<string, number> = {};
      for (const table of ["audit_claimants", "rule_violation_rollup", "events", "sessions", "steer_feedback"]) {
        visits[table] = 0;
        db.function(`visit_${table}`, () => visits[table] = (visits[table] ?? 0) + 1);
        db.exec(`CREATE TEMP VIEW ${table} AS SELECT rowid AS rowid, * FROM main.${table} WHERE visit_${table}()`);
      }
      const checkout = scope === "a checkout" ? { checkout: "/w/sub" } : {};
      const counted = () => {
        for (const table of Object.keys(visits)) visits[table] = 0;
        const page = audits.listViolationHistory({ since: 0, ruleId: "a", ...checkout, ...violationOutcomeQuery({ outcome }) }, ["repo"]);
        return { shown: page.violations.map(entry => entry.auditId), total: page.total, visits: { ...visits } };
      };
      const before = counted();
      expect([before.shown, before.total]).toEqual([shown, 1]);
      expect(before.visits.audit_claimants).toBeGreaterThan(0);
      // Ties a session with no note or receipt claimed, and that session's finding of `own`'s file in the repository's
      // other checkout; receipts and a note in another repository's session; and 300 findings of the rule in the
      // checkout, each in a session of the repository that no steer reached.
      writer.exec(`WITH RECURSIVE n(v) AS (SELECT 1 UNION ALL SELECT v + 1 FROM n WHERE v < 5)
        INSERT INTO audits (audit_id, session_id, repository_id, attribution, workspace_root, scope, mode, revision,
          rule_provenance_json, paths_json, started_at, finished_at, status, violations_json, failures_json)
        SELECT 'unrelated-' || v, NULL, 'repo', 'tie', '/w/sub', 'repository', 'steer', 1, '[]', '[]', 7, 8, 'completed',
          json_array(json_object('ruleId', 'a', 'path', v || '.ts', 'code', 'x')), '[]' FROM n;
        INSERT INTO sessions (session_id, host, repository_id, started_at, cwd, checkout_path) VALUES ('idle', 'omp', 'repo', 6, '/w', '/w');
        INSERT INTO audit_claimants (audit_id, session_id) SELECT audit_id, 'idle' FROM audits WHERE audit_id LIKE 'unrelated-%';
        ${auditColumns} VALUES ('idle-a', 'idle', '/w', 'repository', 'steer', 1, '[]', '[]', '[]', 7, 8, 'completed',
          '[{"ruleId":"a","path":"a.ts","code":"x"}]', '[]');
        WITH RECURSIVE n(v) AS (SELECT 1 UNION ALL SELECT v + 1 FROM n WHERE v < 5)
        INSERT INTO events (session_id, event_id, kind, observed_at, payload_json)
        SELECT 'other', 'more-' || v, 'steering-delivered', 9, '{"ruleIds":["a"]}' FROM n;
        INSERT INTO steer_feedback (id, rule_id, session_id, repository_id, reason, rerail_version, recorded_at)
          VALUES ('elsewhere', 'a', 'other', 'other', 'wrong', '1', 10);
        WITH RECURSIVE n(v) AS (SELECT 1 UNION ALL SELECT v + 1 FROM n WHERE v < 300)
        INSERT INTO sessions (session_id, host, repository_id, started_at, cwd, checkout_path)
          SELECT 'quiet-' || v, 'omp', 'repo', 7, '/w/sub', '/w/sub' FROM n;
        WITH RECURSIVE n(v) AS (SELECT 1 UNION ALL SELECT v + 1 FROM n WHERE v < 300)
        ${auditColumns} SELECT 'quiet-' || v, 'quiet-' || v, '/w/sub', 'repository', 'steer', 1, '[]', '[]', '[]', 7, 8,
          'completed', json_array(json_object('ruleId', 'a', 'path', 'q' || v || '.ts', 'code', 'x')), '[]' FROM n`);
      const after = counted();
      const sessionsMore = after.visits.sessions! - before.visits.sessions!;
      expect({ ...after, visits: { ...after.visits, sessions: before.visits.sessions } }).toEqual(before);
      expect(sessionsMore).toBeLessThanOrEqual(mostSessionsMore);
    },
  );

  // A rule's History beside another repository's 300 sessions, each with a Log mode finding of the rule newer than the
  // repository's. Log only tests each finding against one list of the repository's sessions, as main does, so another
  // repository's sessions add no read. Every other view may probe each finding's session by key, the other
  // repository's 300 included, once in the page and once in the total.
  it.each([["Log only", "logged", ["logged"], 0], ["every outcome", undefined, ["tie", "own", "logged"], 2 * 300]] as const)(
    "reads the sessions of a rule's History by %s beside another repository's many sessions", async (_, outcome, shown, mostSessionsMore) => {
      const { writer, path } = await activityFixture();
      writer.exec(`${auditColumns} VALUES ('logged', 'root', '/w/sub', 'repository', 'log', 1, '[]', '[]', '[]', 7, 8, 'completed',
        '[{"ruleId":"a","path":"l.ts","code":"x"}]', '[]')`);
      const audits = closeAfterTest(new SqliteAuditReader(path));
      const db = readerConnection(() => audits.workspaceRoots(["own"]));
      let visits = 0;
      db.function("visit_sessions", () => ++visits);
      db.exec("CREATE TEMP VIEW sessions AS SELECT rowid AS rowid, * FROM main.sessions WHERE visit_sessions()");
      const counted = () => {
        visits = 0;
        const page = audits.listViolationHistory({ since: 0, ruleId: "a", ...violationOutcomeQuery({ outcome }) }, ["repo"]);
        return { shown: page.violations.map(entry => entry.auditId), total: page.total, visits };
      };
      const before = counted();
      writer.exec(`WITH RECURSIVE n(v) AS (SELECT 1 UNION ALL SELECT v + 1 FROM n WHERE v < 300)
        INSERT INTO sessions (session_id, host, repository_id, started_at, cwd, checkout_path)
          SELECT 'beside-' || v, 'omp', 'beside', 9, '/b', '/b' FROM n;
        ${auditColumns} SELECT session_id, session_id, '/b', 'repository', 'log', 1, '[]', '[]', '[]', 11, 12, 'completed',
          json_array(json_object('ruleId', 'a', 'path', session_id || '.ts', 'code', 'x')), '[]' FROM sessions WHERE session_id LIKE 'beside-%'`);
      const after = counted();
      expect([before.shown, before.total, after.shown, after.total]).toEqual([shown, shown.length, shown, shown.length]);
      expect(before.visits).toBeGreaterThan(0);
      expect(after.visits - before.visits).toBeLessThanOrEqual(mostSessionsMore);
    },
  );

  // Where most of a repository's findings were steered, a list of the steers' places before a finding's own terms drops
  // few of them and reads the steers again, so Steered reads main's statement. Main's receipt rows, counted by hand
  // over this fixture, are the most it may read: the page and the total each hold the delivered steers' list once, and
  // the list reads a receipt twice, once for its session's own audits and once for the ties the session claimed
  // (`deliveredAudits`), so 4 for each of the 300 steered sessions. A list of the steers' places in each statement read
  // each receipt 4 times more, 8 for each.
  it("filters a rule's History by steered where most of the repository's findings were steered, reading no more receipts than main", async () => {
    const { writer, path } = await activityFixture();
    const audits = closeAfterTest(new SqliteAuditReader(path));
    const db = readerConnection(() => audits.workspaceRoots(["own"]));
    let visits = 0;
    db.function("visit_events", () => ++visits);
    db.exec("CREATE TEMP VIEW events AS SELECT rowid AS rowid, * FROM main.events WHERE visit_events()");
    const steered = () => {
      visits = 0;
      const page = audits.listViolationHistory({ since: 0, ruleId: "a", limit: 1, ...violationOutcomeQuery({ outcome: "steered" }) }, ["repo"]);
      return { shown: page.violations.map(entry => entry.auditId), total: page.total, visits };
    };
    const before = steered();
    // 300 sessions of the repository, each with an audit in the checkout that found rule a at 11 and finished at 12,
    // and its steer's receipt at 13: `own` and those 300 are delivered and none is declined, 301 in all, and the newest
    // is the last of the 300 by audit id.
    writer.exec(`WITH RECURSIVE n(v) AS (SELECT 1 UNION ALL SELECT v + 1 FROM n WHERE v < 300)
      INSERT INTO sessions (session_id, host, repository_id, started_at, cwd, checkout_path)
        SELECT printf('steered-%03d', v), 'omp', 'repo', 7, '/w/sub', '/w/sub' FROM n;
      ${auditColumns} SELECT session_id, session_id, '/w/sub', 'repository', 'steer', 1, '[]', '[]', '[]', 11, 12, 'completed',
        json_array(json_object('ruleId', 'a', 'path', session_id || '.ts', 'code', 'x')), '[]' FROM sessions WHERE session_id LIKE 'steered-%';
      INSERT INTO events (session_id, event_id, kind, observed_at, payload_json)
        SELECT session_id, 'receipt', 'steering-delivered', 13, '{"ruleIds":["a"]}' FROM sessions WHERE session_id LIKE 'steered-%'`);
    const after = steered();
    expect([before.shown, before.total, after.shown, after.total]).toEqual([["own"], 1, ["steered-300"], 301]);
    expect(before.visits).toBeGreaterThan(0);
    expect(after.visits - before.visits).toBeLessThanOrEqual(4 * 300);
  });

  // A rule's History in a range, filtered by Steered or Declined, reads the receipts and notes of that range only: 300
  // sessions steered and noted before it, and 300 earlier receipts and notes of two sessions in it, add no row to what
  // it reads, and it shows what main's statement, which reads every receipt and note, shows. In the range, `recent`'s
  // audit finished before its receipt, so it was delivered; `declining`'s note after its receipt declines its audit. The
  // range starts inside one of the ten-minute intervals `steer_sessions` keeps, and both sessions' last ones are that one.
  it.each([["steered", ["recent"]], ["declined", ["declining"]]] as const)(
    "filters a rule's History by %s in a range without reading the receipts and notes before it", async (outcome, shown) => {
      const { writer, path } = await activityFixture();
      const since = 900_000;
      writer.exec(`INSERT INTO sessions (session_id, host, repository_id, started_at, cwd, checkout_path) VALUES
          ('recent', 'omp', 'repo', ${since + 1}, '/w/sub', '/w/sub'), ('declining', 'omp', 'repo', ${since + 1}, '/w/sub', '/w/sub');
        ${auditColumns} SELECT session_id, session_id, '/w/sub', 'repository', 'steer', 1, '[]', '[]', '[]', ${since + 2}, ${since + 3},
          'completed', json_array(json_object('ruleId', 'a', 'path', session_id || '.ts', 'code', 'x')), '[]' FROM sessions
          WHERE session_id IN ('recent', 'declining');
        INSERT INTO events (session_id, event_id, kind, observed_at, payload_json)
          SELECT session_id, 'receipt', 'steering-delivered', ${since + 4}, '{"ruleIds":["a"]}' FROM sessions WHERE session_id IN ('recent', 'declining');
        INSERT INTO steer_feedback (id, rule_id, session_id, repository_id, reason, rerail_version, recorded_at)
          VALUES ('declining', 'a', 'declining', 'repo', 'wrong', '1', ${since + 5})`);
      const audits = closeAfterTest(new SqliteAuditReader(path));
      const db = readerConnection(() => audits.workspaceRoots(["own"]));
      const visits: Record<string, number> = {};
      for (const table of ["events", "steer_feedback", "steer_sessions", "audit_claimants", "sessions"]) {
        visits[table] = 0;
        db.function(`visit_${table}`, () => visits[table] = (visits[table] ?? 0) + 1);
        db.exec(`CREATE TEMP VIEW ${table} AS SELECT rowid AS rowid, * FROM main.${table} WHERE visit_${table}()`);
      }
      const read = (query: ReturnType<typeof violationOutcomeQuery>) => {
        for (const table of Object.keys(visits)) visits[table] = 0;
        const page = audits.listViolationHistory({ since, ruleId: "a", ...query }, ["repo"]);
        return { shown: page.violations.map(entry => entry.auditId), total: page.total, visits: { ...visits } };
      };
      const ranged = violationOutcomeQuery({ outcome });
      const before = read(ranged);
      expect([before.shown, before.total]).toEqual([shown, 1]);
      writer.exec(`WITH RECURSIVE n(v) AS (SELECT 1 UNION ALL SELECT v + 1 FROM n WHERE v < 300)
          INSERT INTO sessions (session_id, host, repository_id, started_at, cwd, checkout_path)
          SELECT 'old-' || v, 'omp', 'repo', 1, '/w/sub', '/w/sub' FROM n;
        ${auditColumns} SELECT session_id, session_id, '/w/sub', 'repository', 'steer', 1, '[]', '[]', '[]', 2, 3, 'completed',
          json_array(json_object('ruleId', 'a', 'path', session_id || '.ts', 'code', 'x')), '[]' FROM sessions WHERE session_id LIKE 'old-%';
        INSERT INTO events (session_id, event_id, kind, observed_at, payload_json)
          SELECT session_id, 'receipt', 'steering-delivered', 4, '{"ruleIds":["a"]}' FROM sessions WHERE session_id LIKE 'old-%';
        INSERT INTO steer_feedback (id, rule_id, session_id, repository_id, reason, rerail_version, recorded_at)
          SELECT session_id, 'a', session_id, 'repo', 'wrong', '1', 5 FROM sessions WHERE session_id LIKE 'old-%';
        WITH RECURSIVE n(v) AS (SELECT 1 UNION ALL SELECT v + 1 FROM n WHERE v < 300)
          INSERT INTO events (session_id, event_id, kind, observed_at, payload_json)
          SELECT 'recent', 'earlier-' || v, 'steering-delivered', 4, '{"ruleIds":["a"]}' FROM n;
        WITH RECURSIVE n(v) AS (SELECT 1 UNION ALL SELECT v + 1 FROM n WHERE v < 300)
          INSERT INTO steer_feedback (id, rule_id, session_id, repository_id, reason, rerail_version, recorded_at)
          SELECT 'earlier-' || v, 'a', 'declining', 'repo', 'wrong', '1', 5 FROM n`);
      expect(read(ranged)).toEqual(before);
      // Main's statement: the same filter over every receipt and note, of any time.
      const { outcomeFilter } = ranged;
      if (outcomeFilter === undefined) throw new Error(`no ${outcome} filter`);
      const main = read({ outcomeFilter: (repositoryIds, query) => outcomeFilter(repositoryIds, { ...query, since: 0 }) });
      expect([main.shown, main.total]).toEqual([shown, 1]);
    },
  );

  // A repository with many worktrees asks for one of them. Each read is a reader's first, which reads the whole history.
  it("reads a checkout's rule activity without visiting the repository's audits in its other checkouts", async () => {
    const { writer, path } = await activityFixture();
    const read = () => {
      const audits = closeAfterTest(new SqliteAuditReader(path));
      const db = readerConnection(() => audits.workspaceRoots(["own"]));
      let visits = 0;
      db.function("visit_audit_scopes", () => ++visits);
      db.exec("CREATE TEMP VIEW audit_scopes AS SELECT rowid AS rowid, * FROM main.audit_scopes WHERE visit_audit_scopes()");
      return { activity: [...audits.ruleActivity(0, ["repo"], "/w/sub")], visits };
    };
    const before = read();
    expect(before.visits).toBeGreaterThan(0);
    writer.exec(`WITH RECURSIVE n(v) AS (SELECT 1 UNION ALL SELECT v + 1 FROM n WHERE v < 5)
      INSERT INTO audits (audit_id, session_id, workspace_root, scope, mode, revision, rule_provenance_json, paths_json,
        started_at, finished_at, status, violations_json, failures_json)
      SELECT 'second-' || v, 'sibling', '/w', 'repository', 'steer', 1, '[]', '[]', 7 + v, 8 + v, 'completed',
        '[{"ruleId":"a","path":"d.ts","code":"x"}]', '[]' FROM n`);
    expect(read()).toEqual(before);
    // An audit moved into the checkout counts there, and once removed it is neither counted nor read.
    writer.exec("UPDATE audits SET workspace_root = '/w/sub' WHERE audit_id = 'second-1'");
    expect(new Map(read().activity).get("a")).toMatchObject({ violations: 3, sessions: 3 });
    writer.exec("DELETE FROM audits WHERE audit_id = 'second-1'");
    expect(read()).toEqual(before);
  });

  // The dashboard asks for all-time activity at each refresh, while an agent audits and is steered in the scope, in a
  // session where it declined a steer before, as every steer asks it to note, and declines this one too. A read after
  // nothing, after an audit started with a finding, after it finished, after its steer reached the agent and after its
  // note costs the same however much history the scope holds, its notes included; the reads up to the audit's finish
  // cost the same however many audits the session claimed before, its own or another repository's ties.
  it.each([["a repository", 0], ["a checkout", 1], ["the whole machine", 2]] as const)(
    "reads %s's all-time rule activity again, after an audit, its finding, its steer and its note in a session with a note, without reading its history", async (_, index) => {
      const [scope, checkout] = ACTIVITY_SCOPES[index];
      const each = "WITH RECURSIVE n(v) AS (SELECT 1 UNION ALL SELECT v + 1 FROM n WHERE v < 300)";
      // Audited, steered and noted sessions of the checkout, each in an interval of its own, each audit claimed by its
      // session as the audit store writes a writer's audit.
      const older = `${each} INSERT INTO sessions (session_id, host, repository_id, started_at, cwd, checkout_path)
          SELECT 'older-' || v, 'omp', 'repo', v * 600000, '/w/sub', '/w/sub' FROM n;
        ${each} ${auditColumns} SELECT 'older-' || v, 'older-' || v, '/w/sub', 'repository', 'steer', 1, '[]', '[]', '[]',
          v * 600000 + 1, v * 600000 + 2, 'completed', json_array(json_object('ruleId', 'a', 'path', v || '.ts', 'code', 'x')), '[]' FROM n;
        ${each} INSERT INTO audit_claimants (audit_id, session_id) SELECT 'older-' || v, 'older-' || v FROM n;
        ${each} INSERT INTO events (session_id, event_id, kind, observed_at, payload_json)
          SELECT 'older-' || v, 'receipt', 'steering-delivered', v * 600000 + 3, '{"ruleIds":["a"]}' FROM n;
        ${each} INSERT INTO steer_feedback (id, rule_id, session_id, repository_id, reason, rerail_version, recorded_at)
          SELECT 'older-' || v, 'a', 'older-' || v, 'repo', 'wrong', '1', v * 600000 + 4 FROM n`;
      // The noted session's own earlier audits, claimed and steered, and another repository's ties it claimed.
      const claimed = `${each} ${auditColumns} SELECT 'earlier-' || v, 'claimant', '/w/sub', 'repository', 'steer', 1, '[]', '[]', '[]',
          3, 4, 'completed', json_array(json_object('ruleId', 'a', 'path', 'e' || v || '.ts', 'code', 'x')), '[]' FROM n;
        ${each} INSERT INTO audit_claimants (audit_id, session_id) SELECT 'earlier-' || v, 'claimant' FROM n;
        ${each} INSERT INTO events (session_id, event_id, kind, observed_at, payload_json)
          SELECT 'claimant', 'earlier-' || v, 'steering-delivered', 4, '{"ruleIds":["a"]}' FROM n`;
      const claimedElsewhere = `${each} INSERT INTO audits (audit_id, session_id, repository_id, attribution, workspace_root, scope,
          mode, revision, rule_provenance_json, paths_json, started_at, finished_at, status, violations_json, failures_json)
          SELECT 'away-' || v, NULL, 'other', 'tie', '/o', 'repository', 'steer', 1, '[]', '[]', 3, 4, 'completed',
            json_array(json_object('ruleId', 'a', 'path', 'o' || v || '.ts', 'code', 'x')), '[]' FROM n;
        ${each} INSERT INTO audit_claimants (audit_id, session_id) SELECT 'away-' || v, 'claimant' FROM n`;
      const note = `INSERT INTO steer_feedback (id, rule_id, session_id, repository_id, reason, rerail_version, recorded_at)
        VALUES ('declined', 'a', 'claimant', 'repo', 'wrong', '1', 16)`;
      const secondRead = async (history: string) => {
        const { reader, writer, path } = await activityFixture();
        const audits = closeAfterTest(new SqliteAuditReader(path));
        writer.exec(history);
        // A view cannot take the INDEXED BY the machine's read names on audit_violations; its rollup rows lead it.
        const tables = ["sessions", "session_checkouts", "steer_sessions", "events", "steer_feedback", "audit_scopes", "audits",
          "audit_claimants", "rule_violation_rollup", "audit_rule_set_uses", "repository_session_totals", "checkout_session_totals",
          "session_totals", ...(index === 2 ? [] : ["audit_violations"])];
        let visits: Record<string, number> = {};
        for (const db of [readerConnection(() => reader.session("root")), readerConnection(() => audits.workspaceRoots(["own"]))]) {
          for (const table of tables) {
            db.function(`visit_${table}`, () => visits[table] = (visits[table] ?? 0) + 1);
            db.exec(`CREATE TEMP VIEW ${table} AS SELECT rowid AS rowid, * FROM main.${table} WHERE visit_${table}()`);
          }
        }
        const read = () => allTimeActivity(reader, audits, [ACTIVITY_SCOPES[index]])[0];
        // The figures from 1, which every row is after, read as a range is.
        const fresh = () => allTimeActivity(closeAfterTest(new SqliteSessionReader(path)), closeAfterTest(new SqliteAuditReader(path)),
          [ACTIVITY_SCOPES[index]], 1)[0];
        const counted = (write: string) => {
          writer.exec(write);
          visits = {};
          const answer = read();
          const seen = visits;
          expect(answer).toEqual(fresh());
          return seen;
        };
        read();
        return [counted(""), counted(runningAudit("claimant")), counted(FINISHED_AUDIT), counted(agentSteer("claimant")), counted(note)];
      };
      const none = await secondRead("");
      expect(none[2]?.audits).toBeGreaterThan(0);
      expect(await secondRead(older)).toEqual(none);
      for (const [name, history] of [["claimed", claimed], ["claimed elsewhere", claimedElsewhere]] as const) {
        expect((await secondRead(history)).slice(0, 3), name).toEqual(none.slice(0, 3));
      }
    },
  );

  // Each write that changes what the dashboard's all-time request reports, made on another connection to a reader that
  // kept its answer after `setup` while an agent's audit ran, and read it again after its steer and its finish: the row
  // the write changes is below the boundary the reader moved up. Each answer equals the figures from 1, which every row
  // of the history is after, read as a range is.
  const tieClaim = "INSERT INTO audit_claimants (audit_id, session_id) VALUES ('tie', 'root')";
  const plainAudit = `${auditColumns} VALUES ('plain', 'root', '/w/sub', 'repository', 'steer', 1,
    '[{"ruleId":"a","revision":1}]', '[]', '[]', 11, 12, 'completed', '[]', '[]')`;
  // A tie whose one finding names no rule: of its claimants, only a checkout's sessions with a violation count them.
  const rulelessTie = `INSERT INTO audits (audit_id, session_id, repository_id, attribution, workspace_root, scope, mode, revision,
    rule_provenance_json, paths_json, started_at, finished_at, status, violations_json, failures_json)
    VALUES ('ruleless', NULL, 'repo', 'tie', '/w/sub', 'repository', 'steer', 1, '[]', '[]', 11, 12, 'completed',
      '[{"path":"n.ts","code":"x"}]', '[]')`;
  // A repository's own check: no rule set use, a finding no agent's audit found.
  const unattributedAudit = `INSERT INTO audits (audit_id, session_id, repository_id, attribution, workspace_root, scope, mode, revision,
    rule_provenance_json, paths_json, started_at, finished_at, status, violations_json, failures_json)
    VALUES ('unattributed', NULL, 'repo', 'unattributed', '/w/sub', 'repository', 'log', 1, '[]', '[]', 11, 12, 'completed',
      '[{"ruleId":"a","path":"u.ts","code":"x"}]', '[]')`;
  // A tie of `repository` that runs with no finding yet, then finishes with a finding dated before the note.
  const tieRunning = (id: string, repository: string) => `INSERT INTO audits (audit_id, session_id, repository_id, attribution,
    workspace_root, scope, mode, revision, rule_provenance_json, paths_json, started_at, finished_at, status, violations_json, failures_json)
    VALUES ('${id}', NULL, '${repository}', 'tie', '/w/sub', 'repository', 'steer', 1, '[]', '[]', 9, NULL, 'running', '[]', '[]')`;
  const tieFinished = (id: string) => `UPDATE audits SET status = 'completed', finished_at = 9,
    violations_json = '[{"ruleId":"a","path":"${id}.ts","code":"x"}]' WHERE audit_id = '${id}'`;
  it.each([
    ["an audit moves to another checkout", "", "UPDATE audits SET workspace_root = '/w' WHERE audit_id = 'own'"],
    ["an audit moves to another repository", "", "UPDATE audits SET repository_id = 'other' WHERE audit_id = 'tie'"],
    ["an audit finishes after its steer", "", "UPDATE audits SET finished_at = 20 WHERE audit_id = 'tie'"],
    ["a finding is added", "", `UPDATE audits SET violations_json = '[{"ruleId":"a","path":"a.ts","code":"x"},{"ruleId":"a","path":"c.ts","code":"x"}]'
      WHERE audit_id = 'own'`],
    ["a finding is removed", "", "UPDATE audits SET violations_json = '[]' WHERE audit_id = 'own'"],
    ["an audit with no finding comes", "", plainAudit],
    ["an audit with no finding goes", plainAudit, "DELETE FROM audits WHERE audit_id = 'plain'"],
    ["an unattributed audit goes", unattributedAudit, "DELETE FROM audits WHERE audit_id = 'unattributed'"],
    ["a note is added", "", `INSERT INTO steer_feedback (id, rule_id, session_id, repository_id, reason, rerail_version, recorded_at)
      VALUES ('second', 'a', 'owner', 'repo', 'wrong', '1', 11)`],
    ["a note moves to another session", "", "UPDATE steer_feedback SET session_id = 'sibling' WHERE id = 'note'"],
    ["a note is removed", "", "DELETE FROM steer_feedback WHERE id = 'note'"],
    // The newest note goes, which moves another repository's stamps only, and the next note written takes its rowid.
    ["a note takes the rowid of another repository's note removed", `INSERT INTO steer_feedback (id, rule_id, session_id,
      repository_id, reason, rerail_version, recorded_at) VALUES ('elsewhere', 'a', 'other', 'other', 'wrong', '1', 12)`,
    `DELETE FROM steer_feedback WHERE id = 'elsewhere'; INSERT INTO steer_feedback (id, rule_id, session_id, repository_id, reason,
      rerail_version, recorded_at) VALUES ('second', 'a', 'owner', 'repo', 'wrong', '1', 11)`],
    ["a claim is added", "", tieClaim],
    ["a claim moves to another repository's session", tieClaim, "UPDATE audit_claimants SET session_id = 'other' WHERE session_id = 'root'"],
    ["a claim is withdrawn", tieClaim, "DELETE FROM audit_claimants WHERE session_id = 'root'"],
    ["a claim takes its session into the checkout", rulelessTie, "INSERT INTO audit_claimants (audit_id, session_id) VALUES ('ruleless', 'sibling')"],
    ["a claim's withdrawal takes its session out of the checkout", `${rulelessTie}; INSERT INTO audit_claimants (audit_id, session_id)
      VALUES ('ruleless', 'sibling')`, "DELETE FROM audit_claimants WHERE audit_id = 'ruleless'"],
    ["an audit recorded late takes the place of a note's", "", `${auditColumns} VALUES ('late', 'claimant', '/w/sub', 'repository',
      'steer', 1, '[]', '[]', '[]', 9, 9, 'completed', '[{"ruleId":"a","path":"late.ts","code":"x"},{"ruleId":"a","path":"later.ts","code":"x"}]',
      '[]')`],
    ["an audit recorded late in the noted session's own checkout takes the place of its note", "", `${auditColumns} VALUES ('late',
      'claimant', '/else', 'repository', 'steer', 1, '[]', '[]', '[]', 9, 9, 'completed', '[{"ruleId":"a","path":"late.ts","code":"x"}]', '[]')`],
    ["another repository's tie the noted session claimed while it ran finishes before its note", `${tieRunning("away", "other")};
      INSERT INTO audit_claimants (audit_id, session_id) VALUES ('away', 'claimant')`, tieFinished("away")],
    ["a receipt comes to a session that claimed a declined tie", tieClaim, `INSERT INTO events (session_id, event_id, kind, observed_at,
      payload_json) VALUES ('root', 'third', 'steering-delivered', 12, '{"ruleIds":["a"]}')`],
    ["a receipt delivers a tie its session claimed that finished after its last receipt", `INSERT INTO audits (audit_id, session_id,
      repository_id, attribution, workspace_root, scope, mode, revision, rule_provenance_json, paths_json, started_at, finished_at, status,
      violations_json, failures_json) VALUES ('later', NULL, 'repo', 'tie', '/w/sub', 'repository', 'steer', 1, '[]', '[]', 11, 12,
      'completed', '[{"ruleId":"a","path":"later.ts","code":"x"}]', '[]'); INSERT INTO audit_claimants (audit_id, session_id) VALUES ('later', 'root')`,
    `INSERT INTO events (session_id, event_id, kind, observed_at, payload_json) VALUES ('root', 'third', 'steering-delivered', 13, '{"ruleIds":["a"]}')`],
    ["a receipt comes in its session's interval", "", `INSERT INTO events (session_id, event_id, kind, observed_at, payload_json)
      VALUES ('root', 'second', 'steering-delivered', 11, '{"ruleIds":["a"]}')`],
    ["a receipt places a note on another repository's tie", "", `${tieRunning("away", "other")};
      INSERT INTO audit_claimants (audit_id, session_id) VALUES ('away', 'claimant'); ${tieFinished("away")};
      INSERT INTO events (session_id, event_id, kind, observed_at, payload_json) VALUES ('claimant', 'third', 'steering-delivered', 10, '{"ruleIds":["a"]}')`],
    // The noted session's audit finished after its receipt before the note; a receipt dated at the note places it there.
    ["a receipt dated at its note places it on an audit that finished after the receipt before", `${auditColumns} VALUES ('placed',
      'claimant', '/w/sub', 'repository', 'steer', 1, '[]', '[]', '[]', 9, 10, 'completed',
      '[{"ruleId":"a","path":"placed.ts","code":"x"},{"ruleId":"a","path":"placed-too.ts","code":"x"}]', '[]')`, `INSERT INTO events (session_id, event_id, kind, observed_at, payload_json) VALUES ('claimant', 'third', 'steering-delivered',
      10, '{"ruleIds":["a"]}')`],
    ["a tie that another repository's noted session claimed finishes", `INSERT INTO steer_feedback (id, rule_id, session_id, repository_id, reason,
      rerail_version, recorded_at) VALUES ('elsewhere', 'a', 'other', 'other', 'wrong', '1', 12)`, `${tieRunning("shared", "repo")};
      INSERT INTO audit_claimants (audit_id, session_id) VALUES ('shared', 'other'); ${tieFinished("shared")}`],
    ["a receipt is scrubbed", "", `UPDATE events SET payload_json = '{"ruleIds":["a","b"]}' WHERE session_id = 'root' AND kind = 'steering-delivered'`],
    ["a receipt is dated before its audit finished", "", "UPDATE events SET observed_at = 5 WHERE session_id = 'owner' AND kind = 'steering-delivered'"],
    ["a receipt is removed", "", "DELETE FROM events WHERE session_id = 'root' AND kind = 'steering-delivered'"],
    // `rerail reset`'s writes for a session that steered, noted and claimed a tie: its history, then its row.
    ["a session that steered and noted is deleted", "", `DELETE FROM events WHERE session_id = 'claimant';
      DELETE FROM steer_feedback WHERE session_id = 'claimant'; DELETE FROM sessions WHERE session_id = 'claimant'`],
    ["a session moves to another repository", "", "UPDATE sessions SET repository_id = 'other' WHERE session_id = 'claimant'"],
    ["a session leaves the checkout", "", "UPDATE sessions SET checkout_path = '/w' WHERE session_id = 'root'"],
    // A session with no recorded root belongs to every checkout its folder is in, down to the deepest one registered.
    ["a checkout is registered inside the checkout, where a session with no recorded root works", `INSERT INTO sessions (session_id,
      host, repository_id, started_at, cwd) VALUES ('nested', 'omp', 'repo', 11, '/w/sub/deep');
      INSERT INTO events (session_id, event_id, kind, observed_at, payload_json) VALUES ('nested', 'receipt', 'steering-delivered', 11,
        '{"ruleIds":["a"]}')`, "INSERT INTO checkouts (checkout_path, repository_key, clone_id, created_at, last_seen_at) VALUES ('/w/sub/deep', 'repo', 'd', 0, 0)"],
  ])("keeps the all-time rule activity until %s, then reads it as a fresh reader does", async (_, setup, write) => {
    const { reader, writer, path } = await activityFixture();
    writer.exec(`${setup}; ${RUNNING_AUDIT}`);
    const audits = closeAfterTest(new SqliteAuditReader(path));
    const ranged = () => allTimeActivity(closeAfterTest(new SqliteSessionReader(path)), closeAfterTest(new SqliteAuditReader(path)), ACTIVITY_SCOPES, 1);
    expect(allTimeActivity(reader, audits)).toEqual(ranged());
    writer.exec(AGENT_STEER);
    expect(allTimeActivity(reader, audits)).toEqual(ranged());
    writer.exec(FINISHED_AUDIT);
    const before = allTimeActivity(reader, audits);
    expect(before).toEqual(ranged());
    writer.exec(write);
    const fresh = allTimeActivity(closeAfterTest(new SqliteSessionReader(path)), closeAfterTest(new SqliteAuditReader(path)));
    expect(fresh).not.toEqual(before);
    expect(allTimeActivity(reader, audits)).toEqual(fresh);
    expect(fresh).toEqual(ranged());
  });

  // A violation found again over several refreshes counts once: Log only while every finding of it was, and
  // unattributed while no agent's audit found it, kept or still running, as the figures from 1 count it.
  it("joins a violation's findings across refreshes as a read of its range does", async () => {
    const { reader, writer, path } = await activityFixture();
    const audits = closeAfterTest(new SqliteAuditReader(path));
    const audit = (id: string, owner: string, mode: string, file: string, status = "completed") => `INSERT INTO audits (audit_id,
      session_id, repository_id, attribution, workspace_root, scope, mode, revision, rule_revisions_json, rule_provenance_json,
      paths_json, started_at, finished_at, status, violations_json, failures_json) VALUES ('${id}', ${owner === "" ? "NULL" : `'${owner}'`},
      ${owner === "" ? "'repo', 'unattributed'" : "NULL, NULL"}, '/w/sub', 'repository', '${mode}', 1, '[{"ruleId":"a","revision":1}]', '[]', '[]',
      11, ${status === "running" ? "NULL" : "12"}, '${status}', '[{"ruleId":"a","path":"${file}","code":"x"}]', '[]')`;
    const read = () => allTimeActivity(reader, audits);
    const ranged = () => allTimeActivity(closeAfterTest(new SqliteSessionReader(path)), closeAfterTest(new SqliteAuditReader(path)), ACTIVITY_SCOPES, 1);
    read();
    for (const write of [
      `${audit("logged", "root", "log", "x.ts")}; ${audit("checked", "", "log", "y.ts")}`,
      `${audit("steered", "root", "steer", "x.ts", "running")}; ${audit("found", "root", "steer", "y.ts", "running")}`,
      "UPDATE audits SET status = 'completed', finished_at = 12 WHERE audit_id IN ('steered', 'found')",
      `${audit("again", "root", "log", "x.ts")}; ${audit("rechecked", "", "log", "y.ts")}`,
      `${audit("last-x", "root", "steer", "x.ts", "running")}; ${audit("last-y", "root", "steer", "y.ts", "running")}`,
    ]) {
      writer.exec(write);
      expect(read(), write).toEqual(ranged());
    }
  });

  // Each session that claimed a tie while it ran is steered for it once it finishes; one of another repository counts
  // only in its own.
  it("counts a tie's deliveries for the sessions that claimed it while it ran", async () => {
    const { reader, writer, path } = await activityFixture();
    const audits = closeAfterTest(new SqliteAuditReader(path));
    const read = () => allTimeActivity(reader, audits);
    const ranged = () => allTimeActivity(closeAfterTest(new SqliteSessionReader(path)), closeAfterTest(new SqliteAuditReader(path)), ACTIVITY_SCOPES, 1);
    read();
    const tie = (id: string) => `INSERT INTO audits (audit_id, session_id, repository_id, attribution, workspace_root, scope, mode,
      revision, rule_revisions_json, rule_provenance_json, paths_json, started_at, finished_at, status, violations_json, failures_json)
      VALUES ('${id}', NULL, 'repo', 'tie', '/w/sub', 'repository', 'steer', 1, '[{"ruleId":"a","revision":1}]', '[]', '[]', 13, NULL,
        'running', '[{"ruleId":"a","path":"${id}.ts","code":"x"}]', '[]')`;
    for (const write of [
      `${tie("shared")}; ${tie("elsewhere")};
        INSERT INTO audit_claimants (audit_id, session_id) VALUES ('shared', 'fallback'), ('elsewhere', 'other')`,
      `INSERT INTO events (session_id, event_id, kind, observed_at, payload_json)
        SELECT session_id, 'shared', 'steering-delivered', 15, '{"ruleIds":["a"]}' FROM sessions WHERE session_id IN ('fallback', 'other')`,
      "UPDATE audits SET status = 'completed', finished_at = 14 WHERE audit_id IN ('shared', 'elsewhere')",
    ]) {
      writer.exec(write);
      expect(read(), write).toEqual(ranged());
    }
  });

  // A VACUUM may number an audit again: one written after it can take a rowid at or under the newest a reader read.
  it("reads an audit written after the audits are numbered again", async () => {
    const { reader, writer, path } = await activityFixture();
    const audits = closeAfterTest(new SqliteAuditReader(path));
    const finished = (id: string, file: string) => `${auditColumns} VALUES ('${id}', 'root', '/w/sub', 'repository', 'steer', 1,
      '[{"ruleId":"a","revision":1}]', '[]', '[]', 11, 12, 'completed', '[{"ruleId":"a","path":"${file}","code":"x"}]', '[]')`;
    writer.exec(`${finished("gap", "gap.ts")}; ${finished("newest", "newest.ts")}; DELETE FROM audits WHERE audit_id = 'gap'`);
    allTimeActivity(reader, audits);
    writer.exec(`UPDATE audits SET rowid = rowid - 1 WHERE audit_id = 'newest'; ${finished("later", "later.ts")}`);
    expect(allTimeActivity(reader, audits)).toEqual(allTimeActivity(closeAfterTest(new SqliteSessionReader(path)),
      closeAfterTest(new SqliteAuditReader(path)), ACTIVITY_SCOPES, 1));
  });

  // An audit can be recorded before its session and outlive it: it counts in its repository while its session is there.
  it("counts an audit in its repository's all-time activity while its session is there", async () => {
    const { writer, path } = await activityFixture();
    const audits = closeAfterTest(new SqliteAuditReader(path));
    const rule = () => audits.ruleActivity(0, ["repo"]).get("a");
    expect(rule()).toMatchObject({ violations: 2, sessions: 2 });
    writer.exec(`${auditColumns} VALUES ('late', 'late', '/w/sub', 'repository', 'steer', 1, '[]', '[]', '[]', 7, 8, 'completed',
      '[{"ruleId":"a","path":"d.ts","code":"x"}]', '[]')`);
    expect(rule()).toMatchObject({ violations: 2, sessions: 2 });
    writer.exec("INSERT INTO sessions (session_id, host, repository_id, started_at, cwd, checkout_path) VALUES ('late', 'omp', 'repo', 7, '/w/sub', '/w/sub')");
    expect(rule()).toMatchObject({ violations: 3, sessions: 3 });
    writer.exec("DELETE FROM sessions WHERE session_id = 'late'");
    expect(rule()).toMatchObject({ violations: 2, sessions: 2 });
  });

  async function pageFixture() {
    const { store, reader, session, path, repositoryId } = await hudFixture("recent");
    store.openSession(session, 1);
    store.recordSteer(session, "sent", ["a", "b"]);
    const writer = closeAfterTest(new Database(path));
    // Move the session before it claims an audit so a location refresh cannot repair a missed claim.
    writer.exec(`UPDATE events SET observed_at = 600000 WHERE session_id = 'recent';
      UPDATE sessions SET checkout_path = '/selected' WHERE session_id = 'recent'`);
    writer.exec(`INSERT INTO audits (audit_id, session_id, workspace_root, scope, mode, revision, rule_revisions_json,
      rule_provenance_json, paths_json, started_at, finished_at, status, violations_json, failures_json)
      VALUES ('check', 'recent', '/workspace', 'repository', 'steer', 1, '[]', '[]', '[]', 1, 2, 'completed',
        '[{"ruleId":"a","path":"a.ts","code":"x"}]', '[]');
      INSERT INTO audits (audit_id, repository_id, attribution, workspace_root, scope, mode, revision,
        rule_provenance_json, paths_json, started_at, finished_at, status, violations_json, failures_json)
        VALUES ('tie', 'alias', 'tie', '/claimed', 'repository', 'steer', 1, '[]', '[]', 1, 2, 'completed',
          '[{"ruleId":"b","path":"b.ts","code":"x"}]', '[]');
      INSERT INTO audit_claimants (audit_id, session_id) VALUES ('tie', 'recent')`);
    return { reader, writer, store, session, repositoryId };
  }

  it("refreshes a session page from its intervals alone, without recounting its history", async () => {
    const { reader, writer, store, session, repositoryId } = await pageFixture();
    const db = readerConnection(() => reader.sessionPage({ limit: 1 }));
    const reads = { sessions: 0, session_checkouts: 0, events: 0, audit_violations: 0 };
    for (const table of ["sessions", "session_checkouts", "events", "audit_violations"] as const) {
      db.function(`visit_${table}`, () => ++reads[table]);
      db.exec(`CREATE TEMP VIEW ${table} AS SELECT rowid AS rowid, * FROM main.${table} WHERE visit_${table}()`);
    }
    for (let i = 2; i <= 9; i++) store.openSession({ ...session, sessionId: `old-${i}` }, i);
    // Eight members in the first interval, beside one session of the repository outside the checkout and another
    // repository's session in it.
    writer.exec(`UPDATE sessions SET checkout_path = '/selected' WHERE session_id <> 'old-9';
      INSERT INTO sessions (session_id, host, cwd, checkout_path, repository_id, started_at)
        VALUES ('across', 'omp', '/selected', '/selected', 'elsewhere', 9)`);
    store.append({ sessionId: session.sessionId, eventId: "next", kind: "turn-end", observedAt: 10, payload: {} });
    expect(reader.session(session.sessionId)?.eventCount).toBe(2);
    const queries = [
      [undefined, { limit: 1 }, 10, 2], [[repositoryId], { limit: 1 }, 9, 1],
      [[repositoryId], { limit: 2, checkout: "/selected" }, 8, 0],
      [[repositoryId], { limit: 2, checkout: "/selected", since: 0 }, 8, 0],
      [[repositoryId, "alias"], { limit: 1 }, 9, 2], [[repositoryId, "alias"], { limit: 1, since: 0 }, 9, 2],
    ] as const;
    const refresh = () => queries.map(([scope, query]) => {
      reader.sessionPage(query, scope);
      reads.sessions = reads.session_checkouts = reads.events = reads.audit_violations = 0;
      return { page: reader.sessionPage(query, scope), reads: { ...reads } };
    });
    const before = refresh();
    for (const [n, [scope, query, total, deliveredViolations]] of queries.entries()) {
      const { page, reads: read } = before[n]!;
      expect(page.total).toBe(total);
      expect(page.sessions[0]).toMatchObject({ sessionId: "recent", lastEventAt: 10, eventCount: 2, steers: 2, deliveredViolations });
      // The violation counts are kept.
      expect.soft(read.audit_violations, JSON.stringify([scope, query])).toBe(0);
      if ("checkout" in query) {
        expect(page.sessions.map(s => s.sessionId)).toEqual(["recent", "old-8"]);
        const next = reader.sessionPage({ ...query, cursor: page.nextCursor ?? "" }, scope);
        expect(next.sessions.map(s => s.sessionId)).toEqual(["old-7", "old-6"]);
      }
    }
    // Sessions of an older interval, in the repository and the checkout, add no read.
    writer.exec(`WITH RECURSIVE n(v) AS (SELECT 1 UNION ALL SELECT v + 1 FROM n WHERE v < 20)
      INSERT INTO sessions (session_id, host, cwd, checkout_path, repository_id, started_at)
      SELECT 'older-' || v, 'omp', '/selected', '/selected', '${repositoryId}', v - 600000 FROM n`);
    expect(refresh().map(({ reads: read }) => read)).toEqual(before.map(({ reads: read }) => read));
  });

  it("refreshes cached deliveries after a scrub on another connection", async () => {
    const { reader, writer, repositoryId } = await pageFixture();
    const row = () => reader.sessionPage({ limit: 1 }, [repositoryId, "alias"]).sessions[0];
    expect(row()).toMatchObject({ steers: 2, deliveredViolations: 2 });
    writer.exec(`UPDATE events SET payload_json = '{}' WHERE kind = 'steering-delivered'`);
    expect(row()).toMatchObject({ steers: 1, violationCount: 2, deliveredViolations: 0 });
  });

  it("moves the checkout total when a later event falls in an earlier interval", async () => {
    const { reader, writer, store, session, repositoryId } = await pageFixture();
    const page = () => reader.sessionPage({ limit: 1, checkout: "/selected", since: 600_000 }, [repositoryId]);
    expect(page().total).toBe(1);
    expect(reader.sessionCount(600_000, [repositoryId], "/selected")).toBe(0);
    store.append({ sessionId: session.sessionId, eventId: "next", kind: "turn-end", observedAt: 10, payload: {} });
    expect(page().total).toBe(0);
    // An update that dates the newest event later moves the session back.
    writer.exec("UPDATE events SET observed_at = 600000 WHERE event_id = 'next'");
    expect(page().total).toBe(1);
  });

  it("counts only the rest of the first checkout interval and all later intervals", async () => {
    const { path, reader } = await hudFixture("at");
    const writer = closeAfterTest(openRerailDatabase(path).$client);
    writer.exec(`INSERT INTO sessions (session_id, host, cwd, checkout_path, repository_id, started_at) VALUES
      ('before', 'omp', '/w', '/w', 'repo', 99), ('at', 'omp', '/w', '/w', 'repo', 100),
      ('after', 'omp', '/w', '/w', 'repo', 101), ('next', 'omp', '/w', '/w', 'repo', 600000),
      ('other', 'omp', '/w', '/w', 'other', 101)`);
    expect(reader.sessionPage({ checkout: "/w", since: 100, limit: 1 }, ["repo"]).total).toBe(3);
    const db = readerConnection(() => reader.session("at"));
    let members = 0;
    db.function("visit_members", () => ++members);
    db.exec("CREATE TEMP VIEW session_checkouts AS SELECT rowid AS rowid, * FROM main.session_checkouts WHERE visit_members()");
    const started = () => {
      members = 0;
      expect(reader.sessionCount(100, ["repo"], "/w")).toBe(3);
      return members;
    };
    const read = started();
    expect(read).toBeGreaterThan(0);
    // Sessions that started before the cutoff are not read to count the ones after it.
    writer.exec(`INSERT INTO sessions (session_id, host, cwd, checkout_path, repository_id, started_at) VALUES
      ('old-1', 'omp', '/w', '/w', 'repo', 1), ('old-2', 'omp', '/w', '/w', 'repo', 2)`);
    expect(started()).toBe(read);
  });

  it("includes a session in the checkout of a repository audit it claims", async () => {
    const { reader } = await pageFixture();
    expect(reader.sessionPage({ limit: 1, checkout: "/claimed" })).toMatchObject({ total: 1, sessions: [{ sessionId: "recent" }] });
  });

  it("removes the claimed checkout when the repository audit is deleted", async () => {
    const { reader, writer } = await pageFixture();
    const claimed = { limit: 1, checkout: "/claimed" };
    expect(reader.sessionPage(claimed).total).toBe(1);
    writer.exec("DELETE FROM audits WHERE audit_id = 'tie'");
    expect(reader.sessionPage(claimed).total).toBe(0);
    expect(reader.sessionCount(0, undefined, claimed.checkout)).toBe(0);
  });

  it("refreshes shared findings, claims, audit finishes and feedback, written or changed, on an open page", async () => {
    const { store, reader, session, path, repositoryId } = await hudFixture("mine");
    store.openSession(session, 1);
    store.recordSteer(session, "sent", ["a"]);
    const writer = closeAfterTest(new Database(path));
    writer.exec(`INSERT INTO audits (audit_id, repository_id, attribution, workspace_root, scope, mode, revision,
      rule_provenance_json, paths_json, started_at, status, violations_json, failures_json)
      VALUES ('check', 'hud-repository', 'tie', '/workspace', 'repository', 'steer', 1, '[]', '[]', 1, 'running', '[]', '[]');
      INSERT INTO audit_claimants (audit_id, session_id) VALUES ('check', 'mine')`);
    const page = (source: SqliteSessionReader) => source.sessionPage({ limit: 1 }, [repositoryId]).sessions[0];
    expect(page(reader)?.violationCount).toBe(0);
    for (const [write, expected] of [
      [`UPDATE audits SET violations_json = '[{"ruleId":"a","path":"a.ts","code":"x"}]'`, { violationCount: 1 }],
      ["INSERT INTO audit_claimants (audit_id, session_id) VALUES ('check', 'other')", { sharedViolations: 1 }],
      ["UPDATE audits SET finished_at = 2, status = 'completed'", { deliveredViolations: 1 }],
      [`INSERT INTO steer_feedback (id, rule_id, session_id, repository_id, reason, rerail_version, recorded_at)
        VALUES ('note', 'a', 'mine', 'hud-repository', 'wrong', '1', 3)`, { declinedViolations: 1 }],
      ["UPDATE steer_feedback SET recorded_at = 0", { declinedViolations: 0 }],
      ["UPDATE steer_feedback SET recorded_at = 3", { declinedViolations: 1 }],
      ["DELETE FROM steer_feedback", { declinedViolations: 0 }],
      ["UPDATE audit_claimants SET session_id = 'mine', agent_id = 'second' WHERE session_id = 'other'", { sharedViolations: 0 }],
      ["UPDATE audit_claimants SET session_id = 'other', agent_id = '' WHERE agent_id = 'second'", { sharedViolations: 1 }],
      ["DELETE FROM audit_claimants WHERE session_id = 'other'", { sharedViolations: 0 }],
      ["UPDATE audits SET finished_at = 4000000000000", { deliveredViolations: 0 }],
      // A receipt writes no session row: the page tells it by the session's newest receipt.
      [`INSERT INTO events (session_id, event_id, kind, observed_at, payload_json)
        VALUES ('mine', 'later', 'steering-delivered', 4000000000001, '{"ruleIds":["a"]}')`, { steers: 2, deliveredViolations: 1 }],
      ["UPDATE audits SET violations_json = '[]'", { violationCount: 0 }],
    ] as const) {
      writer.exec(write);
      const refreshed = page(reader);
      expect(refreshed, write).toMatchObject(expected);
      expect(refreshed).toEqual(page(closeAfterTest(new SqliteSessionReader(path))));
    }
  });

  it("pages sessions with when each last recorded an event, null for one with none", async () => {
    await temporaryDirectory();
    const path = defaultRerailDatabasePath();
    const store = closeAfterTest(new SqliteSessionStore(path, { repositoryId: "alpha" }));
    store.openSession({ host: "omp", sessionId: "busy", cwd: "/w" }, 100);
    store.append({ sessionId: "busy", eventId: "a", kind: "user-prompt", observedAt: 110, payload: {} });
    store.append({ sessionId: "busy", eventId: "b", kind: "turn-end", observedAt: 150, payload: {} });
    store.openSession({ host: "omp", sessionId: "quiet", cwd: "/w" }, 90);
    const reader = closeAfterTest(new SqliteSessionReader(path));
    expect(reader.sessionPage({ limit: 50 }).sessions.map(({ sessionId, lastEventAt, steeredViolations }) => ({ sessionId, lastEventAt, steeredViolations })))
      .toEqual([
        { sessionId: "busy", lastEventAt: 150, steeredViolations: 0 },
        { sessionId: "quiet", lastEventAt: null, steeredViolations: 0 },
      ]);
  });

  it("pages and counts sessions by last activity, so one started long ago and still running is among today's", async () => {
    await temporaryDirectory();
    const path = defaultRerailDatabasePath();
    const store = closeAfterTest(new SqliteSessionStore(path, { repositoryId: "alpha" }));
    // Started first, active last: five days of work, the newest event today.
    store.openSession({ host: "omp", sessionId: "long", cwd: "/w" }, 100);
    store.append({ sessionId: "long", eventId: "a", kind: "user-prompt", observedAt: 105, payload: {} });
    store.openSession({ host: "omp", sessionId: "short", cwd: "/w" }, 300);
    store.append({ sessionId: "short", eventId: "a", kind: "user-prompt", observedAt: 310, payload: {} });
    store.closeSession("short", 320);
    // Ended with no event: its end is when it was last active.
    store.openSession({ host: "omp", sessionId: "ended", cwd: "/w" }, 200);
    store.closeSession("ended", 330);
    store.openSession({ host: "omp", sessionId: "unheard", cwd: "/w" }, 250);
    store.append({ sessionId: "long", eventId: "b", kind: "turn-end", observedAt: 500, payload: {} });
    const reader = closeAfterTest(new SqliteSessionReader(path));

    const pages: string[][] = [];
    let cursor: string | undefined;
    do {
      const page = reader.sessionPage({ limit: 1, ...(cursor === undefined ? {} : { cursor }) });
      pages.push(page.sessions.map(session => session.sessionId));
      cursor = page.nextCursor ?? undefined;
    } while (cursor !== undefined);
    expect(pages).toEqual([["long"], ["ended"], ["short"], ["unheard"]]);
    // A cursor of the start order an older daemon handed out is refused, not read as a last activity.
    const startOrderCursor = Buffer.from(JSON.stringify([300, "short"])).toString("base64url");
    expect(() => reader.sessionPage({ limit: 1, cursor: startOrderCursor })).toThrow("cursor is not a page cursor from this listing");

    // `since` keeps the sessions active since then, however long ago they started.
    expect(reader.sessionPage({ since: 400, limit: 50 })).toMatchObject({ sessions: [{ sessionId: "long", startedAt: 100, lastEventAt: 500 }], total: 1 });
    // A session's newest event dates it before its end, as the dashboard's row does: `short` was last active at 310.
    expect(reader.sessionPage({ since: 311, limit: 50 }).sessions.map(session => session.sessionId)).toEqual(["long", "ended"]);
    expect(reader.sessionPage({ since: 310, limit: 50 }).sessions.map(session => session.sessionId)).toEqual(["long", "ended", "short"]);
    expect(reader.activeSessionCount(310)).toBe(3);
    expect(reader.sessionCount(310)).toBe(0);
    // `ended` and `unheard`, opened after `short`, started before it: the first start stays `long`'s, so starts from 150
    // count three, not all four.
    expect(reader.sessionCount(150)).toBe(3);

    // Reopening under a new key moves both totals. Merge the old key once, even if it is also a clone id.
    store.openSession({ host: "omp", sessionId: "ended", cwd: "/w" }, 510, "beta");
    store.closeSession("ended", 600_000);
    expect(reader.sessionPage({ limit: 1 }, ["alpha"]).total).toBe(3);
    const keys = ["alpha", "beta", "alpha"];
    const first = reader.sessionPage({ limit: 1 }, keys);
    expect(first).toMatchObject({ total: 4, sessions: [{ sessionId: "ended" }] });
    expect(reader.sessionPage({ limit: 1, cursor: first.nextCursor ?? "" }, keys)).toMatchObject({ total: 4, sessions: [{ sessionId: "long" }] });
    expect(reader.sessionPage({ limit: 1, since: 600_000 }, keys).total).toBe(1);
    expect(reader.sessionPage({ limit: 1, since: 311 }, keys).total).toBe(2);
  });

  // Seed 1816. Every write the stored facts follow, in the newest interval and across intervals.
  it("pages, counts and totals sessions as a recount of a random history does", async () => {
    await temporaryDirectory();
    const path = defaultRerailDatabasePath();
    closeAfterTest(openRerailDatabase(path).$client)
      .exec(`INSERT INTO repositories (repository_key, display_name, created_at, updated_at) VALUES ('repo', 'repo', 0, 0);
        INSERT INTO checkouts (checkout_path, repository_key, clone_id, created_at, last_seen_at) VALUES ('/w/a', 'repo', 'c', 0, 0)`);
    const history = randomHistory(path, seeded(1816));
    const reader = closeAfterTest(new SqliteSessionReader(path));
    for (let round = 0; round < 6; round += 1) {
      const at = history(50);
      for (const scope of [undefined, ["repo"], ["repo", "alias"]]) {
        for (const checkout of [undefined, "/w/a"]) {
          for (const since of [undefined, at - 1_200_000 - (at % 600_000), at - 700_001, at - 120_000]) {
            expectRecounted(reader, history.raw, JSON.stringify([round, scope, checkout, since]), [scope, checkout, since]);
          }
        }
        expect(reader.sessions(scope).map(row => [row.sessionId, row.eventCount])).toEqual(recountedEvents(history.raw, scope));
      }
    }
  });

  it("reads only the newest interval's sessions for a page, however many it holds", async () => {
    await temporaryDirectory();
    const path = defaultRerailDatabasePath();
    const writer = closeAfterTest(openRerailDatabase(path).$client);
    const add = writer.transaction((from: number, count: number, at: number) => {
      for (let n = from; n < from + count; n += 1) {
        writer.prepare("INSERT INTO sessions (session_id, host, repository_id, started_at, cwd) VALUES (?, 'omp', 'repo', ?, '/w')").run(`s${n}`, at);
        writer.prepare("INSERT INTO events (session_id, event_id, kind, observed_at, payload_json) VALUES (?, 'e', 'turn-end', ?, '{}')").run(`s${n}`, at + n);
      }
    });
    // 200 sessions active at once, in one interval.
    add(0, 200, 6_000_000);
    const reader = closeAfterTest(new SqliteSessionReader(path));
    const db = readerConnection(() => reader.session("s0"));
    const reads = { sessions: 0, events: 0 };
    for (const table of ["sessions", "events"] as const) {
      db.function(`visit_${table}`, () => ++reads[table]);
      db.exec(`CREATE TEMP VIEW ${table} AS SELECT rowid AS rowid, * FROM main.${table} WHERE visit_${table}()`);
    }
    const page = (scope?: string[]) => {
      reads.sessions = reads.events = 0;
      const ids = reader.sessionPage({ limit: 50 }, scope).sessions.map(row => row.sessionId);
      return { first: ids[0], last: ids.at(-1), reads: { ...reads } };
    };
    const before = [page(), page(["repo"])];
    expect(before[0]).toMatchObject({ first: "s199", last: "s150" });
    for (const { reads: counted } of before) expect(counted.events).toBeGreaterThan(0);
    add(200, 300, 600_000);
    expect([page(), page(["repo"])]).toEqual(before);
  });

  // SQLite takes at most 500 terms in a compound select, and the page seeks each key of the repository apart.
  it("pages a repository known by more keys than one compound select holds", async () => {
    await temporaryDirectory();
    const path = defaultRerailDatabasePath();
    closeAfterTest(openRerailDatabase(path).$client).exec(`INSERT INTO sessions (session_id, host, repository_id, started_at, cwd)
      VALUES ('s1', 'omp', 'repo', 1, '/w'), ('s2', 'omp', 'key-599', 2, '/w'), ('s3', 'omp', 'repo', 3, '/w'), ('s4', 'omp', 'else', 4, '/w')`);
    const keys = ["repo", ...Array.from({ length: 600 }, (_, n) => `key-${n}`)];
    const page = closeAfterTest(new SqliteSessionReader(path)).sessionPage({ limit: 2 }, keys);
    expect([page.sessions.map(row => row.sessionId), page.total]).toEqual([["s3", "s2"], 3]);
  });

  it("records the agent that started a session, keeps it when a later open does not tell it, and pages it", async () => {
    await temporaryDirectory();
    const path = defaultRerailDatabasePath();
    const store = closeAfterTest(new SqliteSessionStore(path, { repositoryId: "alpha" }));
    store.openSession({ host: "claude-code", sessionId: "worker", cwd: "/w", dispatchedBy: { sessionId: "orchestrator", agentId: "task-1" } }, 100);
    store.openSession({ host: "claude-code", sessionId: "child", cwd: "/w", dispatchedBy: { sessionId: "orchestrator" } }, 110);
    store.openSession({ host: "claude-code", sessionId: "orchestrator", cwd: "/w" }, 90);
    // Resumed by a hook that does not know its lineage: the row keeps what it had.
    store.openSession({ host: "claude-code", sessionId: "worker", cwd: "/w" }, 120);
    const reader = closeAfterTest(new SqliteSessionReader(path));
    expect(reader.session("worker")?.dispatchedBy).toEqual({ sessionId: "orchestrator", agentId: "task-1" });
    expect(reader.session("child")?.dispatchedBy).toEqual({ sessionId: "orchestrator" });
    expect(reader.session("orchestrator")?.dispatchedBy).toBeNull();
    expect(reader.sessionPage({ limit: 50 }).sessions.map(({ sessionId, dispatchedBy }) => ({ sessionId, dispatchedBy }))).toEqual([
      { sessionId: "child", dispatchedBy: { sessionId: "orchestrator" } },
      { sessionId: "worker", dispatchedBy: { sessionId: "orchestrator", agentId: "task-1" } },
      { sessionId: "orchestrator", dispatchedBy: null },
    ]);
  });

  it("dates the install by the database's earliest record, which a reset keeps", async () => {
    await temporaryDirectory();
    const path = defaultRerailDatabasePath();
    const database = openRerailDatabase(path);
    try {
      const created = database.select({ at: schema.schemaMigrations.appliedAt }).from(schema.schemaMigrations).all().map(row => row.at);
      expect(databaseInstalledAt(database)).toBe(Math.min(...created));
      // A file older than `schema_migrations` recorded its steps at its first upgrade; its first repository is older.
      database.insert(schema.repositories).values({ repositoryKey: "old", displayName: "old", createdAt: 7, updatedAt: 7 }).run();
      expect(databaseInstalledAt(database)).toBe(7);
      expect(resetRepositoryHistoryIn(database, ["old"])).toEqual({ sessions: 0, openSessions: 0 });
      expect(databaseInstalledAt(database)).toBe(7);
    } finally {
      database.$client.close();
    }
  });
});

describe("resetRepositoryHistory", () => {
  it("clears or explicitly keeps every session-keyed table, so a new one cannot slip past a reset", () => {
    const reset = new Set<SQLiteTable>(schema.SESSION_HISTORY_TABLES);
    // Reset removes ended sessions and their owners. Session triggers drop their checkout rows but keep running sessions' locations.
    // Audit triggers drop derived history and the foreign key removes claimants.
    const handled = new Set<SQLiteTable>([
      schema.sessions, schema.policySessionOwners, schema.sessionCheckouts, schema.steerSessions, ...schema.DERIVED_AUDIT_HISTORY_TABLES, schema.auditClaimants,
    ]);
    const exported: unknown[] = Object.values(schema);
    const tables = exported.filter((value): value is SQLiteTable => is(value, SQLiteTable));
    for (const table of tables) {
      const config = getTableConfig(table);
      if (config.columns.some(column => column.name === "session_id")) {
        expect(reset.has(table) || handled.has(table), `${config.name} is keyed by session but reset ignores it`).toBe(true);
      }
      for (const foreignKey of config.foreignKeys) {
        if (reset.has(foreignKey.reference().foreignTable)) {
          expect(foreignKey.onDelete, `${config.name} must cascade with the history it references`).toBe("cascade");
        }
      }
    }
    expect(tables).toContain(schema.auditResultPages);
  });

  // contract (`rerail reset`): one repository's history goes; its still-running sessions keep their rows; rules,
  // settings, and other repositories stay; the file is never unlinked.
  it("removes one repository's history under live connections and leaves rules and other repositories alone", async () => {
    const root = await temporaryDirectory();
    const path = defaultRerailDatabasePath();
    const running = { host: "omp" as const, sessionId: "running", cwd: root };
    const writer = new SqliteSessionStore(path, { repositoryId: "alpha" });
    const other = new SqliteSessionStore(path, { repositoryId: "beta" });
    const rules = openRerailDatabase(path);
    const preferences = new SqlitePresentationPreferenceStore(path);
    try {
      writer.openSession(running, 100);
      writer.append({ sessionId: "running", eventId: "before", kind: "user-prompt", observedAt: 110, payload: { text: "before" } }, running);
      writer.openSession({ host: "pi", sessionId: "finished", cwd: root }, 50);
      writer.append({ sessionId: "finished", eventId: "done", kind: "turn-end", observedAt: 60, payload: {} });
      writer.linkWork({ sessionId: "finished", kind: "git-branch", reference: "main" });
      writer.closeSession("finished", 90);
      other.openSession({ host: "codex", sessionId: "elsewhere", cwd: join(root, "beta") }, 70);
      other.append({ sessionId: "elsewhere", eventId: "kept", kind: "user-prompt", observedAt: 75, payload: {} });
      other.closeSession("elsewhere", 80);
      upsertLibraryRule(rules, loadRuleCatalog(), MOCK_CONVERSATION_RULES[0], "conversation");
      preferences.upsert({ repository: "", host: "", presence: "silent" });
      // Feedback notes: one on alpha's ended session, one alpha recorded with no steered session, one on beta.
      const note = (id: string, repositoryId: string, sessionId: string | null) => ({
        id, ruleId: "r", sessionId, repositoryId, reason: id, rerailVersion: "0", recordedAt: 1,
      });
      rules.insert(schema.steerFeedback).values([note("on-session", "alpha", "finished"), note("no-session", "alpha", null), note("kept", "beta", "elsewhere")]).run();
      rules.$client.prepare("UPDATE sessions SET checkout_path = ? WHERE repository_id = 'alpha'").run(root);
      const inode = (await stat(path)).ino;

      expect(resetRepositoryHistory(path, "alpha")).toEqual({ sessions: 1, openSessions: 1 });
      expect((await stat(path)).ino).toBe(inode);
      expect(listLibraryRules(rules).map(stored => stored.document.rule.id)).toEqual([MOCK_CONVERSATION_RULES[0]?.id]);
      expect(preferences.effective(root, "omp")).toBe("silent");
      const reader = closeAfterTest(new SqliteSessionReader(path));
      expect(reader.sessions()).toEqual([
        expect.objectContaining({ sessionId: "elsewhere", repositoryId: "beta", eventCount: 1 }),
        expect.objectContaining({ sessionId: "running", repositoryId: "alpha", startedAt: 100, endedAt: null, eventCount: 0 }),
      ]);
      expect(reader.sessionPage({ limit: 1 })).toMatchObject({ total: 2, sessions: [{ sessionId: "running", eventCount: 0, lastEventAt: null }] });
      expect(reader.sessionPage({ limit: 1 }, ["alpha"]).total).toBe(1);
      expect(reader.sessionPage({ limit: 1, checkout: root }, ["alpha"])).toMatchObject({ total: 1, sessions: [{ sessionId: "running" }] });
      expect(reader.workLinks("finished")).toEqual([]);
      expect(rules.select({ id: schema.steerFeedback.id }).from(schema.steerFeedback).all()).toEqual([{ id: "kept" }]);
      expect(rules.$client.prepare("SELECT DISTINCT session_id FROM steer_sessions").pluck().all()).toEqual(["elsewhere"]);

      // The running session keeps recording through its existing connection.
      writer.append({ sessionId: "running", eventId: "before", kind: "user-prompt", observedAt: 130, payload: { text: "again" } });
      expect(reader.events("running").map(event => [event.eventId, event.observedAt])).toEqual([["before", 130]]);

      // Once the session has ended its row goes with the next reset; a writer holding the descriptor heals the row.
      writer.closeSession("running", 135);
      expect(resetRepositoryHistory(path, "alpha")).toEqual({ sessions: 1, openSessions: 0 });
      expect(() =>
        writer.append({ sessionId: "running", eventId: "orphan", kind: "turn-end", observedAt: 140, payload: {} }),
      ).toThrow(/FOREIGN KEY/u);
      writer.append({ sessionId: "running", eventId: "healed", kind: "turn-end", observedAt: 141, payload: {} }, running);
      expect(reader.session("running")).toMatchObject({ repositoryId: "alpha" });
      expect(reader.events("running").map(event => event.eventId)).toEqual(["healed"]);
      expect(reader.session("elsewhere")).toMatchObject({ eventCount: 1 });
    } finally {
      rules.$client.close();
      preferences.close();
      writer.close();
      other.close();
    }
  });
});
