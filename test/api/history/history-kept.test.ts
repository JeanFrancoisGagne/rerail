/**
 * The dashboard's Since install over the API after the history upkeep removes ended sessions and old audits
 * (`history-retention.ts`): it counts what it counted before, from what the upkeep kept (`kept-history.ts`).
 */
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { OpenAPIHono } from "@hono/zod-openapi";
import { and, eq, or } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createRerailApi } from "../../../src/api/http.js";
import { operations } from "../../../src/api/operations.js";
import { DatabaseApiStores } from "../../../src/api/stores.js";
import { historyKeeper } from "../../../src/daemon/index.js";
import {
  type AgentRef, type AuditAttribution, auditRuleSetRules, auditRuleSets, audits, checkouts, type CodeRuleViolation, events, historyLimits,
  keepHistoryWithin, keptRuleCounts, keptSessions, keptViolations, openRerailDatabase, type RerailDatabase, repositories, resetRepositoryHistoryIn, sessions,
  SqliteAuditStore, steerFeedback,
} from "../../../src/engine/index.js";
import { SqliteSessionReader, SqliteSessionStore } from "../../../src/runtime/index.js";
import { removeFolder } from "../../support/platform/remove-folder.js";

const RULE = "lib:no-console";
const DAY = 86_400_000;
const T0 = Date.UTC(2026, 9, 1);
const PASS_AT = T0 + 40 * DAY;

const violation = (path: string): CodeRuleViolation => ({
  id: `violation-${path}`, ruleId: RULE, clauseId: "console-call", code: "forbidden-call", mode: "steer", message: "no console",
  path, span: { startByte: 0, endByte: 9, startLine: 1, startColumn: 1, endLine: 1, endColumn: 9 }, captures: {}, variables: {},
});

/** The database at `path`, its stores, and the API over them. */
function historyAt(path: string) {
  const stores = new DatabaseApiStores(path, {
    health: () => ({ pid: process.pid, database: { path, exists: true }, native: { ok: true } }),
    origin: () => "http://127.0.0.1:4737",
  });
  return {
    database: openRerailDatabase(path), auditStore: new SqliteAuditStore(path), sessionStore: new SqliteSessionStore(path), stores,
    reader: new SqliteSessionReader(path),
    app: createRerailApi(stores, operations, { version: "0.0.0-test" }),
  };
}
type History = ReturnType<typeof historyAt>;

describe("Since install after the history upkeep", () => {
  let root: string;
  let database: RerailDatabase;
  let auditStore: SqliteAuditStore;
  let sessionStore: SqliteSessionStore;
  let stores: DatabaseApiStores;
  let app: OpenAPIHono;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "rerail-api-kept-"));
    ({ database, auditStore, sessionStore, stores, app } = historyAt(join(root, "rerail.sqlite")));
    for (const repositoryKey of ["repo", "other"]) {
      database.insert(repositories).values({ repositoryKey, displayName: repositoryKey, configuredAt: null, started: null, createdAt: 1, updatedAt: 1 }).run();
    }
    for (const [repositoryKey, checkoutPath] of [["repo", root], ["repo", join(root, "nested")], ["other", join(root, "other")]] as const) {
      database.insert(checkouts).values({ checkoutPath, repositoryKey, cloneId: repositoryKey + checkoutPath, started: null, createdAt: 1, lastSeenAt: 1, accepted: true }).run();
    }
  });

  afterEach(async () => {
    close({ database, auditStore, sessionStore, stores });
    await removeFolder(root);
  });

  function close(history: Omit<History, "app" | "reader"> & { reader?: SqliteSessionReader }): void {
    for (const closeable of [history.stores, history.auditStore, history.sessionStore, history.reader]) closeable?.close();
    history.database.$client.close();
  }

  function seedAudit(
    sessionId: string,
    audit: { at: number; path: string; attribution: AuditAttribution; claimants?: AgentRef[] },
    workspaceRoot = root,
    { auditStore: into, database: of }: Pick<History, "auditStore" | "database"> = { auditStore, database },
  ): void {
    const unattributed = audit.attribution === "unattributed";
    const auditId = into.start({
      sessionId, workspaceRoot, scope: "touched-files", mode: unattributed ? "log" : "steer", revision: 1, catalogRevision: null,
      ruleRevisions: [{ ruleId: RULE, revision: 1 }], paths: [audit.path], attribution: audit.attribution,
      ...(audit.claimants === undefined ? {} : { claimants: audit.claimants }), ...(unattributed ? { logReason: "unattributed" as const } : {}),
    });
    into.finish(auditId, { status: "completed", violations: [violation(audit.path)], failures: [] });
    of.update(audits).set({ startedAt: audit.at, finishedAt: audit.at + 50 }).where(eq(audits.auditId, auditId)).run();
  }

  /**
   * Two sessions that ended 40 days before the pass, three still open, and an audit of a change no agent made. `ended`
   * found a.ts and d.ts and steered both (its steer went out before the tie's audit finished), and a note declined d.ts; it
   * shares a tie on b.ts with `ended-claimant` and `open-claimant`, whose only violation it is, and with `open-tie`, which
   * steered and declined it. `open` found a.ts again.
   */
  function seedHistory(): void {
    // The writer and both kinds of claimant count in their own checkout and in the checkout of the audit.
    for (const sessionId of ["ended", "ended-claimant", "open", "open-tie", "open-claimant"]) {
      const cwd = sessionId === "open" ? root : join(root, "nested");
      sessionStore.openSession({ host: "codex", sessionId, cwd }, T0, "repo");
    }
    // A session opened before its checkout was recorded belongs to the deepest checkout that contains its folder.
    database.update(sessions).set({ checkoutPath: null }).where(eq(sessions.sessionId, "ended-claimant")).run();
    seedAudit("ended", { at: T0, path: "src/a.ts", attribution: "writer" });
    seedAudit("ended", { at: T0 + 10, path: "src/d.ts", attribution: "writer" });
    const claimants = ["ended", "ended-claimant", "open-tie", "open-claimant"].map(sessionId => ({ sessionId }));
    seedAudit("ended", { at: T0 + 100, path: "src/b.ts", attribution: "tie", claimants });
    seedAudit("ended", { at: T0 + 200, path: "src/c.ts", attribution: "unattributed" });
    seedAudit("open", { at: T0 + 500, path: "src/a.ts", attribution: "writer" });
    for (const observedAt of [T0 + 70, T0 + 120]) sessionStore.append({ sessionId: "ended", kind: "steering-delivered", observedAt, payload: { ruleIds: [RULE] } });
    sessionStore.append({ sessionId: "open-tie", kind: "steering-delivered", observedAt: T0 + 600, payload: { ruleIds: [RULE] } });
    for (const [id, sessionId, recordedAt] of [["note", "ended", T0 + 310], ["tie-note", "open-tie", T0 + 610]] as const) {
      database.insert(steerFeedback).values({ id, ruleId: RULE, sessionId, repositoryId: "repo", reason: "kept on purpose", rerailVersion: "0", recordedAt }).run();
    }
    for (const sessionId of ["ended", "ended-claimant"]) sessionStore.closeSession(sessionId, T0 + 400);
  }

  async function getJson(path: string, on = app): Promise<unknown> {
    const response = await on.request(path);
    expect(response.status).toBe(200);
    return await response.json() as unknown;
  }

  /** Every figure Since install shows, unscoped, in the repository, and in its checkout. */
  async function sinceInstall(on = app): Promise<unknown[]> {
    const places = [root, join(root, "nested")].map(path => `&repository=repo&checkout=${encodeURIComponent(path)}`);
    const scopes = ["", "&repository=repo", ...places];
    return await Promise.all(scopes.flatMap(scope => [getJson(`/api/rules/activity?since=0${scope}`, on), getJson(`/api/sessions?since=0&limit=5${scope}`, on)
      .then(body => (body as { total: number }).total)]));
  }

  /** A pass at `PASS_AT`; with `stop`, stop once the ended sessions are gone. */
  async function prune(stop = false): Promise<unknown> {
    const abort = new AbortController();
    const ended = () => database.select({ id: sessions.sessionId }).from(sessions).all().filter(row => row.id.startsWith("ended")).length;
    const pause = async (): Promise<void> => { if (stop && ended() === 0) abort.abort(); };
    return await keepHistoryWithin(database, { keeper: historyKeeper, now: () => PASS_AT, pause, quietSpell: async () => {}, signal: abort.signal, most: 1 });
  }

  it.each([
    { pass: "a whole pass", stop: false, removed: { sessions: 2, events: 1, audits: 3 } },
    { pass: "a pass stopped after both sessions go", stop: true, removed: { sessions: 2 } },
  ])("counts after $pass what it counted before", async ({ stop, removed }) => {
    seedHistory();
    const before = await sinceInstall();

    expect(await prune(stop)).toMatchObject(removed);

    expect(await sinceInstall()).toEqual(before);
  });

  it("still lists the checkout's first audit entries after its session goes, in its own repository", async () => {
    const sessionId = "first";
    sessionStore.openSession({ host: "codex", sessionId, cwd: root }, T0, "repo");
    stores.auditControls().claimRepositoryAudit(sessionId, root);
    const auditId = auditStore.start({
      sessionId, workspaceRoot: root, scope: "repository", mode: "log", origin: "scan", revision: 1, catalogRevision: null, ruleRevisions: [], paths: [],
    });
    const finding = violation("src/first.ts");
    auditStore.finish(auditId, { status: "completed", violations: [finding] });
    stores.auditControls().finishRepositoryAudit(sessionId, root, auditId, "completed");
    database.update(audits).set({ startedAt: T0, finishedAt: T0 + 50 }).where(eq(audits.auditId, auditId)).run();
    sessionStore.closeSession(sessionId, T0 + 100);

    expect(await prune()).toMatchObject({ sessions: 1 });
    expect(auditStore.listRepositoryAuditEntries({ auditId })).toEqual({ entries: [{ kind: "violation", payload: finding }], total: 1 });
    expect(auditStore.listRepositoryAudits({}, ["repo"]).repositories).toMatchObject([{ audit: { auditId, violationCount: 1 } }]);
    expect(auditStore.list({ auditId }, ["repo"]).total).toBe(1);
    expect(auditStore.list({ auditId }, ["other"]).total).toBe(0);
  });

  it("keeps one counter per place and rule across sessions and resets only the named repository", async () => {
    seedHistory();
    for (let i = 0; i < 12; i += 1) {
      const sessionId = `ended-${i}`;
      const repository = i % 2 === 0 ? "repo" : "other";
      const cwd = join(root, repository === "repo" ? "nested" : "other");
      sessionStore.openSession({ host: "codex", sessionId, cwd }, T0, repository);
      // One tie of the other repository that a session of `repo` also claimed: resetting `repo` forgets that claim.
      const owner = i === 1 ? { attribution: "tie" as const, claimants: [{ sessionId }, { sessionId: "open-claimant" }] } : { attribution: "writer" as const };
      seedAudit(sessionId, { at: T0, path: "src/a.ts", ...owner }, i === 0 ? root : cwd);
      sessionStore.append({ sessionId, kind: "steering-delivered", observedAt: T0 + 70, payload: { ruleIds: [RULE] } });
      sessionStore.closeSession(sessionId, T0 + 100);
    }
    // A recorder without a repository or checkout still contributes to the unscoped count.
    for (const sessionId of ["unknown-1", "unknown-2"]) {
      sessionStore.openSession({ host: "codex", sessionId, cwd: `${root}-elsewhere` }, T0, null);
      sessionStore.append({ sessionId, kind: "steering-delivered", observedAt: T0 + 70, payload: { ruleIds: [RULE] } });
      sessionStore.closeSession(sessionId, T0 + 100);
    }
    const before = await sinceInstall();
    const other = await getJson("/api/rules/activity?since=0&repository=other");
    expect(await prune()).toMatchObject({ sessions: 16 });
    expect(await sinceInstall()).toEqual(before);
    // The counts are kept by checkout and repository, not by session: fewer rows than the 16 sessions removed.
    expect(database.select().from(keptRuleCounts).all().length).toBeLessThan(16);
    expect(database.select({ id: steerFeedback.id }).from(steerFeedback).all()).toEqual([{ id: "tie-note" }]);

    resetRepositoryHistoryIn(database, ["repo"]);

    expect(database.select().from(keptRuleCounts).where(eq(keptRuleCounts.repositoryId, "repo")).all()).toEqual([]);
    const ofRepo = or(eq(keptViolations.repositoryId, "repo"), eq(keptViolations.sessionRepositoryId, "repo"));
    expect(database.select().from(keptViolations).where(ofRepo).all()).toEqual([]);
    expect(await getJson("/api/rules/activity?since=0&repository=other")).toEqual(other);
    const { rules, sessions: counts } = await getJson("/api/rules/activity?since=0&repository=repo") as { rules: Record<string, unknown>; sessions: unknown };
    expect([rules[RULE], counts]).toEqual([undefined, { started: 3, active: 3, withViolations: 0, steers: 0 }]);
  });

  it("fits the kept counts under the size limit without counting a later sighting twice", async () => {
    database.insert(historyLimits).values({ id: 1, keepDays: 30, keepMegabytes: 1, updatedAt: T0 }).run();
    // Enough distinct keys to add to an existing part. Uncompressed, the IDs alone exceed the limit.
    const key = (i: number) => `${i}-${"x".repeat(16_384)}`;
    for (let i = 0; i < 33; i += 1) {
      sessionStore.openSession({ host: "codex", sessionId: key(i), cwd: root }, T0, "repo");
      seedAudit(key(i), { at: T0, path: key(i), attribution: "writer" });
      sessionStore.closeSession(key(i), T0 + 100);
    }
    const before = await sinceInstall();
    const result = await keepHistoryWithin(database, { keeper: historyKeeper, now: () => PASS_AT, pause: async () => {}, quietSpell: async () => {} });
    expect(result.sessions).toBe(33);
    expect(result.bytesAfter).toBeLessThanOrEqual(1_048_576);
    expect(database.selectDistinct({ repository: keptSessions.repositoryId }).from(keptSessions).all()).toEqual([{ repository: "repo" }]);
    expect(database.selectDistinct({ rule: keptViolations.ruleId }).from(keptViolations).all()).toEqual([{ rule: RULE }]);
    expect(database.select().from(auditRuleSets).all()).toEqual([]);
    expect(database.select().from(auditRuleSetRules).all()).toEqual([]);
    expect(await sinceInstall()).toEqual(before);

    sessionStore.openSession({ host: "codex", sessionId: key(0), cwd: root }, PASS_AT, "repo");
    seedAudit(key(0), { at: PASS_AT, path: key(0), attribution: "writer" });
    const activity = await getJson("/api/rules/activity?since=0");
    expect(activity).toMatchObject({ rules: { [RULE]: { violations: 33, sessions: 33 } }, sessions: { started: 33, withViolations: 33 } });
  });

  it("counts the receipts of a session another writer reopens between batches, whose old one left then goes by its age", async () => {
    seedHistory();
    const before = await sinceInstall();
    const remaining = () => database.select().from(events).where(eq(events.sessionId, "ended")).all().length;
    let reopened = false;
    const pause = async (): Promise<void> => {
      if (reopened || remaining() !== 1) return;
      sessionStore.openSession({ host: "codex", sessionId: "ended", cwd: join(root, "nested") }, PASS_AT, "repo");
      reopened = true;
    };

    const removed = await keepHistoryWithin(database, { keeper: historyKeeper, now: () => PASS_AT, pause, quietSpell: async () => {}, most: 1 });

    expect([reopened, remaining(), removed.sessions]).toEqual([true, 0, 1]);
    expect(await sinceInstall()).toEqual(before);
  });

  it("counts the whole history before, between and after the batches while open sessions' old rows go and one of them grows", async () => {
    seedHistory();
    const tie = { host: "codex" as const, sessionId: "open-tie", cwd: join(root, "nested") };
    sessionStore.append({ sessionId: tie.sessionId, eventId: "hud-tracking-start", kind: "hud-tracking-start", observedAt: T0, payload: { complete: true } });
    // A steer naming no rule reached `open`, outside the nested checkout, right after that start: one batch takes both.
    sessionStore.append({ sessionId: "open", kind: "steering-delivered", observedAt: T0 + 1, payload: { ruleIds: [] } });
    // `audited` found f.ts in the nested checkout, which only that audit makes its place; a note declined it, and a steer
    // of the rule reached the agent today.
    sessionStore.openSession({ host: "codex", sessionId: "audited", cwd: root }, T0, "repo");
    seedAudit("audited", { at: T0 + 520, path: "src/f.ts", attribution: "writer" }, join(root, "nested"));
    database.insert(steerFeedback).values({ id: "audited-note", ruleId: RULE, sessionId: "audited", repositoryId: "repo", reason: "kept on purpose", rerailVersion: "0", recordedAt: T0 + 700 }).run();
    sessionStore.append({ sessionId: "audited", kind: "steering-delivered", observedAt: PASS_AT, payload: { ruleIds: [RULE] } });
    const [{ eventId }] = database.select({ eventId: events.eventId }).from(events).where(eq(events.observedAt, T0 + 600)).all() as [{ eventId: string }];
    const oldReceipt = { eventId, kind: "steering-delivered", observedAt: T0 + 600 };
    // The same history that nothing removes: Since install over it is a recount of the whole history.
    database.$client.prepare("VACUUM INTO ?").run(join(root, "whole.sqlite"));
    const whole = historyAt(join(root, "whole.sqlite"));
    const reader = new SqliteSessionReader(join(root, "rerail.sqlite"));
    // `open-tie` goes on working past the window: its own check finds e.ts, and a steer naming no rule reaches the agent, so
    // no later receipt of the rule places the shared finding its old receipt delivered.
    const grow = (history: Pick<History, "auditStore" | "database" | "sessionStore">): void => {
      seedAudit(tie.sessionId, { at: PASS_AT - 100, path: "src/e.ts", attribution: "writer" }, tie.cwd, history);
      history.sessionStore.append({ sessionId: tie.sessionId, kind: "steering-delivered", observedAt: PASS_AT, payload: { ruleIds: [] } });
    };
    let pauses = 0;
    const compare = async (): Promise<void> => {
      expect(await sinceInstall()).toEqual(await sinceInstall(whole.app));
      // The HUD counts the steers the session holds while its start is there, and says it cannot once it is gone.
      const start = database.select().from(events).where(and(eq(events.sessionId, tie.sessionId), eq(events.kind, "hud-tracking-start"))).get();
      expect(reader.hud(tie.sessionId).steeringCount).toBe(start === undefined ? null : whole.reader.hud(tie.sessionId).steeringCount);
    };
    try {
      const pause = async (): Promise<void> => {
        pauses += 1;
        if (pauses === 3) for (const history of [{ auditStore, database, sessionStore }, whole]) grow(history);
        await compare();
      };

      await keepHistoryWithin(database, { keeper: historyKeeper, now: () => PASS_AT, pause, quietSpell: async () => {}, most: 2 });

      await compare();
      expect(database.select({ kind: events.kind }).from(events).where(eq(events.sessionId, tie.sessionId)).all()).toEqual([{ kind: "steering-delivered" }]);
      expect(reader.hud(tie.sessionId).steeringCount).toBeNull();
      // Its old receipt, should a ledger hold it after the session's first row, is history past the limit, not lost.
      sessionStore.recordLostEvents(tie, [oldReceipt]);
      expect(database.select().from(events).where(eq(events.kind, "events-lost")).all()).toEqual([]);
    } finally {
      reader.close();
      close(whole);
    }
  });

  it("counts once a session a new event opened again after the upkeep removed it", async () => {
    seedHistory();
    await prune();
    const pruned = await sinceInstall();

    sessionStore.openSession({ host: "codex", sessionId: "ended", cwd: join(root, "nested") }, PASS_AT, "repo");

    expect(await sinceInstall()).toEqual(pruned);
  });

  it("reads Since install from a file an earlier build wrote, which holds no kept rows", async () => {
    seedHistory();
    const before = await sinceInstall();

    database.$client.exec("DROP TABLE IF EXISTS kept_violations; DROP TABLE IF EXISTS kept_rule_counts; DROP TABLE IF EXISTS kept_sessions");

    expect(await sinceInstall()).toEqual(before);
  });
});
