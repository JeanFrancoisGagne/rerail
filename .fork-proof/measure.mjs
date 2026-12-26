import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { closeSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, statSync, writeFileSync, writeSync } from 'node:fs';
import { loadavg, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { setImmediate as tick } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

const [, , revision, size, count] = process.argv;
const events = Number(size), concurrent = Number(count);
assert([1000, 100000, 300000].includes(events));
assert([1, 2].includes(concurrent));
const root = mkdtempSync(join(process.env.RUNNER_TEMP ?? tmpdir(), 'reopen-'));
const cwd = join(root, 'repo'), storageRoot = join(root, 'records');
const descriptor = sessionId => ({ host: 'claude-code', sessionId, cwd });
const ledger = session => join(storageRoot, createHash('sha256').update(session.sessionId).digest('hex'), 'events.jsonl');
const prompt = session => ({ hook_event_name: 'UserPromptSubmit', session_id: session.sessionId, cwd, prompt_id: 'resume', prompt: 'Continue.' });
const read = tick => ({ hook_event_name: 'PreToolUse', session_id: 'other', cwd, tool_name: 'Read',
  tool_use_id: `nearby-${tick}`, tool_input: { file_path: join(cwd, 'example.py') } });

async function seed(runtime, session) {
  const path = join(cwd, 'example.py');
  const send = (eventId, event) => runtime.ingest({ session, sessionId: session.sessionId, eventId, ...event });
  let text = 'def value():\n    return 0\n' + '# example module\n'.repeat(60);
  writeFileSync(path, text);
  for (let turn = 1; turn <= 6; turn++) {
    await send(`prompt-${turn}`, { kind: 'user-prompt', text: 'Update the return value.' });
    for (const toolName of ['Read', 'Edit', 'Bash']) {
      const toolCallId = `${toolName}-${turn}`;
      const old_string = `return ${turn - 1}`, new_string = `return ${turn}`;
      const [input, effect, output] = {
        Read: [{ file_path: path }, { kind: 'read' }, { content: text }],
        Edit: [{ file_path: path, old_string, new_string }, { kind: 'edit', files: [path] }, { originalFile: text }],
        Bash: [{ command: 'ls' }, { kind: 'command', command: 'ls', shell: 'posix', background: false }, 'example.py'],
      }[toolName];
      await send(`call-${toolCallId}`, { kind: 'call', toolName, toolCallId, input, effect });
      if (toolName === 'Edit') writeFileSync(path, text = text.replace(old_string, new_string));
      await send(`result-${toolCallId}`, { kind: 'result', toolName, toolCallId, output, failed: false });
    }
    await send(`end-${turn}`, { kind: 'turn-end', text: 'Done.' });
  }
  await runtime.codeRulesOpened(session.sessionId);
  assert.equal((await runtime.closeIdleSession(session.sessionId)).kind, 'suspended');
}

function grow(path) {
  const lines = readFileSync(path, 'utf8').trimEnd().split('\n').map(line => JSON.parse(line));
  const mark = lines.shift();
  assert.equal(mark.type, 'hud-tracking-start');
  assert.equal(lines.filter(row => row.type === 'event').length, 48);
  const turn = lines.slice(0, 1 + lines.findIndex(row => row.type === 'turn'));
  assert.equal(turn.filter(row => row.type === 'event').length, 8);
  const fd = openSync(path, 'w');
  try {
    writeSync(fd, `${JSON.stringify(mark)}\n`);
    for (let i = 1; i <= (events - 48) / 8; i++) {
      const renew = (key, value) => typeof value === 'string' && ['id', 'eventId', 'toolCallId'].includes(key) ? `${value}-${i}` : value;
      writeSync(fd, turn.map(row => `${JSON.stringify(row, renew)}\n`).join(''));
    }
    for (const row of lines) writeSync(fd, `${JSON.stringify(row)}\n`);
  } finally { closeSync(fd); }
  return statSync(path).size;
}

function hashIds(ids) {
  assert.equal(ids.length, events);
  return createHash('sha256').update(JSON.stringify(ids)).digest('hex');
}

async function pause(runtime, session) {
  await seed(runtime, session);
  const path = ledger(session), bytes = grow(path);
  const expected = hashIds((await runtime.openSession(session)).processedEventIds);
  await runtime.codeRulesOpened(session.sessionId);
  const busy = performance.eventLoopUtilization(), cpu = process.threadCpuUsage?.(), start = performance.now();
  const closed = await runtime.closeIdleSession(session.sessionId);
  const pauseMs = performance.now() - start, main = cpu && process.threadCpuUsage(cpu);
  const pauseBusyMs = performance.eventLoopUtilization(busy).active;
  assert.equal(closed.kind, 'suspended');
  const checkpoint = join(dirname(path), 'checkpoint.json');
  let savedBytes = 0;
  if (revision !== 'main') {
    savedBytes = statSync(checkpoint).size;
    assert.equal(JSON.parse(readFileSync(checkpoint, 'utf8')).header.bytes, statSync(path).size);
  }
  return { expected, bytes, savedBytes, pauseMs, pauseBusyMs, pauseMainCpuMs: main && (main.user + main.system) / 1000 };
}

async function collect() {
  await tick(); global.gc(); await tick(); global.gc();
  const { rss, heapUsed } = process.memoryUsage();
  return { rss, heapUsed };
}

async function measure(runtime, sessions, pauses) {
  const { handleClaudeEvent } = await import(pathToFileURL(resolve('dist/hosts/claude/claude-hook-adapter.js')));
  const hook = input => handleClaudeEvent(input, runtime, storageRoot);
  await hook(read('warm'));
  const before = await collect();
  writeFileSync('/proc/self/clear_refs', '5');
  const hooks = [], pending = [], answerMs = [];
  const busy = performance.eventLoopUtilization(), cpu = process.cpuUsage(), thread = process.threadCpuUsage?.();
  const start = performance.now();
  let due = 0;
  function dispatch(until) {
    while (due <= until) {
      const scheduled = due, sent = performance.now() - start;
      due += 200;
      pending.push(hook(read(scheduled)).then(() => {
        hooks.push({ scheduled, dispatchDelayMs: sent - scheduled, latencyMs: performance.now() - start - scheduled });
      }));
    }
  }
  const timer = setInterval(() => dispatch(performance.now() - start), 200);
  let elapsedMs, busyMs, peakRss, usage, main;
  try {
    const opens = sessions.map(async session => {
      await hook(prompt(session));
      answerMs.push(performance.now() - start);
    });
    dispatch(0);
    await Promise.all(opens);
    elapsedMs = performance.now() - start;
    busyMs = performance.eventLoopUtilization(busy).active;
    usage = process.cpuUsage(cpu);
    main = thread && process.threadCpuUsage(thread);
    peakRss = Number(/^VmHWM:\s+(\d+) kB/m.exec(readFileSync('/proc/self/status', 'utf8'))[1]) * 1024;
    dispatch(elapsedMs);
  } finally { clearInterval(timer); await Promise.all(pending); }
  const after = await collect();
  const other = (await runtime.openSession(descriptor('other'))).processedEventIds;
  assert.equal(hooks.length, Math.floor(elapsedMs / 200) + 1);
  assert.equal(other.length, hooks.length + 1);
  for (const [index, session] of sessions.entries()) {
    const ids = (await runtime.openSession(session)).processedEventIds;
    assert.equal(ids.at(-1), `${session.sessionId}:prompt:resume`);
    assert.equal(hashIds(ids.slice(0, -1)), pauses[index].expected);
  }
  return { answerMs, elapsedMs, busyMs, cpuMs: (usage.user + usage.system) / 1000, mainCpuMs: main && (main.user + main.system) / 1000,
    before, peakRss, after, worstHookMs: Math.max(...hooks.map(h => h.latencyMs)), hooks };
}

try {
  mkdirSync(cwd);
  process.env.CLAUDE_PROJECT_DIR = cwd;
  process.env.RERAIL_HOME = join(root, 'home');
  const { RerailRuntime } = await import(pathToFileURL(resolve('dist/runtime/runtime.js')));
  const kept = new Map();
  const suspendedSessions = { keep: suspension => { kept.set(suspension.descriptor.sessionId, suspension); }, get: id => kept.get(id),
    take: id => { const taken = kept.get(id); kept.delete(id); return taken; } };
  const runtime = new RerailRuntime({ autostart: false, suspendedSessions, workspaceRoot: cwd, storageRoot, databasePath: join(root, 'store.sqlite'), modelPath: resolve('model'),
    createAuditor: () => ({ openWorkspace: async () => undefined, acceptsPath: () => false,
      auditGeneratedEdits: async (_, batch) => ({ revision: batch.revision, disposition: 'continue', violations: [], failures: [] }), close: async () => undefined }) });
  try {
    const sessions = Array.from({ length: concurrent }, (_, i) => descriptor(`reopen-${i}`));
    const pauses = [];
    for (const session of sessions) pauses.push(await pause(runtime, session));
    console.log('OPEN', JSON.stringify({ revision, events, concurrent, pauses, node: process.version, load: loadavg(), ...await measure(runtime, sessions, pauses) }));
  } finally { await runtime.dispose(); }
} finally { rmSync(root, { recursive: true, force: true }); }
