import { spawn, spawnSync } from "node:child_process";
import { appendFileSync, chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { Inspector, alive, freePort, readState, stopDaemon } from "./daemon.mjs";
import { memorySample } from "./memory-sample.mjs";

const stepFiles = process.env.STEP_FILES ?? resolve(".");
const MB = 1024 * 1024;
export const mb = bytes => Math.round(bytes / MB);

export function makeContext(name) {
  const pkg = resolve(".");
  const base = process.env.WT_ROOT;
  if (!base) throw new Error("size.sh must supply a fresh folder");
  const outPrefix = process.env.STEP_OUT ?? join(base, name);
  const home = join(base, "home");
  const bin = join(base, "bin");
  mkdirSync(bin, { recursive: true });
  mkdirSync(join(home, ".claude", "projects", "p"), { recursive: true });
  const countGit = process.env.WT_KINDS === 'own-switch';
  const realGit = countGit ? spawnSync('bash', ['-c', 'command -v git'], {encoding:'utf8'}).stdout.trim() : 'git';
  if (countGit) {
    copyFileSync(join(stepFiles, 'git'), join(bin, 'git'));
    chmodSync(join(bin, 'git'), 0o755);
    copyFileSync(join(stepFiles, 'gitcount.py'), join(bin, 'gitcount.py'));
  }
  const gitconfig = join(base, "gitconfig");
  writeFileSync(gitconfig, "[user]\n\tname = Probe\n\temail = probe@example.invalid\n[init]\n\tdefaultBranch = main\n[gc]\n\tauto = 0\n[maintenance]\n\tauto = false\n[core]\n\tautocrlf = false\n[advice]\n\tdetachedHead = false\n");
  const env = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (!/^(CLAUDE|CODEX|CURSOR|RERAIL_|GIT_|NODE_OPTIONS$|CI$|OMP_|PI_|JUMPS_)/iu.test(key)) env[key] = value;
  }
  Object.assign(env, {
    HOME: home, XDG_CONFIG_HOME: join(home, ".config"), XDG_CACHE_HOME: join(home, ".cache"), XDG_DATA_HOME: join(home, ".local", "share"),
    XDG_STATE_HOME: join(home, ".local", "state"), RERAIL_HOME: join(home, ".rerail"), BROWSER: "none", RERAIL_MODIFY_PATH: "0",
    GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: gitconfig, PATH: countGit ? `${bin}:${process.env.PATH}` : process.env.PATH,
    ...(process.platform === 'win32' ? {USERPROFILE:home, LOCALAPPDATA:join(home,'local'), APPDATA:join(home,'roaming')} : {}),
    JUMPS_GIT_LOG: `${outPrefix}.git.jsonl`, JUMPS_SHIM_PY: join(bin, "gitcount.py"), JUMPS_REAL_GIT: realGit,
  });
  const store = join(base, "store");
  mkdirSync(store, { mode: 0o700 });
  env.RERAIL_CONTENT_STORE_PATH = join(store, "content.sqlite");
  if (process.env.RERAIL_ENGINE_PATH) env.RERAIL_ENGINE_PATH = process.env.RERAIL_ENGINE_PATH;
  if (process.env.WT_DAEMON_MEMORY_MB) env.RERAIL_DAEMON_MEMORY_MB = process.env.WT_DAEMON_MEMORY_MB;
  const ctx = {
    name, pkg, base, home, env, realGit, outPrefix, node: process.execPath,
    cli: join(pkg, "dist", "cli", "cli.js"),
    hookArgs: [join(pkg, "dist", "harness", "hook-launcher.js"), process.execPath, join(pkg, "dist", "hosts", "claude", "claude-hook.js")],
    preLog: `${outPrefix}.pre.log`, gitLog: `${outPrefix}.git.jsonl`, linesFile: `${outPrefix}.lines`, began: Date.now(),
    state: undefined, inspector: undefined, pid: undefined,
  };
  for (const file of [ctx.preLog, ctx.gitLog, ctx.linesFile]) rmSync(file, { force: true });
  return ctx;
}

export function emit(ctx, kind, value) {
  const line = `${kind}\t${new Date().toISOString()}\t${typeof value === "string" ? value : JSON.stringify(value)}`;
  appendFileSync(ctx.linesFile, `${line}\n`);
  console.log(line.length > 4000 ? `${line.slice(0, 4000)} ...` : line);
}

export function git(ctx, args, cwd, input) {
  const result = spawnSync(ctx.realGit, args, { cwd, env: ctx.env, input, encoding: "utf8", maxBuffer: 1 << 28 });
  if (result.status !== 0) throw new Error(`git ${args.slice(0, 6).join(" ")} in ${cwd}: exit ${result.status} ${result.stderr}`);
  return result.stdout;
}

/** One `rerail` command in `cwd`: its exit, stdout and stderr, never a throw. */
export function cli(ctx, args, cwd) {
  const result = spawnSync(ctx.node, [ctx.cli, ...args], { cwd, env: ctx.env, encoding: "utf8", timeout: 600_000 });
  return { status: result.status, stdout: result.stdout ?? "", stderr: `${result.stderr ?? ""}${result.error ? ` ${result.error}` : ""}` };
}

function runSync(ctx, args, cwd) {
  const result = spawnSync(ctx.node, [ctx.cli, ...args], { cwd, env: ctx.env, encoding: "utf8", timeout: 120_000 });
  if (result.status !== 0) throw new Error(`rerail ${args.slice(0, 3).join(" ")} exit ${result.status}: ${result.stderr} ${result.stdout.slice(-1500)}`);
  return result.stdout;
}

/** Start the fixture repository with its own configuration and allow sessions. */
export function startRepository(ctx, repo) {
  let args = ["start", "--json", "--repository", "--repo", repo];
  const answers = { sessions: "allow", "repo-config": "use-config" };
  for (let i = 0; i < 10; i += 1) {
    const step = JSON.parse(runSync(ctx, args, repo).trim().split("\n").at(-1));
    if (step.step === "done") return;
    const option = step.question?.options.find(o => o.answer === answers[step.question.id]);
    if (!option) throw new Error(`start stopped at: ${JSON.stringify(step).slice(0, 1800)}`);
    args = ["start", ...option.next.args.slice(1)];
  }
  throw new Error("start did not finish");
}

/** A repository at `dir` with the complexity pack's Python rule in its own config, its files made by `write(dir)`. */
export function makeRepository(ctx, dir, write) {
  mkdirSync(dir, { recursive: true });
  git(ctx, ["init", "-q", "-b", "main"], dir);
  write(dir);
  const rules = join(dir, ".rerail", "rules");
  mkdirSync(rules, { recursive: true });
  const rule = "complexity-cyclomatic-python.rerail";
  copyFileSync(join(ctx.pkg, "packs", "complexity", "rules", rule), join(rules, rule));
  git(ctx, ["add", "-A"], dir);
  git(ctx, ["commit", "-qm", "fixture"], dir);
}

export function pythonModule(n, tag) {
  return `${Array.from({ length: 24 }, (_, l) => (l === 0 ? `"""Module ${n} of ${tag}."""` : l % 6 === 1 ? `def f${n}_${l}(value):` : `    value = value + ${n * 31 + l}  # step ${l}`)).join("\n")}\n`;
}

/**
 * A Python module of about `bytes` bytes, distinct for each `n`: a docstring and one function whose body grows a line
 * at a time until the next line would pass `bytes`. With no `bytes`, `pythonModule`.
 */
export function sizedModule(n, tag, bytes) {
  if (!bytes) return pythonModule(n, tag);
  const lines = [`"""Module ${n} of ${tag}."""`, `def f${n}(value):`];
  let size = lines.join("\n").length + 1;
  const tail = `    return value\n`;
  for (let l = 0; ; l += 1) {
    const line = `    value = value + ${n * 31 + l}  # step ${l}`;
    if (size + line.length + 1 + tail.length > bytes) break;
    lines.push(line);
    size += line.length + 1;
  }
  return `${lines.join("\n")}\n${tail}`;
}

/** The setup daemon: started, repositories started through it, stopped. Then the measured one, with sampler and inspector. */
export async function setUpDaemon(ctx, repos, afterStart) {
  const port = await freePort();
  const started = spawnSync(ctx.node, [ctx.cli, "daemon", "start", "--port", String(port)], { cwd: ctx.home, env: ctx.env, encoding: "utf8", timeout: 120_000 });
  if (started.status !== 0) throw new Error(`setup daemon start exit ${started.status}: ${started.stdout} ${started.stderr}`);
  const setupState = readState(ctx.env.RERAIL_HOME);
  try {
    for (const repo of repos) startRepository(ctx, repo);
    if (afterStart) await afterStart();
  } finally {
    const stop = stopDaemon({ node: ctx.node, cli: ctx.cli, env: ctx.env });
    if (stop.status !== 0) throw new Error(`setup daemon stop exit ${stop.status}`);
    for (let i = 0; i < 60 && alive(setupState.pid); i += 1) await sleep(500);
    if (alive(setupState.pid)) throw new Error("setup daemon still running");
  }
  return port;
}

export async function startMeasured(ctx, port) {
  const inspectPort = await freePort();
  const env = { ...ctx.env, NODE_OPTIONS: `--require ${join(stepFiles, "pre.cjs")}`, JUMPS_LOG: ctx.preLog };
  const spawned = spawnSync(ctx.node, [ctx.cli, "daemon", "start", "--port", String(port)], {
    cwd: ctx.home, env: { ...env, NODE_OPTIONS: `${env.NODE_OPTIONS} --inspect-port=127.0.0.1:${inspectPort}` }, encoding: "utf8", timeout: 120_000,
  });
  if (spawned.status !== 0) throw new Error(`daemon start exit ${spawned.status}: ${spawned.stdout} ${spawned.stderr}`);
  ctx.state = readState(ctx.env.RERAIL_HOME);
  ctx.pid = ctx.state.pid;
  ctx.startedAt = Date.now();
  ctx.inspector = await Inspector.open(ctx.pid, inspectPort);
  ctx.replacementPort = await freePort();
  ctx.hookEnv = { ...env, NODE_OPTIONS: `${env.NODE_OPTIONS} --inspect-port=127.0.0.1:${ctx.replacementPort}` };
  emit(ctx, "E", `measured daemon pid ${ctx.pid}`);
}

/**
 * After the measured daemon ended: waits up to `maxMs` for daemon.json to name another live daemon (one a hook
 * started), then measures that one. Its pid and when it was first seen, or undefined when none came.
 */
export async function followReplacement(ctx, oldPid, maxMs = 180_000) {
  const began = Date.now();
  while (Date.now() - began < maxMs) {
    let pid;
    try { pid = readState(ctx.env.RERAIL_HOME).pid; } catch { pid = undefined; }
    if (pid !== undefined && pid !== oldPid && alive(pid)) {
      const seenAt = Date.now();
      ctx.pid = pid;
      ctx.startedAt = seenAt;
      try { ctx.inspector?.close(); } catch { /* closed */ }
      ctx.inspector = await Inspector.open(pid, ctx.replacementPort).catch(error => { emit(ctx, "E", `replacement inspector: ${String(error).slice(0, 200)}`); return undefined; });
      emit(ctx, "E", `replacement daemon pid ${pid}, seen ${seenAt - began} ms after the wait began`);
      return { pid, seenAt };
    }
    await sleep(250);
  }
  return undefined;
}

/** The daemon log's lines that match `pattern`, the last `count` of them. */
export function daemonLog(ctx, pattern, count = 30) {
  const path = join(ctx.env.RERAIL_HOME, "daemon.log");
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8").split("\n").filter(l => pattern.test(l)).slice(-count).map(l => l.slice(0, 400));
}

export async function stopMeasured(ctx) {
  for (const line of daemonLog(ctx, /suspend|resum|idle|reopen|out of memory|heap|error|fail/iu, 40)) emit(ctx, "LOG", line);
  try { ctx.inspector?.close(); } catch { /* closed */ }
  const result = stopDaemon({ node: ctx.node, cli: ctx.cli, env: ctx.env }, 120_000);
  for (let i = 0; i < 120 && ctx.pid !== undefined && alive(ctx.pid); i += 1) await sleep(500);
  emit(ctx, "E", `daemon stop exit ${result.status}`);
  if (result.status !== 0 || alive(ctx.pid)) throw new Error(`daemon ${ctx.pid} did not stop cleanly`);
  ctx.pid = undefined;
  const errors = daemonLog(ctx, /analysis ownership is unavailable|content store I\/O error|durable cache is unavailable/iu);
  if (errors.length || !existsSync(ctx.env.RERAIL_CONTENT_STORE_PATH)) throw new Error("measurement requires a working on-disk store");
  emit(ctx, "E", "private analysis store present, no fallback");
}

export function session(ctx, id, cwd) {
  const transcript = join(ctx.home, ".claude", "projects", "p", `${id}.jsonl`);
  if (!existsSync(transcript)) writeFileSync(transcript, "");
  return { id, cwd, transcript };
}

/**
 * One hook event through the built launcher: its exit, output and time in ms. It runs in `s.cwd`, the folder the
 * session's shell is in, which its payload names too; `s.projectDir` (else `s.cwd`) is the project's folder.
 */
export function hook(ctx, s, data, timeoutMs = 600_000) {
  return new Promise(done => {
    const began = performance.now();
    const at = Date.now();
    const child = spawn(ctx.node, ctx.hookArgs, { cwd: s.cwd, env: { ...(ctx.hookEnv ?? ctx.env), CLAUDE_PROJECT_DIR: s.projectDir ?? s.cwd }, stdio: ["pipe", "pipe", "pipe"] });
    let out = "";
    let err = "";
    const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
    child.stdout.on("data", c => { out += c; });
    child.stderr.on("data", c => { err += c; });
    child.on("error", e => { err += String(e); });
    child.once("close", code => { clearTimeout(timer); done({ code, out, err, at, ms: Math.round(performance.now() - began) }); });
    child.stdin.on("error", () => undefined);
    child.stdin.end(JSON.stringify({ session_id: s.id, transcript_path: s.transcript, cwd: s.cwd, permission_mode: "default", ...data }));
  });
}

let callNumber = 0;
/** A tool call's two hooks, `between` run after the first. */
export async function toolPair(ctx, s, toolName, toolInput, response, between) {
  callNumber += 1;
  const id = `toolu_${s.id.slice(0, 8)}_${callNumber}`;
  const pre = await hook(ctx, s, { hook_event_name: "PreToolUse", tool_name: toolName, tool_input: toolInput, tool_use_id: id });
  const betweenResult = between ? await between() : undefined;
  const post = await hook(ctx, s, { hook_event_name: "PostToolUse", tool_name: toolName, tool_input: toolInput, tool_use_id: id, tool_response: typeof response === "function" ? response(betweenResult) : response });
  return { pre, post, betweenResult };
}

export const bash = (ctx, s, command, run) => toolPair(ctx, s, "Bash", { command, description: "Run a command" },
  r => ({ stdout: String(r ?? ""), stderr: "", interrupted: false, isImage: false }), run);

/** A loop of Read calls in `s`, 200 ms apart, each hook's start and time kept in `records`, until `stop.now`. */
export async function otherSessionLoop(ctx, s, file, records, stop) {
  while (!stop.now) {
    const content = readFileSync(file, "utf8");
    const { pre, post } = await toolPair(ctx, s, "Read", { file_path: file }, { type: "text", file: { filePath: file, content, numLines: 25, startLine: 1, totalLines: 25 } });
    const note = h => (h.code !== 0 || h.ms > 2_000 ? { note: `${h.err} ${h.out}`.trim().slice(0, 240) } : {});
    records.push({ at: pre.at, ms: pre.ms, code: pre.code, ...note(pre) }, { at: post.at, ms: post.ms, code: post.code, ...note(post) });
    await sleep(200);
  }
}

function status(pid) {
  const out = {};
  for (const line of readFileSync(`/proc/${pid}/status`, "utf8").split("\n")) {
    const m = /^(\w+):\s+(\d+)/u.exec(line);
    if (m) out[m[1]] = Number(m[2]);
  }
  return out;
}
function cpuTicks(pid) {
  const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
  const f = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
  return Number(f[11]) + Number(f[12]);
}
/**
 * The daemon's children by their program: git (and the stand-in's python and bash) for the measured repository, git
 * for any folder named in `ignore` (the other session's), node (engine processes), other.
 */
export function children(pid, ignore = []) {
  const kinds = { git: 0, gitIgnored: 0, node: 0, other: 0, nodeCpuTicks: 0 };
  try {
    for (const task of readdirSync(`/proc/${pid}/task`)) {
      let text = "";
      try { text = readFileSync(`/proc/${pid}/task/${task}/children`, "utf8").trim(); } catch { continue; }
      for (const child of text ? text.split(" ") : []) {
        let comm = "";
        let cmdline = "";
        try { comm = readFileSync(`/proc/${child}/comm`, "utf8").trim(); cmdline = readFileSync(`/proc/${child}/cmdline`, "utf8"); } catch { continue; }
        if (/^(git|python3?|bash)$/u.test(comm) && ignore.some(folder => cmdline.includes(folder))) kinds.gitIgnored += 1;
        else if (/^(git|python3?|bash)$/u.test(comm)) kinds.git += 1;
        else if (/node|MainThread/u.test(comm)) {
          kinds.node += 1;
          try { kinds.nodeCpuTicks += cpuTicks(child); kinds.nodeRssKB = (kinds.nodeRssKB ?? 0) + (status(child).VmRSS ?? 0); } catch { /* gone */ }
        }
        else kinds.other += 1;
      }
    }
  } catch { /* gone */ }
  return kinds;
}

/** Samples the daemon every `everyMs`: VmRSS (kB), its CPU ticks, its children. Kept in `samples` until stopped. */
export function procSampler(ctx, everyMs = 200, ignore = []) {
  const samples = [];
  let stopped = false;
  (async () => {
    while (!stopped && ctx.pid !== undefined) {
      try {
        const s = status(ctx.pid);
        samples.push({ t: Date.now(), pid: ctx.pid, rssKB: s.VmRSS, hwmKB: s.VmHWM, swapKB: s.VmSwap,
          anonKB: s.RssAnon, fileKB: s.RssFile, sharedKB: s.RssShmem, ticks: cpuTicks(ctx.pid), kids: children(ctx.pid, ignore) });
      } catch { /* the daemon is gone */ }
      await sleep(everyMs);
    }
  })();
  return { samples, stop: () => { stopped = true; } };
}

/**
 * Waits until the daemon has used under `share` of a core for 2 s with no Git child for the measured repository, at
 * least `minMs` after `from`. The other session's hooks keep a share of a core busy, so `share` sits above it.
 */
export async function waitIdle(ctx, sampler, from, { minMs = 2_000, maxMs = 300_000, share = 0.25 } = {}) {
  while (Date.now() - from < maxMs) {
    await sleep(250);
    if (ctx.pid === undefined || !alive(ctx.pid)) return { idleAt: Date.now(), timedOut: false, died: true };
    const recent = sampler.samples.filter(s => s.t >= Date.now() - 2_000);
    if (Date.now() - from < minMs || recent.length < 8) continue;
    const ticks = recent.at(-1).ticks - recent[0].ticks;
    const span = (recent.at(-1).t - recent[0].t) / 1000;
    if (ticks <= span * 100 * share && recent.every(s => s.kids.git === 0)) {
      return { idleAt: recent[0].t, timedOut: false };
    }
  }
  return { idleAt: Date.now(), timedOut: true };
}

export function preLines(ctx, kind) {
  if (!existsSync(ctx.preLog)) return [];
  return readFileSync(ctx.preLog, "utf8").split("\n").filter(l => l.startsWith(`${kind}\t`)).map(l => l.split("\t"));
}
/** The preload's memory lines in [from, to]; with `pid`, only that daemon's. */
export function memLines(ctx, from, to, pid) {
  return preLines(ctx, "M").map(([, t, rss, heapTotal, heapUsed, external, ab, who]) => ({ t: Number(t), rss: Number(rss), heapTotal: Number(heapTotal), heapUsed: Number(heapUsed), external: Number(external), ab: Number(ab), pid: Number(who) }))
    .filter(m => m.t >= from && m.t <= to && (pid === undefined || m.pid === pid));
}
export function nativeLines(ctx, from, to) {
  return preLines(ctx, "N").map(([, t, json]) => { try { return { t: Number(t), profile: JSON.parse(json) }; } catch { return { t: Number(t), profile: null }; } })
    .filter(n => n.t >= from && n.t <= to);
}
export function gitLines(ctx, from, to) {
  if (!existsSync(ctx.gitLog)) return [];
  return readFileSync(ctx.gitLog, "utf8").split("\n").filter(Boolean).map(l => JSON.parse(l)).filter(g => g.began >= from && g.began <= to);
}

/**
 * Whether a `cat-file` line of the Git stand-in is a batch check (the blob-id check, and the branch check before
 * this round) or the branch check's tree read: a `--batch` whose first question names a root tree (`<id>:./`).
 */
export function branchCheck(g) {
  return g.form === "--batch-check" || (g.form === "--batch" && g.first === "tree:./");
}

/** The longest gap between two sampler lines in [from, to]: time the JavaScript thread did not get to its timer. */
export function longestGap(lines) {
  let gap = 0;
  for (let i = 1; i < lines.length; i += 1) gap = Math.max(gap, lines[i].t - lines[i - 1].t);
  return gap;
}

/** Memory figures in MB of one sampler line: working set, heap used, array buffers, and the rest outside both. */
export function figures(m) {
  return m === undefined ? null : { rss: mb(m.rss), heapUsed: mb(m.heapUsed), heapTotal: mb(m.heapTotal), arrayBuffers: mb(m.ab), external: mb(m.external), rest: mb(m.rss - m.heapUsed - m.ab) };
}

export async function profileStart(ctx) {
  await ctx.inspector.send("Profiler.enable", {}, 30_000);
  await ctx.inspector.send("Profiler.setSamplingInterval", { interval: 1000 }, 30_000);
  await ctx.inspector.send("Profiler.start", {}, 30_000);
}

const TARGETS = ["restoredFromBranches", "readGitBlobIds", "addRestoredVerdicts", "readGitVerdicts", "readGitView", "readGitBlobs", "gitVerdicts", "separateGitWrites",
  "firstSightVerdicts", "firstSightPaths", "worktreeTake", "readTakenTexts", "takeFindings", "handWalkEdits", "gitFirstSightListing", "heldSinceRead", "applyTake",
  "settledReading", "streamGit", "blobIds", "commitsMade", "gitBranchTips"];

/** Starts V8's sampling heap profiler: one sample per `intervalBytes` allocated on average, each with its stack. */
export async function heapSamplingStart(ctx, intervalBytes = 1 << 20) {
  await ctx.inspector.send("HeapProfiler.enable", {}, 30_000);
  await ctx.inspector.send("HeapProfiler.startSampling", { samplingInterval: intervalBytes }, 30_000);
}

/**
 * Stops the sampling heap profiler with no collection first, so it counts what the daemon holds now (live or not yet
 * collected): the total, the top 12 places by own size (function file:line), and the size under each target.
 */
export async function heapSamplingStop(ctx) {
  const { profile } = await ctx.inspector.send("HeapProfiler.stopSampling", {}, 120_000);
  const self = new Map();
  const inclusive = new Map();
  let total = 0;
  const label = f => `${f.functionName || "(anonymous)"} ${(f.url ?? "").replace(/^.*\/dist\//u, "dist/").replace(/^file:\/\//u, "")}:${f.lineNumber + 1}`;
  const walk = (node, path) => {
    const name = node.callFrame.functionName.replace(/^#/u, "");
    const hit = TARGETS.find(t => name === t || name.endsWith(`.${t}`));
    const here = hit !== undefined && !path.includes(hit) ? [...path, hit] : path;
    if (node.selfSize > 0) {
      total += node.selfSize;
      self.set(label(node.callFrame), (self.get(label(node.callFrame)) ?? 0) + node.selfSize);
      for (const t of here) inclusive.set(t, (inclusive.get(t) ?? 0) + node.selfSize);
    }
    for (const child of node.children ?? []) walk(child, here);
  };
  walk(profile.head, []);
  const top = [...self.entries()].sort((a, b) => b[1] - a[1]).slice(0, 12).map(([k, v]) => [k, mb(v)]);
  return { totalMB: mb(total), top, inclusiveMB: Object.fromEntries([...inclusive.entries()].map(([k, v]) => [k, mb(v)])) };
}

/** Stops the profile: busy ms, the top functions by own time, and the time inside each target (inclusive). */
export async function profileStop(ctx) {
  const { profile } = await ctx.inspector.send("Profiler.stop", {}, 120_000);
  await ctx.inspector.send("Profiler.disable", {}, 30_000).catch(() => undefined);
  const byId = new Map(profile.nodes.map(n => [n.id, n]));
  const parent = new Map();
  for (const n of profile.nodes) for (const c of n.children ?? []) parent.set(c, n.id);
  const label = n => {
    const f = n.callFrame;
    const file = (f.url ?? "").replace(/^.*\/dist\//u, "dist/").replace(/^file:\/\//u, "");
    return `${f.functionName || "(anonymous)"} ${file}:${f.lineNumber + 1}`;
  };
  const self = new Map();
  const inclusive = new Map();
  let total = 0;
  let idle = 0;
  profile.samples.forEach((id, i) => {
    const dt = (profile.timeDeltas[i] ?? 0) / 1000;
    total += dt;
    const node = byId.get(id);
    if (node.callFrame.functionName === "(idle)") { idle += dt; return; }
    self.set(label(node), (self.get(label(node)) ?? 0) + dt);
    const seen = new Set();
    for (let cur = id; cur !== undefined; cur = parent.get(cur)) {
      const name = byId.get(cur).callFrame.functionName.replace(/^#/u, "");
      const hit = TARGETS.find(t => name === t || name.endsWith(`.${t}`) || name === `#${t}`);
      if (hit !== undefined && !seen.has(hit)) { seen.add(hit); inclusive.set(hit, (inclusive.get(hit) ?? 0) + dt); }
    }
  });
  const top = [...self.entries()].sort((a, b) => b[1] - a[1]).slice(0, 12).map(([k, v]) => [k, Math.round(v)]);
  return { totalMs: Math.round(total), busyMs: Math.round(total - idle), top, inclusive: Object.fromEntries([...inclusive.entries()].map(([k, v]) => [k, Math.round(v)])) };
}

export async function heapNow(ctx) {
  return ctx.inspector.heap(60_000);
}
export async function heapAfterGc(ctx) {
  return ctx.inspector.heapAfterCollection(120_000);
}
export async function osMemory(ctx) {
  return memorySample(ctx.pid, ctx.inspector);
}

export function median(values) {
  if (values.length === 0) return null;
  const s = [...values].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
}
export function loadavg() {
  return readFileSync("/proc/loadavg", "utf8").split(" ").slice(0, 3).join(" ");
}
export { sleep };
