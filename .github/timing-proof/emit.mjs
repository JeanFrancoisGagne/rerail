import { readFileSync } from 'node:fs';

const data = JSON.parse(readFileSync(new URL('./timings.json', import.meta.url), 'utf8'));
const { files, suiteMs, extraMs } = data[`Unit tests (${process.env.LABEL})`];
if (process.argv[2] === '--extra') {
  console.log(`   Duration  ${extraMs}ms`);
} else {
  for (const [file, ms] of Object.entries(files)) console.log(` ✓ ${file} (1 test) ${ms}ms`);
  console.log(`   Duration  ${suiteMs}ms`);
}
