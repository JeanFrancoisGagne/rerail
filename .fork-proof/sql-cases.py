"""Count only a run that exercised SQL in every file and declared each rule and check once."""
from collections import Counter
import json
from pathlib import Path
import sys

report = json.loads(Path(sys.argv[1]).read_text())
entries = json.loads(Path('packs/sql/pack.json').read_text())['rules']
expected = Counter('rule ' + rule['id'] for rule in entries)
expected.update(f'check {n}: {name}' for n, name in enumerate('rules proof examples ports package licences manifest text'.split(), 1))
seen = Counter()
files = set()
for file in report['testResults']:
    for case in file['assertionResults']:
        if case['ancestorTitles'][-1:] == ['pack sql'] and case['status'] == 'passed':
            files.add(Path(file['name']).name)
            seen[case['title']] += 1
if not report['success'] or seen != expected or files != {f'share-{i}.test.ts' for i in range(1, 17)}:
    raise SystemExit(f'Incomplete SQL run: {files}, missing {expected - seen}, extra {seen - expected}')
print(f'SQL: {len(files)} files, {len(entries)} rules, eight check cases')
