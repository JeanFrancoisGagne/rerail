import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import { constants, existsSync, lstatSync, readFileSync } from "node:fs";
import * as files from "node:fs/promises";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { pendingPath, persistPending, routeDeliveries, sessionFilesMayExist, withSessionLock } from "../../src/harness/hook-adapter.js";
import * as hookHost from "../../src/harness/hook-host.js";
import { runClaudeHook } from "../../src/hosts/claude/index.js";
import { runCodexHook } from "../../src/hosts/codex/index.js";
import { ENGINE_CHALLENGE_HEADER, ENGINE_PROOF_PATH, encodeRerailEventResult, engineProof, parseEngineRequest } from "../../src/runtime/index.js";
import { serveText } from "../support/hook-events.js";
import { recordAsDaemon, testEngineEndpoint } from "../support/platform/engine-endpoint.js";
import { removeFolder } from "../support/platform/remove-folder.js";
import { startTestRepository } from "../support/started-repository.js";

vi.mock("node:fs/promises", { spy: true });
vi.mock("node:fs", { spy: true });

/** A pid no live process can hold on the platforms Rerail supports. */
const DEAD_PID = 2 ** 22 - 1;

const roots: string[] = [];
afterEach(async () => {
  vi.mocked(writeFile).mockReset();
  for (const operation of [...REMOVALS, ...RENAMES]) vi.mocked(operation).mockReset();
  vi.mocked(lstatSync).mockReset();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await Promise.all(roots.splice(0).map(root => removeFolder(root)));
});

async function lockRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "rerail-session-lock-"));
  roots.push(root);
  return root;
}

/** The next lock file create fails with `code`, as Windows fails it while another hook of the session deletes that file. */
function failNextLockCreate(code: string): void {
  vi.mocked(writeFile).mockImplementationOnce(async path => {
    throw Object.assign(new Error(`${code}: operation not permitted, open '${String(path)}'`), { code, syscall: "open" });
  });
}

function lockPath(root: string, host = "claude-code"): string {
  return join(root, `${host}-locks`, `${createHash("sha256").update("session-1").digest("hex")}.lock`);
}

/** A lock file at `root` for session-1 holding `text`, as a hook that ended holding the lock left it. */
async function leftLock(root: string, text: string): Promise<void> {
  const lock = lockPath(root);
  await mkdir(dirname(lock), { recursive: true });
  await writeFile(lock, text);
}

/** The next removal fails with `code`, as Windows refuses it while a scanner holds the file this hook just wrote. */
function refuseNextRemoval(code: string): void {
  vi.mocked(rm).mockImplementationOnce(async path => {
    throw Object.assign(new Error(`${code}: operation not permitted, unlink '${String(path)}'`), { code, syscall: "unlink" });
  });
}

/** Every removal fails with `code`, which no retry waits out. */
function refuseRemovals(code: string): void {
  vi.mocked(rm).mockImplementation(async path => {
    throw Object.assign(new Error(`${code}: permission denied, unlink '${String(path)}'`), { code, syscall: "unlink" });
  });
}

describe("a hook taking its session's lock", () => {
  it.each(["EPERM", "EACCES", "EBUSY"])("waits through %s on Windows, where another hook is deleting the lock file, then takes it", async code => {
    const root = await lockRoot();
    failNextLockCreate(code);
    await expect(withSessionLock(root, "claude-code", "session-1", async () => "ran", { platform: "win32" })).resolves.toBe("ran");
  });

  it("fails at once on EPERM elsewhere, where it means the folder refuses the hook", async () => {
    const root = await lockRoot();
    failNextLockCreate("EPERM");
    await expect(withSessionLock(root, "claude-code", "session-1", async () => "ran", { platform: "linux" })).rejects.toMatchObject({ code: "EPERM" });
  });

  it("waits on Windows when another hook is already deleting the lock a dead hook left, instead of failing to remove it", async () => {
    const root = await lockRoot();
    await leftLock(root, JSON.stringify({ pid: DEAD_PID, token: "dead-hook" }));
    refuseNextRemoval("EPERM");

    await expect(withSessionLock(root, "claude-code", "session-1", async () => "ran", { platform: "win32" })).resolves.toBe("ran");
  });

  it("takes a lock whose holder's pid another live process has since been given, once the lock has gone silent", async () => {
    const root = await lockRoot();
    // This test's own process runs, and holds no lock: the pid Windows gave on to the agent's next shell.
    await leftLock(root, JSON.stringify({ pid: process.pid, token: "ended-hook" }));

    await expect(withSessionLock(root, "claude-code", "session-1", async () => "ran", { heartbeatMs: 20 })).resolves.toBe("ran");
  });

  it("takes a lock file its holder ended before writing itself into, once it has gone silent", async () => {
    const root = await lockRoot();
    await leftLock(root, "");

    await expect(withSessionLock(root, "claude-code", "session-1", async () => "ran", { heartbeatMs: 20 })).resolves.toBe("ran");
  });

  it("never takes the lock from a holder that still beats, however long it holds it", async () => {
    const root = await lockRoot();
    const order: string[] = [];
    const holderHasIt = Promise.withResolvers<void>();
    const holder = withSessionLock(root, "claude-code", "session-1", async () => {
      holderHasIt.resolve();
      // Real time, as the beat is the holder's real timer touching a real file: thirty beats, three times the silence
      // after which a waiter takes a lock.
      await new Promise(resolve_ => setTimeout(resolve_, 600));
      order.push("holder done");
    }, { heartbeatMs: 20 });
    await holderHasIt.promise;
    const waiter = withSessionLock(root, "claude-code", "session-1", async () => {
      order.push("waiter ran");
    }, { heartbeatMs: 20 });

    await Promise.all([holder, waiter]);
    expect(order).toEqual(["holder done", "waiter ran"]);
  });

  it("leaves no lock behind when its process exits holding it, as the parent watch ends a hook on Windows", async () => {
    const root = await lockRoot();
    const script = join(root, "exit-holding.mts");
    const adapter = pathToFileURL(resolve("src/harness/hook-adapter.ts")).href;
    await writeFile(script, [
      `import { withSessionLock } from ${JSON.stringify(adapter)};`,
      `await withSessionLock(${JSON.stringify(root)}, "claude-code", "session-1", async () => process.exit(0));`,
    ].join("\n"));

    const run = spawnSync(process.execPath, ["--import", "tsx", script], { encoding: "utf8" });

    expect(run).toMatchObject({ status: 0, stderr: "" });
    expect(existsSync(dirname(lockPath(root)))).toBe(true);
    expect(existsSync(lockPath(root))).toBe(false);
  });
});

describe("a hook letting go of its session's lock", () => {
  it("waits on Windows through a removal a scanner refuses, and keeps the hook's answer", async () => {
    const root = await lockRoot();
    refuseNextRemoval("EPERM");

    await expect(withSessionLock(root, "claude-code", "session-1", async () => "answer", { platform: "win32" })).resolves.toBe("answer");
    expect(existsSync(lockPath(root))).toBe(false);
  });

  it("waits on Windows through a refused removal before the daemon's check, and lets another hook in during it", async () => {
    const root = await lockRoot();
    refuseNextRemoval("EBUSY");

    const ingested = withSessionLock(root, "claude-code", "session-1", async lock => await lock.released(async () => {
      // Another hook of the session takes the lock while this one waits for the daemon.
      await withSessionLock(root, "claude-code", "session-1", async () => undefined, { platform: "win32" });
      return "ingested";
    }), { platform: "win32" });

    await expect(ingested).resolves.toBe("ingested");
    expect(existsSync(lockPath(root))).toBe(false);
  });

  it("keeps the hook's answer when the lock file will not go at all", async () => {
    const root = await lockRoot();
    refuseRemovals("EACCES");

    await expect(withSessionLock(root, "claude-code", "session-1", async () => "answer", { platform: "win32" })).resolves.toBe("answer");
  });

  it("still sends the event, holding the lock, when the lock file will not go before the daemon's check", async () => {
    const root = await lockRoot();
    refuseRemovals("EACCES");

    const ingested = withSessionLock(root, "claude-code", "session-1", async lock => await lock.released(async () => "ingested"), { platform: "win32" });

    await expect(ingested).resolves.toBe("ingested");
  });
});

const HOSTS = [
  ["claude-code", runClaudeHook],
  ["codex", runCodexHook],
] as const;
const STEER = {
  sessionId: "session-1", requested: "steer", mechanism: "additional-context", content: "Split the function.",
  ruleIds: [], rules: [],
} as const;

/** Count attempts, including failed ones. A file that stays absent does not rule out a needless write or removal. */
const WRITES = [writeFile, fs.writeFile, fs.writeFileSync, files.appendFile, fs.appendFile, fs.appendFileSync,
  files.truncate, fs.truncate, fs.truncateSync];
const REMOVALS = [rm, fs.rm, fs.rmSync, files.unlink, fs.unlink, fs.unlinkSync];
const OPENS = [files.open, fs.open, fs.openSync];
const RENAMES = [files.rename, fs.rename, fs.renameSync];

function clearSessionCalls(): void {
  for (const operation of [...WRITES, ...REMOVALS, ...OPENS, ...RENAMES]) vi.mocked(operation).mockClear();
}

function opensForWriting(flags: string | number = "r"): boolean {
  if (typeof flags === "string") return /[wa+]/.test(flags);
  const { O_WRONLY, O_RDWR, O_CREAT, O_TRUNC } = constants;
  return (flags & (O_WRONLY | O_RDWR | O_CREAT | O_TRUNC)) !== 0;
}

function nativePath(path: unknown): string {
  return path instanceof URL ? fileURLToPath(path) : String(path);
}

function writePaths(): string[] {
  return [
    ...WRITES.flatMap(operation => vi.mocked(operation).mock.calls.map(([path]) => nativePath(path))),
    // A writable open also covers writes through the returned descriptor or handle.
    ...OPENS.flatMap(operation => vi.mocked(operation).mock.calls
      .filter(([, flags]) => typeof flags !== "function" && opensForWriting(flags)).map(([path]) => nativePath(path))),
    ...RENAMES.flatMap(operation => vi.mocked(operation).mock.calls.map(([, to]) => nativePath(to))),
  ];
}

function removalPaths(): string[] {
  return [...REMOVALS, ...RENAMES].flatMap(operation => vi.mocked(operation).mock.calls.map(([path]) => nativePath(path)));
}

/** Sample the files at the start of each removal, leaving the real operation and its completion to Node. */
async function beforeRemoval(observe: (path: string) => void): Promise<void> {
  const real = await vi.importActual<typeof fs>("node:fs");
  for (const name of ["rm", "unlink", "rename"] as const) {
    const sync = `${name}Sync` as const;
    for (const [spy, remove] of [[files[name], real.promises[name]], [fs[name], real[name]], [fs[sync], real[sync]]] as const) {
      if (!vi.isMockFunction(spy)) throw new Error(`Missing ${name} spy`);
      spy.mockImplementation((path: unknown, ...args: unknown[]) => {
        observe(nativePath(path));
        return Reflect.apply(remove, undefined, [path, ...args]);
      });
    }
  }
}

async function answerHookEvent(request: IncomingMessage, response: ServerResponse, answer: (eventId: string) => Promise<void>): Promise<void> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk);
  const { event } = parseEngineRequest(JSON.parse(Buffer.concat(chunks).toString("utf8")));
  if (event.kind !== "call" && event.kind !== "result" && event.kind !== "session-end") throw new Error(`Unexpected event: ${event.kind}`);
  await answer(event.eventId);
  response.end(encodeRerailEventResult({ eventId: event.eventId, deliveries: [] }));
}

async function hookEngine(root: string, answer: (eventId: string) => Promise<void>) {
  const options = { databasePath: join(root, "rerail.sqlite"), storageRoot: join(root, "sessions"), kernelSocketPath: testEngineEndpoint(root) };
  const home = join(root, "home");
  const accessToken = "test-engine-capability";
  vi.stubEnv("RERAIL_HOME", home);
  await recordAsDaemon(home, { socketPath: options.kernelSocketPath, databasePath: options.databasePath, accessToken });
  const server = createServer((request, response) => {
    const challenge = request.headers[ENGINE_CHALLENGE_HEADER];
    if (request.method === "POST" && request.url === ENGINE_PROOF_PATH && typeof challenge === "string") {
      request.resume();
      response.end(JSON.stringify({ proof: engineProof(accessToken, challenge) }));
    } else if (request.method === "POST" && request.url === "/events") {
      void answerHookEvent(request, response, answer).catch(() => response.writeHead(400).end());
    } else {
      request.resume();
      response.writeHead(404).end();
    }
  });
  await new Promise<void>((resolve, reject) => server.once("error", reject).listen(options.kernelSocketPath, resolve));
  return {
    options,
    async close() {
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    },
  };
}

function toolInput(root: string, id: string) {
  return {
    hook_event_name: "PreToolUse", session_id: "session-1", cwd: root,
    tool_name: "Read", tool_use_id: id, tool_input: { file_path: join(root, "file.ts") },
  };
}

function sessionEndInput(root: string) {
  return { hook_event_name: "SessionEnd", session_id: "session-1", cwd: root, reason: "exit" };
}

const HOOK_TIMEOUT_MS = 3_000;

async function waitForHook<T>(work: Promise<T>, checkpoint: string): Promise<T> {
  const stop = new AbortController();
  try {
    return await Promise.race([work, delay(HOOK_TIMEOUT_MS, undefined, { signal: stop.signal }).then(() => {
      throw new Error(`Tool hook did not reach ${checkpoint}`);
    })]);
  } finally {
    stop.abort();
  }
}

describe("session file operations on idle hooks", () => {
  it("does not create a lock for a daemon round trip that never keeps it", async () => {
    const root = await lockRoot();
    const timing = { lazy: true, waitMs: 0 };
    clearSessionCalls();

    await expect(withSessionLock(root, "claude-code", "session-1", lock =>
      lock.released(async () => "answered"), timing)).resolves.toBe("answered");
    expect(writePaths()).not.toContain(lockPath(root));
  });

  it.each(["EPERM", "EACCES", "EBUSY"])("reports a failed Windows lock lookup (%s) without trying to take the lock", async code => {
    const root = await lockRoot();
    const file = lockPath(root);
    await mkdir(dirname(file));
    clearSessionCalls();
    const refusal = Object.assign(new Error("Lock lookup refused"), { code, path: file });
    const real = await vi.importActual<typeof fs>("node:fs");
    vi.mocked(lstatSync).mockImplementation((path, options) => {
      if (nativePath(path) === file) throw refusal;
      return real.lstatSync(path, options);
    });
    await expect(withSessionLock(root, "claude-code", "session-1", lock =>
      lock.released(async () => "idle", () => sessionFilesMayExist(lock)), { lazy: true, platform: "win32" }))
      .rejects.toBe(refusal);
    expect(writePaths()).not.toContain(file);
  });

  it("shares a failed lock folder creation between concurrent requests and retries in the same hook", async () => {
    const root = await lockRoot();
    const file = lockPath(root);
    await writeFile(dirname(file), "not a folder");
    await withSessionLock(root, "claude-code", "session-1", async lock => {
      const take = () => lock.kept(async () => existsSync(file));
      const attempt = () => take().catch((error: unknown) => error);
      const [first, second] = await Promise.all([attempt(), attempt()]);
      expect(first).toMatchObject({ code: "EEXIST", path: dirname(file) });
      expect(second).toBe(first);
      await rm(dirname(file));
      await expect(take()).resolves.toBe(true);
    }, { lazy: true });
  });

  it("does not remove a missing pending file when the hook carries its steer directly", async () => {
    const root = await lockRoot();
    const pending = pendingPath(root, "claude-code", "session-1");
    clearSessionCalls();

    await expect(withSessionLock(root, "claude-code", "session-1", lock =>
      routeDeliveries(pending, "PostToolUse", [STEER], { PostToolUse: true }, undefined, lock)))
      .resolves.toEqual([STEER]);
    expect(removalPaths()).not.toContain(pending);
  });

  it("keeps the lock through Claude Code's SessionEnd wrapper to clear a background mark", async () => {
    const root = await lockRoot();
    const engine = await hookEngine(root, async () => {});
    const { storageRoot, databasePath } = engine.options;
    try {
      startTestRepository(root, databasePath);
      // No pending steer: only the adapter knows the mark needs removing under the lock.
      const mark = `${pendingPath(storageRoot, "claude-code", "session-1")}.background`;
      await mkdir(dirname(mark), { recursive: true });
      await writeFile(mark, "");
      const file = lockPath(storageRoot);
      let owner: string | undefined;
      let atRemoval: unknown;
      let atRelease: string | undefined;
      await beforeRemoval(path => {
        if (path === mark && existsSync(mark) && existsSync(file)) {
          owner = readFileSync(file, "utf8");
          atRemoval = { owner: JSON.parse(owner), mode: lstatSync(file).mode & 0o777 };
        }
        if (path === file && !existsSync(mark)) atRelease = readFileSync(file, "utf8");
      });
      await runClaudeHook(sessionEndInput(root), engine.options);
      expect(atRemoval).toStrictEqual({
        owner: { pid: process.pid, token: expect.stringMatching(/\S/) },
        // Windows reports the file's read/write bits for all three permission classes.
        mode: process.platform === "win32" ? 0o666 : 0o600,
      });
      expect(atRelease).toBe(owner);
      expect(existsSync(mark)).toBe(false);
    } finally {
      await engine.close();
    }
  });

  it.each([
    ...HOSTS.map(([host, runHook]) => ({
      host, runHook, input: (root: string) => toolInput(root, "read-1"), event: "session-1:tool-call:read-1",
    })),
    { host: "claude-code", runHook: runClaudeHook, input: sessionEndInput, event: "session-1:SessionEnd" },
  ] as const)("writes no session files for an idle $host hook ($event)", async ({ host, runHook, input, event }) => {
    const root = await lockRoot();
    const events: string[] = [];
    const received = Promise.withResolvers<void>();
    const engine = await hookEngine(root, async eventId => {
      events.push(eventId);
      received.resolve();
    });
    const { options } = engine;
    try {
      startTestRepository(root, options.databasePath);
      clearSessionCalls();
      const output = await runHook(input(root), options);

      expect(JSON.stringify(output)).toBe("{}");
      // SessionEnd can return once the request is written, before the server reads it.
      await waitForHook(received.promise, "the server's receipt of the event");
      expect(events).toEqual([event]);
      const folders = [join(options.storageRoot, `${host}-locks`), dirname(pendingPath(options.storageRoot, host, "session-1"))];
      expect({ writes: writePaths().filter(path => folders.includes(dirname(path))).length,
        removals: removalPaths().filter(path => folders.includes(dirname(path))).length }).toEqual({ writes: 0, removals: 0 });
    } finally {
      await engine.close();
    }
  });
});

const FIRST_CALL = "session-1:tool-call:read-a";

function observeHook(observe: (runtime: hookHost.HookEventLoop, lock: hookHost.SessionLock) => void) {
  const run = hookHost.runHostHook;
  return vi.spyOn(hookHost, "runHostHook").mockImplementation((host, workspace, id, starts, options, handle, eventName) =>
    run(host, workspace, id, starts, options, (runtime, storage, lock) => {
      observe(runtime, lock);
      return handle(runtime, storage, lock);
    }, eventName));
}

function pauseAfterIngest(runtime: hookHost.HookEventLoop, eventId: string, ingested: () => void, resume: Promise<void>) {
  const ingest = runtime.ingest.bind(runtime);
  runtime.ingest = async (event, handover) => {
    const deliveries = await ingest(event, handover);
    if (event.eventId === eventId) {
      ingested();
      await resume;
    }
    return deliveries;
  };
}

/** The writer holds the lock until another hook needs it for routing or replies without waiting. */
async function waitForContention(locks: readonly hookHost.SessionLock[], reply: Promise<unknown>): Promise<void> {
  let replied = false;
  const done = () => { replied = true; };
  void reply.then(done, done);
  await vi.waitUntil(() => replied || locks.some(lock => lock.routingNeededAtAnswer?.() && lock.contended?.()),
    { timeout: HOOK_TIMEOUT_MS, message: "Waiting for the session lock or the hook's reply" });
}

async function parsedToolReply(runHook: typeof runClaudeHook, input: ReturnType<typeof toolInput>, options: Parameters<typeof runClaudeHook>[1]): Promise<unknown> {
  const { stdout, stderr } = await serveText(event => runHook(event, options), JSON.stringify(input));
  expect(stderr).toBe("");
  return JSON.parse(stdout);
}

it("an idle answer waits for a hook still writing the session's first steer", async () => {
  const root = await lockRoot();
  const locks: hookHost.SessionLock[] = [];
  const engine = await hookEngine(root, async () => {});
  const { storageRoot, databasePath } = engine.options;
  try {
    startTestRepository(root, databasePath);
    observeHook((_, lock) => locks.push(lock));
    const { reply } = await withSessionLock(storageRoot, "claude-code", "session-1", async () => {
      const reply = parsedToolReply(runClaudeHook, toolInput(root, "read"), engine.options);
      await waitForContention(locks, reply);
      await persistPending(pendingPath(storageRoot, "claude-code", "session-1"), [STEER]);
      return { reply };
    });
    expect(await reply).toStrictEqual({ hookSpecificOutput: { hookEventName: "PreToolUse", additionalContext: "Split the function." } });
  } finally {
    await engine.close();
  }
});

it("a Codex Read can finish before the patch id is saved and the next Read reports the result", async () => {
  const root = await lockRoot();
  const events: string[] = [];
  const engine = await hookEngine(root, async id => { events.push(id); });
  const answered = Promise.withResolvers<void>();
  const save = Promise.withResolvers<void>();
  const pause = observeHook(runtime => pauseAfterIngest(runtime, "session-1:tool-call:patch", answered.resolve, save.promise));
  const command = "apply_patch <<'PATCH'\n*** Begin Patch\n*** Update File: file.ts\n@@\n-a\n+b\n*** End Patch\nPATCH";
  let patch: Promise<unknown> | undefined;
  let read: Promise<unknown> | undefined;
  try {
    startTestRepository(root, engine.options.databasePath);
    patch = runCodexHook({ ...toolInput(root, "patch"), tool_name: "Bash", tool_input: { command } }, engine.options);
    await waitForHook(Promise.race([answered.promise, patch]), "the patch answer");
    read = runCodexHook(toolInput(root, "during"), engine.options);
    await waitForHook(read, "the overlapping Read");
    expect(events).toEqual(["session-1:tool-call:patch", "session-1:tool-call:during"]);
    save.resolve();
    await patch;
    expect(events.slice(2)).toEqual([]);
    await runCodexHook(toolInput(root, "after"), engine.options);
    expect(events.slice(2)).toEqual(["session-1:tool-result:patch", "session-1:tool-call:after"]);
  } finally {
    save.resolve();
    await Promise.allSettled([patch, read]);
    pause.mockRestore();
    await engine.close();
  }
});

it.each(HOSTS)("the first ingest to return carries the held %s steer even if another reply arrives before routing", async (host, runHook) => {
  const root = await lockRoot();
  const bAtDaemon = Promise.withResolvers<void>();
  const answerB = Promise.withResolvers<void>();
  const engine = await hookEngine(root, async eventId => {
    if (eventId === FIRST_CALL) return await bAtDaemon.promise;
    bAtDaemon.resolve();
    await answerB.promise;
  });
  const { options } = engine;
  const aIngested = Promise.withResolvers<void>();
  const routeA = Promise.withResolvers<void>();
  const locks: hookHost.SessionLock[] = [];
  startTestRepository(root, options.databasePath);
  await persistPending(pendingPath(options.storageRoot, host, "session-1"), [STEER]);
  const pause = observeHook((runtime, lock) => {
    pauseAfterIngest(runtime, FIRST_CALL, aIngested.resolve, routeA.promise);
    locks.push(lock);
  });
  const first = parsedToolReply(runHook, toolInput(root, "read-a"), options);
  const second = parsedToolReply(runHook, toolInput(root, "read-b"), options);
  const replies = Promise.all([first, second]);
  try {
    await waitForHook(Promise.race([aIngested.promise, replies]), "A's ingest");
    answerB.resolve();
    await waitForContention(locks, Promise.race([second, replies]));
    routeA.resolve();
    expect(await replies).toStrictEqual([
      { hookSpecificOutput: { hookEventName: "PreToolUse", additionalContext: "Split the function." } },
      {},
    ]);
  } finally {
    answerB.resolve();
    bAtDaemon.resolve();
    routeA.resolve();
    await Promise.allSettled([first, second]);
    pause.mockRestore();
    await engine.close();
  }
});
