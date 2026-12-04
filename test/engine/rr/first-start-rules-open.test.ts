import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { mkdir, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AdapterDelivery, AdapterEvent } from "../../../src/engine/index.js";
import { CheckoutRrSession } from "../../../src/engine/rr/rr-checkout-session.js";
import { RerailRuntime, SqliteSessionReader } from "../../../src/runtime/index.js";
import { effectOf } from "../../support/engine/tool-effects.js";
import { temporaryDirectories, testEmbedder } from "../../support/hook-events.js";
import { installPackDirectory } from "../../support/installed-packs.js";
import { setUpTestRepository } from "../../support/repository-rules.js";

/**
 * A session's first start opens its code rules while the checkout's first `.rerail` run, which reads the whole checkout
 * and compiles every rule (seconds), goes on: no boundary waits for that opening, so until it ends the session's tool
 * calls, results and turn ends answer without code rules, the rules the daemon runs itself included. The first run is
 * held here until the test ends (`CheckoutRrSession.warm`), as a slow one is.
 */

const temporaryDirectory = temporaryDirectories("rerail-first-start-");

afterEach(() => {
  vi.restoreAllMocks();
});

/** Settles once every task the JS thread has queued now has run. */
const queuedWorkRan = () => new Promise<void>(resolve => setImmediate(resolve));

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

/** A Git checkout set up with the needle pack, and a runtime over it, as a daemon that has not met the session. */
async function firstStart() {
  const root = await realpath(await temporaryDirectory({ started: false }));
  const databasePath = join(root, "rerail.sqlite");
  const folder = join(root, "app");
  await mkdir(join(folder, "api"), { recursive: true });
  await writeFile(join(folder, "api", "x.py"), "def x():\n    return 1\n");
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=Rerail", "-c", "user.email=rerail@local", ...args], { cwd: folder, stdio: "ignore" });
  git("init", "--quiet");
  git("add", "-A");
  git("commit", "--quiet", "-m", "seed");
  installNeedlePack(join(root, "packs"));
  setUpTestRepository(folder, { packs: ["fsopen"] }, databasePath);
  const runtime = new RerailRuntime({ storageRoot: join(root, "sessions"), databasePath, workspaceRoot: folder, embedder: testEmbedder, autostart: false });
  const session = { host: "claude-code" as const, sessionId: "first-start", cwd: folder };
  /** A Write of `content` to `path` in the checkout: its call, the write, its result; the result's answer. */
  const write = async (toolCallId: string, path: string, content: string): Promise<readonly AdapterDelivery[]> => {
    const input = { file_path: join(folder, path), content };
    const event = (kind: "call" | "result"): AdapterEvent => (kind === "call"
      ? { kind, eventId: `${toolCallId}-call`, sessionId: session.sessionId, session, toolCallId, toolName: "Write", input, effect: effectOf("Write", input) }
      : { kind, eventId: `${toolCallId}-result`, sessionId: session.sessionId, session, toolCallId, toolName: "Write", output: "ok" });
    await runtime.ingest(event("call"));
    await writeFile(join(folder, path), content);
    return await runtime.ingest(event("result"));
  };
  /** The boundaries the session's history counts as answered before its code rules were running. */
  const rulesPending = () => {
    const reader = new SqliteSessionReader(databasePath);
    try {
      return reader.events(session.sessionId).filter(event => event.kind === "code-rules-pending").map(event => event.payload);
    } finally {
      reader.close();
    }
  };
  return { runtime, session, write, rulesPending };
}

/** The checkout's first `.rerail` run, held until `release`: `asked` settles once the opening has asked for it. */
function holdFirstRun() {
  const asked = Promise.withResolvers<void>();
  const held = Promise.withResolvers<void>();
  vi.spyOn(CheckoutRrSession.prototype, "warm").mockImplementation(() => {
    asked.resolve();
    return held.promise;
  });
  return { asked: asked.promise, release: () => held.resolve() };
}

describe("a Claude Code session's first start, while its checkout's first .rerail run goes on", () => {
  it("opens the session's code rules without waiting for that run, and steers its first write in the write's own result", async () => {
    const { runtime, session, write, rulesPending } = await firstStart();
    const firstRun = holdFirstRun();
    try {
      await runtime.ingest({ kind: "session-start", eventId: "start", session });
      await firstRun.asked;
      // Once the opening has asked for the run, what is left of it is work the JS thread has queued already.
      const opened = runtime.codeRulesOpened(session.sessionId).then(() => "open" as const);
      expect(await Promise.race([opened, queuedWorkRan().then(() => "waits for the first run" as const)])).toBe("open");

      const result = await write("w1", join("api", "edited.py"), "NEEDLE = 1\n");
      expect(result.flatMap(delivery => delivery.ruleIds)).toContain("fsopen-needle");
      expect(rulesPending()).toEqual([]);
    } finally {
      firstRun.release();
      await runtime.dispose();
    }
  }, 60_000);
});
