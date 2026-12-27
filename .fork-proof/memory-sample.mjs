import { readFileSync, readdirSync, readlinkSync } from 'node:fs';
import { basename } from 'node:path';

const kibFields = ['Size', 'Rss', 'Pss', 'Anonymous', 'Shared_Clean', 'Shared_Dirty', 'Private_Clean', 'Private_Dirty', 'Swap'];
const mapHeader = /^[a-f\d]+-[a-f\d]+\s+(\S+)\s+[a-f\d]+\s+\S+\s+\d+\s*(.*)$/;
const kibLine = /^(\w+):\s+(\d+) kB$/;
const dbPath = /(?:\.sqlite(?:3)?|\.db)(?:-wal|-shm|-journal)?(?: \(deleted\))?$/i;

function mappingKind(path) {
  if (path === '' || path.startsWith('[anon:')) return 'anonymous';
  if (path === '[heap]') return 'systemHeap';
  if (path.startsWith('[')) return 'kernelOrStack';
  if (dbPath.test(path)) return 'sqlite';
  if (/\.node(?: \(deleted\))?$/.test(path)) return 'nodeAddon';
  if (path.includes('/dev/shm/') || path.startsWith('/memfd:')) return 'sharedMemory';
  return 'otherFile';
}

function mappings(pid) {
  const groups = {};
  let group;
  for (const line of readFileSync(`/proc/${pid}/smaps`, 'utf8').split('\n')) {
    const mapping = mapHeader.exec(line);
    if (mapping) {
      const key = `${mappingKind(mapping[2])}:${mapping[1]}`;
      group = groups[key] ??= { segments: 0, ...Object.fromEntries(kibFields.map(key => [key, 0])) };
      group.segments += 1;
      continue;
    }
    const field = kibLine.exec(line);
    if (field && group && Object.hasOwn(group, field[1])) group[field[1]] += Number(field[2]);
  }
  return groups;
}

function rollup(pid) {
  const result = {};
  for (const line of readFileSync(`/proc/${pid}/smaps_rollup`, 'utf8').split('\n')) {
    const field = kibLine.exec(line);
    if (field) result[field[1]] = Number(field[2]);
  }
  return result;
}

function identity(pid) {
  const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
  return stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19];
}

function countFds(pid) {
  const fds = readdirSync(`/proc/${pid}/fd`);
  const counts = { total: fds.length, sqlite: 0, sqlitePaths: 0, wal: 0, shm: 0, journal: 0, sockets: 0, pipes: 0, vanished: 0 };
  const sqlitePaths = new Set();
  for (const fd of fds) {
    let target;
    try {
      target = readlinkSync(`/proc/${pid}/fd/${fd}`).replace(/ \(deleted\)$/, '');
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      counts.vanished += 1;
      continue;
    }
    if (target.startsWith('socket:')) counts.sockets += 1;
    if (target.startsWith('pipe:')) counts.pipes += 1;
    if (dbPath.test(target)) {
      if (target.endsWith('-wal')) counts.wal += 1;
      else if (target.endsWith('-shm')) counts.shm += 1;
      else if (target.endsWith('-journal')) counts.journal += 1;
      else {
        counts.sqlite += 1;
        sqlitePaths.add(target);
      }
    }
  }
  counts.sqlitePaths = sqlitePaths.size;
  return counts;
}

function directChildren(pid) {
  const pids = new Set();
  for (const tid of readdirSync(`/proc/${pid}/task`)) {
    try {
      const children = readFileSync(`/proc/${pid}/task/${tid}/children`, 'utf8').trim();
      if (children) for (const child of children.split(/\s+/)) pids.add(Number(child));
    } catch (error) {
      if (error.code !== 'ENOENT' && error.code !== 'ESRCH') throw error;
    }
  }
  return pids;
}

function childRole(pid) {
  const argv = readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0');
  if (argv.some(value => basename(value) === 'rr-child.js')) return argv.includes('--session') ? 'rr-resident' : 'rr-slot';
  if (basename(argv[0]) === 'git') return 'git';
  return 'other';
}

function descendants(pid, seen = new Set([pid])) {
  const children = [];
  for (const child of directChildren(pid)) {
    if (seen.has(child)) continue;
    seen.add(child);
    try {
      const started = identity(child);
      const role = childRole(child);
      const memoryKiB = rollup(child);
      if (identity(child) !== started) continue;
      children.push({ pid: child, role, memoryKiB });
      children.push(...descendants(child, seen));
    } catch (error) {
      if (error.code !== 'ENOENT' && error.code !== 'ESRCH') throw error;
    }
  }
  return children;
}

const nativeExpression = `(() => {
  const require = process.getBuiltinModule('node:module').createRequire(process.cwd() + '/memory-probe.cjs');
  const addon = Object.values(require.cache).find(entry => entry.filename.endsWith('.node') &&
    typeof entry.exports?.nativeMemoryProfile === 'function');
  return addon ? JSON.parse(addon.exports.nativeMemoryProfile()) : null;
})()`;

async function nativeAllocator(inspector) {
  if (!inspector) return { status: 'no-inspector' };
  try {
    const response = await inspector.send('Runtime.evaluate', { expression: nativeExpression, returnByValue: true }, 5000);
    if (response.exceptionDetails) return { status: 'evaluation-failed' };
    if (response.result.value === null) return { status: 'no-loaded-addon-export' };
    return { status: 'ok', ...response.result.value };
  } catch {
    return { status: 'no-answer' };
  }
}

export async function memorySample(pid, inspector) {
  const allocator = await nativeAllocator(inspector);
  if (process.platform !== 'linux') return { allocator };
  try {
    const started = identity(pid);
    const rollupKiB = rollup(pid);
    const mappingsKiB = mappings(pid);
    const fds = countFds(pid);
    const children = descendants(pid);
    if (identity(pid) !== started) return { allocator, procError: 'pid-replaced' };
    return { allocator, started, rollupKiB, mappingsKiB, fds, children };
  } catch (error) {
    return { allocator, procError: error.code ?? error.name };
  }
}
