import { appendFileSync, existsSync, mkdirSync, openSync, readFileSync, readSync, closeSync, statSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import * as c from "./common.mjs";
import { alive } from "./daemon.mjs";

const ctx = c.makeContext(process.env.WT_NAME ?? "wt");
const say = text => c.emit(ctx, "E", text);
const PLAN = (process.env.WT_PLAN ?? `${process.env.WT_FILES ?? 2000}:${process.env.WT_TIPS ?? "10,400,3800"}`)
  .split(";").map(part => { const [files, tips] = part.split(":"); return { files: Number(files), tips: tips.split(",").map(Number) }; });
const ARMED_S = Number(process.env.WT_ARMED_S ?? 0);
const SETTLE_S = Number(process.env.WT_SETTLE_S ?? 60);
const WINDOW_S = Number(process.env.WT_WINDOW_S ?? 120);
const PROFILE_STOP_MB = Number(process.env.WT_PROFILE_STOP_MB ?? 2500);
const NEXT_CALL = process.env.WT_NEXT_CALL !== "0";
const KINDS = (process.env.WT_KINDS ?? "add,add-commit,amend").split(",");
const DISTINCT_TREES = process.env.WT_DISTINCT_TREES === "1";
const OWN_PY = process.env.WT_OWN_PY === "1";
const OWN = OWN_PY ? " config/agent.py" : "";
const FILE_BYTES = Number(process.env.WT_FILE_BYTES ?? 0);
const Q = join(ctx.base, "other");
const pathOf = n => `src/area-${String(Math.floor(n / 100)).padStart(3, "0")}/part-${Math.floor(n / 20) % 5}/module-${String(n).padStart(5, "0")}-tools.py`;
const SETTINGS = `${JSON.stringify({ permissions: { allow: ["Bash(git status)", "Bash(npm test)"] }, env: { LOG_LEVEL: "info" } }, null, 2)}\n`;

/** One group's repository (`repo-<files>`), its first commit and its tip commits. */
function makeGroup(group) {
  const t = Date.now();
  const repo = join(ctx.base, `repo-${group.files}`);
  c.makeRepository(ctx, repo, dir => {
    for (let n = 0; n < group.files; n += 1) {
      const file = join(dir, pathOf(n));
      mkdirSync(join(file, ".."), { recursive: true });
      writeFileSync(file, c.sizedModule(n, "repo", FILE_BYTES));
    }
    mkdirSync(join(dir, "config"), { recursive: true });
    writeFileSync(join(dir, "config", "settings.json"), SETTINGS);
  });
  const c0 = c.git(ctx, ["rev-parse", "HEAD"], repo).trim();
  let input = "";
  for (let i = 0; i < Math.max(...group.tips); i += 1) {
    const msg = `tip ${i}\n`;
    const own = DISTINCT_TREES ? `M 100644 inline tips/tip.txt\ndata ${String(i).length + 1}\n${i}\n` : "";
    input += `commit refs/keep/tips\nmark :${i + 1}\ncommitter Probe <probe@example.invalid> ${1_700_000_000 + i} +0000\ndata ${msg.length}\n${msg}from ${c0}\n${own}\n`;
  }
  const marks = join(ctx.base, `tips-${group.files}.marks`);
  c.git(ctx, ["fast-import", "--quiet", `--export-marks=${marks}`], repo, input);
  const tips = readFileSync(marks, "utf8").trim().split("\n").map(l => l.split(" ")[1]);
  if (KINDS.some(kind => kind.endsWith("switch"))) {
    c.git(ctx, ["switch", "-q", "-c", "alt"], repo);
    for (let n = 0; n < group.files; n += 1) writeFileSync(join(repo, pathOf(n)), c.sizedModule(n, "alt", FILE_BYTES));
    c.git(ctx, ["commit", "-qam", "alt"], repo);
    c.git(ctx, ["switch", "-q", "-"], repo);
  }
  say(`fixture: ${group.files} files, ${tips.length} tip commits, in ${Math.round((Date.now() - t) / 1000)} s`);
  return { ...group, repo, c0, tipCommits: tips, tipsNow: 0 };
}

function setTips(group, extra) {
  let input = "";
  for (let i = 0; i < Math.max(extra, group.tipsNow); i += 1) input += i < extra ? `update refs/heads/tips/t${i} ${group.tipCommits[i]}\n` : `delete refs/heads/tips/t${i}\n`;
  if (input !== "") c.git(ctx, ["update-ref", "--stdin"], group.repo, input);
  group.tipsNow = extra;
}
const distinctTips = repo => new Set(c.git(ctx, ["for-each-ref", "--format=%(objectname)", "refs/heads", "refs/remotes"], repo).trim().split("\n").filter(Boolean)).size;

let callNumber = 0;
/** One Bash call of `s`: its PreToolUse hook run in `preCwd`, `run`, then its PostToolUse hook in `postCwd`. */
async function bashIn(s, { preCwd, postCwd }, command, run) {
  callNumber += 1;
  const id = `toolu_wt_${callNumber}`;
  const input = { command, description: "Run a command" };
  const pre = await c.hook(ctx, { ...s, cwd: preCwd }, { hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: input, tool_use_id: id });
  const out = run();
  const post = await c.hook(ctx, { ...s, cwd: postCwd }, { hook_event_name: "PostToolUse", tool_name: "Bash", tool_input: input, tool_use_id: id, tool_response: { stdout: String(out ?? ""), stderr: "", interrupted: false, isImage: false } });
  return { pre, post };
}

const folderOf = (group, kind, T) => `wt-${kind}-${group.files}-${T}`;

/** The agent's command for `spec`, run as one Bash call of the group's S1 between its two hooks. */
function move(spec, group, s1) {
  const added = join(ctx.base, folderOf(group, "add", spec.T));
  const made = join(ctx.base, folderOf(group, "new", spec.T));
  const g = (args, dir = group.repo) => c.git(ctx, args, dir);
  const name = folderOf(group, spec.kind === "add" ? "add" : "new", spec.T);
  switch (spec.kind) {
    case "add":
      return bashIn(s1, { preCwd: group.repo, postCwd: added }, `git worktree add -q -b ${name} ../${name} ${group.c0} && cd ../${name}`,
        () => g(["worktree", "add", "-q", "-b", name, added, group.c0]));
    case "add-commit":
      return bashIn(s1, { preCwd: group.repo, postCwd: made }, `git worktree add -q -b ${name} ../${name} ${group.c0} && cd ../${name} && cp ../${basename(group.repo)}/config/settings.json config/agent.json${OWN_PY ? " && printf ... > config/agent.py" : ""} && git add config/agent.json${OWN} && git commit -qm settings`, () => {
        g(["worktree", "add", "-q", "-b", name, made, group.c0]);
        writeFileSync(join(made, "config", "agent.json"), SETTINGS);
        if (OWN_PY) writeFileSync(join(made, "config", "agent.py"), c.pythonModule(99_999, "the agent"));
        g(["add", "config/agent.json", ...(OWN_PY ? ["config/agent.py"] : [])], made);
        return g(["commit", "-qm", "settings"], made);
      });
    case "amend":
      return bashIn(s1, { preCwd: made, postCwd: made }, `echo '# checked' >> ${pathOf(1)} && git add ${pathOf(1)} && git commit -q --amend --no-edit`, () => {
        appendFileSync(join(made, pathOf(1)), "# checked\n");
        g(["add", pathOf(1)], made);
        return g(["commit", "-q", "--amend", "--no-edit"], made);
      });
    case "switch":
      return bashIn(s1, { preCwd: made, postCwd: made }, "git switch -q alt", () => g(["switch", "-q", "alt"], made));
    case "own-switch": // in the session's own folder
      return bashIn(s1, { preCwd: group.repo, postCwd: group.repo }, "git switch -q alt", () => g(["switch", "-q", "alt"]));
    default: throw new Error(spec.kind);
  }
}

/** Removes a worktree a case made, and its branch, by the probe's own Git (no hook). */
function removeWorktree(group, name) {
  const dir = join(ctx.base, name);
  try { c.git(ctx, ["worktree", "remove", "--force", dir], group.repo); } catch (error) { say(`remove ${name}: ${String(error).slice(0, 200)}`); }
  try { c.git(ctx, ["branch", "-q", "-D", name], group.repo); } catch { /* none */ }
  rmSync(dir, { recursive: true, force: true });
}


/** The daemon log's bytes from `offset` on, as lines (each at most 300 characters, the last 40). */
function logSince(offset) {
  const path = join(ctx.env.RERAIL_HOME, "daemon.log");
  if (!existsSync(path)) return [];
  const size = statSync(path).size;
  if (size <= offset) return [];
  const fd = openSync(path, "r");
  const length = Math.min(size - offset, 1 << 20);
  const buffer = Buffer.alloc(length);
  readSync(fd, buffer, 0, length, size - length);
  closeSync(fd);
  return buffer.toString("utf8").split("\n").filter(Boolean).slice(-40).map(l => l.slice(0, 300));
}
const logSize = () => { try { return statSync(join(ctx.env.RERAIL_HOME, "daemon.log")).size; } catch { return 0; } };

function watchdogLines() {
  const path = process.env.WT_WATCHDOG_LOG;
  if (!path || !existsSync(path)) return [];
  return readFileSync(path, "utf8").trim().split("\n").filter(Boolean).map(l => l.split("\t").map(Number));
}

/** Starts the CPU profile and the sampling heap profile; returns what stops both once (the first reason wins). */
async function profiles(t0) {
  let started = true;
  try {
    await c.profileStart(ctx);
    await c.heapSamplingStart(ctx);
  } catch (error) {
    started = false;
    say(`profiles not started: ${String(error).slice(0, 200)}`);
  }
  let stopping;
  return reason => {
    if (!started) return Promise.resolve({ reason: "not started" });
    stopping ??= (async () => {
      const at = Date.now();
      const cpu = await c.profileStop(ctx).catch(error => ({ error: String(error).slice(0, 200) }));
      const heap = await c.heapSamplingStop(ctx).catch(error => ({ error: String(error).slice(0, 200) }));
      return { reason, atS: Number(((at - t0) / 1000).toFixed(1)), cpu, heap };
    })();
    return stopping;
  };
}

const sampleNear = (samples, t) => samples.reduce((a, s) => (a === undefined || Math.abs(s.t - t) < Math.abs(a.t - t) ? s : a), undefined);
const mbOf = kb => (kb === undefined ? null : Math.round(kb / 1024));

/**
 * A daemon that ended between cases (in a settle) is followed to the one a hook started, or replaced by a measured one,
 * so the next case measures a live daemon. Says when it was found ended.
 */
async function ensureDaemon(state, where) {
  if (ctx.pid !== undefined && alive(ctx.pid)) return;
  const old = ctx.pid;
  say(`daemon ${old} found ended ${where}; log: ${JSON.stringify(logSince(state.logAt ?? 0).slice(-12))}`);
  const replacement = await c.followReplacement(ctx, old, 60_000);
  if (!replacement) { say("no replacement daemon within 60 s: starting a measured one"); await c.startMeasured(ctx, state.port); }
}

async function runCase(spec, group, sampler, s1, others, state) {
  await ensureDaemon(state, `before ${spec.kind} T=${spec.T}`);
  state.logAt = logSize();
  if (group.tipsNow !== spec.T - 1) setTips(group, spec.T - 1);
  const tips = distinctTips(group.repo);
  if (spec.armed && ARMED_S > 0) {
    const wait = ARMED_S * 1000 - (Date.now() - ctx.startedAt);
    if (wait > 0) { say(`waiting ${Math.round(wait / 1000)} s so the daemon has run ${ARMED_S} s (its heap watch's grace) before the case`); await c.sleep(wait); }
  }
  await c.waitIdle(ctx, sampler, Date.now(), { minMs: 2_000, maxMs: 120_000 });
  const pid = ctx.pid;
  const walksBefore = await ctx.inspector?.walks(10_000);
  const offset = logSize();
  const t0 = Date.now();
  const stop = await profiles(t0);
  const before = c.memLines(ctx, t0 - 5_000, t0, pid).at(-1);
  const watch = { done: false };
  const monitor = (async () => {
    while (!watch.done) {
      const s = sampler.samples.at(-1);
      if (s !== undefined && s.pid === pid && s.t >= t0 && s.rssKB / 1024 >= PROFILE_STOP_MB) { say(`profiles stopped at ${mbOf(s.rssKB)} MB`); void stop(`resident ${mbOf(s.rssKB)} MB`); return; }
      await c.sleep(100);
    }
  })();
  const trigger = await move(spec, group, s1);
  const where = spec.kind === "own-switch" ? group.repo : join(ctx.base, folderOf(group, spec.kind === "add" ? "add" : "new", spec.T));
  if (NEXT_CALL) { await c.sleep(1_000); await bashIn(s1, { preCwd: where, postCwd: where }, "git status --short", () => c.git(ctx, ["status", "--short"], where)); }
  const idle = await c.waitIdle(ctx, sampler, t0, { minMs: 15_000, maxMs: 600_000 });
  watch.done = true;
  await monitor;
  const died = idle.died === true;
  const profile = died ? await Promise.race([stop("daemon ended"), c.sleep(5_000).then(() => ({ reason: "daemon ended before the profiles were stopped" }))]) : await stop("idle");
  const own = sampler.samples.filter(s => s.pid === pid && s.t >= t0);
  const peakSample = own.reduce((a, s) => (a === undefined || s.rssKB > a.rssKB ? s : a), undefined);
  let death;
  if (died) {
    const last = own.at(-1);
    const killed = watchdogLines().filter(([, who]) => who === pid);
    say(`daemon ${pid} ended; last sample ${last ? mbOf(last.rssKB) : "?"} MB at +${last ? ((last.t - t0) / 1000).toFixed(1) : "?"} s; watchdog ${JSON.stringify(killed)}`);
    const replacement = await c.followReplacement(ctx, pid, 180_000);
    death = { lastSampleAtS: last ? Number(((last.t - t0) / 1000).toFixed(1)) : null, lastSampleMB: last ? mbOf(last.rssKB) : null, killedByProbeCap: killed.length > 0, log: logSince(offset), replacement: replacement ? { pid: replacement.pid, seenAtS: Number(((replacement.seenAt - t0) / 1000).toFixed(1)) } : null };
    if (!replacement) { say("no replacement daemon came within 180 s: starting a measured one"); await c.startMeasured(ctx, state.port); }
  }
  const windowEnd = t0 + WINDOW_S * 1000;
  if (Date.now() < windowEnd) await c.sleep(windowEnd - Date.now());
  const inWindow = own.concat(sampler.samples.filter(s => s.pid === pid && s.t > (own.at(-1)?.t ?? t0))).filter(s => s.t <= windowEnd);
  const windowPeak = inWindow.reduce((a, s) => (a === undefined || s.rssKB > a.rssKB ? s : a), undefined);
  const peakT = windowPeak?.t ?? peakSample?.t ?? t0;
  const until = Math.max(idle.idleAt, peakT) + SETTLE_S * 1000;
  if (Date.now() < until) await c.sleep(until - Date.now());
  const window = c.memLines(ctx, t0, windowEnd, pid);
  const peakLine = window.reduce((a, m) => (a === undefined || m.rss > a.rss ? m : a), undefined);
  const later = sampleNear(sampler.samples.filter(s => s.t >= peakT + SETTLE_S * 1000 - 2_000), peakT + SETTLE_S * 1000);
  const calls = c.gitLines(ctx, t0 - 200, Date.now());
  const beforeSample = sampler.samples.filter(s => s.pid === pid && s.t < t0).at(-1);
  const series = [];
  for (const m of c.memLines(ctx, t0 - 5_000, Date.now(), pid)) {
    const second = Math.floor((m.t - t0) / 1000);
    const last = series.at(-1);
    const point = [second, c.mb(m.rss), c.mb(m.heapUsed), c.mb(m.ab)];
    if (last === undefined || last[0] !== second) series.push(point);
    else if (point[1] > last[1]) series[series.length - 1] = point;
  }
  const half = beforeSample && windowPeak ? beforeSample.rssKB + (windowPeak.rssKB - beforeSample.rssKB) / 2 : undefined;
  const high = half === undefined ? [] : inWindow.filter(s => s.rssKB >= half);
  const since = sampler.samples.filter(s => s.pid === pid && s.t >= t0);
  const fallAt = dt => {
    const s = sampleNear(since.filter(x => x.t >= peakT + dt * 1000 - 1_000), peakT + dt * 1000);
    return s ? { mb: mbOf(s.rssKB), atS: Number(((s.t - t0) / 1000).toFixed(1)) } : null;
  };
  const extra = {
    hwmBeforeMB: mbOf(beforeSample?.hwmKB), hwmAfterMB: mbOf(inWindow.at(-1)?.hwmKB),
    aboveHalfS: high.length ? Number(((high.at(-1).t - high[0].t) / 1000).toFixed(1)) : null,
    aboveHalfFromS: high.length ? Number(((high[0].t - t0) / 1000).toFixed(1)) : null,
    fall: { s10: fallAt(10), s30: fallAt(30), s60: fallAt(60), end: since.length ? { mb: mbOf(since.at(-1).rssKB), atS: Number(((since.at(-1).t - t0) / 1000).toFixed(1)) } : null },
    series,
  };
  const batches = calls.filter(c.branchCheck).map(g => ({ questions: g.questions, inMB: Number((g.inBytes / 1048576).toFixed(1)), outMB: Number((g.outBytes / 1048576).toFixed(1)), ms: g.ended - g.began, code: g.code, cwd: basename(g.cwd), first: g.first, tipsSeen: g.tipsSeen, pathsSeen: g.pathsSeen, atS: Number(((g.began - t0) / 1000).toFixed(1)) }));
  const blobReads = calls.filter(g => g.form === "--batch" && !c.branchCheck(g));
  const otherIn = others.filter(o => o.at >= t0 && o.at <= Date.now());
  const otherBase = others.filter(o => o.at >= t0 - 60_000 && o.at < t0).map(o => o.ms);
  const alivePid = ctx.pid !== undefined && alive(ctx.pid);
  const gc = alivePid && ctx.inspector ? await c.heapAfterGc(ctx) : undefined;
  const walksAfter = alivePid ? await ctx.inspector?.walks(10_000) : undefined;
  const sinceCommand = at => (typeof at === "number" && at >= t0 ? Number(((at - t0) / 1000).toFixed(1)) : null);
  const lastTake = sinceCommand(walksAfter?.lastTakeAtMs);
  const lastRead = sinceCommand(walksAfter?.lastReadAtMs);
  const result = {
    kind: spec.kind, T: spec.T, files: group.files, fileBytes: FILE_BYTES || null, tips, ...extra, load: c.loadavg(), daemonAgeS: Math.round((t0 - ctx.startedAt) / 1000),
    triggerHookMs: { pre: trigger.pre.ms, post: trigger.post.ms, preExit: trigger.pre.code, postExit: trigger.post.code, postNote: `${trigger.post.err}`.slice(0, 240) },
    walkS: Number(((idle.idleAt - t0) / 1000).toFixed(1)), idleTimedOut: idle.timedOut, died,
    before: c.figures(before), peak: c.figures(peakLine), peakAtS: peakLine ? Number(((peakLine.t - t0) / 1000).toFixed(1)) : null,
    procPeak: mbOf(windowPeak?.rssKB), procPeakAtS: windowPeak ? Number(((windowPeak.t - t0) / 1000).toFixed(1)) : null, windowS: WINDOW_S,
    lastTakeS: lastTake, lastReadS: lastRead, takes: walksBefore && walksAfter ? walksAfter.takes - walksBefore.takes : null, lookOutlastsWindow: lastTake !== null && lastTake > WINDOW_S,
    maxHeapUsed: c.mb(Math.max(0, ...window.map(m => m.heapUsed))), maxArrayBuffers: c.mb(Math.max(0, ...window.map(m => m.ab))),
    threadHeldMaxMs: c.longestGap(window), lastLineAtS: window.length ? Number(((window.at(-1).t - t0) / 1000).toFixed(1)) : null,
    after60: later ? { mb: mbOf(later.rssKB), pid: later.pid, atS: Number(((later.t - t0) / 1000).toFixed(1)) } : null,
    afterGcHeapUsed: gc ? c.mb(gc.heapUsed) : null,
    questions: batches,
    blobReads: { calls: blobReads.length, questions: blobReads.reduce((a, b) => a + b.questions, 0), outMB: Number((blobReads.reduce((a, b) => a + b.outBytes, 0) / 1048576).toFixed(1)) },
    otherSession: { hooks: otherIn.length, maxMs: Math.max(0, ...otherIn.map(o => o.ms)), over2s: otherIn.filter(o => o.ms > 2_000).length, baselineMedianMs: c.median(otherBase), failed: otherIn.filter(o => o.code !== 0).length, notes: otherIn.filter(o => o.note).slice(0, 6).map(o => ({ atS: Number(((o.at - t0) / 1000).toFixed(1)), ms: o.ms, code: o.code, note: o.note })) },
    walks: !died && walksBefore && walksAfter ? { walks: walksAfter.walks - walksBefore.walks, reads: walksAfter.reads - walksBefore.reads, first: walksAfter.first - walksBefore.first, sources: walksAfter.sources - walksBefore.sources } : null,
    death, log: died ? undefined : logSince(offset).filter(l => /heap|memory|restart|block|FATAL|Range|string|ceiling|fail|error/iu.test(l)).slice(-12),
    profile,
  };
  c.emit(ctx, "CASE", result);
}

/** A `cd` back to the repository and a `git status` there, by the group's S1, then the daemon's idle. */
async function settle(sampler, s1, repo) {
  await bashIn(s1, { preCwd: repo, postCwd: repo }, `cd ${repo} && git status --short`, () => c.git(ctx, ["status", "--short"], repo));
  return c.waitIdle(ctx, sampler, Date.now(), { minMs: 8_000, maxMs: 600_000 });
}

async function main() {
  say(`host load ${c.loadavg()}, node ${process.version}, git ${ctx.realGit}, base ${ctx.base}`);
  const groups = PLAN.map(makeGroup);
  c.makeRepository(ctx, Q, dir => {
    for (let n = 0; n < 20; n += 1) writeFileSync(join(dir, `mod${n}.py`), c.pythonModule(n, "other"));
  });
  const port = await c.setUpDaemon(ctx, [...groups.map(g => g.repo), Q]);
  await c.startMeasured(ctx, port);
  const state = { port };
  const limit = c.preLines(ctx, "P").at(-1);
  say(`daemon heap size limit ${limit ? c.mb(Number(limit[3])) : "?"} MB`);
  await ctx.inspector.walks(10_000);
  const sampler = c.procSampler(ctx, 200, [Q]);
  const sessions = groups.map((g, i) => ({ ...c.session(ctx, `11111111-aaaa-4bbb-8ccc-00000000000${i + 1}`, g.repo), projectDir: g.repo }));
  const s2 = c.session(ctx, "22222222-aaaa-4bbb-8ccc-000000000002", Q);
  const stop = { now: false };
  let loop;
  try {
    for (const s1 of sessions) {
      const start1 = await c.hook(ctx, s1, { hook_event_name: "SessionStart", source: "startup", model: "claude-opus" });
      await c.hook(ctx, s1, { hook_event_name: "UserPromptSubmit", prompt: "Set up a worktree for the settings change.", prompt_id: "p1" });
      say(`session in ${basename(s1.cwd)} started: exit ${start1.code} ${start1.ms} ms ${start1.err.slice(0, 300)}`);
      await settle(sampler, s1, s1.cwd);
    }
    const start2 = await c.hook(ctx, s2, { hook_event_name: "SessionStart", source: "startup", model: "claude-opus" });
    say(`S2 started: exit ${start2.code} ${start2.ms} ms`);
    const others = [];
    loop = c.otherSessionLoop(ctx, s2, join(Q, "mod1.py"), others, stop);
    await c.sleep(20_000);
    for (const [index, group] of groups.entries()) for (const T of group.tips) {
      const s1 = sessions[index];
      for (const kind of KINDS) {
        try {
          await runCase({ kind, T, armed: kind === "add-commit" && T >= 3800 }, group, sampler, s1, others, state);
        } catch (error) {
          say(`case ${kind} ${group.files} files T=${T} failed: ${String(error?.stack ?? error).slice(0, 800)}`);
        }
        if (kind === "add") removeWorktree(group, folderOf(group, "add", T));
        if (kind === "amend" || kind === "switch") removeWorktree(group, folderOf(group, "new", T));
        const from = Date.now();
        const settled = await settle(sampler, s1, group.repo).catch(error => ({ error: String(error).slice(0, 200) }));
        const seen = sampler.samples.filter(s => s.t >= from);
        const peak = seen.reduce((a, s) => (a === undefined || s.rssKB > a.rssKB ? s : a), undefined);
        const hooks = others.filter(o => o.at >= from);
        const asked = c.gitLines(ctx, from, Date.now()).filter(c.branchCheck).map(g => g.questions);
        say(`after ${kind} ${group.files} files T=${T}: settled ${JSON.stringify(settled)}; peak ${peak ? mbOf(peak.rssKB) : "?"} MB (pid ${peak?.pid}) at +${peak ? ((peak.t - from) / 1000).toFixed(1) : "?"} s; questions ${JSON.stringify(asked)}; other hook max ${Math.max(0, ...hooks.map(o => o.ms))} ms`);
        await ensureDaemon(state, `after the settle of ${kind} ${group.files} files T=${T}`);
      }
    }
    say(`other session: ${others.length} hooks, ${others.filter(o => o.code !== 0).length} failed, median ${c.median(others.map(o => o.ms))} ms`);
    stop.now = true;
    await loop;
    for (const s1 of sessions) await c.hook(ctx, s1, { hook_event_name: "SessionEnd", reason: "other" });
    await c.hook(ctx, s2, { hook_event_name: "SessionEnd", reason: "other" });
  } finally {
    stop.now = true;
    sampler.stop();
    await c.stopMeasured(ctx);
  }
}

try {
  await main();
  say("done");
} catch (error) {
  say(`failed: ${String(error?.stack ?? error).slice(0, 1500)}`);
  process.exitCode = 3;
} finally {
  if (existsSync(ctx.base)) rmSync(ctx.base, { recursive: true, force: true });
  say(`removed ${ctx.base}`);
}
