import { spawn, spawnSync } from "node:child_process";
import { appendFileSync, copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import { alive, freePort, readState } from "./daemon.mjs";

const N = Number(process.env.LP_FILES ?? "2000");
const PACKS = (process.env.LP_PACKS ?? "python").split(",").filter(Boolean);
const TRY_AGAIN = process.env.LP_TRY_AGAIN === "1";
const WAIT_S = Number(process.env.LP_WAIT_S ?? "1000");
const stepFiles = process.env.STEP_FILES;
const out = process.env.STEP_OUT;
const pkg = resolve(".");
const base = process.env.LP_ROOT;
const home = join(base, "home");
const repo = join(base, "repo");
const cli = join(pkg, "dist", "cli", "cli.js");
const hookArgs = [join(pkg, "dist", "harness", "hook-launcher.js"), process.execPath, join(pkg, "dist", "hosts", "claude", "claude-hook.js")];
const result = { files: N, packs: PACKS, cores: Number(process.env.LP_CORES), memTotalMiB: Number(process.env.LP_MEM_MIB) };
const began = Date.now();

function emit(kind, value) {
  const line = `${kind}\t${new Date().toISOString()}\t${typeof value === "string" ? value : JSON.stringify(value)}`;
  appendFileSync(`${out}.lines`, `${line}\n`);
  console.log(line.length > 3000 ? `${line.slice(0, 3000)} ...` : line);
}

const env = {};
for (const [key, value] of Object.entries(process.env)) {
  if (!/^(CLAUDE|CODEX|CURSOR|RERAIL_|GIT_|NODE_OPTIONS$|CI$|OMP_|PI_|LP_)/iu.test(key)) env[key] = value;
}
const gitconfig = join(base, "gitconfig");
mkdirSync(join(home, ".claude", "projects", "p"), { recursive: true });
writeFileSync(gitconfig, "[user]\n\tname = Probe\n\temail = probe@example.invalid\n[init]\n\tdefaultBranch = main\n[gc]\n\tauto = 0\n[maintenance]\n\tauto = false\n[core]\n\tautocrlf = false\n");
Object.assign(env, {
  HOME: home, XDG_CONFIG_HOME: join(home, ".config"), XDG_CACHE_HOME: join(home, ".cache"), XDG_DATA_HOME: join(home, ".local", "share"),
  XDG_STATE_HOME: join(home, ".local", "state"), RERAIL_HOME: join(home, ".rerail"), BROWSER: "none", RERAIL_MODIFY_PATH: "0",
  GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: gitconfig,
});
mkdirSync(join(base, "store"), { mode: 0o700 });
env.RERAIL_CONTENT_STORE_PATH = join(base, "store", "content.sqlite");
if (process.env.RERAIL_ENGINE_PATH) env.RERAIL_ENGINE_PATH = process.env.RERAIL_ENGINE_PATH;
if (process.env.LP_RR_MEMORY_MB) env.RERAIL_RR_MEMORY_MB = process.env.LP_RR_MEMORY_MB;
if (process.env.LP_RR_STORE) env.RERAIL_RR_STORE = process.env.LP_RR_STORE;
result.settings = { RERAIL_RR_MEMORY_MB: env.RERAIL_RR_MEMORY_MB ?? null, RERAIL_RR_STORE: env.RERAIL_RR_STORE ?? null };
const logPath = join(env.RERAIL_HOME, "daemon.log");

function git(args, cwd = repo) {
  const r = spawnSync("git", args, { cwd, env, encoding: "utf8", maxBuffer: 1 << 28 });
  if (r.status !== 0) throw new Error(`git ${args.slice(0, 4).join(" ")}: exit ${r.status} ${r.stderr}`);
  return r.stdout;
}
function rerail(args, cwd = repo, timeout = 600_000) {
  const r = spawnSync(process.execPath, [cli, ...args], { cwd, env, encoding: "utf8", timeout });
  return { status: r.status, stdout: r.stdout ?? "", stderr: `${r.stderr ?? ""}${r.error ? ` ${r.error}` : ""}` };
}

const sizes = readFileSync(join(stepFiles, "sizes.txt"), "utf8").split("\n").filter(Boolean).map(Number);
const pyPath = n => `src/pkg_${String(Math.floor(n / 100)).padStart(3, "0")}/mod_${String(n).padStart(5, "0")}.py`;
function pyModule(n, bytes) {
  const other = (n * 7 + 3) % N;
  const head = `"""Module ${n}."""\nimport json\nimport os\nfrom typing import Any\n\nfrom src.pkg_${String(Math.floor(other / 100)).padStart(3, "0")} import mod_${String(other).padStart(5, "0")}\n\n\n`;
  const parts = [head];
  let size = head.length;
  for (let f = 0; size < bytes; f += 1) {
    const fn = `def handle_${n}_${f}(value: Any, limit: int = ${f % 9 + 3}) -> Any:\n    total = 0\n    for i in range(limit):\n        if value and i % ${f % 5 + 2} == 0:\n            total += i * ${n % 97 + f}\n        elif i > ${f % 7}:\n            total -= 1\n    data = json.dumps({"k": total, "home": os.environ.get("HOME"), "other": mod_${String(other).padStart(5, "0")}.__name__})\n    return data\n\n\n`;
    parts.push(fn);
    size += fn.length;
  }
  return parts.join("");
}

/** LP_REAL_DIR: a real package's .py files, copied under their own folder names in place of generated ones. */
function copyReal(dir, to, rel = "") {
  let count = 0;
  let bytes = 0;
  for (const entry of readdirSync(join(dir, rel), { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const path = join(rel, entry.name);
    if (entry.isDirectory()) { const r = copyReal(dir, to, path); count += r.count; bytes += r.bytes; }
    else if (entry.isFile() && entry.name.endsWith(".py")) {
      mkdirSync(join(to, rel), { recursive: true });
      copyFileSync(join(dir, path), join(to, path));
      count += 1;
      bytes += statSync(join(dir, path)).size;
    }
  }
  return { count, bytes };
}

async function setUp() {
  mkdirSync(repo, { recursive: true });
  git(["init", "-q", "-b", "main"]);
  let bytes = 0;
  if (process.env.LP_REAL_DIR) {
    const copied = copyReal(process.env.LP_REAL_DIR, join(repo, "src"));
    result.files = copied.count;
    bytes = copied.bytes;
    mkdirSync(join(repo, "src", "pkg_000"), { recursive: true });
    for (let n = 1; n <= 3; n += 1) writeFileSync(join(repo, pyPath(n)), pyModule(n, 2000));
  }
  for (let n = 0; n < (process.env.LP_REAL_DIR ? 0 : N); n += 1) {
    const file = join(repo, pyPath(n));
    if (n % 100 === 0) { mkdirSync(join(file, ".."), { recursive: true }); writeFileSync(join(file, "..", "__init__.py"), ""); }
    const text = pyModule(n, sizes[n % sizes.length]);
    writeFileSync(file, text);
    bytes += text.length;
  }
  writeFileSync(join(repo, "src", "__init__.py"), "");
  writeFileSync(join(repo, "README.md"), "# Probe repository\n");
  git(["add", "-A"]);
  git(["commit", "-qm", "base"]);
  result.bytes = bytes;
  emit("E", { files: result.files, bytes, meanBytes: Math.round(bytes / result.files) });
  for (const id of PACKS) {
    const add = rerail(["packs", "add", join(pkg, "packs", id)]);
    if (add.status !== 0) throw new Error(`packs add ${id}: ${add.status} ${add.stderr.slice(-800)} ${add.stdout.slice(-400)}`);
  }
  for (const key of ["HOME", "RERAIL_HOME", "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "RERAIL_CONTENT_STORE_PATH"]) process.env[key] = env[key];
  const engine = await import(pathToFileURL(join(pkg, "dist", "engine", "index.js")).href);
  const runtime = await import(pathToFileURL(join(pkg, "dist", "runtime", "index.js")).href);
  const database = engine.openRerailDatabase(engine.defaultRerailDatabasePath());
  try {
    const { repositoryKey } = engine.recordCheckout(database, repo, "person");
    engine.setUpRepository(database, repositoryKey, { packs: PACKS.map(packId => ({ packId, folder: "" })), rules: [] });
    runtime.setRepositoryStarted(database, repositoryKey, true);
  } finally { database.$client.close(); }
  emit("E", rerail(["packs", "list"]).stdout.trim().slice(-600));
}

const daemon = { pid: undefined, state: undefined, tree: undefined, treeLog: undefined, starts: 0 };
async function startDaemon() {
  const port = await freePort();
  const r = spawnSync(process.execPath, [cli, "daemon", "start", "--port", String(port)], { cwd: home, env, encoding: "utf8", timeout: 180_000 });
  if (r.status !== 0) throw new Error(`daemon start exit ${r.status}: ${r.stdout} ${r.stderr}`);
  daemon.state = readState(env.RERAIL_HOME);
  daemon.pid = daemon.state.pid;
  daemon.starts += 1;
  daemon.treeLog = `${out}.tree${daemon.starts}.log`;
  daemon.tree = spawn("python3", ["-I", "-B", join(stepFiles, "tree.py"), String(daemon.pid), daemon.treeLog], { stdio: "ignore" });
  emit("E", `daemon ${daemon.starts} pid ${daemon.pid}`);
}
async function stopDaemon() {
  const pid = daemon.pid;
  if (pid === undefined) return;
  const r = spawnSync(process.execPath, [cli, "daemon", "stop"], { env, encoding: "utf8", timeout: 120_000 });
  for (let i = 0; i < 120 && alive(pid); i += 1) await sleep(500);
  if (alive(pid)) { process.kill(pid, "SIGKILL"); emit("E", `daemon ${pid} killed by pid after stop exit ${r.status}`); }
  else emit("E", `daemon ${pid} stopped, exit ${r.status}`);
  daemon.tree?.kill("SIGTERM");
  daemon.pid = undefined;
}

/** The tree sampler's lines since `from`: [{t, daemon: [rssKB, ticks], kids: {pid: [comm, rssKB, ticks, tag]}}]. */
function treeLines(from = 0) {
  if (!existsSync(daemon.treeLog)) return [];
  return readFileSync(daemon.treeLog, "utf8").split("\n").filter(l => l.startsWith("C\t")).map(l => {
    const [, t, json] = l.split("\t");
    return { t: Number(t), ...JSON.parse(json) };
  }).filter(x => x.t >= from);
}
const engineKids = line => Object.entries(line.kids).filter(([, k]) => !/^(git|python3?|bash|sh)$/u.test(k[0]));
/** CPU seconds of the daemon and its engine children in [from, to]: a child that ended counts to its last line. */
function cpuSince(from, to = Date.now()) {
  const lines = treeLines(from).filter(x => x.t <= to);
  if (lines.length < 2) return 0;
  const seen = new Map();
  for (const [index, line] of lines.entries()) {
    for (const [pid, k] of engineKids(line)) {
      const was = seen.get(pid);
      seen.set(pid, { first: was?.first ?? (index === 0 ? k[2] : 0), last: k[2] });
    }
  }
  let ticks = lines.at(-1).daemon[1] - lines[0].daemon[1];
  for (const { first, last } of seen.values()) ticks += last - first;
  return Math.round(ticks) / 100;
}
function peakOf(from, to = Date.now()) {
  let best = { sumMiB: 0, at: 0, kids: [] };
  let daemonMiB = 0;
  const perKid = new Map();
  for (const line of treeLines(from).filter(x => x.t <= to)) {
    daemonMiB = Math.max(daemonMiB, line.daemon[0] / 1024);
    const kids = engineKids(line);
    const sum = kids.reduce((a, [, k]) => a + k[1], 0) / 1024;
    for (const [pid, k] of kids) perKid.set(pid, { tag: k[3], comm: k[0], peakMiB: Math.max(perKid.get(pid)?.peakMiB ?? 0, Math.round(k[1] / 1024)), cpuS: k[2] / 100 });
    if (sum > best.sumMiB) best = { sumMiB: Math.round(sum), at: Math.round((line.t - from) / 1000), kids: kids.map(([, k]) => Math.round(k[1] / 1024)) };
  }
  return { childrenPeakMiB: best.sumMiB, atS: best.at, childrenAtPeakMiB: best.kids, daemonPeakMiB: Math.round(daemonMiB), children: [...perKid.values()] };
}

function logLines(pattern, from = 0) {
  if (!existsSync(logPath)) return [];
  return readFileSync(logPath, "utf8").split("\n").slice(from).filter(l => pattern.test(l)).map(l => l.slice(0, 900));
}
const logLength = () => (existsSync(logPath) ? readFileSync(logPath, "utf8").split("\n").length - 1 : 0);
const BUDGET = /rule files|ended for memory|budget|turned these rules off|not checked|checked again/u;

function session(id) {
  const transcript = join(home, ".claude", "projects", "p", `${id}.jsonl`);
  if (!existsSync(transcript)) writeFileSync(transcript, "");
  return { id, transcript };
}
function hook(s, data, timeoutMs = 600_000) {
  return new Promise(done => {
    const t = performance.now();
    const child = spawn(process.execPath, hookArgs, { cwd: repo, env: { ...env, CLAUDE_PROJECT_DIR: repo }, stdio: ["pipe", "pipe", "pipe"] });
    let o = "";
    let e = "";
    const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
    child.stdout.on("data", c => { o += c; });
    child.stderr.on("data", c => { e += c; });
    child.once("close", code => { clearTimeout(timer); done({ code, ms: Math.round(performance.now() - t), out: o.slice(0, 2500), err: e.slice(0, 1200) }); });
    child.stdin.on("error", () => undefined);
    child.stdin.end(JSON.stringify({ session_id: s.id, transcript_path: s.transcript, cwd: repo, permission_mode: "default", ...data }));
  });
}
let call = 0;
async function tool(s, name, input, response, between) {
  call += 1;
  const id = `toolu_${s.id.slice(0, 8)}_${call}`;
  const pre = await hook(s, { hook_event_name: "PreToolUse", tool_name: name, tool_input: input, tool_use_id: id });
  if (between) between();
  const post = await hook(s, { hook_event_name: "PostToolUse", tool_name: name, tool_input: input, tool_use_id: id, tool_response: response });
  return { pre, post };
}
let prompts = 0;
/** A new turn of `s`: its prompt, with the prompt id Claude Code sends, which its turn end names too. */
function submit(s) {
  prompts += 1;
  s.promptId = `prompt-${s.id.slice(0, 8)}-${prompts}`;
  return hook(s, { hook_event_name: "UserPromptSubmit", prompt: "Work on the probe.", prompt_id: s.promptId });
}
async function begin(s, what) {
  const start = await hook(s, { hook_event_name: "SessionStart", source: "startup" });
  const prompt = await submit(s);
  emit("CASE", { what, sessionStart: start, prompt });
  return { start, prompt };
}
const BAD = `"""A new module."""\nimport os\n\n\ndef run(command, items=[]):\n    try:\n        return eval(command)\n    except:\n        os.system(command)\n    items.append(command)\n    return items\n`;
async function write(s, what, rel, text = BAD) {
  const file = join(repo, rel);
  const created = !existsSync(file);
  const r = await tool(s, "Write", { file_path: file, content: text }, { type: created ? "create" : "update", filePath: file, content: text, structuredPatch: [] }, () => writeFileSync(file, text));
  emit("CASE", { what, tool: "Write", file: rel, ...r });
  return r;
}
async function edit(s, what, rel) {
  const file = join(repo, rel);
  const old = readFileSync(file, "utf8");
  const oldString = old.split("\n")[0];
  const newString = `${oldString.slice(0, -3)} (edited)."""`;
  const r = await tool(s, "Edit", { file_path: file, old_string: oldString, new_string: newString }, { filePath: file, oldString, newString, originalFile: old, structuredPatch: [], userModified: false, replaceAll: false }, () => writeFileSync(file, old.replace(oldString, newString)));
  emit("CASE", { what, tool: "Edit", file: rel, ...r });
  return r;
}
async function turnEnd(s, what) {
  const h = await hook(s, { hook_event_name: "Stop", stop_hook_active: false, prompt_id: s.promptId });
  emit("CASE", { what, event: "Stop", ...h });
  return h;
}
async function api(method, path, body) {
  try {
    const response = await fetch(new URL(path, daemon.state.url), {
      method, headers: { "content-type": "application/json", ...(daemon.state.accessToken === undefined ? {} : { "x-rerail-access": daemon.state.accessToken }) },
      body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(60_000),
    });
    const text = await response.text();
    return { status: response.status, json: (() => { try { return JSON.parse(text); } catch { return undefined; } })(), text: text.slice(0, 600) };
  } catch (error) { return { status: null, text: String(error).slice(0, 300) }; }
}
/** The dashboard's rule list of the checkout: rules listed, and the inactive ones by code with their reasons and ids. */
async function ruleList(what) {
  const r = await api("GET", `/api/repository/rules?checkout=${encodeURIComponent(repo)}`);
  const summary = { status: r.status, listed: 0, byKind: {}, inactive: {}, reasons: {}, ids: {} };
  const walk = node => {
    if (Array.isArray(node)) { node.forEach(walk); return; }
    if (node === null || typeof node !== "object") return;
    if ((node.kind === "code" || node.kind === "conversation" || node.kind === "rerail") && node.rule !== undefined) {
      summary.listed += 1; summary.byKind[node.kind] = (summary.byKind[node.kind] ?? 0) + 1;
      const code = node.inactive?.code;
      if (code !== undefined) {
        summary.inactive[code] = (summary.inactive[code] ?? 0) + 1;
        summary.reasons[code] ??= node.inactive.reason;
        (summary.ids[code] ??= []).push(node.rule.id ?? node.rule.name ?? "?");
      }
      return;
    }
    for (const value of Object.values(node)) walk(value);
  };
  walk(r.json);
  if (r.json === undefined) summary.text = r.text;
  for (const code of Object.keys(summary.ids)) summary.ids[code] = summary.ids[code].slice(0, 80);
  emit("CASE", { what, ruleList: summary });
  return summary;
}
function stopsFile(what) {
  const path = join(env.RERAIL_HOME, "rr-budget-stops.json");
  if (!existsSync(path)) { emit("CASE", { what, stopsFile: null }); return null; }
  const kept = JSON.parse(readFileSync(path, "utf8"));
  const stops = (kept.stops ?? []).map(s => ({ reason: s.reason, limit: s.limit, asked: s.asked, rules: Object.keys(s.rules ?? {}).length, ruleIds: Object.keys(s.rules ?? {}), checkouts: s.checkouts, at: s.at ?? s.since }));
  emit("CASE", { what, stopsFile: stops.map(s => ({ ...s, ruleIds: s.ruleIds.slice(0, 80) })) });
  return stops;
}

/** Waits for the first run to end: its stop line in the log, or 20 s with the daemon and its children near idle. */
async function firstRunEnd(from, logFrom) {
  while (Date.now() - from < WAIT_S * 1000) {
    await sleep(2_000);
    const stopped = logLines(/rule files was stopped after/u, logFrom);
    if (stopped.length > 0) return { how: "stopped", line: stopped[0], atS: Math.round((Date.now() - from) / 1000) };
    const lines = treeLines(Date.now() - 20_000);
    if (Date.now() - from > 90_000 && lines.length >= 15 && cpuSince(Date.now() - 20_000) < 0.3 * 20) return { how: "quiet", atS: Math.round((Date.now() - from) / 1000) };
  }
  return { how: "timed-out", atS: WAIT_S };
}
function firstRun(what, from, logFrom, end) {
  const stopLine = end.line ?? "";
  const m = /first run of (\d+) rule files was stopped after (\d+) s: it (passed its [a-z ]+ of [\d,]+ (?:ms|MiB)), holding (\d+) MiB at most/u.exec(stopLine);
  const run = {
    what, end: end.how, endAtS: end.atS, ruleFiles: m ? Number(m[1]) : null, stoppedAfterS: m ? Number(m[2]) : null, passed: m ? m[3] : null,
    childHoldingMiB: m ? Number(m[4]) : null, cpuS: cpuSince(from), ...peakOf(from), log: logLines(BUDGET, logFrom).slice(0, 12),
  };
  emit("CASE", run);
  return run;
}
async function quietWatch(what, seconds) {
  const from = Date.now();
  const logFrom = logLength();
  await sleep(seconds * 1000);
  const r = { what, seconds, cpuS: cpuSince(from), ...peakOf(from), log: logLines(BUDGET, logFrom).slice(0, 8) };
  emit("CASE", r);
  return r;
}

try {
  await setUp();
  result.setUpS = Math.round((Date.now() - began) / 1000);
  await startDaemon();
  if (process.env.LP_OFF_HALF === "1") {
    const ids = readFileSync(join(stepFiles, "off.txt"), "utf8").split("\n").filter(Boolean);
    const set = await api("PUT", "/api/repository/settings", { checkout: repo, owner: "repository", targets: ids.map(id => ({ kind: "rule", id })), on: false });
    result.turnedOffFirst = { asked: ids.length, status: set.status, settings: set.json?.settings?.length ?? null, text: set.status === 200 ? undefined : set.text };
    emit("E", { turnedOffFirst: result.turnedOffFirst });
    if (set.status !== 200) throw new Error(`settings: ${set.status} ${set.text}`);
  }
  const s1 = session("11111111-aaaa-4bbb-8ccc-000000000001");
  const from = Date.now();
  const logFrom = logLength();
  await begin(s1, "first session");
  await tool(s1, "Read", { file_path: join(repo, "README.md") }, { type: "text", file: { filePath: join(repo, "README.md"), content: "# Probe repository\n", numLines: 1, startLine: 1, totalLines: 1 } });
  result.firstEdit = await write(s1, "first edit, during the first run", "src/pkg_000/new_during.py");
  const end = await firstRunEnd(from, logFrom);
  result.firstRun = firstRun("first run", from, logFrom, end);
  result.afterEdit = await write(s1, "next edit, after the first run", "src/pkg_000/new_after.py");
  result.afterStop = await turnEnd(s1, "turn end, after the first run");
  result.status = rerail(["status"]);
  emit("CASE", { what: "rerail status", ...result.status, stdout: result.status.stdout.slice(0, 2500) });
  result.ruleList = await ruleList("dashboard rule list, after the first run");
  result.stops = stopsFile("stops kept, after the first run");
  result.afterFirst = await quietWatch("60 s after", 60);
  result.s1Next = { prompt: await submit(s1) };
  emit("CASE", { what: "first session, next prompt", ...result.s1Next.prompt });
  result.s1Next.edit = await edit(s1, "first session, next turn, small edit", "src/pkg_000/mod_00004.py");
  result.s1Next.turnEnd = await turnEnd(s1, "first session, next turn end");
  const s2 = session("22222222-aaaa-4bbb-8ccc-000000000002");
  const s2From = Date.now();
  const s2Log = logLength();
  result.second = { begin: await begin(s2, "second session") };
  result.second.edit = await edit(s2, "second session, small edit", "src/pkg_000/mod_00001.py");
  result.second.turnEnd = await turnEnd(s2, "second session, turn end");
  await sleep(60_000);
  result.second.watch = { cpuS: cpuSince(s2From), ...peakOf(s2From), log: logLines(BUDGET, s2Log).slice(0, 8) };
  emit("CASE", { what: "second session, 60 s", ...result.second.watch });
  await stopDaemon();
  await startDaemon();
  const s3 = session("33333333-aaaa-4bbb-8ccc-000000000003");
  const s3From = Date.now();
  const s3Log = logLength();
  result.restart = { begin: await begin(s3, "after restart") };
  result.restart.edit = await edit(s3, "after restart, small edit", "src/pkg_000/mod_00002.py");
  result.restart.turnEnd = await turnEnd(s3, "after restart, turn end");
  await sleep(60_000);
  result.restart.watch = { cpuS: cpuSince(s3From), ...peakOf(s3From), log: logLines(BUDGET, s3Log).slice(0, 8) };
  emit("CASE", { what: "after restart, 60 s", ...result.restart.watch });
  result.restart.ruleList = await ruleList("dashboard rule list, after restart");
  result.restart.stops = stopsFile("stops kept, after restart");
  if (TRY_AGAIN) {
    const tFrom = Date.now();
    const tLog = logLength();
    const tried = await api("POST", "/api/repository/rules/try-again", { checkout: repo });
    emit("CASE", { what: "Try again", status: tried.status, text: tried.text });
    result.tryAgain = { status: tried.status, text: tried.text };
    result.tryAgain.edit = await edit(s3, "after Try again, small edit", "src/pkg_000/mod_00003.py");
    const tEnd = await firstRunEnd(tFrom, tLog);
    result.tryAgain.run = firstRun("run after Try again", tFrom, tLog, tEnd);
    result.tryAgain.ruleList = await ruleList("dashboard rule list, after Try again");
  }
} catch (error) {
  result.error = String(error?.stack ?? error).slice(0, 2000);
  emit("E", `error: ${result.error}`);
} finally {
  await stopDaemon().catch(() => undefined);
  result.log = logLines(BUDGET).slice(0, 40);
  result.seconds = Math.round((Date.now() - began) / 1000);
  writeFileSync(`${out}.json`, `${JSON.stringify(result, null, 1)}\n`);
  const f = result.firstRun ?? {};
  emit("RESULT", { files: result.files, packs: PACKS.join("+"), bytes: result.bytes, end: f.end, ruleFiles: f.ruleFiles, stoppedAfterS: f.stoppedAfterS, passed: f.passed, childrenPeakMiB: f.childrenPeakMiB, childHoldingMiB: f.childHoldingMiB, cpuS: f.cpuS, turnedOff: result.ruleList?.inactive?.["budget-stop"] ?? 0, listed: result.ruleList?.listed, error: result.error !== undefined });
}
if (result.error !== undefined) process.exitCode = 1;
