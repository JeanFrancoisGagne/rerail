import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { changeScope, refreshNow, setNeeds, startPolling } from "../../../ui/poll.js";
import { data, hasPendingPackDefinitions, packById, setScope, ui } from "../../../ui/state.js";
import * as shell from "../../../ui/shell.js";
import { editedCopyOf, editedIn } from "../../../ui/render/rule-changes.js";
import { repoCounts } from "../../../ui/render/repos.js";
import { renderSidenav } from "../../../ui/frame/sidenav.js";
import { currentNeeds } from "../../../ui/views/index.js";
import { enter as enterSessions } from "../../../ui/views/sessions.js";
import { loadRepoRuleCounts, repoRuleCounts } from "../../../ui/repo-rule-counts.js";
import type { MergeAssistStatus } from "../../../src/engine/index.js";
import { sampleStatus } from "../../support/merge-assist/status.js";
import { installDom } from "../support/dom-stub.js";

/** The shell's own opening and close of a sheet, which the dashboard modules' declarations (test/support/ui-modules.d.ts) leave out. */
const { closePanel, openRule } = shell as unknown as { closePanel: () => void; openRule: (id: string) => void };

/**
 * The daemon's change stream as the test writes it: `send` one message, `end` it as a stopping daemon does; `cancelled`
 * once the page let go of it, which closes its connection.
 */
interface Stream { send: (data: string, event?: string) => void; end: () => void; signal: AbortSignal; cancelled: () => boolean }

let streams: Stream[] = [];
/** The reads the page made, by path, beside the stream. */
let reads: string[] = [];
/** The reads the page made as it opened, before any message of its stream. */
let readsAtOpen: string[] = [];
/** Whether the daemon answers the page's reads; a stopped one refuses the connection. */
let up = true;
/** Whether the daemon serves the change stream; one of an older Rerail answers 404. */
let streams404 = false;
/** Reads the daemon answers with an error (500), by path, while the daemon itself stays up. */
let failing = new Set<string>();
type GithubState = MergeAssistStatus["readiness"]["github"]["state"];
/** Whether the Merge Assist status the daemon answers says a scan runs, and gh's state in it. */
let scanning = false;
let githubState: GithubState = "signed-in";
/**
 * When the daemon read gh's sign-in, on its own clock, which runs `daemonAheadMs` ahead of the page's; none where it
 * ran no gh. A status past five minutes from it reads gh again, which then says `githubNext`.
 */
let githubReading: { at: number } | undefined;
let githubNext: GithubState = "signed-in";
let daemonAheadMs = 0;
/** A daemon that says gh is due now at every status, as one whose gh read has not answered yet. */
let githubDueNow = false;
/** While set, every read the page makes waits for it to resolve before the daemon answers it, as a slow answer does. */
let heldReads: PromiseWithResolvers<void> | undefined;
let renders: boolean[] = [];
/** While set, the page's next render throws, as one with a bug does. */
let renderFails = false;
let visibility: (() => void)[] = [];
const encoder = new TextEncoder();

const json = (body: unknown, status = 200): Response => new Response(JSON.stringify(body), { status });

/** gh's readiness as the daemon's status says it: a reading reused for five minutes, then read again. */
function githubShown(): MergeAssistStatus["readiness"]["github"] {
  const shown = { state: githubState, login: null, repository: "acme/app", readAt: null };
  if (githubReading === undefined) return shown;
  if (githubDueNow) return { ...shown, readAt: new Date(githubReading.at).toISOString(), readAgainInMs: 0 };
  const daemonNow = Date.now() + daemonAheadMs;
  if (daemonNow - githubReading.at >= 5 * 60_000) {
    githubReading = { at: daemonNow };
    githubState = githubNext;
  }
  return { ...shown, state: githubState, readAt: new Date(githubReading.at).toISOString(), readAgainInMs: githubReading.at + 5 * 60_000 - daemonNow };
}

/** Every read a page makes, each empty; Merge Assist with one checkout's status. */
function answer(url: URL): Response {
  const bodies: Record<string, () => unknown> = {
    "/healthz": () => ({ version: "1", pid: 1 }),
    "/api/repositories": () => ({ repositories: [] }),
    "/api/repository": () => ({ repository: { setUp: true, repositoryKey: "A" }, checkout: null }),
    "/api/repository/rules": () => ({ rules: [], unavailable: [] }),
    "/api/rule-packs": () => ({ packs: [] }),
    "/api/merge-assist": () => sampleStatus("/work/a", { scanning, readiness: { github: githubShown() } }),
    "/api/migrations": () => ({ pending: [] }),
    "/api/rules/activity": () => ({ rules: {}, sessions: 0 }),
    "/api/sessions": () => ({ sessions: [], total: 0, nextCursor: null }),
  };
  const body = bodies[url.pathname];
  if (body === undefined) throw new Error(`unexpected ${url.pathname}`);
  return json(body());
}

function openStream(signal: AbortSignal): Response {
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  let cancelled = false;
  const body = new ReadableStream<Uint8Array>({ start: c => { controller = c; }, cancel: () => { cancelled = true; } });
  streams.push({
    send: (token, event) => controller.enqueue(encoder.encode(`${event === undefined ? "" : `event: ${event}\n`}data: ${token}\n\n`)),
    end: () => controller.close(),
    signal,
    cancelled: () => cancelled,
  });
  signal.addEventListener("abort", () => controller.error(signal.reason));
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

const stream = (): Stream => streams.at(-1)!;
/**
 * Lets the page take what the test sent: the stream's bytes, the reads they start and their answers. Each is a chain
 * of promises, and a turn of the event loop runs every promise ready before it; no clock is read or waited on.
 */
const settle = async (): Promise<void> => {
  for (let turn = 0; turn < 20; turn += 1) await new Promise(resolve => setImmediate(resolve));
};
/** Moves the page's clock on by `ms`, then lets what that started run. */
const after = async (ms: number): Promise<void> => {
  await vi.advanceTimersByTimeAsync(ms);
  await settle();
};
const readsOf = (path: string): number => reads.filter(p => p === path).length;

/**
 * Answers each read from `read` first, by path (and by its whole address, `url`): what it gives or throws, or the
 * daemon's own answer for `undefined`.
 */
function readsThrough(read: (path: string, url: URL) => Promise<Response | undefined>): void {
  const daemon = globalThis.fetch;
  vi.stubGlobal("fetch", async (input: URL, init?: RequestInit) => (await read(new URL(input).pathname, new URL(input))) ?? daemon(input, init));
}

/** Runs `seen` at each draw of the page. */
function atEachDraw(seen: () => void): void {
  const listened = renders.push.bind(renders);
  renders.push = (changed: boolean) => { seen(); return listened(changed); };
}

/** TypeScript's no-any, turned off where its edited copy runs in its place, and what the pack page's notice names. */
const editedRules = {
  rules: [
    { rule: { id: "no-any" }, folder: "", languages: ["typescript"], on: false, source: { kind: "pack", id: "typescript" } },
    { rule: { id: "no-any-copy" }, folder: "", languages: ["typescript"], on: true, source: { kind: "library_rule", id: "no-any-copy" }, copiedFromRuleId: "no-any" },
  ],
  unavailable: [],
};
const notice = (): string[] => editedIn(packById("typescript") ?? null).map(edit => edit.copy.rule.id);

type View = typeof ui.view;
/** A new scope's page, opened on `view` with its reads answered. */
async function openOn(view: View): Promise<void> {
  ui.view = view;
  changeScope({ repository: "A", checkout: "/work/b" });
  await settle();
}
/** Shows `view` as the shell's switch does: it asks for a read, and draws before any poll ends; what that draw reads. */
function enter(view: View): boolean {
  ui.view = view;
  void refreshNow();
  return data.loaded;
}
/** Picks the range of `days` as the range control does: it asks for a read, and draws before any poll ends; what that draw reads. */
function pick(days: number): boolean {
  ui.range = days;
  void refreshNow();
  return data.loaded;
}

function setHidden(hidden: boolean): void {
  vi.stubGlobal("document", { hidden, addEventListener: (_: string, listener: () => void) => visibility.push(listener) });
  for (const listener of visibility) listener();
}

beforeEach(async () => {
  // Minutes from the next ten-minute step of a sliding activity window, which a beat would read at.
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance", "Date"], now: new Date(2026, 10, 18, 10, 1, 0) });
  streams = [];
  reads = [];
  up = true;
  streams404 = false;
  failing = new Set();
  scanning = false;
  githubState = "signed-in";
  githubReading = undefined;
  githubNext = "signed-in";
  daemonAheadMs = 0;
  githubDueNow = false;
  heldReads = undefined;
  renders = [];
  renderFails = false;
  vi.stubGlobal("location", { origin: "http://127.0.0.1:4000" });
  vi.stubGlobal("fetch", async (input: URL, init: { signal?: AbortSignal } = {}) => {
    const url = new URL(input);
    if (!up) throw new TypeError("fetch failed");
    if (url.pathname === "/api/changes") return streams404 ? json({ error: "not-found" }, 404) : openStream(init.signal!);
    reads.push(url.pathname);
    if (heldReads !== undefined) {
      await heldReads.promise;
      if (!up) throw new TypeError("fetch failed");
    }
    return failing.has(url.pathname) ? json({ error: "internal" }, 500) : answer(url);
  });
  setScope({ repository: "A", checkout: "/work/a" });
  Object.assign(data, { mergeAssist: null, mergeAssistError: null, mergeAssistExperiment: null, disconnected: false, loaded: false, polled: false, behindSince: 0 });
  ui.view = "settings";
  ui.range = 7;
  ui.panel = null;
  setNeeds(currentNeeds);
  // One page a test: the listeners of earlier tests' pages would read again at each show.
  visibility = [];
  setHidden(false);
  startPolling(changed => {
    if (renderFails) {
      renderFails = false;
      throw new Error("render failed");
    }
    renders.push(changed);
  });
  await settle();
  // Each test counts from the page's first read, which it made as it opened.
  readsAtOpen = reads;
  reads = [];
  renders = [];
});

afterEach(() => {
  // A hidden tab ends its stream and every timer the page holds, so no test sees the last one's.
  setHidden(true);
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("the dashboard following the daemon's change stream", () => {
  it("reads at the stream's first message, drawing once as its reads answer together, then nothing for a minute of beats with nothing new", async () => {
    expect(readsOf("/api/repositories")).toBe(0);

    stream().send("t1");
    await settle();
    await after(100);

    expect(readsOf("/api/repositories")).toBe(1);
    expect(data.loaded).toBe(true);
    expect(renders).toEqual([true]);
    const readsBefore = reads.length;
    for (let beat = 0; beat < 12; beat += 1) {
      await after(5_000);
      stream().send("t1");
      await settle();
    }
    expect(reads.length).toBe(readsBefore);
    // Only the watch for two missed beats waits; nothing that reads.
    expect(vi.getTimerCount()).toBe(1);
    expect(streams).toHaveLength(1);
  });

  it("reads as the page opens, shows again or changes scope, and at the pace until the stream's first message, as through a proxy that holds them", async () => {
    expect(readsAtOpen).toContain("/api/repositories");
    expect(data.loaded).toBe(true);
    await after(5_000);
    expect(readsOf("/api/repositories")).toBe(1);

    // The stream delivers: its first message reads, and the pace ends.
    stream().send("t1");
    await settle();
    const heard = readsOf("/api/repositories");
    await after(10_000);
    expect(readsOf("/api/repositories")).toBe(heard);

    setHidden(true);
    setHidden(false);
    await settle();
    expect(readsOf("/api/repositories")).toBe(heard + 1);

    changeScope({ repository: "A", checkout: "/work/b" });
    await settle();
    expect(readsOf("/api/repositories")).toBe(heard + 2);
  });

  it("reads a new scope right after the read still out for the old one, though the page reads at the pace", async () => {
    // A stream that never brings a message: the page reads at the pace from the first missed beats.
    await after(12_000);
    heldReads = Promise.withResolvers();
    await after(5_000);
    const out = readsOf("/api/repositories");

    changeScope({ repository: "A", checkout: "/work/b" });
    heldReads.resolve();
    heldReads = undefined;
    await settle();

    expect(readsOf("/api/repositories")).toBe(out + 1);
  });

  it("reads a new token at once after a quiet spell, and at most every 5 s while changes keep coming", async () => {
    stream().send("t1");
    await settle();
    stream().send("t2");
    await settle();
    expect(readsOf("/api/repositories")).toBe(2);

    stream().send("t3");
    stream().send("t4");
    await settle();
    expect(readsOf("/api/repositories")).toBe(2);

    await after(5_000);
    expect(readsOf("/api/repositories")).toBe(3);
    // The paced read went out; only the watch for two missed beats waits.
    expect(vi.getTimerCount()).toBe(1);
  });

  // The ticks count from the stream's first message, as the poll's fell where they fell. Counted from the read a change
  // began, they fall just before a write of a source that writes once a second, each time, so that write waits them out.
  it("reads a change within the pace at the next 5 s tick from the stream's first message, not 5 s after the read a change began", async () => {
    stream().send("t1");
    await settle();
    await after(2_000);
    stream().send("t2");
    await settle();
    expect(readsOf("/api/repositories")).toBe(2);

    await after(1_000);
    stream().send("t3");
    await settle();
    await after(1_999);
    expect(readsOf("/api/repositories")).toBe(2);
    // 5 s from the first message, 3 s after the read t2 began.
    await after(1);
    expect(readsOf("/api/repositories")).toBe(3);
  });

  it("lets go of a stream whose message the page could not show, so its connection closes, and warns of it", async () => {
    stream().send("t1");
    await settle();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    onTestFinished(() => warn.mockRestore());
    renderFails = true;
    // A beat that brings nothing new renders at once, as it arrives.
    stream().send("t1");
    await settle();
    expect(streams[0]!.cancelled()).toBe(true);
    expect(warn).toHaveBeenCalledWith("change stream failed", new Error("render failed"));
  });

  it("renders at a beat that brings nothing new and reads nothing, nor moves the poll's time views read more after", async () => {
    stream().send("t1");
    await settle();
    const before = reads.length;
    const polledAt = data.updatedAt;
    renders = [];
    await after(1_000);

    stream().send("t1");
    await settle();

    expect(reads.length).toBe(before);
    expect(renders).toEqual([false]);
    // Settings reads every repository's rule count after each poll, keyed on this time: a beat must not start that.
    expect(data.updatedAt).toBe(polledAt);
    expect(data.heardAt).toBeGreaterThan(polledAt);
  });

  it("reads once when the stream ends, and a daemon gone shows as disconnected in that render", async () => {
    stream().send("t1");
    await settle();
    let disconnectedWhenRendered: boolean | undefined;
    renders = [];
    const listened = renders.push.bind(renders);
    renders.push = (changed: boolean) => { disconnectedWhenRendered = data.disconnected; return listened(changed); };

    up = false;
    stream().end();
    await settle();

    expect(renders).toHaveLength(1);
    expect(disconnectedWhenRendered).toBe(true);
    // The pause before the stream is opened again.
    expect(vi.getTimerCount()).toBe(1);
  });

  it("draws the rules that answer alone after another read failed a short wait after they land, while no other poll begins", async () => {
    // As through a proxy that holds the stream: no message begins another poll, and the packs read stays out.
    const repositories = Promise.withResolvers<Response>();
    const rules = Promise.withResolvers<void>();
    const packs = Promise.withResolvers<void>();
    readsThrough(async path => {
      if (path === "/api/repositories") return repositories.promise;
      if (path === "/api/rule-packs") await packs.promise;
      if (path !== "/api/repository/rules") return undefined;
      await rules.promise;
      return json({ rules: [{ rule: { id: "no-any" }, folder: "", on: true, source: { kind: "pack", id: "typescript" } }], unavailable: [] });
    });
    const drawnRules: number[] = [];
    atEachDraw(() => drawnRules.push(data.rules.size));

    try {
      void refreshNow();
      await settle();
      repositories.reject(new TypeError("fetch failed"));
      await settle();
      rules.resolve();
      await after(100);

      expect(data.disconnected).toBe(true);
      expect(drawnRules.at(-1)).toBe(1);
    } finally {
      // Every read answers, so no poll is left out for the next case.
      repositories.reject(new TypeError("fetch failed"));
      rules.resolve();
      packs.resolve();
      await settle();
    }
  });

  it("draws a pack page's first load a short wait after its rules and packs land, while its repositories and activity reads are held with none failed, then each held read as it answers", async () => {
    const repositories = Promise.withResolvers<void>();
    const activity = Promise.withResolvers<void>();
    readsThrough(async path => {
      if (path === "/api/repositories") await repositories.promise;
      if (path === "/api/rules/activity") await activity.promise;
      if (path === "/api/rule-packs") return json({ packs: [{ id: "typescript", name: "TypeScript", rules: [{ id: "no-any" }] }] });
      if (path !== "/api/repository/rules") return undefined;
      return json({ rules: [{ rule: { id: "no-any" }, folder: "", on: true, source: { kind: "pack", id: "typescript" } }], unavailable: [] });
    });
    const drawn: Array<[number, number, boolean]> = [];
    atEachDraw(() => drawn.push([data.rules.size, data.packs.length, data.loaded]));

    try {
      await openOn("pack");
      await after(100);
      expect([data.disconnected, drawn]).toEqual([false, [[1, 1, false]]]);

      activity.resolve();
      await after(100);
      expect(drawn).toEqual([[1, 1, false], [1, 1, true]]);

      // The last read answers: the poll's own draw.
      repositories.resolve();
      await settle();
      expect(drawn).toHaveLength(3);
    } finally {
      repositories.resolve();
      activity.resolve();
      await settle();
    }
  });

  // Two needs hold two reads each: the one that lands is drawn whatever became of the other.
  const sinceInstall = (url: URL): boolean => url.pathname === "/api/rules/activity" && url.searchParams.get("since") === "0";
  it.each([
    { other: "the since-install activity read failed", view: "pack" as View, session: null, fails: true },
    { other: "the since-install activity read is held", view: "pack" as View, session: null, fails: false },
    { other: "the selected session's violations read is held", view: "sessions" as View, session: "s1", fails: false },
  ])("draws a need's read a short wait after it lands, though $other", async ({ view, session, fails }) => {
    const other = Promise.withResolvers<void>();
    const lands = Promise.withResolvers<void>();
    const answers: Record<string, unknown> = {
      "/api/rules/activity": { rules: {}, sessions: 3 },
      "/api/sessions/s1": { session: { sessionId: "s1", eventCount: 1, endedAt: null }, gaps: null, declined: { violations: 0 } },
      "/api/sessions/s1/events": { events: [], nextAfter: 0 },
      "/api/violations": { violations: [], total: 0, nextCursor: null },
    };
    readsThrough(async (path, url) => {
      if (sinceInstall(url) || path === "/api/violations") {
        if (fails) throw new TypeError("fetch failed");
        await other.promise;
      } else if (path === "/api/rules/activity" || path === "/api/sessions/s1") await lands.promise;
      return path in answers ? json(answers[path]) : undefined;
    });
    const drawn: unknown[] = [];
    atEachDraw(() => drawn.push(session === null ? data.activitySessions : data.sessionDetail.get(session)?.loaded));
    ui.view = view;
    ui.selectedSession = session;

    try {
      void refreshNow();
      await after(100);
      const before = drawn.length;
      lands.resolve();
      await after(100);

      expect(drawn.slice(before)).toEqual([session === null ? 3 : true]);
    } finally {
      other.resolve();
      lands.resolve();
      await settle();
      ui.selectedSession = null;
    }
  });

  it("shows a new scope's pack page as loading while one read of its activity need is held, though the other was drawn", async () => {
    const held = Promise.withResolvers<void>();
    readsThrough(async (_path, url) => {
      if (sinceInstall(url)) await held.promise;
      return undefined;
    });
    const drawn: unknown[] = [];
    atEachDraw(() => drawn.push([data.activitySessions, data.loaded]));

    try {
      await openOn("pack");
      await after(100);

      expect(drawn).toEqual([[0, false]]);
    } finally {
      held.resolve();
      await settle();
    }
  });

  it("shows the Overview's lists a short wait after its migrations read fails last, while its repositories read is held", async () => {
    const repositories = Promise.withResolvers<void>();
    const migrations = Promise.withResolvers<void>();
    readsThrough(async path => {
      if (path === "/api/repositories") await repositories.promise;
      if (path !== "/api/migrations") return undefined;
      await migrations.promise;
      throw new TypeError("fetch failed");
    });
    const loadedAtDraw: boolean[] = [];
    atEachDraw(() => loadedAtDraw.push(data.loaded));

    try {
      await openOn("overview");
      await after(100);
      // The Overview reads a failed migrations read as none pending: the need is in, and its read brings no change.
      migrations.resolve();
      await after(100);

      expect(loadedAtDraw).toEqual([false, true]);
    } finally {
      repositories.resolve();
      migrations.resolve();
      await settle();
    }
  });

  it("draws a poll of an unchanged page once, as it ends, though the daemon's uptime moved and its repositories read is held past the wait", async () => {
    let uptimeMs = 1_000;
    let repositories: Promise<void> | null = null;
    readsThrough(async path => {
      if (path === "/healthz") return json({ version: "1", pid: 1, uptimeMs, gitStarts: uptimeMs / 1_000 });
      if (repositories === null) return undefined;
      if (path === "/api/repositories") await repositories;
      return new Response(null, { status: 304 });
    });
    stream().send("t1");
    await settle();
    // The next poll: every read but the health read answers 304, and that one moves only the uptime and Git starts.
    const held = Promise.withResolvers<void>();
    repositories = held.promise;
    uptimeMs = 6_000;
    renders = [];

    try {
      void refreshNow();
      await after(100);
      expect(renders).toEqual([]);

      held.resolve();
      await settle();
      expect(renders).toEqual([false]);
    } finally {
      held.resolve();
      await settle();
    }
  });

  it("draws two reads that land together in one draw, which a third read landing before it does not put off", async () => {
    const repositories = Promise.withResolvers<void>();
    const activity = Promise.withResolvers<void>();
    readsThrough(async path => {
      if (path === "/api/repositories") await repositories.promise;
      if (path === "/api/rule-packs") return json({ packs: [{ id: "typescript", name: "TypeScript", rules: [{ id: "no-any" }] }] });
      if (path === "/api/rules/activity") {
        await activity.promise;
        return json({ rules: {}, sessions: 3 });
      }
      if (path !== "/api/repository/rules") return undefined;
      return json({ rules: [{ rule: { id: "no-any" }, folder: "", on: true, source: { kind: "pack", id: "typescript" } }], unavailable: [] });
    });
    const start = Date.now();
    type Drawn = [at: number, rules: number, packs: number, sessions: unknown];
    const drawn: Drawn[] = [];
    atEachDraw(() => drawn.push([Date.now() - start, data.rules.size, data.packs.length, data.activitySessions]));
    const shownAfter = (shows: (draw: Drawn) => boolean, landedAt: number): number => drawn.find(shows)![0] - landedAt;

    try {
      // A new scope's pack page: its rules and packs land together at 0 ms and its activity at 60 ms, while its
      // repositories read is held.
      await openOn("pack");
      await after(60);
      activity.resolve();
      await settle();
      await after(100);

      // The rules and packs show in one draw, and the activity landing before it does not put that draw off past the
      // 100 ms the page promises; the activity shows within 100 ms of its own landing.
      expect(drawn[0]?.slice(1, 3)).toEqual([1, 1]);
      expect(Math.max(shownAfter(([, rules]) => rules === 1, 0), shownAfter(([, , , sessions]) => sessions === 3, 60))).toBeLessThanOrEqual(100);
    } finally {
      repositories.resolve();
      activity.resolve();
      await settle();
    }
  });

  it("draws each repository's rule count a short wait after it lands, while another repository's count is held", async () => {
    const held = Promise.withResolvers<void>();
    readsThrough(async (path, url) => {
      const key = url.searchParams.get("repository");
      if (path !== "/api/repository/rules" || (key !== "store" && key !== "billing")) return undefined;
      if (key === "billing") await held.promise;
      return json({ rules: [{ rule: { id: "no-any" }, folder: "", on: true, source: { kind: "pack", id: "typescript" } }], unavailable: [] });
    });
    const drawn: unknown[] = [];
    atEachDraw(() => drawn.push([repoRuleCounts("store"), repoRuleCounts("billing")]));

    try {
      void loadRepoRuleCounts(["store", "billing"]);
      await after(100);

      expect(drawn).toEqual([[{ total: 1, on: 1 }, null]]);
    } finally {
      held.resolve();
      await loadRepoRuleCounts([]);
      await after(100);
    }
  });

  it.each([
    { id: "s6", selected: "s6", drawn: [[false, 0], [true, 0], [true, 1]] },
    { id: "s7", selected: "s8", drawn: [[false, 0], [true, 0]] },
  ])("draws clicked session $id's transcript as it lands though its violations read is held, and those as they land while $selected is selected", async ({ id, selected, drawn }) => {
    const violations = Promise.withResolvers<void>();
    const answers: Record<string, unknown> = {
      [`/api/sessions/${id}`]: { session: { sessionId: id, eventCount: 1, endedAt: null }, gaps: null, declined: { violations: 0 } },
      [`/api/sessions/${id}/events`]: { events: [], nextAfter: 0 },
      "/api/violations": { violations: [], total: 0, nextCursor: null },
    };
    readsThrough(async path => {
      if (path === "/api/violations") await violations.promise;
      return path in answers ? json(answers[path]) : undefined;
    });
    const seen: unknown[] = [];
    shell.connectShell({ render: () => seen.push([data.sessionDetail.get(id)?.loaded ?? false, data.sessionFindings.pages]) });

    try {
      enterSessions({ view: "sessions", session: id });
      await settle();
      expect(seen).toEqual([[false, 0], [true, 0]]);

      ui.selectedSession = selected;
      violations.resolve();
      await settle();

      expect(seen).toEqual(drawn);
    } finally {
      violations.resolve();
      await settle();
      shell.connectShell({ render: () => {}, enter: () => {} });
      ui.selectedSession = null;
    }
  });

  // The Overview tells a repository's first day by its sessions since install, which that range reads with its activity.
  it.each([
    { repositories: "held", fails: false, drawn: [3] },
    { repositories: "failed", fails: true, drawn: ["Loading", 3] },
  ])("draws another repository's Overview since install as loading, then with its sessions, while its repositories read is $repositories", async ({ fails, drawn }) => {
    const repositories = Promise.withResolvers<void>();
    readsThrough(async path => {
      if (path === "/api/repositories") {
        if (fails) throw new TypeError("fetch failed");
        await repositories.promise;
      }
      return path === "/api/rules/activity" ? json({ rules: {}, sessions: { started: 3, withViolations: 0 } }) : undefined;
    });
    const shown: unknown[] = [];
    atEachDraw(() => shown.push(data.loaded ? data.activityAllSessions?.started ?? 0 : "Loading"));
    ui.range = 9999;

    try {
      await openOn("overview");
      await after(100);

      expect(shown).toEqual(drawn);
    } finally {
      repositories.resolve();
      await settle();
    }
  });

  it("draws a pack the rules name as absent a short wait after the packs read answers 304, while the poll is held", async () => {
    const repositories = Promise.withResolvers<void>();
    const packs = Promise.withResolvers<void>();
    readsThrough(async path => {
      if (path === "/api/repositories") await repositories.promise;
      if (path === "/api/repository/rules") {
        return json({ rules: [{ rule: { id: "no-any" }, folder: "", on: true, source: { kind: "pack", id: "typescript" } }], unavailable: [] });
      }
      if (path !== "/api/rule-packs") return undefined;
      await packs.promise;
      return new Response(null, { status: 304 });
    });
    const pending: boolean[] = [];
    atEachDraw(() => pending.push(hasPendingPackDefinitions()));

    try {
      void refreshNow();
      await after(100);
      packs.resolve();
      await after(100);

      expect(pending).toEqual([true, false]);
    } finally {
      repositories.resolve();
      packs.resolve();
      await settle();
    }
  });

  it("warns of a draw listener that throws as a read lands after its poll failed", async () => {
    const rules = Promise.withResolvers<void>();
    readsThrough(async path => {
      if (path === "/api/repositories") throw new TypeError("fetch failed");
      if (path === "/api/repository/rules") await rules.promise;
      return undefined;
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    onTestFinished(() => warn.mockRestore());

    try {
      void refreshNow();
      await settle();
      renderFails = true;
      rules.resolve();
      await after(100);

      expect(warn).toHaveBeenCalledWith("late draw failed", new Error("render failed"));
    } finally {
      rules.resolve();
      await settle();
    }
  });

  it("draws nothing for the reads that landed once the page shows another repository within the wait", async () => {
    const repositories = Promise.withResolvers<void>();
    readsThrough(async path => {
      if (path === "/api/repositories") await repositories.promise;
      return undefined;
    });

    try {
      void refreshNow();
      await settle();
      changeScope({ repository: "A", checkout: "/work/b" });
      await after(100);

      expect(renders).toEqual([]);
    } finally {
      repositories.resolve();
      await settle();
    }
  });

  // Shown again, the page reads at once, and that read joins the poll still out: the read that landed is drawn as the
  // page shows, not when that poll ends or at the daemon's next beat. A page drawn before the hide has nothing owed.
  it.each<{ landed: string; before: (rules: PromiseWithResolvers<void>) => Promise<void>; hidden: (rules: PromiseWithResolvers<void>) => void }>([
    { landed: "within the wait before it hid", before: async rules => { rules.resolve(); await settle(); }, hidden: () => undefined },
    { landed: "while it was hidden", before: () => after(100), hidden: rules => rules.resolve() },
  ])("draws a read that landed $landed once, as the page shows again, and nothing while hidden", async ({ before, hidden }) => {
    const repositories = Promise.withResolvers<void>();
    const rules = Promise.withResolvers<void>();
    readsThrough(async path => {
      if (path === "/api/repositories") await repositories.promise;
      if (path !== "/api/repository/rules") return undefined;
      await rules.promise;
      return json({ rules: [{ rule: { id: "no-any" }, folder: "", on: true, source: { kind: "pack", id: "typescript" } }], unavailable: [] });
    });
    const drawnRules: number[] = [];
    atEachDraw(() => drawnRules.push(data.rules.size));

    try {
      void refreshNow();
      await settle();
      await before(rules);
      drawnRules.length = 0;
      setHidden(true);
      hidden(rules);
      await after(100);
      expect(drawnRules).toEqual([]);

      setHidden(false);
      setHidden(true);
      setHidden(false);
      expect(drawnRules).toEqual([1]);
    } finally {
      repositories.resolve();
      rules.resolve();
      await settle();
    }
  });

  it("draws nothing more as the page shows again when the poll out as it hid ended while it was hidden", async () => {
    const repositories = Promise.withResolvers<void>();
    readsThrough(async path => {
      if (path === "/api/repositories") await repositories.promise;
      return undefined;
    });
    void refreshNow();
    await settle();
    setHidden(true);
    repositories.resolve();
    await settle();
    renders = [];

    setHidden(false);

    expect(renders).toEqual([]);
  });

  it("shows Loading on a scope's first load until its own reads answer, then its lists, though its first repositories read failed and the next is held", async () => {
    const rules = Promise.withResolvers<void>();
    const laterRepositories = Promise.withResolvers<void>();
    let repositoriesReads = 0;
    readsThrough(async path => {
      if (path === "/api/repository/rules") await rules.promise;
      if (path !== "/api/repositories") return undefined;
      repositoriesReads += 1;
      if (repositoriesReads === 1) throw new TypeError("fetch failed");
      await laterRepositories.promise;
      return undefined;
    });
    const loadedAtDraw: boolean[] = [];
    atEachDraw(() => loadedAtDraw.push(data.loaded));

    try {
      changeScope({ repository: "A", checkout: "/work/b" });
      await settle();
      // The stream's first message begins the next poll, whose repositories read stays out.
      stream().send("t1");
      await settle();
      expect(data.disconnected).toBe(true);
      expect(new Set(loadedAtDraw)).toEqual(new Set([false]));

      rules.resolve();
      await after(100);
      expect(loadedAtDraw.at(-1)).toBe(true);
    } finally {
      rules.resolve();
      laterRepositories.resolve();
      await settle();
    }
  });

  it("keeps a loaded page's lists and a pack's edited-copy notice through a poll whose repositories read fails last", async () => {
    const repositories = Promise.withResolvers<Response>();
    let repositoriesReads = 0;
    readsThrough(async path => {
      if (path === "/api/repository/rules") return json(editedRules);
      if (path === "/api/rule-packs") return json({ packs: [{ id: "typescript", name: "TypeScript", rules: [{ id: "no-any" }] }] });
      if (path !== "/api/repositories") return undefined;
      repositoriesReads += 1;
      return repositoriesReads === 1 ? undefined : repositories.promise;
    });
    stream().send("t1");
    await settle();
    expect(notice()).toEqual(["no-any-copy"]);
    const shown: Array<[boolean, string[]]> = [];
    atEachDraw(() => shown.push([data.loaded, notice()]));

    void refreshNow();
    await settle();
    repositories.reject(new TypeError("fetch failed"));
    await after(100);

    // Its other reads landed within the wait: the failed poll's draw is the one draw.
    expect(data.disconnected).toBe(true);
    expect(shown).toEqual([[true, ["no-any-copy"]]]);
  });

  it("shows a repository the daemon does not know as before, and Loading once the daemon then stops answering", async () => {
    readsThrough(async path => (path === "/api/repository" && up ? json({ error: "not-found" }, 404) : undefined));
    changeScope({ repository: "A", checkout: "/work/b" });
    await settle();
    expect([data.missing, data.loaded]).toEqual([true, true]);

    up = false;
    void refreshNow();
    await settle();

    expect([data.disconnected, data.loaded]).toEqual([true, false]);
  });

  it("shows the repositories that answer after the health read failed, with no repository in scope", async () => {
    const repositories = Promise.withResolvers<void>();
    readsThrough(async path => {
      if (path === "/healthz") throw new TypeError("fetch failed");
      if (path !== "/api/repositories") return undefined;
      await repositories.promise;
      return json({ repositories: [{ repositoryKey: "A", name: "app" }] });
    });
    const shown: Array<[number, boolean]> = [];
    atEachDraw(() => shown.push([data.repositories.length, data.loaded]));

    try {
      changeScope(null);
      await settle();
      expect(data.disconnected).toBe(true);
      expect(shown.filter(([, loaded]) => loaded)).toEqual([]);
      repositories.resolve();
      await after(100);

      expect(shown.at(-1)).toEqual([1, true]);
    } finally {
      repositories.resolve();
      await settle();
    }
  });

  it("shows a scope's lists once its own reads answer, though the health read failed", async () => {
    readsThrough(async path => {
      if (path === "/healthz") throw new TypeError("fetch failed");
      return undefined;
    });
    const loadedAtDraw: boolean[] = [];
    atEachDraw(() => loadedAtDraw.push(data.loaded));

    await openOn("overview");
    await after(100);

    expect([data.disconnected, loadedAtDraw.at(-1)]).toEqual([true, true]);
  });

  // A health answer that moves only the channel this computer updates from: the daemon and its version stay, as in
  // most answers that move what a page shows.
  const channelMoved = { version: "1", pid: 1, updateChannel: "next" };
  it.each([
    { path: "/healthz", body: channelMoved, shown: () => data.health, drawn: channelMoved },
    { path: "/api/repositories", body: { repositories: [{ repositoryKey: "A", name: "app" }] }, shown: () => data.repositories.length, drawn: 1 },
  ])("draws what $path brings as it lands after the poll's rules read failed", async ({ path, body, shown, drawn }) => {
    const held = Promise.withResolvers<void>();
    const count = Promise.withResolvers<void>();
    readsThrough(async read => {
      if (read === "/api/repository/rules") throw new TypeError("fetch failed");
      // The sidebar's conflict count, read after the health read, stays out: its own answer would draw the page.
      if (read === "/api/merge-assist") await count.promise;
      if (read !== path) return undefined;
      await held.promise;
      return json(body);
    });
    const seen: unknown[] = [];
    atEachDraw(() => seen.push(shown()));

    try {
      void refreshNow();
      await settle();
      expect(data.disconnected).toBe(true);
      // The reads that answered are drawn first, so only the held read's own report of a change draws it.
      await after(100);
      held.resolve();
      await after(100);

      expect(seen.at(-1)).toEqual(drawn);
    } finally {
      held.resolve();
      count.resolve();
      await settle();
    }
  });

  it("shows a new scope's page as loading while its own rules read is out, though the previous scope's answered", async () => {
    const oldRules = Promise.withResolvers<void>();
    const newRules = Promise.withResolvers<void>();
    let repositoriesReads = 0;
    let rulesReads = 0;
    readsThrough(async path => {
      if (path === "/api/repositories" && (repositoriesReads += 1) === 1) throw new TypeError("fetch failed");
      if (path === "/api/repository/rules") await ((rulesReads += 1) === 1 ? oldRules : newRules).promise;
      return undefined;
    });

    try {
      void refreshNow();
      await settle();
      changeScope({ repository: "A", checkout: "/work/b" });
      await settle();
      oldRules.resolve();
      await settle();
      expect(enter(ui.view)).toBe(false);

      newRules.resolve();
      await settle();
      expect(data.loaded).toBe(true);
    } finally {
      oldRules.resolve();
      newRules.resolve();
      await settle();
    }
  });

  it("reads the Overview entered from Sessions as loading at the switch's draw, until its own reads answer", async () => {
    await openOn("sessions");

    expect(enter("overview")).toBe(false);
    await settle();
    expect(data.loaded).toBe(true);
  });

  it.each<{ from: View; to: View }>([
    { from: "settings", to: "overview" }, { from: "pack", to: "overview" }, { from: "settings", to: "pack" },
  ])("shows $to entered from $from as loading while the daemon does not answer, until its own reads answer", async ({ from, to }) => {
    await openOn(from);
    up = false;
    expect(enter(to)).toBe(false);
    await settle();
    expect([data.disconnected, data.loaded]).toEqual([true, false]);

    up = true;
    void refreshNow();
    await settle();
    expect(data.loaded).toBe(true);
  });

  it("keeps the Overview entered while the Sessions reads are out loading when those answer, until its own do", async () => {
    await openOn("sessions");
    const held = Promise.withResolvers<void>();
    heldReads = held;
    void refreshNow();
    await settle();
    enter("overview");
    heldReads = undefined;
    const loadedAtDraw: boolean[] = [];
    atEachDraw(() => loadedAtDraw.push(data.loaded));

    held.resolve();
    await settle();
    expect([loadedAtDraw[0], loadedAtDraw.at(-1)]).toEqual([false, true]);
  });

  // The sidebar, the repository menu and a rule's sheet show the scope's rules, which every view reads, on any view.
  it("keeps the sidebar's No rule packs yet, the shown repository's rule count and a rule's edited copy as a view is entered while its reads are held", async () => {
    readsThrough(async path => (path === "/api/repository/rules" ? json(editedRules) : undefined));
    const sidebar = installDom();
    await openOn("settings");
    const shown = (): unknown[] => {
      renderSidenav(sidebar);
      return [sidebar.findAll(node => node.className === "sn-empty").map(node => node.textContent),
        repoCounts({ repositoryKey: "A" }), editedCopyOf(data.rules.get("no-any"))?.rule.id];
    };
    const before = shown();
    const held = Promise.withResolvers<void>();
    heldReads = held;

    try {
      expect(enter("overview")).toBe(false);
      const kept = [["No rule packs yet."], { total: 2, on: 1 }, "no-any-copy"];
      expect([before, shown()]).toEqual([kept, kept]);
    } finally {
      held.resolve();
      await settle();
    }
  });

  it("shows a pack page's edited-copy notice with its rules as it is entered from Settings, while its activity read is held", async () => {
    readsThrough(async path => {
      if (path === "/api/repository/rules") return json(editedRules);
      if (path === "/api/rule-packs") return json({ packs: [{ id: "typescript", name: "TypeScript", rules: [{ id: "no-any" }] }] });
      return undefined;
    });
    await openOn("settings");
    const held = Promise.withResolvers<void>();
    heldReads = held;

    try {
      expect([enter("pack"), notice()]).toEqual([false, ["no-any-copy"]]);
    } finally {
      held.resolve();
      await settle();
    }
  });

  // A rule's sheet opened while a poll is out, on a page that follows the stream, so no read comes after that poll
  // unasked: the pack page's activity read, or the stream's first read after the scope's first poll failed.
  it.each<{ opened: string; from: View; to: View | null; fails: string | null; holds: string }>([
    { opened: "a pack page entered from Sessions", from: "sessions", to: "pack", fails: null, holds: "/api/rules/activity" },
    { opened: "a pack page whose first poll failed", from: "pack", to: null, fails: "/api/repositories", holds: "/api/repositories" },
  ])("reads the violations of a rule's sheet opened on $opened, and shows them", async ({ from, to, fails, holds }) => {
    const held = Promise.withResolvers<void>();
    let failed = false;
    let violationReads = 0;
    const violation = { id: "v1", auditId: "a1", ruleId: "no-any", sessionId: "s1", at: 0 };
    readsThrough(async path => {
      if (path === fails && !failed) {
        failed = true;
        throw new TypeError("fetch failed");
      }
      if (path === holds) await held.promise;
      if (path !== "/api/violations") return undefined;
      violationReads += 1;
      return json({ violations: [violation], total: 1, nextCursor: null });
    });
    const shown: unknown[] = [];
    atEachDraw(() => shown.push(data.ruleFindings.owner === "no-any" ? data.ruleFindings.rows : null));

    try {
      await openOn(from);
      stream().send("t1");
      await settle();
      if (to !== null) enter(to);
      // The person clicks a rule the page drew.
      await after(100);
      openRule("no-any");
      held.resolve();
      await settle();
      await after(100);

      expect([violationReads, shown.at(-1)]).toEqual([1, [violation]]);
    } finally {
      held.resolve();
      await settle();
    }
  });

  it("reads the sidebar's due count with the reads of a view entered before its own reads answered in the scope", async () => {
    // The scope's first poll leaves the count, due, to the read after it.
    await openOn("sessions");
    const atOpen = readsOf("/api/merge-assist");
    enter("pack");
    await settle();

    expect([atOpen, readsOf("/api/merge-assist")]).toEqual([0, 1]);
  });

  it("keeps the lists of a view whose reads answered earlier in the scope when it is entered again while the daemon does not answer", async () => {
    await openOn("overview");
    enter("sessions");
    await settle();
    up = false;
    enter("overview");
    await settle();

    expect([data.disconnected, data.loaded]).toEqual([true, true]);
  });

  it("keeps a loaded view's lists when a rule's sheet opens over it while the daemon does not answer", async () => {
    await openOn("overview");
    up = false;
    ui.panel = { kind: "rule", id: "no-any" };
    void refreshNow();
    await settle();

    expect([data.disconnected, data.loaded]).toEqual([true, true]);
  });

  it("shows the Overview as loading when another range is picked under a rule's sheet while the daemon does not answer, and once the sheet closes", async () => {
    await openOn("overview");
    up = false;
    ui.panel = { kind: "rule", id: "no-any" };
    void refreshNow();
    await settle();

    expect(pick(30)).toBe(false);
    await settle();
    const loadedAtDraw: boolean[] = [];
    atEachDraw(() => loadedAtDraw.push(data.loaded));
    closePanel();
    void refreshNow();
    await settle();
    expect(loadedAtDraw).toEqual([false]);
  });

  it("shows the Overview as loading when another range is picked while the daemon does not answer, until that range's reads answer", async () => {
    await openOn("overview");
    up = false;
    void refreshNow();
    await settle();

    expect(pick(30)).toBe(false);
    await settle();
    expect(data.loaded).toBe(false);
    up = true;
    void refreshNow();
    await settle();
    expect(data.loaded).toBe(true);
  });

  it("keeps the Overview's lists while a range picked on a page whose daemon answers is read, and shows Loading once that read fails", async () => {
    await openOn("overview");
    const held = Promise.withResolvers<void>();
    let activityReads = 0;
    // The next poll's first activity read answers once the daemon has stopped; the range picked meanwhile is read after it.
    readsThrough(async path => {
      if (path !== "/api/rules/activity" || (activityReads += 1) > 1) return undefined;
      await held.promise;
      return json({ rules: {}, sessions: 0 });
    });
    void refreshNow();
    await settle();

    expect(pick(30)).toBe(true);
    up = false;
    held.resolve();
    await settle();
    expect([data.disconnected, data.loaded]).toEqual([true, false]);
  });

  it("opens the stream again after the pause once the daemon answers, and reads at its first message", async () => {
    stream().send("t1");
    await settle();
    up = false;
    stream().end();
    await settle();

    up = true;
    await vi.advanceTimersToNextTimerAsync();
    await settle();
    expect(streams).toHaveLength(2);
    const before = readsOf("/api/repositories");
    stream().send("t9");
    await settle();

    expect(readsOf("/api/repositories")).toBe(before + 1);
    expect(data.disconnected).toBe(false);
  });

  it("opens the stream again after the pause though the read after its end never answers", async () => {
    stream().send("t1");
    await settle();
    // The daemon takes connections but answers no read, as when its event loop is stuck.
    const unanswered: (() => void)[] = [];
    vi.stubGlobal("fetch", async (input: URL, init: { signal?: AbortSignal } = {}) => {
      const url = new URL(input);
      if (url.pathname === "/api/changes") return openStream(init.signal!);
      reads.push(url.pathname);
      return new Promise<Response>(resolve => unanswered.push(() => resolve(answer(url))));
    });
    stream().end();
    await settle();

    await after(5_000);

    expect(streams).toHaveLength(2);
    // The reads answer at last, so the next test's reads are not held behind them.
    for (const reply of unanswered) reply();
    await settle();
  });

  it("reads the sidebar's count again at a new stream's first message, since a conflict event may have come while none was open", async () => {
    stream().send("t1");
    await settle();
    stream().send("t2");
    await settle();
    expect(readsOf("/api/merge-assist")).toBe(1);

    setHidden(true);
    setHidden(false);
    await settle();
    stream().send("t2");
    await settle();

    expect(readsOf("/api/merge-assist")).toBe(2);
  });

  it("ends the stream while the tab is hidden, and follows a new one when it shows again", async () => {
    stream().send("t1");
    await settle();

    setHidden(true);
    expect(stream().signal.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);

    setHidden(false);
    await settle();
    expect(streams).toHaveLength(2);
  });

  it("reads nothing while hidden though the Merge Assist page showing gh signed in hid with a read out", async () => {
    ui.view = "merge";
    githubReading = { at: Date.now() };
    stream().send("t1");
    await settle();
    heldReads = Promise.withResolvers();
    stream().send("t2");
    await settle();

    setHidden(true);
    heldReads.resolve();
    await settle();
    const before = reads.length;
    await after(10 * 60_000);

    expect(reads.length).toBe(before);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("reads nothing while hidden though the daemon stopped answering the read out as the tab hid", async () => {
    stream().send("t1");
    await settle();
    heldReads = Promise.withResolvers();
    stream().send("t2");
    await settle();

    setHidden(true);
    up = false;
    heldReads.resolve();
    await settle();
    expect(data.disconnected).toBe(true);
    // Back while the tab stays hidden: a read the page tried then would be counted.
    up = true;
    const before = reads.length;
    await after(60_000);

    expect(reads.length).toBe(before);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("opens the stream again once two beats are missed, as when the daemon's loop is stuck or a network dropped it", async () => {
    stream().send("t1");
    await settle();

    await after(12_000);

    expect(streams).toHaveLength(2);
    expect(streams[0]!.signal.aborted).toBe(true);
  });

  it("reads at the pace once a stream that never brought a message misses two beats, as through a proxy that buffers it, until one comes", async () => {
    // Main's pace from the page's first read, while a new stream is tried every two beats.
    await after(12_000);
    expect(streams).toHaveLength(2);
    expect(readsOf("/api/repositories")).toBe(2);

    // 11 reads after the first in its first 57 s.
    for (let second = 12; second < 57; second += 5) await after(5_000);
    expect(readsOf("/api/repositories")).toBe(11);
    expect(streams).toHaveLength(5);

    stream().send("t1");
    await settle();
    const followed = readsOf("/api/repositories");
    for (let beat = 0; beat < 4; beat += 1) {
      await after(5_000);
      stream().send("t1");
      await settle();
    }
    expect(readsOf("/api/repositories")).toBe(followed);
  });

  it("reads nothing at the pace when a stream that already brought a message misses two beats", async () => {
    stream().send("t1");
    await settle();

    await after(12_000);
    await after(11_000);

    expect(streams).toHaveLength(2);
    expect(readsOf("/api/repositories")).toBe(1);
  });

  it("reads at the pace when a stream opened after one that brought messages misses two beats before its first message", async () => {
    stream().send("t1");
    await settle();
    await after(12_000);
    expect(readsOf("/api/repositories")).toBe(1);

    // The new stream brings nothing: the path may hold it whole now, whatever the first one did.
    await after(12_000);
    await after(10_000);

    expect(readsOf("/api/repositories")).toBe(4);
  });

  it("says the daemon answers at the first retry after a restart behind a proxy that holds every stream and hands on what it held when the connection closed, then reads at the pace", async () => {
    for (let second = 0; second < 40; second += 5) await after(5_000);
    // The daemon stops: the proxy hands on the open stream's token and a beat, and the connection ends.
    up = false;
    stream().send("t1");
    stream().send("t1");
    stream().end();
    await settle();
    await after(20_000);
    // Back; from then the proxy holds every stream again. The reads at the handed-on token and at the end failed within
    // one pause, which doubled once (10 s); the retry's failed read doubled it to 20 s, as the poll's did, so the first
    // retry after the daemon is back is 10 s on.
    up = true;
    const back = readsOf("/api/repositories");

    await after(12_000);
    expect(data.disconnected).toBe(false);
    expect(readsOf("/api/repositories")).toBe(back + 1);

    await after(18_000);
    const steady = readsOf("/api/repositories");
    await after(30_000);
    expect(readsOf("/api/repositories")).toBe(steady + 6);
  });

  it("reads when the stream ends after a read failed, and doubles the pause once for both failures, as the poll did", async () => {
    stream().send("t1");
    await settle();
    failing.add("/api/repositories");
    stream().send("t2");
    await settle();
    expect(data.disconnected).toBe(true);
    const before = readsOf("/api/repositories");

    stream().end();
    await settle();
    expect(readsOf("/api/repositories")).toBe(before + 1);
    failing.clear();

    // The pause doubled once, from 5 s to 10 s, though two reads failed within it: the retry reads, and its answer
    // opens a new stream.
    await after(10_000);
    expect(readsOf("/api/repositories")).toBe(before + 2);
    expect(data.disconnected).toBe(false);
    expect(streams).toHaveLength(2);
  });

  it("reads every 5 s as before when the daemon serves no stream, as an older Rerail does", async () => {
    setHidden(true);
    streams404 = true;
    setHidden(false);
    await settle();
    const before = readsOf("/api/repositories");

    await after(5_000);
    await after(5_000);

    expect(readsOf("/api/repositories")).toBe(before + 2);
  });

  it("reads every 5 s as before in a tab past the browser's stream slots, so other tabs' requests keep a connection", async () => {
    setHidden(true);
    vi.stubGlobal("navigator", { locks: { request: async (_name: string, _options: object, held: (lock: null) => Promise<boolean>) => held(null) } });
    const opened = streams.length;
    setHidden(false);
    await settle();
    const before = readsOf("/api/repositories");

    await after(5_000);

    expect(streams).toHaveLength(opened);
    expect(readsOf("/api/repositories")).toBe(before + 1);
  });

  it("reads the sidebar's Merge Assist count at a conflict event, and not at every change", async () => {
    stream().send("t1");
    await settle();
    // The count waits for the first read, which draws the page.
    stream().send("t2");
    await settle();
    expect(readsOf("/api/merge-assist")).toBe(1);

    await after(5_000);
    stream().send("t3");
    await settle();
    expect(readsOf("/api/merge-assist")).toBe(1);

    await after(5_000);
    stream().send("t3", "conflicts");
    await settle();
    expect(readsOf("/api/merge-assist")).toBe(2);
  });

  it("reads again at the poll's pace after a read fails while the stream stays open, as the poll read again", async () => {
    stream().send("t1");
    await settle();
    failing.add("/api/repositories");
    stream().send("t2");
    await settle();
    expect(data.disconnected).toBe(true);
    failing.clear();
    // The daemon beats with nothing new, so no message asks for a read: the read that failed is tried again.
    stream().send("t2");
    await settle();
    const before = readsOf("/api/repositories");

    // The pace doubled at the failure, from 5 s to 10 s, as the poll's did.
    await after(10_000);

    expect(readsOf("/api/repositories")).toBe(before + 1);
    expect(data.disconnected).toBe(false);
  });

  it("holds no stream without Web Locks, as on a page that is not a secure context, and reads every 5 s as before", async () => {
    setHidden(true);
    vi.stubGlobal("navigator", {});
    const opened = streams.length;
    setHidden(false);
    await settle();
    const before = readsOf("/api/repositories");

    await after(5_000);
    await after(5_000);

    expect(streams).toHaveLength(opened);
    expect(readsOf("/api/repositories")).toBe(before + 2);
  });

  it("counts the page behind from a new token until a read begun after it answers, whatever the beats say", async () => {
    stream().send("t1");
    await settle();
    expect(data.behindSince).toBe(0);
    const unanswered: (() => void)[] = [];
    vi.stubGlobal("fetch", async (input: URL, init: { signal?: AbortSignal } = {}) => {
      const url = new URL(input);
      if (url.pathname === "/api/changes") return openStream(init.signal!);
      reads.push(url.pathname);
      return new Promise<Response>(resolve => unanswered.push(() => resolve(answer(url))));
    });
    await after(5_000);
    stream().send("t2");
    await settle();
    const behind = data.behindSince;
    expect(behind).toBeGreaterThan(0);

    await after(5_000);
    stream().send("t2");
    await settle();
    expect(data.behindSince).toBe(behind);

    for (const reply of unanswered) reply();
    await settle();
    expect(data.behindSince).toBe(0);
  });

  it("counts the page behind from a read the person asks for until it answers, whatever the beats say", async () => {
    stream().send("t1");
    await settle();
    const unanswered: (() => void)[] = [];
    vi.stubGlobal("fetch", async (input: URL, init: { signal?: AbortSignal } = {}) => {
      const url = new URL(input);
      if (url.pathname === "/api/changes") return openStream(init.signal!);
      reads.push(url.pathname);
      return new Promise<Response>(resolve => unanswered.push(() => resolve(answer(url))));
    });
    await after(1_000);
    const asked = Date.now();
    void refreshNow();
    await settle();

    for (let beat = 0; beat < 3; beat += 1) {
      await after(5_000);
      stream().send("t1");
      await settle();
    }
    expect(data.readingSince).toBe(asked);

    // Answered, it no longer holds the page behind, and the next case's reads join no read of this one.
    for (const reply of unanswered) reply();
    await settle();
    expect(data.readingSince).toBe(0);
  });

  it("reads at the first beat past the activity window's own boundary, as Today's at local midnight", async () => {
    vi.setSystemTime(new Date(2026, 10, 18, 23, 59, 57));
    ui.range = 0;
    stream().send("t1");
    await settle();
    const before = readsOf("/api/repositories");

    await after(2_000);
    stream().send("t1");
    await settle();
    expect(readsOf("/api/repositories")).toBe(before);

    await after(2_000);
    stream().send("t1");
    await settle();
    expect(readsOf("/api/repositories")).toBe(before + 1);
  });

  it("reads at each beat while the Merge Assist page shows a scan running, whose process can end unheard, and not after", async () => {
    ui.view = "merge";
    scanning = true;
    stream().send("t1");
    await settle();
    expect(readsOf("/api/merge-assist")).toBe(1);

    await after(5_000);
    scanning = false;
    stream().send("t1");
    await settle();
    expect(readsOf("/api/merge-assist")).toBe(2);

    await after(5_000);
    stream().send("t1");
    await settle();
    expect(readsOf("/api/merge-assist")).toBe(2);
  });

  it("reads at each beat while the Merge Assist page shows gh signed out, and nothing while Merge Assist is off and runs no gh", async () => {
    ui.view = "merge";
    githubState = "signed-out";
    stream().send("t1");
    await settle();
    await after(5_000);
    stream().send("t1");
    await settle();
    expect(readsOf("/api/merge-assist")).toBe(2);

    githubState = "unchecked";
    await after(5_000);
    stream().send("t1");
    await settle();
    await after(5_000);
    stream().send("t1");
    await settle();

    expect(readsOf("/api/merge-assist")).toBe(3);
  });

  it("asks for the Merge Assist status once when the daemon reads gh's sign-in again, so a sign-out shows, though the browser's clock is 10 minutes behind the daemon's", async () => {
    ui.view = "merge";
    daemonAheadMs = 10 * 60_000;
    githubReading = { at: Date.now() + daemonAheadMs - 60_000 };
    stream().send("t1");
    await settle();
    expect(readsOf("/api/merge-assist")).toBe(1);
    // gh signs out meanwhile; the daemon reads it again for a status past its five minutes, 4 minutes from now.
    githubNext = "signed-out";

    for (let beat = 0; beat < 47; beat += 1) {
      await after(5_000);
      stream().send("t1");
      await settle();
    }
    await after(4_999);
    expect(readsOf("/api/merge-assist")).toBe(1);
    await after(2);

    expect(readsOf("/api/merge-assist")).toBe(2);
    expect(data.mergeAssist?.readiness.github.state).toBe("signed-out");
  });

  it("asks for the Merge Assist status at most every 5 s while the daemon says gh is due now, as the poll asked", async () => {
    ui.view = "merge";
    githubReading = { at: Date.now() };
    githubDueNow = true;
    stream().send("t1");
    await settle();
    expect(readsOf("/api/merge-assist")).toBe(1);

    for (let beat = 0; beat < 2; beat += 1) {
      await after(5_000);
      stream().send("t1");
      await settle();
    }

    expect(readsOf("/api/merge-assist")).toBe(3);
  });

  it("wakes for gh's sign-in on no page but Merge Assist's, though the sidebar's count holds a reading", async () => {
    githubReading = { at: Date.now() };
    stream().send("t1");
    await settle();
    // The count waits for the first read, which draws the page.
    stream().send("t2");
    await settle();
    expect(data.mergeAssist?.readiness.github.readAgainInMs).toBe(5 * 60_000);
    // Only the watch for two missed beats waits: no wake is set for the reading on this page.
    expect(vi.getTimerCount()).toBe(1);
    const before = reads.length;

    // Past the reading's five minutes, the stream beating with nothing new.
    for (let beat = 0; beat < 61; beat += 1) {
      await after(5_000);
      stream().send("t2");
      await settle();
    }

    expect(reads.length).toBe(before);
  });
});
