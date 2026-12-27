import { readFileSync } from 'node:fs';
import { strict as assert } from 'node:assert';
const [side, stem] = process.argv.slice(2);
for (const run of [1, 2]) {
  const result = JSON.parse(readFileSync(`${stem}-r${run}.json`, 'utf8'));
  for (const name of ['merge-one', 'merge-two', 'merge-clean', 'cherry-one', 'rebase-one', 'rebase-two', 'squash-one']) {
    const {steers, status} = result.scenes[name];
    const label = [side, run, name].join(' ');
    assert.equal(status, '', `${label}: incomplete Git operation`);
    assert.equal(steers.brought !== 'never', side === 'base' && name === 'merge-one', `${label}: brought`);
    const resolved = name !== 'merge-clean' && (side === 'head' || !name.startsWith('rebase-'));
    assert.equal(steers.settle !== 'never', resolved, `${label}: settle`);
  }
  const switches = JSON.parse(readFileSync(`${stem}.switch-r${run}.json`, 'utf8'));
  for (const name of ['own-one', 'own-three', 'own-plain', 'wt-one', 'wt-three', 'wt-plain']) {
    const {steer, writer} = switches.scenes[name];
    const label = [side, run, name].join(' ');
    if (side === 'base' && name.endsWith('-one')) console.log(label, steer, writer);
    else {
      assert.notEqual(steer, 'never', label);
      assert.match(writer, /writer:this session:/, label);
    }
  }
  console.log(`PASS ${side} run ${run} 7 merge and replay scenes, 6 switch scenes`);
}
