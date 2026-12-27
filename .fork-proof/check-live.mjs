import { readFileSync } from 'node:fs';
import { strict as assert } from 'node:assert';
const [side, stem] = process.argv.slice(2);
assert.ok(side === 'head' || side === 'base');
const scenes = ['merge-one', 'merge-two', 'merge-clean', 'cherry-one', 'rebase-one', 'rebase-two', 'squash-one',
  'wip-merge', 'wip-rebase', 'pull-rebase-one', 'pull-rebase-two', 'abort-two', 'side-two'];
const read = path => JSON.parse(readFileSync(path, 'utf8'));
function firstMerge(audits, label, run) {
  for (const audit of audits) {
    assert.equal(audit.status, 'completed', label);
    assert.equal(audit.sessionId, `merge-one-${run}`, label);
    assert.equal(audit.scope, 'ai-output', label);
  }
  const paths = audits.flatMap(a => a.paths).sort();
  if (side === 'head' || !paths.includes('src/brought.py')) {
    assert.deepEqual(audits.map(a => a.paths), [['src/a.py']], label);
    return { brought: false, settle: true };
  }
  const settle = paths.includes('src/a.py');
  const incoming = ['src/brought.py', 'src/gone.py'];
  assert.deepEqual(paths, settle ? ['src/a.py', ...incoming] : incoming, label);
  return { brought: true, settle };
}
const starts = new Set();
for (const [prefix, run] of [[stem, 1], [`${stem}.fresh`, 1], [`${stem}.fresh`, 2]]) {
  const result = read(`${prefix}-r${run}.json`);
  assert.equal(result.error, undefined);
  assert.equal(Object.keys(result.scenes)[0], 'merge-one');
  assert.ok(result.daemonPid > 0 && !starts.has(result.daemonPid));
  starts.add(result.daemonPid);
  console.log(`FIRST ${side} daemon ${result.daemonPid}`, result.scenes['merge-one'].steers);
  for (const name of prefix === stem ? scenes : ['merge-one']) {
    const {steers, status, hooks, audits} = result.scenes[name];
    const label = [side, run, name].join(' ');
    assert.equal(status, '', `${label}: incomplete Git operation`);
    for (const hook of hooks) assert.equal(hook.exit, 0, `${label} ${hook.label}`);
    if (name === 'side-two' || (side === 'head' && name === 'abort-two')) {
      const path = name === 'side-two' ? 'src/a.py' : 'src/mine.py';
      assert.ok(audits.some(a => a.scope === 'touched-files' && a.status === 'completed' &&
        a.sessionId === `${name}-${run}` && a.paths.some(p => p.endsWith(path))), `${label}: no completed audit of ${path}`);
    }
    const { brought, settle } = name === 'merge-one' ? firstMerge(audits, label, run) : {
      brought: side === 'base' && name === 'wip-merge',
      settle: !['merge-clean', 'abort-two'].includes(name) && (side === 'head' || !name.includes('rebase')),
    };
    const mine = name === 'wip-merge' || (side === 'head' && ['wip-rebase', 'abort-two'].includes(name));
    for (const [fn, expected] of Object.entries({ brought, settle, mine })) {
      assert.equal(typeof steers[fn], 'string', `${label}: missing ${fn}`);
      assert.equal(steers[fn] !== 'never', expected, `${label}: ${fn}`);
    }
  }
  if (prefix !== stem) continue;
  const switches = read(`${stem}.switch-r${run}.json`);
  assert.equal(switches.error, undefined);
  for (const name of ['own-one', 'own-three', 'own-plain', 'wt-one', 'wt-three', 'wt-plain']) {
    const {steer, writer, hooks} = switches.scenes[name];
    const label = [side, run, name].join(' ');
    for (const hook of hooks) assert.equal(hook.exit, 0, `${label} ${hook.label}`);
    assert.equal(typeof steer, 'string', `${label}: missing hook answer`);
    if (side === 'base' && name.endsWith('-one')) {
      console.log(label, steer, writer);
      if (steer === 'never') {
        assert.equal(writer, 'no audit', label);
        continue;
      }
    }
    assert.notEqual(steer, 'never', label);
    assert.equal(writer, 'null:this session:completed:1', label);
    if (side === 'head') {
      const paths = switches.scenes[name].audits.flatMap(a => a.paths);
      assert.deepEqual(paths, [`src/tangled_${name.replace('-', '_')}.py`], label);
    }
  }
  console.log(`PASS ${side} run ${run} ${scenes.length} merge and replay scenes, 6 switch scenes`);
}
