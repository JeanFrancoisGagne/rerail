import { readFileSync, readdirSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { pathToFileURL } from 'node:url';
const { costs, validatePack } = await import(pathToFileURL(resolve('conformance/pack-validation.ts')).href);
const root = resolve('packs');
const rows = [];
for (const dir of readdirSync(root, { withFileTypes: true })) {
  if (!dir.isDirectory()) continue;
  const path = join(root, dir.name);
  const { rules } = JSON.parse(readFileSync(join(path, 'pack.json'), 'utf8'));
  const count = rules.filter(rule => rule.document.endsWith('.rerail')).length;
  if (!count) continue;
  for (const key of Object.keys(costs)) delete costs[key];
  const result = await validatePack(path, { rerailRules: new Set(), fixtures: false });
  if (!result.pass) {
    console.error(dir.name, JSON.stringify(result.checks));
    process.exitCode = 1;
  }
  const { rules: c1, json, engine, proof, examples, metadata, ports, score = 0, pkg, sources, licences, manifest, text } = costs;
  const compile = performance.getEntriesByName('ports-compile').reduce((ms, event) => ms + event.duration, 0);
  performance.clearMeasures('ports-compile');
  rows.push([dir.name, count, c1, json, engine, proof, examples, metadata, ports, score, compile, pkg, sources, licences, manifest, text]);
}
console.log('Milliseconds. 1 includes JSON and engine. 4 includes scoring, which includes port compile. Sources feed 5 and 6.');
console.log('Rule cases need the listing, engine descriptions of their own documents and parts, and port metadata for proof. They need no port compile.');
console.log('| Pack | Rules | 1 | JSON | Engine | 2 | 3 | Metadata | 4 | Scoring | Port compile | 5 | Sources | 6 | 7 | 8 |');
console.log('|' + '---|'.repeat(16));
for (const [id, n, ...ms] of rows) console.log(`| ${id} | ${n} | ${ms.map(t => t.toFixed(2)).join(' | ')} |`);
if (!rows.length) throw Error('no packs');
