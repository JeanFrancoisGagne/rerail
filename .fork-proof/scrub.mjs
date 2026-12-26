import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
const require = createRequire(resolve('package.json'));
const ts = require('typescript');
const load = name => import(pathToFileURL(resolve('dist', name)));
const { scrubSecrets } = await load('engine/secret-scrub.js');
const { SESSION_LEDGER, SESSION_CHECKPOINT } = await load('runtime/session-records.js');
const texts = new Set([`ghp_${'a1b2c3d4e'.repeat(4)}`]);
function visit(node) {
  if (ts.isStringLiteralLike(node)) texts.add(node.text);
  if (ts.isCallExpression(node) && node.expression.text === 'fake' && node.arguments.every(ts.isStringLiteralLike)) {
    texts.add(node.arguments.map(arg => arg.text).join(''));
  }
  ts.forEachChild(node, visit);
}
for (const name of process.argv.slice(3)) {
  visit(ts.createSourceFile(name, readFileSync(name, 'utf8'), ts.ScriptTarget.Latest));
}
const hash = createHash('sha256');
hash.update(readFileSync('dist/engine/secret-scrub.js'));
let redacted = 0;
for (const text of texts) {
  const cleaned = scrubSecrets(text);
  if (cleaned !== text) redacted++;
  const call = { type: 'policy-call', toolCallId: 'waiting', toolName: 'Edit', paths: ['a.py'], preimages: { 'a.py': { text } } };
  const sample = { type: 'sample', item: { text } };
  hash.update(JSON.stringify([text, cleaned, SESSION_LEDGER.form(call), SESSION_LEDGER.form(sample)]));
  if (process.argv[2] === 'head') assert.equal(SESSION_CHECKPOINT.form({ entries: [call, sample] }), null);
}
assert(redacted > 0);
const result = JSON.stringify({ texts: texts.size, redacted, digest: hash.digest('hex') });
const file = process.env.STEP_OUT + '.scrub.json';
if (process.argv[2] === 'main') writeFileSync(file, result);
else assert.equal(result, readFileSync(file, 'utf8'));
console.log(process.argv[2], result);
