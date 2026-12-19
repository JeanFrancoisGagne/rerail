/**
 * The dashboard's Since install over the API after the history upkeep removes ended sessions and old audits
 * (`history-retention.ts`): it counts what it counted before, from what the upkeep kept (`kept-history.ts`).
 */
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { OpenAPIHono } from "@hono/zod-openapi";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createRerailApi } from "../../../src/api/http.js";
import { operations } from "../../../src/api/operations.js";
import { DatabaseApiStores } from "../../../src/api/stores.js";
import { historyKeeper } from "../../../src/daemon/index.js";
import {
  type AgentRef, type AuditAttribution, audits, checkouts, type CodeRuleViolation, keepHistoryWithin, openRerailDatabase, type RerailDatabase,
  repositories, resetRepositoryHistoryIn, sessions, SqliteAuditStore, steerFeedback,
} from "../../../src/engine/index.js";
import { SqliteSessionStore } from "../../../src/runtime/index.js";
import { removeFolder } from "../../support/platform/remove-folder.js";

const RULE = "lib:no-console";
const DAY = 86_400_000;
const T0 = Date.UTC(2026, 9, 1);
const PASS_AT = T0 + 40 * DAY;

const violation = (path: string): CodeRuleViolation => ({
  id: `violation-${path}`, ruleId: RULE, clauseId: "console-call", code: "forbidden-call", mode: "steer", message: "no console",
  path, span: { startByte: 0, endByte: 9, startLine: 1, startColumn: 1, endLine: 1, endColumn: 9 }, captures: {}, variables: {},
});

describe("Since install after the history upkeep", () => {
  let root: string;
  let database: RerailDatabase;
  let auditStore: SqliteAuditStore;
  let sessionStore: SqliteSessionStore;
  let stores: DatabaseApiStores;
  let app: OpenAPIHono;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "rerail-api-kept-"));
    const databasePath = join(root, "rerail.sqlite");
    database = openRerailDatabase(databasePath);
    auditStore = new SqliteAuditStore(databasePath);
    sessionStore = new SqliteSessionStore(databasePath);
    stores = new DatabaseApiStores(databasePath, {
      health: () => ({ pid: process.pid, database: { path: databasePath, exists: true }, native: { ok: true } }),
      origin: () => "http://127.0.0.1:4737",
    });
    app = createRerailApi(stores, operations, { version: "0.0.0-test" });
    database.insert(repositories).values({ repositoryKey: "repo", displayName: "repo", configuredAt: null, started: null, createdAt: 1, updatedAt: 1 }).run();
    database.insert(checkouts).values({ checkoutPath: root, repositoryKey: "repo", cloneId: "clone", started: null, createdAt: 1, lastSeenAt: 1, accepted: true }).run();
  });

  afterEach(async () => {
    for (const closeable of [stores, auditStore, sessionStore]) closeable.close();
    database.$client.close();
    await removeFolder(root);
  });

  function seedAudit(sessionId: string, audit: { at: number; path: string; attribution: AuditAttribution; claimants?: AgentRef[] }): void {
    const unattributed = audit.attribution === "unattributed";
    const auditId = auditStore.start({
      sessionId, workspaceRoot: root, scope: "touched-files", mode: unattributed ? "log" : "steer", revision: 1, catalogRevision: null,
      ruleRevisions: [{ ruleId: RULE, revision: 1 }], paths: [audit.path], attribution: audit.attribution,
      ...(audit.claimants === undefined ? {} : { claimants: audit.claimants }), ...(unattributed ? { logReason: "unattributed" as const } : {}),
    });
    auditStore.finish(auditId, { status: "completed", violations: [violation(audit.path)], failures: [] });
    database.update(audits).set({ startedAt: audit.at, finishedAt: audit.at + 50 }).where(eq(audits.auditId, auditId)).run();
  }

  /**
   * Two sessions that ended 40 days before the pass, three still open, and an audit of a change no agent made. `ended`
   * found a.ts and d.ts and steered both (its steer went out before the tie's audit finished), and a note declined d.ts; it
   * shares a tie on b.ts with `ended-claimant` and `open-claimant`, whose only violation it is, and with `open-tie`, which
   * steered and declined it. `open` found a.ts again.
   */
  function seedHistory(): void {
    for (const sessionId of ["ended", "ended-claimant", "open", "open-tie", "open-claimant"]) sessionStore.openSession({ host: "codex", sessionId, cwd: root }, T0, "repo");
    seedAudit("ended", { at: T0, path: "src/a.ts", attribution: "writer" });
    seedAudit("ended", { at: T0 + 10, path: "src/d.ts", attribution: "writer" });
    const claimants = ["ended", "ended-claimant", "open-tie", "open-claimant"].map(sessionId => ({ sessionId }));
    seedAudit("ended", { at: T0 + 100, path: "src/b.ts", attribution: "tie", claimants });
    seedAudit("ended", { at: T0 + 200, path: "src/c.ts", attribution: "unattributed" });
    seedAudit("open", { at: T0 + 500, path: "src/a.ts", attribution: "writer" });
    sessionStore.append({ sessionId: "ended", kind: "tool-call", observedAt: T0 + 70, payload: { tool: "Edit" } });
    sessionStore.append({ sessionId: "ended", kind: "steering-delivered", observedAt: T0 + 120, payload: { ruleIds: [RULE] } });
    sessionStore.append({ sessionId: "open-tie", kind: "steering-delivered", observedAt: T0 + 600, payload: { ruleIds: [RULE] } });
    for (const [id, sessionId, recordedAt] of [["note", "ended", T0 + 310], ["tie-note", "open-tie", T0 + 610]] as const) {
      database.insert(steerFeedback).values({ id, ruleId: RULE, sessionId, repositoryId: "repo", reason: "kept on purpose", rerailVersion: "0", recordedAt }).run();
    }
    for (const sessionId of ["ended", "ended-claimant"]) sessionStore.closeSession(sessionId, T0 + 400);
  }

  async function getJson(path: string): Promise<unknown> {
    const response = await app.request(path);
    expect(response.status).toBe(200);
    return await response.json() as unknown;
  }

  /** Every figure Since install shows, unscoped, in the repository, and in its checkout. */
  async function sinceInstall(): Promise<unknown[]> {
    const scopes = ["", "&repository=repo", `&repository=repo&checkout=${encodeURIComponent(root)}`];
    return await Promise.all(scopes.flatMap(scope => [getJson(`/api/rules/activity?since=0${scope}`), getJson(`/api/sessions?since=0&limit=5${scope}`)
      .then(body => (body as { total: number }).total)]));
  }

  /** A pass at `PASS_AT`; with `stop`, one that stops once the ended sessions are gone, before the old audits go. */
  async function prune(stop = false): Promise<unknown> {
    const abort = new AbortController();
    const ended = () => database.select({ id: sessions.sessionId }).from(sessions).all().filter(row => row.id.startsWith("ended")).length;
    const pause = async (): Promise<void> => { if (stop && ended() === 0) abort.abort(); };
    return await keepHistoryWithin(database, { keeper: historyKeeper, now: () => PASS_AT, pause, signal: abort.signal });
  }

  it.each([
    { pass: "a whole pass", stop: false, removed: { sessions: 2, audits: 2 } },
    { pass: "a pass stopped before the old audits go", stop: true, removed: { sessions: 2, audits: 0 } },
  ])("counts after $pass what it counted before", async ({ stop, removed }) => {
    seedHistory();
    const before = await sinceInstall();

    expect(await prune(stop)).toMatchObject(removed);

    expect(await sinceInstall()).toEqual(before);
  });

  it("counts nothing a reset removed, kept or not", async () => {
    seedHistory();
    await prune();

    resetRepositoryHistoryIn(database, ["repo"]);

    const { rules, sessions: counts } = await getJson("/api/rules/activity?since=0&repository=repo") as { rules: Record<string, unknown>; sessions: unknown };
    expect([rules[RULE], counts]).toEqual([undefined, { started: 3, active: 3, withViolations: 0, steers: 0 }]);
  });

  it("counts once a session a new event opened again after the upkeep removed it", async () => {
    seedHistory();
    await prune();
    const pruned = await sinceInstall();

    sessionStore.openSession({ host: "codex", sessionId: "ended", cwd: root }, PASS_AT, "repo");

    expect(await sinceInstall()).toEqual(pruned);
  });

  it("reads Since install from a file an earlier build wrote, which holds no kept rows", async () => {
    seedHistory();
    const before = await sinceInstall();

    database.$client.exec("DROP TABLE IF EXISTS kept_violations; DROP TABLE IF EXISTS kept_rule_counts; DROP TABLE IF EXISTS kept_sessions");

    expect(await sinceInstall()).toEqual(before);
  });
});
