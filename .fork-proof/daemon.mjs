import { execFile, execFileSync, spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const windows = process.platform === "win32";

export async function freePort() {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

/**
 * Whether the build at `root` publishes its walks' counts: its built walks module names the channel Inspector.walks
 * subscribes to. Builds 7 to 9 of 18 November do not, so their counts read zero all through a run.
 */
export function publishesWalks(root) {
  const path = join(root, "dist", "engine", "code-rule", "worktree-walks.js");
  return existsSync(path) && readFileSync(path, "utf8").includes("rerail:worktree-walks");
}

export function readState(home) {
  return JSON.parse(readFileSync(join(home, "daemon.json"), "utf8"));
}

export function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
}

/**
 * `rerail daemon start --port <port>`, as a person runs it. `--inspect-port` in NODE_OPTIONS opens no inspector by
 * itself; it names where the one `openInspector` asks for later listens, so the daemon runs untouched until then.
 */
export function startDaemon({ node, cli, env, port, inspectPort }) {
  const result = spawnSync(node, [cli, "daemon", "start", "--port", String(port)], {
    env: { ...env, NODE_OPTIONS: `--inspect-port=127.0.0.1:${inspectPort}` },
    encoding: "utf8",
    timeout: 120_000,
    windowsHide: true,
  });
  if (result.status !== 0) throw new Error(`rerail daemon start exited ${result.status}: ${result.stdout}\n${result.stderr}`);
  return readState(env.RERAIL_HOME);
}

export function stopDaemon({ node, cli, env }, timeout = 60_000) {
  return spawnSync(node, [cli, "daemon", "stop"], { env, encoding: "utf8", timeout, windowsHide: true });
}

/** GET `path` on the daemon with its access header; the time in ms, or null when it did not answer within `timeoutMs`. */
export async function probe(state, path, timeoutMs = 5_000) {
  const started = performance.now();
  try {
    const response = await fetch(new URL(path, state.url), {
      headers: state.accessToken === undefined ? {} : { "x-rerail-access": state.accessToken },
      signal: AbortSignal.timeout(timeoutMs),
    });
    await response.arrayBuffer();
    return response.ok ? Math.round(performance.now() - started) : null;
  } catch {
    return null;
  }
}

let clockTicks;
/** CPU seconds (user + system, every thread) and memory of `pid` as the operating system counts them. */
export async function osSample(pid) {
  if (!windows) {
    try {
      clockTicks ??= Number(execFileSync("getconf", ["CLK_TCK"], { encoding: "utf8" }).trim()) || 100;
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      const status = readFileSync(`/proc/${pid}/status`, "utf8");
      const rssKb = Number(/VmRSS:\s+(\d+)/.exec(status)?.[1] ?? 0);
      return { cpuSeconds: (Number(fields[11]) + Number(fields[12])) / clockTicks, rssMb: rssKb / 1024, threads: Number(fields[17]) };
    } catch {
      return undefined;
    }
  }
  try {
    const script = `$p = Get-Process -Id ${pid} -ErrorAction Stop; "$($p.TotalProcessorTime.TotalSeconds) $($p.WorkingSet64) $($p.PrivateMemorySize64) $($p.Threads.Count) $($p.HandleCount)"`;
    const { stdout } = await execFileAsync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], { timeout: 8_000, windowsHide: true });
    const [cpu, ws, priv, threads, handles] = stdout.trim().split(/\s+/).map(Number);
    return { cpuSeconds: cpu, rssMb: ws / 1048576, privateMb: priv / 1048576, threads, handles };
  } catch {
    return undefined;
  }
}

/** V8's inspector on the daemon, opened after it started: SIGUSR1 on Linux, a remote thread on Windows. */
export class Inspector {
  #ws;
  #id = 0;
  #pending = new Map();

  static async open(pid, port) {
    process._debugProcess(pid);
    let targets = [];
    for (let attempt = 0; attempt < 60 && targets.length === 0; attempt += 1) {
      await new Promise(resolve => setTimeout(resolve, 250));
      try {
        targets = await (await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(2_000) })).json();
      } catch {
        targets = [];
      }
    }
    if (targets.length === 0) throw new Error(`no inspector on 127.0.0.1:${port} for pid ${pid}`);
    const inspector = new Inspector();
    inspector.#ws = new WebSocket(targets[0].webSocketDebuggerUrl);
    await new Promise((resolve, reject) => {
      inspector.#ws.onopen = resolve;
      inspector.#ws.onerror = reject;
    });
    inspector.#ws.onmessage = event => {
      const message = JSON.parse(event.data);
      const settle = inspector.#pending.get(message.id);
      if (settle !== undefined) {
        inspector.#pending.delete(message.id);
        settle(message);
      }
    };
    return inspector;
  }

  send(method, params = {}, timeoutMs = 10_000) {
    return new Promise((resolve, reject) => {
      this.#id += 1;
      const id = this.#id;
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        reject(new Error(`${method} timed out after ${timeoutMs} ms`));
      }, timeoutMs);
      this.#pending.set(id, message => {
        clearTimeout(timer);
        if (message.error !== undefined) reject(new Error(message.error.message));
        else resolve(message.result);
      });
      try {
        this.#ws.send(JSON.stringify({ id, method, params }));
      } catch (error) {
        clearTimeout(timer);
        this.#pending.delete(id);
        reject(error);
      }
    });
  }

  /** The daemon's own view of its heap and handles; undefined when it did not answer within `timeoutMs`. */
  async heap(timeoutMs = 5_000) {
    const expression = `JSON.stringify((() => {
      const m = process.memoryUsage(); const h = process.getBuiltinModule("v8").getHeapStatistics();
      return { heapUsed: m.heapUsed, heapTotal: m.heapTotal, external: m.external, arrayBuffers: m.arrayBuffers, rss: m.rss,
        limit: h.heap_size_limit, contexts: h.number_of_native_contexts, detached: h.number_of_detached_contexts,
        resources: process.getActiveResourcesInfo().length };
    })())`;
    try {
      const { result } = await this.send("Runtime.evaluate", { expression, returnByValue: true }, timeoutMs);
      return JSON.parse(result.value);
    } catch {
      return undefined;
    }
  }

  /**
   * What the daemon's walks of other worktrees have done since the first call, from the channel a build that counts
   * them publishes on (`rerail:worktree-walks`): walks begun, the worktrees they asked for, reads ended, how many of
   * those were first reads and how many found every file as before, their time and sources, reads by the reason a
   * build gives for each, and the checks of kept reads' stamps a build makes (`stamps`), those that found a stamp moved
   * and their time off the main thread. A time, a source count or a walk's worktrees counts only when the event holds
   * it, and `timedReads` and `sourcedReads` say how many reads held one: a build that publishes reads alone (build 11)
   * counted NaN, kept as null, and its report read a mean read of 0 ms. `lastFirstAtMs`, the
   * daemon's clock at its last first read (null before one), dates the end of its first pass over every worktree
   * (firstpass.mjs) to the millisecond rather than the sample. `takes` counts the first turn a session's take was given
   * (`take-turn` of one worktree or more) after a read that changed a worktree's snapshot, one for each part of a look in
   * parts, and `lastTakeAtMs` and `lastReadAtMs` are the daemon's clock as the last such turn began and as the last read
   * that changed a snapshot ended (worktree.mjs `lastTakeS`): a later walk that found nothing changed moves neither.
   * The first call subscribes in the daemon; a build that does not publish reads all zeros (`publishesWalks`).
   * Undefined when the daemon did not answer within `timeoutMs`.
   */
  async walks(timeoutMs = 5_000) {
    const expression = `JSON.stringify((() => {
      const key = Symbol.for("rerail-load.walk-counts");
      if (globalThis[key] === undefined) {
        const counts = { walks: 0, asked: 0, reads: 0, first: 0, unchanged: 0, readMs: 0, timedReads: 0, sources: 0, sourcedReads: 0, kept: 0, stamps: 0, stampsMoved: 0, stampsMs: 0, reasons: {}, lastFirstAtMs: null, takes: 0, takeTimes: [], lastTakeAtMs: null, lastReadAtMs: null, changedSinceTake: false };
        const held = value => typeof value === "number" && Number.isFinite(value);
        globalThis[key] = counts;
        process.getBuiltinModule("node:diagnostics_channel").subscribe("rerail:worktree-walks", event => {
          if (event.kind === "walk") { counts.walks += 1; if (held(event.worktrees)) counts.asked += event.worktrees; return; }
          if (event.kind === "kept") { counts.kept += 1; return; }
          if (event.kind === "take-turn") {
            if (event.worktrees > 0 && counts.changedSinceTake) { counts.takes += 1; counts.lastTakeAtMs = Date.now(); counts.takeTimes.push(counts.lastTakeAtMs); counts.changedSinceTake = false; }
            return;
          }
          if (event.kind === "stamps") { counts.stamps += 1; if (held(event.ms)) counts.stampsMs += event.ms; if (event.moved) counts.stampsMoved += 1; return; }
          if (event.kind !== "read") return;
          counts.reads += 1;
          if (event.changed) { counts.lastReadAtMs = Date.now(); counts.changedSinceTake = true; }
          if (held(event.ms)) { counts.readMs += event.ms; counts.timedReads += 1; }
          if (held(event.sources)) { counts.sources += event.sources; counts.sourcedReads += 1; }
          if (event.first) { counts.first += 1; counts.lastFirstAtMs = Date.now(); } else if (!event.changed) counts.unchanged += 1;
          if (event.reason !== undefined) counts.reasons[event.reason] = (counts.reasons[event.reason] ?? 0) + 1;
        });
      }
      return globalThis[key];
    })())`;
    try {
      const { result } = await this.send("Runtime.evaluate", { expression, returnByValue: true }, timeoutMs);
      return JSON.parse(result.value);
    } catch {
      return undefined;
    }
  }

  /**
   * The daemon's heap right after a full collection the inspector forces, so the figure holds only what is still
   * reachable: `heapUsed` and `heapTotal` in bytes, and `gcMs`, how long the collection took to answer (the daemon's
   * loop gets to it first, so a busy loop adds its wait). Undefined when the daemon did not answer within `timeoutMs`.
   */
  async heapAfterCollection(timeoutMs = 60_000) {
    const started = performance.now();
    try {
      await this.send("HeapProfiler.collectGarbage", {}, timeoutMs);
    } catch {
      return undefined;
    }
    const gcMs = Math.round(performance.now() - started);
    const heap = await this.heap(timeoutMs);
    return heap === undefined ? undefined : { heapUsed: heap.heapUsed, heapTotal: heap.heapTotal, gcMs };
  }

  /** Starts V8's sampling heap profiler: one sample per `intervalBytes` allocated, on average, each with its stack. */
  async startHeapSampling(intervalBytes = 32768) {
    await this.send("HeapProfiler.startSampling", { samplingInterval: intervalBytes }, 60_000);
  }

  /**
   * Forces a full collection, then stops the sampling heap profiler, so the profile holds the sampled allocations since
   * its start that the process still reaches, each with the stack that made it. `collected` is false when the
   * collection did not answer within 60 s: the profile then still counts what had died but was not yet collected.
   */
  async stopHeapSampling() {
    const collected = await this.send("HeapProfiler.collectGarbage", {}, 60_000).then(() => true, () => false);
    const { profile } = await this.send("HeapProfiler.stopSampling", {}, 120_000);
    return { profile, collected };
  }

  /** A CPU profile of `seconds`, sampled every millisecond. */
  async profile(seconds) {
    await this.send("Profiler.enable");
    await this.send("Profiler.setSamplingInterval", { interval: 1000 });
    await this.send("Profiler.start");
    await new Promise(resolve => setTimeout(resolve, seconds * 1000));
    const { profile } = await this.send("Profiler.stop", {}, 60_000);
    await this.send("Profiler.disable").catch(() => undefined);
    return profile;
  }

  close() {
    try {
      this.#ws.close();
    } catch {
    }
  }
}
