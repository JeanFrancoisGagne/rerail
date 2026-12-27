import { spawn, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

const RUN = process.argv[2] ?? "1";
const argv = process.argv.slice(3);
const opt = (name, fallback) => { const at = argv.indexOf(`--${name}`); return at < 0 ? fallback : argv[at + 1]; };
const ROOT = resolve(opt("root", "."));
const OUT = `${resolve(opt("out", join(homedir(), ".cache", "move")))}-r${RUN}`;
const CALL_GAP_MS = Number(opt("gap-ms", "2000"));
const SETTLE_MS = Number(opt("settle-ms", "20000"));
const SCENES = ["own-ff", "own-cherry", "own-revert"];
const node = process.execPath;
const cliPath = join(ROOT, "dist", "cli", "cli.js");
const hookArgs = [join(ROOT, "dist", "harness", "hook-launcher.js"), node, join(ROOT, "dist", "hosts", "claude", "claude-hook.js")];
const FINDING = /tangled[^\n]{0,200}complexity|CYCLOMATIC_COMPLEXITY/u;
const TANGLED = [
  "def tangled(a, b, c, d, e, f, g):",
  ...["a", "b", "c", "d", "e", "f", "g"].map((name, i) => `    if ${name}:\n        return ${i + 1}`),
  "    return 0",
  "",
].join("\n");

const tmp = mkdtempSync(join(homedir(), ".cache", "move-probe-"));
const home = join(tmp, "home");
const rerailHome = join(home, ".rerail");
mkdirSync(join(home, ".claude", "projects", "p"), { recursive: true });
const gitconfig = join(tmp, "gitconfig");
writeFileSync(gitconfig, "[user]\n\tname = Probe\n\temail = probe@example.invalid\n[init]\n\tdefaultBranch = main\n[gc]\n\tauto = 0\n[maintenance]\n\tauto = false\n[commit]\n\tgpgsign = false\n");
const env = {};
for (const [key, value] of Object.entries(process.env)) {
  if (!/^(CLAUDE|CODEX|CURSOR|RERAIL_|GIT_|NODE_OPTIONS$|CI$|OMP_|PI_)/iu.test(key)) env[key] = value;
}
if (process.env.RERAIL_ENGINE_PATH) env.RERAIL_ENGINE_PATH = process.env.RERAIL_ENGINE_PATH;
Object.assign(env, {
  HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: join(home, ".config"), XDG_CACHE_HOME: join(home, ".cache"),
  XDG_DATA_HOME: join(home, ".local", "share"), XDG_STATE_HOME: join(home, ".local", "state"), RERAIL_HOME: rerailHome,
  BROWSER: "none", RERAIL_MODIFY_PATH: "0", RERAIL_UPDATE_CHECK: "0", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: gitconfig,
});
const t0 = Date.now();
const result = { run: RUN, root: ROOT, gapMs: CALL_GAP_MS, settleMs: SETTLE_MS, scenes: {}, steps: [] };

function git(args, cwd) {
  const r = spawnSync("git", args, { cwd, env, encoding: "utf8" });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout;
}

function cli(args, cwd, timeout = 180_000) {
  const r = spawnSync(node, [cliPath, ...args], { cwd, env, encoding: "utf8", timeout });
  return { status: r.status, stdout: r.stdout ?? "", stderr: `${r.stderr ?? ""}${r.error ? ` ${r.error}` : ""}` };
}

async function freePort() {
  return await new Promise((done, fail) => {
    const server = createServer();
    server.once("error", fail);
    server.listen(0, "127.0.0.1", () => { const { port } = server.address(); server.close(() => done(port)); });
  });
}

function readState() {
  try { return JSON.parse(readFileSync(join(rerailHome, "daemon.json"), "utf8")); } catch { return undefined; }
}

function alive(pid) {
  try { process.kill(pid, 0); return true; } catch (error) { return error.code === "EPERM"; }
}

async function healthy(timeoutMs) {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    const state = readState();
    if (state?.url !== undefined && alive(state.pid)) {
      try {
        const response = await fetch(new URL("/healthz", state.url), { headers: access(state), signal: AbortSignal.timeout(2_000) });
        if (response.ok) return state.pid;
      } catch { /* not yet */ }
    }
    await sleep(200);
  }
  return undefined;
}

const access = state => (state.accessToken === undefined ? {} : { "x-rerail-access": state.accessToken });

/** `rerail start` for `repo`, answering its questions as a person who allows sessions and uses the repository's config. */
function startRepository(repo) {
  let args = ["start", "--json", "--repository", "--repo", repo];
  const answers = { sessions: "allow", "repo-config": "use-config" };
  for (let i = 0; i < 10; i += 1) {
    const run = cli(args, repo);
    if (run.status !== 0) throw new Error(`rerail ${args.slice(0, 3).join(" ")} exit ${run.status}: ${run.stderr} ${run.stdout.slice(-800)}`);
    const step = JSON.parse(run.stdout.trim().split("\n").at(-1));
    if (step.step === "done") return;
    const option = step.question?.options.find(o => o.answer === answers[step.question.id]);
    if (!option) throw new Error(`start stopped at: ${JSON.stringify(step).slice(0, 1500)}`);
    args = ["start", ...option.next.args.slice(1)];
  }
  throw new Error("start did not finish");
}

/** The other branch changes util.py. Reverting the prior commit restores app.py. */
function makeRepository(scene) {
  const repo = join(tmp, scene);
  mkdirSync(join(repo, "src"), { recursive: true });
  git(["init", "-q", "-b", "main"], repo);
  writeFileSync(join(repo, "src", "app.py"), "def main():\n    return 1\n");
  writeFileSync(join(repo, "src", "util.py"), "def helper(x):\n    return x\n");
  mkdirSync(join(repo, ".rerail", "rules"), { recursive: true });
  const rule = "complexity-cyclomatic-python.rerail";
  copyFileSync(join(ROOT, "packs", "complexity", "rules", rule), join(repo, ".rerail", "rules", rule));
  git(["add", "-A"], repo);
  git(["commit", "-qm", "base"], repo);
  git(["switch", "-q", "-c", "other"], repo);
  writeFileSync(join(repo, "src", "util.py"), "def helper(x):\n    return x + 2\n");
  writeFileSync(join(repo, "src", "extra.py"), "def extra():\n    return 2\n");
  git(["add", "-A"], repo);
  git(["commit", "-qm", "other"], repo);
  git(["switch", "-q", "main"], repo);
  git(["rm", "-q", "src/app.py"], repo);
  git(["commit", "-qm", "remove app"], repo);
  return { repo };
}

function hook(s, data, cwd) {
  return new Promise(done => {
    const at = Date.now();
    const child = spawn(node, hookArgs, { cwd, env: { ...env, CLAUDE_PROJECT_DIR: s.repo }, stdio: ["pipe", "pipe", "pipe"] });
    let out = "";
    let err = "";
    child.stdout.on("data", c => { out += c; });
    child.stderr.on("data", c => { err += c; });
    child.once("close", code => {
      const record = { label: data.label, ev: data.hook_event_name, atMs: at - t0, ms: Date.now() - at, exit: code, steered: FINDING.test(out), out: out.trim().slice(0, 600), err: err.trim().slice(0, 300) };
      s.hooks.push(record);
      done(record);
    });
    const { label, ...payload } = data;
    child.stdin.end(JSON.stringify({ session_id: s.id, transcript_path: s.transcript, cwd, permission_mode: "default", ...payload }));
  });
}

const quoted = `'${TANGLED.replace(/'/gu, "'\\''")}'`;
/** The agent's commands for a scene, each writing and committing `file` (src/tangled_<scene>.py). */
function callsOf(kind, file) {
  const write = `printf '%s' ${quoted} > ${file}`;
  const commit = `git add ${file} && git commit -qm tangled`;
  const save = `${write} && ${commit}`;
  return [{ ff: `git switch -qc b && ${save} && git switch -q main && git merge b`,
    cherry: `${save} && git cherry-pick other`, revert: `${save} && git revert --no-edit HEAD^` }[kind]];
}

/** One Bash call of the agent: PreToolUse, the command in its shell's folder, PostToolUse, then the person's gap. */
async function bash(s, label, command, cwd, after = cwd) {
  const id = `toolu_${s.id}_${s.calls += 1}`;
  const input = { command, description: label };
  await hook(s, { label, hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: input, tool_use_id: id }, cwd);
  const r = spawnSync("bash", ["-c", command], { cwd, env, encoding: "utf8" });
  if (r.status !== 0) throw new Error(`${label}: exit ${r.status}: ${r.stderr}`);
  if (label.startsWith("write") || label.startsWith("call")) s.wroteMs ??= Date.now() - t0;
  await hook(s, { label, hook_event_name: "PostToolUse", tool_name: "Bash", tool_input: input, tool_use_id: id, tool_response: { stdout: r.stdout, stderr: r.stderr, interrupted: false, isImage: false } }, after);
  await sleep(CALL_GAP_MS);
}

async function audits() {
  const state = readState();
  const response = await fetch(new URL("/api/audits", state.url), { headers: access(state), signal: AbortSignal.timeout(10_000) });
  if (!response.ok) throw new Error(`GET /api/audits: ${response.status}`);
  return (await response.json()).audits;
}

/** The audits naming `file`, a path no other scene writes. */
async function tangledAudits(file) {
  return (await audits()).filter(a => (a.paths ?? []).some(p => p.endsWith(file)));
}

async function scene(name, setup) {
  const [place, kind] = name.split("-");
  const s = { id: `${name}-${RUN}`, repo: setup.repo, transcript: join(home, ".claude", "projects", "p", `${name}-${RUN}.jsonl`), hooks: [], calls: 0 };
  writeFileSync(s.transcript, "");
  await hook(s, { label: "open", hook_event_name: "SessionStart", source: "startup" }, s.repo);
  await hook(s, { label: "prompt", hook_event_name: "UserPromptSubmit", prompt_id: "p1", prompt: "Go on." }, s.repo);
  const shell = setup.repo;
  const file = `src/tangled_${name.replace("-", "_")}.py`;
  const calls = callsOf(kind, file);
  for (const [i, command] of calls.entries()) {
    const label = calls.length === 1 ? "call" : ["switch", "write", "commit"][i];
    await bash(s, label, command, shell);
  }
  await hook(s, { label: "stop", hook_event_name: "Stop", prompt_id: "p1", stop_hook_active: false, last_assistant_message: "Done." }, shell);
  const settleUntil = Date.now() + SETTLE_MS;
  let found = await tangledAudits(file);
  while (Date.now() < settleUntil && !(found.length > 0 && found.every(a => a.status !== "running"))) {
    await sleep(500);
    found = await tangledAudits(file);
  }
  await hook(s, { label: "prompt2", hook_event_name: "UserPromptSubmit", prompt_id: "p2", prompt: "Go on." }, shell);
  await hook(s, { label: "stop2", hook_event_name: "Stop", prompt_id: "p2", stop_hook_active: false, last_assistant_message: "Done." }, shell);
  found = await tangledAudits(file);
  if (s.hooks.some(h => h.exit !== 0 && !h.steered)) throw new Error(`hook failed in ${name}`);
  if (git(["show", `HEAD:${file}`], shell) !== TANGLED) throw new Error(`lost the file in ${name}`);
  const first = s.hooks.find(h => h.steered);
  const head = git(["log", "--format=%s", "-3"], shell).trim().split("\n").join("<");
  return {
    steer: first === undefined ? "never" : `${first.label} ${first.ev}`,
    steerAfterWriteMs: first === undefined || s.wroteMs === undefined ? null : first.atMs + first.ms - s.wroteMs,
    writer: found.length === 0 ? "no audit" : found.map(a => `${a.attribution ?? "null"}:${a.sessionId === s.id ? "this session" : a.sessionId ?? "none"}:${a.status}:${(a.violations ?? []).length}`).join(","),
    audits: found.map(a => ({ id: a.auditId, attribution: a.attribution, sessionId: a.sessionId, claimants: a.claimants, status: a.status, scope: a.scope, origin: a.origin, logReason: a.logReason, paths: a.paths, violations: (a.violations ?? []).map(v => v.message ?? v.ruleId) })),
    head,
    hooks: s.hooks.map(({ out, ...h }) => ({ ...h, out: out === "" || out === "{}" ? undefined : out })),
  };
}

let daemonPid;
let code = 1;
try {
  const setups = Object.fromEntries(SCENES.map(name => [name, makeRepository(name)]));
  const port = await freePort();
  const setup = cli(["daemon", "start", "--port", String(port)], home);
  if (setup.status !== 0) throw new Error(`setup daemon start: ${setup.stdout} ${setup.stderr}`);
  const setupPid = readState()?.pid;
  for (const name of SCENES) startRepository(setups[name].repo);
  cli(["daemon", "stop"], home);
  for (let i = 0; i < 60 && setupPid !== undefined && alive(setupPid); i += 1) await sleep(500);
  const started = cli(["daemon", "start", "--port", String(port)], home);
  if (started.status !== 0) throw new Error(`daemon start: ${started.stdout} ${started.stderr}`);
  daemonPid = await healthy(60_000);
  if (daemonPid === undefined) throw new Error("daemon did not answer");
  result.version = cli(["--version"], home).stdout.trim();
  result.daemonPid = daemonPid;
  for (const name of SCENES) result.scenes[name] = await scene(name, setups[name]);
  if (opt("side") === "head") {
    for (const name of SCENES) {
      const { steer, audits } = result.scenes[name];
      const file = `src/tangled_${name.replace("-", "_")}.py`;
      const [audit] = audits;
      if (steer === "never" || audits.length !== 1 || audit.sessionId !== `${name}-${RUN}` || audit.status !== "completed" ||
          audit.paths.length !== 1 || audit.paths[0] !== file || !audit.violations.some(text => FINDING.test(text))) {
        throw new Error(`expected one completed audit and a steer for ${file} in ${name}-${RUN}`);
      }
    }
  }
  code = 0;
} catch (error) {
  result.error = String(error?.stack ?? error).slice(0, 2000);
} finally {
  cli(["daemon", "stop"], home, 60_000);
  for (let i = 0; i < 30 && daemonPid !== undefined && alive(daemonPid); i += 1) await sleep(500);
  if (daemonPid !== undefined && alive(daemonPid)) { try { process.kill(daemonPid, "SIGKILL"); } catch { /* gone */ } }
  const log = join(rerailHome, "daemon.log");
  writeFileSync(`${OUT}.daemon.log`, existsSync(log) ? readFileSync(log, "utf8").slice(-200_000) : "");
  writeFileSync(`${OUT}.json`, `${JSON.stringify(result, null, 1)}\n`);
  rmSync(tmp, { recursive: true, force: true });
}
const cell = name => { const s = result.scenes[name]; return s === undefined ? "-" : `${s.steer.replace(" ", ":")}/${s.writer}`; };
console.log(`PROBE run=${RUN} ${SCENES.map(name => `${name}=${cell(name)}`).join(" ")} error=${result.error === undefined ? "none" : result.error.split("\n")[0].replace(/\s+/gu, "_")}`);
process.exit(code);
