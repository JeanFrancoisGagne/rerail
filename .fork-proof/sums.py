"""Use the file times printed by Vitest, like scripts/generate/tests/unit-test-times.mjs. Check verdicts in JSON."""
from collections import Counter
import json
from pathlib import Path
import re
from statistics import median
import sys

colour = re.compile(r'\x1b\[[\d;]*m')
line = re.compile(r'\s*[✓×❯↓]\s+test/engine/catalog/packs-rerail/(share-\d+\.test\.ts)\s+\((\d+) tests?[^)]*\)\s+(\d+(?:\.\d+)?)(ms|s)\s*')


def times(path, size):
    report = json.loads(path.with_name(path.name +'.json').read_text())
    files = report['testResults']
    counts = {Path(f['name']).name: len(f['assertionResults']) for f in files}
    expected = {f'share-{n}.test.ts' for n in range(1, size + 1)}
    if not report['success'] or len(files) != size or counts.keys() != expected or not all(counts.values()):
        raise SystemExit(f'{path}: invalid or incomplete JSON report')
    durations = {}
    for raw in path.with_name(path.name +'.log').read_text().splitlines():
        match = line.fullmatch(colour.sub('', raw))
        if not match:
            continue
        name, count, value, unit = match.groups()
        if name in durations or counts.get(name) != int(count):
            raise SystemExit(f'{path}: repeated or mismatched file: {raw}')
        durations[name] = float(value) / (1000 if unit == 'ms' else 1)
    if durations.keys() != expected or min(durations.values()) <= 0:
        raise SystemExit(f'{path}: missing or invalid file times: {expected - durations.keys()}')
    names = Counter((t['ancestorTitles'][-1], t['title'], t['status']) for f in files for t in f['assertionResults'])
    return durations, names


stem = sys.argv[1].removesuffix('packs-summary')
results = {}
cases = None
for side, size in [('main', 8), ('head', 16)]:
    totals, files = [], {}
    for run in range(1, 4):
        path = Path(f'{stem}packs-{side}-{run}')
        durations, names = times(path, size)
        if cases is not None and names != cases:
            raise SystemExit(f'{path}: names or verdicts differ: {cases - names} vs {names - cases}')
        cases = names
        totals.append(sum(durations.values()))
        for name, seconds in durations.items():
            files.setdefault(name, []).append(seconds)
        longest = max(durations, key=durations.get)
        print(f'{side} {run}: {len(durations)} files, {sum(names.values())} tests, sum {totals[-1]:.3f}s, longest {longest} {durations[longest]:.3f}s')
    for name, samples in sorted(files.items()):
        print(f'{side} {name}: {" ".join(f"{s:.3f}" for s in samples)} s, median {median(samples):.3f}s')
    results[side] = median(totals)
    slowest = max(files, key=lambda name: median(files[name]))
    print(f'{side} median sum {results[side]:.3f}s; sum of file medians {sum(map(median, files.values())):.3f}s; longest file median {slowest} {median(files[slowest]):.3f}s')
ratio = results['head'] / results['main']
print(f'Median of three sums: head {results["head"]:.3f}s vs main {results["main"]:.3f}s, {(ratio-1)*100:+.2f}%. Vitest file times, not total job time.')
if ratio > 1.05:
    raise SystemExit('Above 105% of main. Reduce the split and measure again before opening.')
