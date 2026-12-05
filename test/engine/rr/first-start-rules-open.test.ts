import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { mkdir, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AdapterDelivery, AdapterEvent, RerailHost } from "../../../src/engine/index.js";
import * as native from "../../../src/engine/native/native.js";
import type { NativeBinding } from "../../../src/engine/native/native.js";
import { SqliteAuditStore } from "../../../src/engine/audit/audit-store.js";
import { CheckoutRerailRuns } from "../../../src/engine/rr/rr-checkout-runs.js";
import { CheckoutRrSession } from "../../../src/engine/rr/rr-checkout-session.js";
import { RerailRuntime, SqliteSessionReader } from "../../../src/runtime/index.js";
import { temporaryDirectories, testEmbedder } from "../../support/hook-events.js";
import { installPackDirectory } from "../../support/installed-packs.js";
import { setUpTestRepository } from "../../support/repository-rules.js";
import { gateOpenings } from "../support/opening-gate.js";

/**
 * A session's first boundaries meet its code rules while they open. The opening compiles the rules and nothing more:
 * the checkout's store (Git's discovery and its snapshot, 0.5 to 2.2 s for 1,200 files on Windows) attaches behind it,
 * since an edit's check waits for the store itself, and the checkout's first `.rerail` run (1.2 to 2.9 s for three
 * packs over five files on Linux) goes on behind it. In Claude Code, Codex and Cursor a first boundary that needs the
 * rules waits for that opening (up to 20 s, the docs' "wait up to 20 seconds for its rules"), so the session's first
 * write is checked at its own result: the release journeys send it 0.6 s after the session's start.
 */

const temporaryDirectory = temporaryDirectories("rerail-first-start-");

/** The wait for the session's rules a hook host's boundary takes (`RULES_OPEN_WAIT_MS`). */
const RULES_OPEN_WAIT_MS = 20_000;
/** The cap on an opening's wait for the checkout's first `.rerail` run (`OPEN_WAIT_MS`). */
const OPEN_WAIT_MS = 5_000;

afterEach(() => {
  vi.restoreAllMocks();
});

/**
 * The daemon's timers, watched: a timer of `dropped` ms never fires, so a wait it caps waits for its own work alone;
 * `next(ms)` settles once a timer of `ms` is set from then on, as a bounded wait starts.
 */
function watchTimers(dropped?: number) {
  const real = globalThis.setTimeout;
  const waiting: { ms: number; armed: () => void }[] = [];
  const watched = (callback: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) => {
    for (const each of waiting.filter(entry => entry.ms === ms)) each.armed();
    return real(ms === dropped ? () => undefined : callback, ms, ...args);
  };
  vi.spyOn(globalThis, "setTimeout").mockImplementation(watched as unknown as typeof setTimeout);
  return {
    next: (ms: number) => new Promise<void>(armed => { waiting.push({ ms, armed }); }),
  };
}

/**
 * The engine's work on each of the session's workspaces, held until `release`: every asynchronous call of a code-rule
 * workspace (the store's attach, a buffered apply), as a large checkout's attach is, and the checkout's first `.rerail`
 * run (`CheckoutRrSession.warm`). The rules' compile is not held.
 */
function holdEngineWork() {
  const held = Promise.withResolvers<void>();
  const binding = native.loadNativeBinding();
  class Workspace {
    constructor() {
      return new Proxy(new binding.CodeRuleDslWorkspace(), {
        get(target, key) {
          const value: unknown = Reflect.get(target, key, target);
          if (typeof value !== "function") return value;
          const method = value.bind(target) as (...args: unknown[]) => unknown;
          return typeof key === "string" && key.endsWith("Async") ? async (...args: unknown[]) => { await held.promise; return await method(...args); } : method;
        },
      });
    }
  }
  vi.spyOn(native, "loadNativeBinding").mockReturnValue(Object.assign(Object.create(binding) as NativeBinding, { CodeRuleDslWorkspace: Workspace }));
  vi.spyOn(CheckoutRrSession.prototype, "warm").mockImplementation(() => held.promise);
  return { release: () => held.resolve() };
}

/** Writes and installs in the test's Rerail home a pack whose one JSON rule, `fsopen-needle`, flags `NEEDLE` in Python files. */
function installNeedlePack(folder: string): void {
  const directory = join(folder, "fsopen");
  mkdirSync(join(directory, "rules"), { recursive: true });
  writeFileSync(join(directory, "package.json"), JSON.stringify({
    name: "@neralabs/rerail-pack-fsopen", version: "1.0.0", license: "Apache-2.0", files: ["pack.json", "rules"], peerDependencies: { "@neralabs/rerail": ">=0.1.0-0" },
  }));
  writeFileSync(join(directory, "pack.json"), JSON.stringify({
    format: "rerail.rule-pack/v1", id: "fsopen", name: "fsopen", category: "language", covers: "Test pack fsopen.", reason: "matches Python",
    match: { any: [{ files: ["**/*.py"], label: "*.py files" }] },
    rules: [{ id: "fsopen-needle", document: "rules/fsopen-needle.json", title: "fsopen-needle", group: "fsopen" }],
  }));
  writeFileSync(join(directory, "rules", "fsopen-needle.json"), JSON.stringify({
    format: "rerail.policy/v1", id: "fsopen-needle", revision: 1, mode: "steer", title: "No NEEDLE", description: "Keep NEEDLE out of Python files.",
    scope: { include: ["**/*.py"], exclude: [] },
    clauses: [{ id: "needle", violation: { code: "NEEDLE", anchor: "witness.span", message: "No NEEDLE" }, forbid: { regex: { pattern: "NEEDLE", source: "file.content" } } }],
  }));
  // Recorded as installed from the registry: Rerail's own pack from npm, which steers with no approval.
  installPackDirectory(directory, "@neralabs/rerail-pack-fsopen", undefined, "1.0.0");
}

/**
 * A Git checkout set up with the needle pack, whose committed `api/old.py` already breaks the rule on its first line,
 * and a runtime over it, as a daemon that has not met the session; `reopen` closes the session as the daemon's idle
 * close does and sends the person's next prompt, which opens it again.
 */
async function firstStart(host: RerailHost = "claude-code") {
  const root = await realpath(await temporaryDirectory({ started: false }));
  const databasePath = join(root, "rerail.sqlite");
  const folder = join(root, "app");
  await mkdir(join(folder, "api"), { recursive: true });
  await writeFile(join(folder, "api", "old.py"), "NEEDLE = 0\n");
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=Rerail", "-c", "user.email=rerail@local", ...args], { cwd: folder, stdio: "ignore" });
  git("init", "--quiet");
  git("add", "-A");
  git("commit", "--quiet", "-m", "seed");
  installNeedlePack(join(root, "packs"));
  setUpTestRepository(folder, { packs: ["fsopen"] }, databasePath);
  const kept = new Map<string, Parameters<SuspendedSessions["keep"]>[0]>();
  const runtime = new RerailRuntime({
    storageRoot: join(root, "sessions"), databasePath, workspaceRoot: folder, embedder: testEmbedder, autostart: false,
    suspendedSessions: {
      keep: suspension => void kept.set(suspension.descriptor.sessionId, suspension),
      get: sessionId => kept.get(sessionId),
      take: sessionId => { const suspension = kept.get(sessionId); kept.delete(sessionId); return suspension; },
    },
  });
  const session = { host, sessionId: "first-start", cwd: folder };
  const ids = { sessionId: session.sessionId, session };
  const call = (toolCallId: string, toolName: string, input: { file_path: string; content?: string }, kind: "edit" | "read") =>
    runtime.ingest({ kind: "call", eventId: `${toolCallId}-call`, ...ids, toolCallId, toolName, input, effect: kind === "edit" ? { kind, files: [input.file_path] } : { kind } });
  const result = (toolCallId: string, toolName: string) =>
    runtime.ingest({ kind: "result", eventId: `${toolCallId}-result`, ...ids, toolCallId, toolName, output: "ok" });
  /** The boundaries the session's history counts as answered before its code rules were running. */
  const rulesPending = () => {
    const reader = new SqliteSessionReader(databasePath);
    try {
      return reader.events(session.sessionId).filter(event => event.kind === "code-rules-pending").map(event => event.payload);
    } finally {
      reader.close();
    }
  };
  /** The session's audit failures of the evaluator's own rules (`catalog`): the ones its opening records. */
  const catalogFailures = () => {
    const audits = new SqliteAuditStore(databasePath);
    try {
      return audits.list().audits.flatMap(audit => audit.failures).filter(failure => failure.clauseId === "catalog").map(failure => failure.message);
    } finally {
      audits.close();
    }
  };
  return {
    runtime, session, folder, rulesPending, catalogFailures,
    start: () => runtime.ingest({ kind: "session-start", eventId: "start", session } satisfies AdapterEvent),
    read: async (toolCallId: string, path: string) => [
      ...await call(toolCallId, "Read", { file_path: join(folder, path) }, "read"), ...await result(toolCallId, "Read"),
    ],
    /** The call of a Write of `content` to `path`; `done` writes the file and answers its result. */
    writeCall: (toolCallId: string, path: string, content: string) => ({
      answer: call(toolCallId, "Write", { file_path: join(folder, path), content }, "edit"),
      done: async (): Promise<readonly AdapterDelivery[]> => {
        await writeFile(join(folder, path), content);
        return await result(toolCallId, "Write");
      },
    }),
    turnEnd: (eventId: string) => runtime.ingest({ kind: "turn-end", eventId, sessionId: session.sessionId, text: "done" }),
    reopen: async () => {
      expect(await runtime.closeIdleSession(session.sessionId)).toMatchObject({ kind: "suspended" });
      await runtime.ingest({ kind: "user-prompt", eventId: "back", ...ids, text: "go on" });
    },
  };
}
type SuspendedSessions = NonNullable<ConstructorParameters<typeof RerailRuntime>[0]["suspendedSessions"]>;

/** The lines a delivery's steer names. */
const named = (deliveries: readonly AdapterDelivery[]) => deliveries.flatMap(delivery => [...delivery.content.matchAll(/`([^`]+:\d+:\d+)`/gu)].map(match => match[1]));

describe("a session's first start, while its rules open", () => {
  // The budget of the opening: the rules' compile, and no engine work after it. A step that joins it (the store's
  // attach, the first `.rerail` run, any asynchronous call of the engine's workspace) holds every first boundary of a
  // Claude Code session for as long as it takes, and answers OMP's and Pi's without code rules meanwhile.
  it.each(["claude-code", "omp"] as const)("opens a %s session's rules while the engine still attaches the checkout's store and makes its first .rerail run", async host => {
    watchTimers(OPEN_WAIT_MS);
    const engine = holdEngineWork();
    const test = await firstStart(host);
    try {
      await test.start();
      await test.runtime.codeRulesOpened(test.session.sessionId);
      // The rules are open; the first write is checked once the store has attached, which the result waits for.
      engine.release();
      const write = test.writeCall("w1", join("api", "edited.py"), "NEEDLE = 1\n");
      expect(await write.answer).toEqual([]);
      expect(named(await write.done())).toEqual(["api/edited.py:1:1"]);
      expect(test.rulesPending()).toEqual([]);
    } finally {
      engine.release();
      await test.runtime.dispose();
    }
  }, 60_000);

  it("waits at a Claude Code session's first write for rules still opening, and steers the write at its own result", async () => {
    const timers = watchTimers();
    const openings = gateOpenings();
    const test = await firstStart();
    try {
      await test.start();
      await vi.waitFor(() => expect(openings.openings).toHaveLength(1));
      // A read needs no rules: it goes on at once, and skipped no check.
      expect(await test.read("r1", join("api", "old.py"))).toEqual([]);
      // The write waits for the rules, within its bound, instead of going on without them.
      const waits = timers.next(RULES_OPEN_WAIT_MS);
      const write = test.writeCall("w1", join("api", "old.py"), "NEEDLE = 0\nNEEDLE = 1\n");
      const first = await Promise.race([waits.then(() => "waits for the rules"), write.answer.then(() => "answered without them")]);
      expect(first).toBe("waits for the rules");
      openings.openings[0]!.release();
      expect(await write.answer).toEqual([]);
      // Checked at its own result against the file as the call found it: only the line the write added steers.
      expect(named(await write.done())).toEqual(["api/old.py:2:1"]);
      expect(await test.turnEnd("stop")).toEqual([]);
      expect(test.rulesPending()).toEqual([]);
    } finally {
      for (const opening of openings.openings) opening.release();
      await test.runtime.dispose();
    }
  }, 60_000);
});

describe("a session's first start whose store cannot attach", () => {
  // The attach goes on behind the opening, so its failure comes after the rules opened: the workspace is closed and the
  // failure recorded once, as when the opening awaited it.
  it("records the attach's failure once, as the evaluator's own, and checks nothing with the workspace it closed", async () => {
    const binding = native.loadNativeBinding();
    class Workspace {
      constructor() {
        return new Proxy(new binding.CodeRuleDslWorkspace(), {
          get(target, key) {
            if (key === "enableStorageAsync") return async () => { throw new Error("the store refused"); };
            const value: unknown = Reflect.get(target, key, target);
            return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
          },
        });
      }
    }
    vi.spyOn(native, "loadNativeBinding").mockReturnValue(Object.assign(Object.create(binding) as NativeBinding, { CodeRuleDslWorkspace: Workspace }));
    const test = await firstStart();
    try {
      await test.start();
      await test.runtime.codeRulesOpened(test.session.sessionId);
      const write = test.writeCall("w1", join("api", "edited.py"), "NEEDLE = 1\n");
      expect(await write.answer).toEqual([]);
      expect(named(await write.done())).toEqual([]);
      expect(test.catalogFailures()).toEqual(["the store refused"]);
    } finally {
      await test.runtime.dispose();
    }
  }, 60_000);
});

describe("which openings wait for the checkout's first .rerail run", () => {
  // A session that opens again in a hook host has its rules wait for the first run, at most 5 s, so its first edit is
  // checked warm; a first start, and OMP and Pi, run it behind the opening.
  it.each([
    { host: "claude-code", firstRuns: ["behind", "waited"] },
    { host: "omp", firstRuns: ["behind", "behind"] },
  ] as const)("waits for it where a $host session opens again, and at no first start", async ({ host, firstRuns }) => {
    const open = vi.spyOn(CheckoutRerailRuns.prototype, "open");
    const test = await firstStart(host);
    try {
      await test.start();
      await test.runtime.codeRulesOpened(test.session.sessionId);
      await test.turnEnd("baseline");
      await test.reopen();
      await test.runtime.codeRulesOpened(test.session.sessionId);
      expect(open.mock.calls.map(([firstRun]) => firstRun)).toEqual(firstRuns);
    } finally {
      await test.runtime.dispose();
    }
  }, 60_000);
});
