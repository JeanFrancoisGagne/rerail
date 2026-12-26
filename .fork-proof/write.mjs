import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { loadavg, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const [, , revision, kind] = process.argv;
assert(['events', 'call'].includes(kind));
const root = await mkdtemp(join(process.env.RUNNER_TEMP ?? tmpdir(), 'ledger-writes-'));
const load = name => import(pathToFileURL(resolve('dist/runtime', name)));
const event = i => ({ type: 'event', eventId: `session:call:${i}`, kind: 'call', observedAt: 1700000000000 + i });
const call = size => ({ type: 'policy-call', toolCallId: 'edit', toolName: 'Edit', paths: ['file.py'],
  effect: { kind: 'edit', files: ['file.py'] }, preimages: { 'file.py': { text: 'value = 1\n'.repeat(size / 10) } } });
const rows = kind === 'events' ? Array.from({ length: 1000 }, (_, i) => event(i)) : [call(1_000_000)];
if (kind === 'call') assert.equal(Buffer.byteLength(rows[0].preimages['file.py'].text), 1_000_000);

try {
  process.env.RERAIL_HOME = join(root, 'home');
  const runtime = await load('runtime.js');
  const { SESSION_LEDGER, appendRecordLine } = await load('session-records.js');
  const { defaultStorageRoot, sessionDirectory } = await load('session-paths.js');
  async function opening(name) {
    const folder = sessionDirectory(defaultStorageRoot(root), name), path = join(folder, SESSION_LEDGER.file);
    await mkdir(folder, { recursive: true });
    await writeFile(path, '');
    const { appendState } = revision === 'main' ? await runtime.readSessionLedger(path, { sampleText: false })
      : await runtime.readOpeningLedger(path, 'claude-code');
    assert.equal(Boolean(appendState.checkpoint), revision !== 'main');
    return { folder, path, appendState, write: row => appendRecordLine(SESSION_LEDGER, path, row, appendState) };
  }
  const warm = await opening('warm');
  for (let i = 0; i < 100; i++) await warm.write(kind === 'events' ? event(i) : call(1000));
  const { folder, path, appendState, write } = await opening('measure');
  global.gc();
  const loadBefore = loadavg(), start = process.threadCpuUsage();
  for (const row of rows) await write(row);
  const { user, system } = process.threadCpuUsage(start);
  const disk = await readFile(path);
  assert.equal(disk.toString(), rows.map(row => JSON.stringify(row) + '\n').join(''));
  if (appendState.checkpoint) {
    await appendState.checkpoint.save();
    const saved = JSON.parse(await readFile(join(folder, 'checkpoint.json'), 'utf8'));
    assert.equal(saved.header.bytes, disk.length);
    assert.equal(saved.header.lines, rows.length);
    if (kind === 'call') assert.deepEqual(saved.header.entries, rows);
  }
  console.log('WRITE', JSON.stringify({ revision, kind, node: process.version, loadBefore, lines: rows.length,
    bytes: disk.length, sha256: createHash('sha256').update(disk).digest('hex'), user, system, mainCpuMs: (user + system) / 1000 }));
} finally { await rm(root, { recursive: true, force: true }); }
