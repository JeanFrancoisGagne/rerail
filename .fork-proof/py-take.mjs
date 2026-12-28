import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { alive, freePort, readState } from "./daemon.mjs";
import * as c from "./common.mjs";
import { OWN, lineAt, python, pyPath } from "./py-shapes.mjs";
import { lineAt as mdLineAt, markdown } from "./md-shapes.mjs";

const variant = process.env.SCENE_VARIANT ?? "edit-full";
const [op, rules = "full"] = variant.split("-");
const KB = 1024;
const SIZES = (process.env.SCENE_SIZES ?? "50,100,250,450,900").split(",").map(Number);
const SHAPES = (process.env.SCENE_SHAPES ?? "small,deep").split(",");
const REPS = Number(process.env.SCENE_REPS ?? 3);
const PACKS = ["python", "complexity"];
const usePacks = ["full", "packs"].includes(rules);
const ownIds = { full: [0, 1, 2], own: [0, 1, 2] }[rules] ?? [];

const ctx = c.makeContext(process.env.WT_NAME);
for (const key of ["RERAIL_RR_LOCAL_WORKERS", "RERAIL_RR_THREADS"]) if (process.env[key]) ctx.env[key] = process.env[key];
const stepFiles = process.env.STEP_FILES;
const repo = join(ctx.base, "repo");
const git = (args, cwd = repo) => c.git(ctx, args, cwd);


function writeFile(root, rel, text) {
  const file = join(root, rel);
  mkdirSync(join(file, ".."), { recursive: true });
  writeFileSync(file, text);
}
function sources(root) {
  for (let n = 0; n < 60; n += 1) writeFile(root, `src/pkg_${n % 6}/mod_${n}.py`, python("small", 2_000).replace(/handle_(\d+)/gu, (_m, d) => `handle_${d}_${n}`));
  for (let n = 0; n < 6; n += 1) writeFile(root, `src/pkg_${n}/__init__.py`, "");
  writeFile(root, "src/big/__init__.py", "");
  writeFile(root, "README.md", "# Probe repository\n");
}

async function setUp() {
  mkdirSync(repo, { recursive: true });
  git(["init", "-q", "-b", "main"]);
  sources(repo);
  const texts = new Map();
  for (const kb of SIZES) for (const shape of SHAPES) {
    const text = python(shape, kb * KB);
    texts.set(pyPath(shape, kb), text);
    writeFile(repo, pyPath(shape, kb), text);
  }
  git(["add", "-A"]);
  git(["commit", "-qm", "base"]);
  git(["switch", "-q", "-c", "alt"]);
  for (const [rel, text] of texts) { const { before, after } = lineAt(text, 0); writeFile(repo, rel, text.replace(before, after)); }
  git(["commit", "-qam", "alt"]);
  git(["switch", "-q", "main"]);
  c.emit(ctx, "E", { variant, op, rules, files: Object.fromEntries([...texts].map(([k, v]) => [k, v.length])), tracked: git(["ls-files"]).split("\n").length - 1 });
  const packIds = usePacks ? PACKS : [];
  for (const id of packIds) {
    const add = c.cli(ctx, ["packs", "add", join(process.env.PACK_DIR ?? join(ctx.pkg, "packs"), id)], repo);
    if (add.status !== 0) throw new Error(`packs add ${id}: ${add.status} ${add.stderr.slice(-800)} ${add.stdout.slice(-400)}`);
  }
  for (const key of ["HOME", "RERAIL_HOME", "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "RERAIL_CONTENT_STORE_PATH"]) process.env[key] = ctx.env[key];
  const engine = await import(pathToFileURL(join(ctx.pkg, "dist", "engine", "index.js")).href);
  const runtime = await import(pathToFileURL(join(ctx.pkg, "dist", "runtime", "index.js")).href);
  const database = engine.openRerailDatabase(engine.defaultRerailDatabasePath());
  try {
    const { repositoryKey } = engine.recordCheckout(database, repo, "person");
    const own = ownIds.map(i => OWN[i]);
    for (const rule of own) engine.upsertLibraryRule(database, engine.loadRuleCatalog(), rule, "code");
    engine.setUpRepository(database, repositoryKey, { packs: packIds.map(packId => ({ packId, folder: "" })), rules: own.map(rule => ({ sourceKind: "library_rule", sourceId: rule.id, folder: "" })) });
    runtime.setRepositoryStarted(database, repositoryKey, true);
    c.emit(ctx, "E", { packs: packIds, ownRules: own.map(r => r.id) });
  } finally { database.$client.close(); }
  c.emit(ctx, "E", c.cli(ctx, ["packs", "list"], repo).stdout.trim().slice(-600));
  return texts;
}

async function startDaemon() {
  const port = await freePort();
  const env = { ...ctx.env, NODE_OPTIONS: `--require ${join(stepFiles, "pre.cjs")}`, JUMPS_LOG: ctx.preLog };
  const spawned = spawnSync(ctx.node, [ctx.cli, "daemon", "start", "--port", String(port)], { cwd: ctx.home, env, encoding: "utf8", timeout: 180_000 });
  if (spawned.status !== 0) throw new Error(`daemon start exit ${spawned.status}: ${spawned.stdout} ${spawned.stderr}`);
  ctx.state = readState(ctx.env.RERAIL_HOME);
  ctx.pid = ctx.state.pid;
  ctx.hookEnv = env;
  c.emit(ctx, "E", `measured daemon pid ${ctx.pid}`);
}

let promptNumber = 0;
async function event(s, hook_event_name, rest = {}) {
  const h = await c.hook(ctx, s, { hook_event_name, ...rest });
  if (h.code !== 0 && h.code !== 2) throw new Error(`${hook_event_name} in ${s.cwd} exited ${h.code}: ${h.err.slice(-600)}`);
  return h;
}
async function prompt(s) {
  promptNumber += 1;
  s.promptId = `prompt-${promptNumber}`;
  return event(s, "UserPromptSubmit", { prompt: "Change the module.", prompt_id: s.promptId });
}
const turnEnd = s => event(s, "Stop", { stop_hook_active: false, prompt_id: s.promptId });
const readResponse = file => ({ type: "text", file: { filePath: file, content: readFileSync(file, "utf8").slice(0, 2000), numLines: 20, startLine: 1, totalLines: 20 } });
const read = (s, file) => c.toolPair(ctx, s, "Read", { file_path: file }, readResponse(file));

/** Claude Code's Edit of one line: its two hooks with the file changed between, and the result Claude Code reports. */
function edit(s, file, before, after, line) {
  const originalFile = readFileSync(file, "utf8");
  const input = { file_path: file, old_string: before, new_string: after, replace_all: false };
  const response = { filePath: file, oldString: before, newString: after, originalFile, replaceAll: false, userModified: false,
    structuredPatch: [{ oldStart: line, oldLines: 1, newStart: line, newLines: 1, lines: [`-${before}`, `+${after}`] }] };
  return c.toolPair(ctx, s, "Edit", input, response, () => writeFileSync(file, originalFile.replace(before, after)));
}
const sedQuote = text => text.replace(/[\\/&|.*[\]^$]/gu, m => `\\${m}`).slice(0, 60);
function change(s, rel, text, rep) {
  const file = join(repo, rel);
  if (op === "checkout") {
    const ref = rep % 2 === 0 ? "alt" : "main";
    return c.bash(ctx, s, `git checkout -q ${ref} -- ${rel}`, () => git(["checkout", "-q", ref, "--", rel]));
  }
  const current = readFileSync(file, "utf8");
  const { before, after, line } = lineAt(current, rep + 1);
  if (op === "shell") return c.bash(ctx, s, `sed -i 's/${sedQuote(before)}/.../' ${rel}`, () => { writeFileSync(file, current.replace(before, after)); return ""; });
  return edit(s, file, before, after, line);
}

/** Waits until the daemon and its engine children used under 0.3 of a core for 2 s, at least `minMs` after `from`; at most `maxMs`. */
async function quiet(proc, from, minMs = 3_000, maxMs = 240_000) {
  while (Date.now() - from < maxMs) {
    await c.sleep(250);
    if (!alive(ctx.pid)) return { at: Date.now(), timedOut: false, died: true };
    const recent = proc.samples.filter(x => x.t >= Date.now() - 2_000);
    if (Date.now() - from < minMs || recent.length < 7) continue;
    const ticks = recent.at(-1).ticks + (recent.at(-1).kids?.nodeCpuTicks ?? 0) - recent[0].ticks - (recent[0].kids?.nodeCpuTicks ?? 0);
    if (ticks <= ((recent.at(-1).t - recent[0].t) / 1000) * 100 * 0.3) return { at: recent[0].t, timedOut: false };
  }
  return { at: Date.now(), timedOut: true };
}

function lines(file, kind) {
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8").split("\n").filter(l => l.startsWith(`${kind}\t`)).map(l => l.split("\t"));
}
/** The window's figures from sampler.py's log (S lines: VmRSS, RssAnon; T lines: threads' ticks, children). */
function windowFigures(w) {
  const s = lines(`${ctx.outPrefix}.proc.log`, "S").map(([, t, rss, anon]) => ({ t: +t, rss: +rss / 1024, anon: +anon / 1024 }));
  const before = s.filter(x => x.t >= w.t0 - 2_000 && x.t < w.t0);
  const inside = s.filter(x => x.t >= w.t0 && x.t <= w.t1);
  const top = inside.reduce((a, b) => (b.rss > a.rss ? b : a), { rss: 0, anon: 0, t: w.t0 });
  const topAnon = inside.reduce((a, b) => (b.anon > a.anon ? b : a), { rss: 0, anon: 0, t: w.t0 });
  const t = lines(`${ctx.outPrefix}.proc.log`, "T").map(([, at, json]) => ({ t: +at, ...JSON.parse(json) }));
  const first = t.filter(x => x.t <= w.t0).at(-1) ?? t.find(x => x.t >= w.t0);
  const last = t.filter(x => x.t <= w.t1 + 1_000).at(-1);
  const threads = {};
  for (const [name, ticks] of Object.entries(last?.threads ?? {})) {
    const d = ticks - (first?.threads?.[name] ?? 0);
    if (d > 0) threads[name] = d / 100;
  }
  const kidsMax = t.filter(x => x.t >= w.t0 && x.t <= w.t1).reduce((m, x) => Math.max(m, Object.values(x.children).reduce((a, k) => a + k[1], 0)), 0);
  const kidsIn = t.filter(x => x.t >= w.t0 && x.t <= w.t1 + 1_000);
  let kidsCpu = 0;
  for (const [pid, k] of Object.entries(kidsIn.at(-1)?.children ?? {})) kidsCpu += k[2] - (kidsIn[0]?.children?.[pid]?.[2] ?? 0);
  const m = lines(ctx.preLog, "M").map(([, at, rss, ht, hu, ext, ab]) => ({ t: +at, rss: +rss, heapUsed: +hu, external: +ext, ab: +ab }));
  const near = m.reduce((a, b) => (Math.abs(b.t - top.t) < Math.abs(a.t - top.t) ? b : a), m[0] ?? {});
  const n = lines(ctx.preLog, "N").map(([, at, json]) => { try { return { t: +at, p: JSON.parse(json) }; } catch { return { t: +at, p: {} }; } });
  const nearN = n.reduce((a, b) => (Math.abs(b.t - top.t) < Math.abs(a.t - top.t) ? b : a), n[0] ?? { p: {} });
  const r = x => Math.round(x);
  return {
    beforeMB: r(c.median(before.map(x => x.rss)) ?? 0), peakMB: r(top.rss), riseMB: r(top.rss - (c.median(before.map(x => x.rss)) ?? 0)),
    beforeAnonMB: r(c.median(before.map(x => x.anon)) ?? 0), peakAnonMB: r(topAnon.anon), anonRiseMB: r(topAnon.anon - (c.median(before.map(x => x.anon)) ?? 0)),
    peakAtS: r((top.t - w.t0) / 100) / 10, windowS: r((w.t1 - w.t0) / 100) / 10, threadsCpuS: threads, kidsMaxMB: r(kidsMax / 1024), kidsCpuS: r(kidsCpu) / 100,
    nearPeak: near.t === undefined ? null : { heapUsed: c.mb(near.heapUsed), external: c.mb(near.external), arrayBuffers: c.mb(near.ab), native: nearN.p.native ?? null, glibcUsedMB: nearN.p.glibc ? c.mb(nearN.p.glibc.used) : null },
  };
}

const linked = join(ctx.base, "linked");
const ROUNDS = Number(process.env.SCENE_REPS ?? 5);
const SPEC = variant.split("-").includes("spec");
const FILES = SPEC ? { "docs/spec.md": ["spec", 2360], "src/tool/script.py": ["small", 88] }
  : { "src/tool/script.py": ["mixed", 453], "src/tool/batch.py": ["deep", 252], "src/tool/handlers.py": ["small", 216] };
const specBase = SPEC ? markdown("spec", 2360 * KB) : "";
/** Round k's spec: the base with three lines changed, a different three each round. */
function specAt(k) {
  let text = specBase;
  for (let i = 0; i < 3; i += 1) { const { before, after } = mdLineAt(text, k * 40 + i * 9); text = text.replace(before, after); }
  return text;
}
const fileText = (rel, shape, kb, k) => (rel === "docs/spec.md" ? specAt(k) : python(shape, kb * KB + k * 3_000));
/** Round k's main: each large file with k more functions' worth of text (each changes), and 30 small modules changed. */
function upstream(root, k) {
  for (const [rel, [shape, kb]] of Object.entries(FILES)) writeFile(root, rel, fileText(rel, shape, kb, k));
  for (let n = 0; n < (SPEC ? 14 : 30); n += 1) writeFile(root, `src/pkg_${n % 6}/mod_${n}.py`, python("small", 2_000 + k * 200).replace(/handle_(\d+)/gu, (_m, d) => `handle_${d}_${n}`));
}
async function setUpTake() {
  mkdirSync(repo, { recursive: true });
  git(["init", "-q", "-b", "main"]);
  sources(repo);
  writeFile(repo, "src/tool/__init__.py", "");
  for (const [rel, [shape, kb]] of Object.entries(FILES)) writeFile(repo, rel, fileText(rel, shape, kb, 0));
  git(["add", "-A"]);
  git(["commit", "-qm", "c0"]);
  git(["worktree", "add", "-q", "-b", "work", linked, "main"]);
  const commits = [];
  for (let k = 1; k <= ROUNDS; k += 1) {
    upstream(repo, k);
    git(["commit", "-qam", `c${k}`]);
    commits.push(git(["rev-parse", "HEAD"]).trim());
  }
  const packIds = usePacks ? PACKS : [];
  for (const id of packIds) {
    const add = c.cli(ctx, ["packs", "add", join(process.env.PACK_DIR ?? join(ctx.pkg, "packs"), id)], repo);
    if (add.status !== 0) throw new Error(`packs add ${id}: ${add.status} ${add.stderr.slice(-800)} ${add.stdout.slice(-400)}`);
  }
  const own = ownIds.map(i => OWN[i]);
  for (const key of ["HOME", "RERAIL_HOME", "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "RERAIL_CONTENT_STORE_PATH"]) process.env[key] = ctx.env[key];
  const engine = await import(pathToFileURL(join(ctx.pkg, "dist", "engine", "index.js")).href);
  const runtime = await import(pathToFileURL(join(ctx.pkg, "dist", "runtime", "index.js")).href);
  const database = engine.openRerailDatabase(engine.defaultRerailDatabasePath());
  try {
    const { repositoryKey } = engine.recordCheckout(database, repo, "person");
    for (const rule of own) engine.upsertLibraryRule(database, engine.loadRuleCatalog(), rule, "code");
    engine.setUpRepository(database, repositoryKey, { packs: packIds.map(packId => ({ packId, folder: "" })), rules: own.map(rule => ({ sourceKind: "library_rule", sourceId: rule.id, folder: "" })) });
    runtime.setRepositoryStarted(database, repositoryKey, true);
  } finally { database.$client.close(); }
  c.emit(ctx, "E", { variant, packs: packIds, ownRules: own.map(r => r.id), commits: commits.map(h => h.slice(0, 10)), mainHead: git(["rev-parse", "--short", "HEAD"]).trim(), workHead: git(["rev-parse", "--short", "HEAD"], linked).trim() });
  return commits;
}

/** A's one command: the worktree to commit `to`, one function of the 453 KB script rewritten by a script, committed. */
function aCommand(to, k) {
  c.git(ctx, ["reset", "-q", "--hard", to], linked);
  const file = join(linked, "src/tool/script.py");
  const text = readFileSync(file, "utf8");
  const half = text.indexOf("\ndef ", Math.floor(text.length / 4)) + 1;
  writeFileSync(file, `${text.slice(0, half)}def rewritten_${k}(value):\n    return value * ${k}\n\n\n${text.slice(half)}`);
  c.git(ctx, ["commit", "-qam", `script ${k}`], linked);
  return "";
}

let takeSampler;
const out = [];
try {
  const commits = await setUpTake();
  await startDaemon();
  takeSampler = spawn("python3", ["-I", "-B", join(stepFiles, "sampler.py"), String(ctx.pid), `${ctx.outPrefix}.proc.log`], { stdio: "ignore" });
  const proc = c.procSampler(ctx, 250);
  const a = { ...c.session(ctx, "aaaaaaaa-aaaa-4bbb-8ccc-00000000000a", linked), projectDir: linked };
  const b = { ...c.session(ctx, "bbbbbbbb-aaaa-4bbb-8ccc-00000000000b", repo), projectDir: repo };
  const warmFrom = Date.now();
  for (const s of [a, b]) { await event(s, "SessionStart", { source: "startup" }); await prompt(s); }
  const bReadsLinked = variant.split("-").includes("bread");
  for (const rel of Object.keys(FILES)) { await read(a, join(linked, rel)); await read(b, join(repo, rel)); if (bReadsLinked) await read(b, join(linked, rel)); }
  await turnEnd(a);
  await turnEnd(b);
  const warm = await quiet(proc, warmFrom, 10_000);
  c.emit(ctx, "E", { warmS: Math.round((warm.at - warmFrom) / 1000), timedOut: warm.timedOut });
  for (let k = 1; k <= ROUNDS; k += 1) {
    await c.sleep(2_000);
    await prompt(a);
    await prompt(b);
    const t0 = Date.now();
    const bId = `toolu_b_${k}`;
    const bInput = { command: "npm test", description: "Run the tests" };
    const bPre = await c.hook(ctx, b, { hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: bInput, tool_use_id: bId });
    const aPair = await c.bash(ctx, a, "git reset --hard main && python3 rewrite_script.py && git commit -qam script", () => aCommand(commits[k - 1], k));
    const aStop = await turnEnd(a);
    await c.sleep(10_000);
    const tB = Date.now();
    const bPost = await c.hook(ctx, b, { hook_event_name: "PostToolUse", tool_name: "Bash", tool_input: bInput, tool_use_id: bId, tool_response: { stdout: "Tests: 812 passed", stderr: "", interrupted: false, isImage: false } });
    const bStop = await turnEnd(b);
    const q = await quiet(proc, tB);
    await c.sleep(500);
    const r = { variant, round: k, aPost: aPair.post.ms, aPostCode: aPair.post.code, aStop: aStop.ms, bPre: bPre.ms, bPost: bPost.ms, bPostCode: bPost.code, bStop: bStop.ms, bAtS: Math.round((tB - t0) / 100) / 10, quietTimedOut: q.timedOut, ...windowFigures({ t0, t1: q.at + 500 }) };
    out.push(r);
    c.emit(ctx, "OP", r);
    if (q.died) throw new Error("daemon died");
  }
  proc.stop();
  c.emit(ctx, "SUMMARY", { variant, maxRiseMB: Math.max(...out.map(r => r.riseMB)), rises: out.map(r => r.riseMB), peaks: out.map(r => r.peakMB) });
} finally {
  for (const line of c.daemonLog(ctx, /error|fail|heap|memory|budget|over|python|rerail|refus|take|walk/iu, 40)) c.emit(ctx, "LOG", line);
  const pid = ctx.pid;
  if (pid !== undefined) {
    const result = spawnSync(ctx.node, [ctx.cli, "daemon", "stop"], { env: ctx.env, encoding: "utf8", timeout: 120_000 });
    for (let i = 0; i < 60 && alive(pid); i += 1) await c.sleep(500);
    if (alive(pid)) { process.kill(pid, "SIGKILL"); c.emit(ctx, "E", `daemon ${pid} killed by pid after stop exit ${result.status}`); }
    else c.emit(ctx, "E", `daemon ${pid} stopped, exit ${result.status}`);
  }
  takeSampler?.kill("SIGTERM");
}
