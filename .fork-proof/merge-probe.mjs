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
const OUT = `${resolve(opt("out", join(homedir(), ".cache", "rerail-merge-probe")))}-r${RUN}`;
const CALL_GAP_MS = Number(opt("gap-ms", "2000"));
const SETTLE_MS = Number(opt("settle-ms", "20000"));
const SCENES = (opt("scenes", "merge-one,merge-two,merge-clean,cherry-one,rebase-one,rebase-two,squash-one,wip-merge,wip-rebase,pull-rebase-one,pull-rebase-two,abort-two,side-two")).split(",");
const node = process.execPath;
const cliPath = join(ROOT, "dist", "cli", "cli.js");
const hookArgs = [join(ROOT, "dist", "harness", "hook-launcher.js"), node, join(ROOT, "dist", "hosts", "claude", "claude-hook.js")];
const PATHS = ["src/a.py", "src/brought.py", "src/gone.py", "src/mine.py"];
const NAMES = ["brought", "settle", "mine"];
const findingOf = (name, text) => new RegExp(`${name}[^\\n]{0,200}complexity`, "u").test(text);
const tangled = name => [
  `def ${name}(a, b, c, d, e, f, g):`,
  ...["a", "b", "c", "d", "e", "f", "g"].map((v, i) => `    if ${v}:\n        return ${i + 1}`),
  "    return 0",
  "",
].join("\n");

const tmp = mkdtempSync(join(homedir(), ".cache", "rerail-merge-probe-"));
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
  GIT_EDITOR: "true",
});
const t0 = Date.now();
const result = { run: RUN, root: ROOT, gapMs: CALL_GAP_MS, settleMs: SETTLE_MS, scenes: {} };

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

/** A repository with the rule; `other` changes src/a.py, adds src/brought.py and removes src/gone.py; `main` changes src/a.py. */
function makeRepository(scene) {
  const repo = join(tmp, scene);
  mkdirSync(join(repo, "src"), { recursive: true });
  git(["init", "-q", "-b", "main"], repo);
  writeFileSync(join(repo, "src", "a.py"), "def main():\n    return 1\n");
  writeFileSync(join(repo, "src", "gone.py"), "def gone():\n    return 0\n");
  mkdirSync(join(repo, ".rerail", "rules"), { recursive: true });
  const rule = "complexity-cyclomatic-python.rerail";
  copyFileSync(join(ROOT, "packs", "complexity", "rules", rule), join(repo, ".rerail", "rules", rule));
  git(["add", "-A"], repo);
  git(["commit", "-qm", "base"], repo);
  if (scene === "merge-clean") {
    git(["switch", "-q", "-c", "clean"], repo);
    writeFileSync(join(repo, "src", "brought.py"), tangled("brought"));
    git(["add", "-A"], repo);
    git(["commit", "-qm", "clean"], repo);
    git(["switch", "-q", "main"], repo);
  }
  git(["switch", "-q", "-c", "other"], repo);
  writeFileSync(join(repo, "src", "brought.py"), tangled("brought"));
  writeFileSync(join(repo, "src", "a.py"), scene === "side-two" || scene === "abort-two" ? tangled("settle") : "def main():\n    return 2\n");
  git(["rm", "-q", "src/gone.py"], repo);
  git(["add", "-A"], repo);
  git(["commit", "-qm", "other"], repo);
  git(["switch", "-q", "main"], repo);
  writeFileSync(join(repo, "src", "a.py"), "def main():\n    return 3\n");
  git(["commit", "-qam", "ours"], repo);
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
      const names = NAMES.filter(name => findingOf(name, out));
      const record = { label: data.label, ev: data.hook_event_name, atMs: at - t0, ms: Date.now() - at, exit: code, names, out: out.trim().slice(0, 800), err: err.trim().slice(0, 300) };
      s.hooks.push(record);
      done(record);
    });
    const { label, ...payload } = data;
    child.stdin.end(JSON.stringify({ session_id: s.id, transcript_path: s.transcript, cwd, permission_mode: "default", ...payload }));
  });
}

const quoted = `'${tangled("settle").replace(/'/gu, "'\\''")}'`;
const settle = `printf '%s' ${quoted} > src/a.py && git add -A`;
/** The agent's commands for a scene. A command that stops a merge exits 1, so the next step follows with `;`. */
function callsOf(kind) {
  const mine = `printf '%s' '${tangled("mine")}' > src/mine.py && git add src/mine.py && git commit -qm wip`;
  const pull = "git pull --rebase . other";
  const stop = "test -n \"$(git ls-files -u -- src/a.py)\"";
  return {
    "wip-merge": [`${mine} && git merge -q other; ${stop} && ${settle} && git commit -q --no-edit`],
    "wip-rebase": [`${mine} && git rebase other; ${stop} && ${settle} && git rebase --continue`],
    "pull-rebase-one": [`${pull}; ${stop} && ${settle} && git rebase --continue`],
    "pull-rebase-two": [`${pull}; ${stop}`, `${settle} && git rebase --continue`],
    "abort-two": [`git merge -q other; ${stop}`, `git merge --abort && git switch -q other && ${mine}`],
    "side-two": [`git merge -q other; ${stop}`, "git checkout --theirs src/a.py && git add src/a.py && git commit -q --no-edit"],
    "merge-one": [`git merge -q other; ${settle} && git commit -q --no-edit`],
    "merge-two": ["git merge -q other; git status --short", `${settle} && git commit -q --no-edit`],
    "merge-clean": ["git merge -q --no-edit clean"],
    "cherry-one": [`git cherry-pick other; ${settle} && git cherry-pick --continue`],
    "rebase-one": [`git rebase other; ${settle} && git rebase --continue`],
    "rebase-two": ["git rebase other; git status --short", `${settle} && git rebase --continue`],
    "squash-one": [`git merge -q --squash other; ${settle} && git commit -qm squashed`],
  }[kind];
}

/** One Bash call of the agent: PreToolUse, the command in its shell's folder, PostToolUse, then the person's gap. */
async function bash(s, label, command, cwd) {
  const id = `toolu_${s.id}_${s.calls += 1}`;
  const input = { command, description: label };
  await hook(s, { label, hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: input, tool_use_id: id }, cwd);
  const r = spawnSync("bash", ["-c", command], { cwd, env, encoding: "utf8" });
  if (r.status !== 0) throw new Error(`${label}: exit ${r.status}: ${r.stderr}`);
  s.endedMs = Date.now() - t0;
  await hook(s, { label, hook_event_name: "PostToolUse", tool_name: "Bash", tool_input: input, tool_use_id: id, tool_response: { stdout: r.stdout, stderr: r.stderr, interrupted: false, isImage: false } }, cwd);
  await sleep(CALL_GAP_MS);
}

async function audits() {
  const state = readState();
  const response = await fetch(new URL("/api/audits", state.url), { headers: access(state), signal: AbortSignal.timeout(10_000) });
  if (!response.ok) throw new Error(`GET /api/audits: ${response.status}`);
  return (await response.json()).audits;
}

/** The audits of this scene's repository that name one of PATHS. */
async function sceneAudits(s) {
  return (await audits()).filter(a => a.sessionId === s.id && (a.paths ?? []).some(p => PATHS.some(path => p.endsWith(path))));
}

const settled = found => found.length > 0 && found.every(a => a.status !== "running");

/** For each of PATHS, each audit naming it: attribution, whose session, status, findings. */
function writers(s, found) {
  return Object.fromEntries(PATHS.map(path => [path, found.filter(a => a.paths.some(p => p.endsWith(path)))
    .map(a => `${a.attribution ?? "null"}:${a.sessionId === s.id ? "this session" : a.sessionId ?? "none"}:${a.status}:${(a.violations ?? []).length}`)]));
}

async function scene(name, setup) {
  const s = { id: `${name}-${RUN}`, repo: setup.repo, transcript: join(home, ".claude", "projects", "p", `${name}-${RUN}.jsonl`), hooks: [], calls: 0 };
  writeFileSync(s.transcript, "");
  await hook(s, { label: "open", hook_event_name: "SessionStart", source: "startup" }, s.repo);
  await hook(s, { label: "prompt", hook_event_name: "UserPromptSubmit", prompt_id: "p1", prompt: "Go on." }, s.repo);
  const calls = callsOf(name);
  for (const [i, command] of calls.entries()) {
    if (i === 1 && (name === "side-two" || name === "abort-two")) {
      const settings = cli(["settings", "--session", s.id, "--scope", "touched-files"], s.repo);
      if (settings.status !== 0) throw new Error(`settings: ${settings.stderr} ${settings.stdout}`);
    }
    await bash(s, calls.length === 1 ? "call" : `call${i + 1}`, command, s.repo);
  }
  await hook(s, { label: "stop", hook_event_name: "Stop", prompt_id: "p1", stop_hook_active: false, last_assistant_message: "Done." }, s.repo);
  const settleUntil = Date.now() + SETTLE_MS;
  let found = await sceneAudits(s);
  while (Date.now() < settleUntil && !settled(found)) {
    await sleep(500);
    found = await sceneAudits(s);
  }
  await hook(s, { label: "prompt2", hook_event_name: "UserPromptSubmit", prompt_id: "p2", prompt: "Go on." }, s.repo);
  await hook(s, { label: "stop2", hook_event_name: "Stop", prompt_id: "p2", stop_hook_active: false, last_assistant_message: "Done." }, s.repo);
  found = await sceneAudits(s);
  const steers = Object.fromEntries(NAMES.map(fn => {
    const first = s.hooks.find(h => h.names.includes(fn));
    return [fn, first === undefined ? "never" : `${first.label}:${first.ev}`];
  }));
  return {
    steers,
    writers: writers(s, found),
    head: git(["log", "--format=%s", "-3"], s.repo).trim().split("\n").join("<"),
    reflog: git(["reflog", "-n", "3", "--format=%gs", "HEAD"], s.repo).trim().split("\n"),
    status: git(["status", "--short"], s.repo).trim(),
    audits: found.map(a => ({ id: a.auditId, attribution: a.attribution, sessionId: a.sessionId, status: a.status, scope: a.scope, origin: a.origin, logReason: a.logReason, paths: a.paths, violations: (a.violations ?? []).map(v => `${v.path ?? ""} ${v.message ?? v.ruleId}`) })),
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
  if (daemonPid === setupPid) throw new Error("setup daemon still running");
  result.daemonPid = daemonPid;
  result.version = cli(["--version"], home).stdout.trim();
  for (const name of SCENES) result.scenes[name] = await scene(name, setups[name]);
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
const short = path => path.replace("src/", "").replace(".py", "");
const cell = name => {
  const s = result.scenes[name];
  if (s === undefined) return "-";
  const written = Object.entries(s.writers).map(([path, list]) => `${short(path)}:${list.length === 0 ? "none" : list.map(w => w.split(":").slice(0, 2).join("@").replace(" ", "_")).join("+")}`).join(",");
  return `steer[brought=${s.steers.brought},settle=${s.steers.settle},mine=${s.steers.mine}]/${written}`;
};
console.log(`PROBE run=${RUN} ${SCENES.map(name => `${name}=${cell(name)}`).join(" ")} error=${result.error === undefined ? "none" : result.error.split("\n")[0].replace(/\s+/gu, "_")}`);
process.exit(code);
