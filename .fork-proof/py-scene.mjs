import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { alive, freePort, readState } from "./daemon.mjs";
import * as c from "./common.mjs";
import { OWN, lineAt, python, pyPath } from "./py-shapes.mjs";

const variant = process.env.SCENE_VARIANT ?? "edit-full";
const [op, rules = "full"] = variant.split("-");
const KB = 1024;
const SIZES = (process.env.SCENE_SIZES ?? "50,100,250,450,900").split(",").map(Number);
const SHAPES = (process.env.SCENE_SHAPES ?? "small,deep").split(",");
const REPS = Number(process.env.SCENE_REPS ?? 3);
const PACKS = { python: ["python"], complexity: ["complexity"] }[rules] ?? ["python", "complexity"];
const usePacks = ["full", "packs", "python", "complexity"].includes(rules);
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

let sampler;
const results = [];
try {
  const texts = await setUp();
  await startDaemon();
  sampler = spawn("python3", ["-I", "-B", join(stepFiles, "sampler.py"), String(ctx.pid), `${ctx.outPrefix}.proc.log`], { stdio: "ignore" });
  const proc = c.procSampler(ctx, 250);
  const s1 = { ...c.session(ctx, "11111111-aaaa-4bbb-8ccc-000000000001", repo), projectDir: repo };
  const warmFrom = Date.now();
  await event(s1, "SessionStart", { source: "startup" });
  await prompt(s1);
  await read(s1, join(repo, "README.md"));
  for (const rel of texts.keys()) await read(s1, join(repo, rel));
  await turnEnd(s1);
  const warm = await quiet(proc, warmFrom, 10_000);
  c.emit(ctx, "E", { warmS: Math.round((warm.at - warmFrom) / 1000), timedOut: warm.timedOut });
  for (const kb of SIZES) for (const shape of SHAPES) for (let rep = 0; rep < REPS; rep += 1) {
    const rel = pyPath(shape, kb);
    await c.sleep(1_500);
    await prompt(s1);
    const t0 = Date.now();
    const pair = await change(s1, rel, texts.get(rel), rep);
    const stop = await turnEnd(s1);
    const q = await quiet(proc, t0);
    await c.sleep(500);
    const w = { t0, t1: q.at + 500 };
    const out = { variant, op, shape, kb, rep, pre: pair.pre.ms, post: pair.post.ms, postCode: pair.post.code, stop: stop.ms, stopCode: stop.code, quietTimedOut: q.timedOut, died: q.died ?? false, ...windowFigures(w) };
    if (pair.post.code !== 0) out.postOut = `${pair.post.out}${pair.post.err}`.slice(0, 300);
    results.push(out);
    c.emit(ctx, "OP", out);
    if (q.died) throw new Error("daemon died");
  }
  proc.stop();
  const summary = {};
  for (const r of results) {
    const key = `${r.shape}-${r.kb}k`;
    (summary[key] ??= { riseMB: [], anonRiseMB: [], peakMB: [] });
    summary[key].riseMB.push(r.riseMB);
    summary[key].anonRiseMB.push(r.anonRiseMB);
    summary[key].peakMB.push(r.peakMB);
  }
  c.emit(ctx, "SUMMARY", { variant, byFile: Object.fromEntries(Object.entries(summary).map(([k, v]) => [k, { maxRiseMB: Math.max(...v.riseMB), medianRiseMB: c.median(v.riseMB), maxAnonRiseMB: Math.max(...v.anonRiseMB), maxPeakMB: Math.max(...v.peakMB) }])) });
} finally {
  for (const line of c.daemonLog(ctx, /error|fail|heap|memory|budget|over|python|rerail|refus/iu, 40)) c.emit(ctx, "LOG", line);
  const pid = ctx.pid;
  if (pid !== undefined) {
    const result = spawnSync(ctx.node, [ctx.cli, "daemon", "stop"], { env: ctx.env, encoding: "utf8", timeout: 120_000 });
    for (let i = 0; i < 60 && alive(pid); i += 1) await c.sleep(500);
    if (alive(pid)) { process.kill(pid, "SIGKILL"); c.emit(ctx, "E", `daemon ${pid} killed by pid after stop exit ${result.status}`); }
    else c.emit(ctx, "E", `daemon ${pid} stopped, exit ${result.status}`);
  }
  sampler?.kill("SIGTERM");
}
