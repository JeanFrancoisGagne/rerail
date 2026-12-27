import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { alive } from "./daemon.mjs";
import * as c from "./common.mjs";

const ctx = c.makeContext(process.env.WT_NAME);
const files = Number(process.env.WT_FILES);
const bytes = 40960;
const repo = join(ctx.base, "repo");
const linked = join(ctx.base, "linked");
const other = join(ctx.base, "other");
const git = (args, cwd = repo) => c.git(ctx, args, cwd);
const agent = { agent_id: "agent-1", agent_type: "Explore" };
const session = { ...c.session(ctx, "11111111-aaaa-4bbb-8ccc-000000000001", repo), projectDir: repo };
const neighbor = c.session(ctx, "22222222-aaaa-4bbb-8ccc-000000000002", other);
const kinds = process.env.WT_KINDS.split(",");
const smoke = files === 200;
const windowMs = smoke ? 30000 : 360000;
let call = 0;
let reading;

function tree(tag) {
  for (let n = 0; n < files; n++) {
    const area = String(Math.floor(n / 100)).padStart(3, "0");
    const dir = join(repo, "src", `area-${area}`, `part-${Math.floor(n / 20) % 5}`);
    if (n % 20 === 0) mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `module-${String(n).padStart(5, "0")}-tools.py`), c.sizedModule(n, tag, bytes));
  }
}

function fixture() {
  c.makeRepository(ctx, repo, () => {
    tree("repo");
    mkdirSync(join(repo, "config"));
    writeFileSync(join(repo, "config/settings.json"), '{"env":{"LOG_LEVEL":"info"}}\n');
  });
  git(["switch", "-q", "-c", "alt"]);
  tree("alt");
  git(["commit", "-qam", "alt"]);
  git(["switch", "-q", "main"]);
  c.makeRepository(ctx, other, dir => {
    for (let i = 0; i < 20; i++) writeFileSync(join(dir, `mod${i}.py`), c.pythonModule(i, "other"));
  });
}

async function event(s, hook_event_name, rest) {
  const hook = await c.hook(ctx, s, { hook_event_name, ...rest });
  if (hook.code !== 0) throw new Error(`${hook_event_name} exited ${hook.code}`);
  return hook;
}

async function shell(from, to, command, run) {
  const tool = { tool_name: "Bash", tool_input: { command, description: "Run a command" }, tool_use_id: `toolu_wt_${++call}` };
  const pre = await event({ ...session, cwd: from }, "PreToolUse", tool);
  const out = run();
  const tool_response = { stdout: out, stderr: "", interrupted: false, isImage: false };
  const post = await event({ ...session, cwd: to }, "PostToolUse", { ...tool, tool_response });
  return { pre, post };
}

async function move(kind) {
  if (kind === "add-commit") {
    const command = "git worktree add -q -b linked ../linked main && cd ../linked && cp config/settings.json config/agent.json && git add config/agent.json && git commit -qm settings";
    const result = await shell(repo, linked, command, () => {
      git(["worktree", "add", "-q", "-b", "linked", linked, "main"]);
      writeFileSync(join(linked, "config/agent.json"), '{"env":{"LOG_LEVEL":"info"}}\n');
      git(["add", "config/agent.json"], linked);
      return git(["commit", "-qm", "settings"], linked);
    });
    await shell(linked, linked, "git status --short", () => git(["status", "--short"], linked));
    return result;
  }
  const cwd = kind === "own-switch" ? repo : linked;
  const trigger = await shell(cwd, cwd, "git switch -q alt", () => git(["switch", "-q", "alt"], cwd));
  if (git(["rev-parse", "HEAD"], cwd).trim() !== git(["rev-parse", "alt"]).trim()) throw new Error("wrong branch");
  return trigger;
}

async function stopDuringLook(before, end) {
  while (Date.now() < end) {
    const now = await ctx.inspector.walks();
    if (now?.takes > before.takes) return event(session, "SubagentStop", { ...agent, last_assistant_message: "Done." });
    await c.sleep(50);
  }
  throw new Error("no changed take in the switch window");
}

function observed(hook, kind, end) {
  const starts = c.preLines(ctx, "B").filter(([, at, pid, name]) => name === kind && Number(pid) === ctx.pid &&
    Number(at) >= hook.at && Number(at) <= hook.at + hook.ms + 1);
  if (starts.length !== 1) throw new Error(`expected one ${kind} wait, got ${starts.length}`);
  const hits = c.preLines(ctx, "W").filter(([, at, , pid, name]) => name === kind && Number(pid) === ctx.pid && at === starts[0][1]);
  if (hits.length !== 1) throw new Error(`expected one completed ${kind} wait, got ${hits.length}`);
  const begin = Number(hits[0][1]);
  const elapsed = Number(hits[0][2]);
  if (!Number.isFinite(elapsed) || begin + elapsed > end || hook.at + hook.ms > end) throw new Error(`${kind} outside window`);
  return { begin, elapsed };
}

function measuredStop(hook, times, start, end) {
  if (!hook) return undefined;
  const runtime = observed(hook, "stop", end);
  const { begin, elapsed } = observed(hook, "promise", end);
  const laterTake = times.some(at => at > begin && at <= begin + elapsed + 1);
  if (!times.length || times[0] > hook.at) throw new Error("stop preceded the first changed take");
  if (!smoke && (times.length < 2 || !laterTake)) throw new Error("stop missed the next changed part");
  return { hookMs: hook.ms, exit: hook.code, runtimeWaitMs: runtime.elapsed, awaitWalksMs: elapsed, startedAtMs: begin - start, laterTake };
}

async function quiet(sampler, since) {
  const idle = await c.waitIdle(ctx, sampler, since, { minMs: 5000, maxMs: windowMs });
  if (idle.died || idle.timedOut) throw new Error(`not idle: ${JSON.stringify(idle)}`);
}

async function runCase(kind, sampler, others) {
  if (kind === "switch") await event(session, "SubagentStart", agent);
  await quiet(sampler, Date.now());
  const deadline = Date.now() + 300000;
  while (parseFloat(c.loadavg()) > Number(process.env.WT_CORES)) {
    if (Date.now() >= deadline) throw Error('start load exceeds core count');
    await c.sleep(5000);
  }
  const before = await ctx.inspector.walks(10000);
  const pid = ctx.pid;
  const prior = sampler.samples.at(-1);
  if (!before || !prior || !alive(pid)) throw new Error("no live baseline");
  const start = Date.now();
  const end = start + windowMs;
  const load = [c.loadavg()];
  const { pre, post } = await move(kind);
  const hook = kind === "switch" ? await stopDuringLook(before, end) : undefined;
  await quiet(sampler, Date.now());
  if (Date.now() > end) throw new Error("look outlasted the sampling window");
  await c.sleep(end - Date.now());
  load.push(c.loadavg());
  const rows = sampler.samples.filter(s => s.pid === pid && s.t >= start && s.t <= end);
  const memory = c.memLines(ctx, start, end, pid);
  const died = !alive(pid);
  const after = await ctx.inspector.walks(10000);
  if (died || !after || !rows.length || !memory.length || prior.pid !== pid || start - prior.t > 2000 ||
      end - rows.at(-1).t > 2000 || end - memory.at(-1).t > 2000 || after.lastTakeAtMs > end) throw new Error("incomplete sampling window");
  const changes = after.takeTimes.slice(before.takes);
  const stop = measuredStop(hook, changes, start, end);
  const peak = rows.reduce((a, b) => a.rssKB >= b.rssKB ? a : b);
  const blobReads = c.gitLines(ctx, start, end).filter(g => (g.cwd === repo || g.cwd === linked) && g.form === "--batch" && !c.branchCheck(g));
  const questions = blobReads.reduce((n, g) => n + g.questions, 0);
  if (kind.endsWith("switch") && (!questions || blobReads.some(g => g.code !== 0 || g.ended > end))) throw new Error("incomplete Git read");
  const concurrent = others.filter(o => o.at >= start && o.at <= end);
  if (!concurrent.length || concurrent.some(o => o.code !== 0)) throw new Error("other session did not complete its hooks");
  const result = {
    source: process.env.WT_SOURCE, kind, files, fileBytes: bytes, start, end, load, pid, died,
    swapMiB: rows.at(-1).swapKB / 1024, maxSwapMiB: Math.max(...rows.map(row => row.swapKB)) / 1024,
    preToolUseMs: pre.ms, postToolUseMs: post.ms, commandWaitMs: observed(post, "command", end).elapsed,
    stop, takes: changes.length, takeTimesMs: changes.map(t => t - start),
    beforeMiB: prior.rssKB / 1024, peakMiB: peak.rssKB / 1024, peakAtMs: peak.t - start, endMiB: rows.at(-1).rssKB / 1024,
    minutesMiB: Array.from({ length: Math.floor(windowMs / 60000) }, (_, m) => Math.round((rows.filter(r => r.t <= start + (m + 1) * 60000).at(-1)?.rssKB ?? 0) / 1024)),
    minutesHeapMiB: Array.from({ length: Math.floor(windowMs / 60000) }, (_, m) => Math.round(c.mb(memory.filter(r => r.t <= start + (m + 1) * 60000).at(-1)?.heapUsed ?? 0))),
    maxHeapMiB: c.mb(Math.max(...memory.map(m => m.heapUsed))), maxBuffersMiB: c.mb(Math.max(...memory.map(m => m.ab))),
    git: { calls: blobReads.length, questions, outMB: blobReads.reduce((n, g) => n + g.outBytes, 0) / 1048576 },
    otherHooks: concurrent.length, otherMaxMs: Math.max(...concurrent.map(o => o.ms)),
  };
  appendFileSync(`${ctx.outPrefix}.rss.jsonl`, JSON.stringify({ kind, rows }) + "\n");
  reading=result;
  c.emit(ctx, kind === "add-commit" ? "SETUP" : "SWITCH", result);
}

async function main() {
  fixture();
  const port = await c.setUpDaemon(ctx, [repo, other]);
  await c.startMeasured(ctx, port);
  const sampler = c.procSampler(ctx, 200, [other]);
  const stop = { now: false };
  let loop;
  try {
    if (!await ctx.inspector.walks(10000)) throw new Error("no walk observer");
    for (const s of [session, neighbor]) await event(s, "SessionStart", { source: "startup", model: "claude-opus" });
    await event(session, "UserPromptSubmit", { prompt: "Switch branches.", prompt_id: "p1" });
    await shell(repo, repo, "git status --short", () => git(["status", "--short"]));
    const others = [];
    loop = c.otherSessionLoop(ctx, neighbor, join(other, "mod1.py"), others, stop);
    await c.sleep(20000);
    for (const kind of kinds) await runCase(kind, sampler, others);
    stop.now = true;
    await loop;
    for (const s of [session, neighbor]) await event(s, "SessionEnd", { reason: "other" });
  } finally {
    stop.now = true;
    sampler.stop();
    await loop;
  }
}

try {
  await main();
} catch (error) {
  c.emit(ctx, "FAILED", String(error.stack ?? error));
  process.exitCode = 1;
} finally {
  if (ctx.pid !== undefined) await c.stopMeasured(ctx);
}
if (reading && !process.exitCode) console.log('PROBE '+JSON.stringify(reading));
