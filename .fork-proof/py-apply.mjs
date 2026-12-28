import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { OWN, lineAt, python, pyPath } from "./py-shapes.mjs";

const which = process.argv[2] ?? "all";
const SIZES = (process.env.PY_SIZES ?? "50,100,250,450,900").split(",").map(Number);
const SHAPES = (process.env.PY_SHAPES ?? "small,deep,mixed").split(",");
const REPS = Number(process.env.PY_REPS ?? 3);
const pkg = resolve(".");
const load = rel => import(pathToFileURL(join(pkg, "dist", rel)).href);
const native = await load("engine/native/native.js");
const compile = await load("engine/code-rule/code-rule-compile.js");
const binding = native.loadNativeBinding();
const capabilities = readFileSync(resolve(compile.bundledCodeRuleDslDirectory(), "capabilities.json"), "utf8");
const emit = (kind, value) => console.log(`${kind}\t${new Date().toISOString()}\t${typeof value === "string" ? value : JSON.stringify(value)}`);

function status() {
  const out = {};
  for (const line of readFileSync("/proc/self/status", "utf8").split("\n")) {
    const m = /^(VmRSS|RssAnon|VmHWM):\s+(\d+)/u.exec(line);
    if (m) out[m[1]] = Math.round(Number(m[2]) / 1024);
  }
  return out;
}
function nativeProfile() {
  try { return JSON.parse(String(binding.nativeMemoryProfile())); } catch { return null; }
}

const workspace = new binding.CodeRuleDslWorkspace();
const counts = { packRerailFiles: 0, packJsonFiles: 0, packs: 0, packsFailed: 0, own: 0, ownFailed: 0, failures: [] };
function add(text, kind, id) {
  try {
    workspace.addCodeRule(binding.CodeRuleDslRuntime.compile(text, "json", capabilities));
    counts[kind] += 1;
  } catch (error) {
    counts[`${kind}Failed`] += 1;
    if (counts.failures.length < 8) counts.failures.push(`${id}: ${String(error).slice(0, 160)}`);
  }
}
if (which === "all" || which === "packs") {
  for (const pack of ["python", "complexity"]) {
    const folder = join(process.env.PACK_DIR ?? join(pkg, "packs"), pack, "rules");
    if (!existsSync(folder)) continue;
    for (const name of readdirSync(folder, { recursive: true }).map(String)) if (name.endsWith(".rerail")) counts.packRerailFiles += 1;
    for (const name of readdirSync(folder).filter(n => n.endsWith(".json"))) {
      counts.packJsonFiles += 1;
      add(readFileSync(join(folder, name), "utf8"), "packs", `${pack}/${name}`);
    }
  }
}
const ownIds = { all: [0, 1, 2], own: [0, 1, 2], own0: [0], own1: [1], own2: [2] }[which] ?? [];
for (const i of ownIds) add(JSON.stringify(OWN[i]), "own", OWN[i].id);
const root = join(process.env.HOME, ".cache", `py-apply-root-${process.pid}`);
mkdirSync(root, { recursive: true });
workspace.setRoot(root);
emit("E", { which, ...counts, rss: status(), native: nativeProfile() });

let samples = [];
const timer = setInterval(() => samples.push({ t: Date.now(), ...status() }), 250);
const results = [];
let revision = 0;
async function apply(path, source) {
  revision += 1;
  samples = [{ t: Date.now(), ...status() }];
  const before = samples[0];
  const nativeBefore = nativeProfile();
  const began = performance.now();
  const cpu0 = process.cpuUsage();
  const answer = await workspace.applyBufferAsync(native.encodeCodeRuleWorkspaceRequest({ revision, files: [{ path, language: "python", source }], removed: [] }));
  const ms = Math.round(performance.now() - began);
  const cpu = process.cpuUsage(cpu0);
  samples.push({ t: Date.now(), ...status() });
  const nativeAfter = nativeProfile();
  const peak = samples.reduce((a, b) => (b.VmRSS > a.VmRSS ? b : a));
  const peakAnon = samples.reduce((a, b) => (b.RssAnon > a.RssAnon ? b : a));
  const parsed = JSON.parse(answer);
  return {
    ms, cpuS: Math.round((cpu.user + cpu.system) / 1e5) / 10, beforeMB: before.VmRSS, peakMB: peak.VmRSS, riseMB: peak.VmRSS - before.VmRSS,
    anonRiseMB: peakAnon.RssAnon - before.RssAnon, afterMB: samples.at(-1).VmRSS, answerBytes: answer.length,
    violations: parsed.evaluation?.violations?.length ?? null, nfailures: parsed.evaluation?.failures?.length ?? 0,
    failures: (parsed.evaluation?.failures ?? []).slice(0, 2).map(f => `${f.code}: ${String(f.message).slice(0, 100)}`),
    nativeBefore, nativeAfter,
  };
}
for (const kb of SIZES) for (const shape of SHAPES) {
  const path = pyPath(shape, kb);
  let text = python(shape, kb * 1024);
  const accepted = workspace.acceptsPath(path);
  for (let rep = -1; rep < REPS; rep += 1) {
    if (rep >= 0) { const { before, after } = lineAt(text, rep + 1); text = text.replace(before, after); }
    const r = { which, shape, kb, rep, accepted, bytes: Buffer.byteLength(text), ...(await apply(path, text)) };
    results.push(r);
    emit("APPLY", r);
  }
  revision += 1;
  await workspace.applyBufferAsync(native.encodeCodeRuleWorkspaceRequest({ revision, files: [], removed: [path] }));
  await new Promise(done => setTimeout(done, 1_000));
  emit("REMOVED", { shape, kb, rss: status(), native: nativeProfile() });
}
clearInterval(timer);
const byFile = {};
for (const r of results) (byFile[`${r.shape}-${r.kb}k`] ??= []).push(r);
emit("SUMMARY", { which, byFile: Object.fromEntries(Object.entries(byFile).map(([k, v]) => [k, { maxRiseMB: Math.max(...v.map(r => r.riseMB)), maxAnonRiseMB: Math.max(...v.map(r => r.anonRiseMB)), maxMs: Math.max(...v.map(r => r.ms)), maxCpuS: Math.max(...v.map(r => r.cpuS)), afterMB: v.at(-1).afterMB }])), hwmMB: status().VmHWM });
workspace.close();
rmSync(root, { recursive: true, force: true });
