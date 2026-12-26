"""Compare the same cases on both revisions. Main has no checkpoint reader for the other runtime cases."""
from pathlib import Path
from statistics import median
import json
import sys

out = Path(sys.argv[1]).parent
cli = 'clears a session checkpoint'

def cases(row):
    report = json.loads((out / f'{row}.json').read_text(encoding='utf8'))
    suite, = report['testResults']
    active = [c for c in suite['assertionResults'] if c['status'] in ('passed', 'failed')]
    selected = {c['fullName']: c for c in active}
    assert len(selected) == len(active), f'{row}: duplicated case name'
    return selected

if sys.argv[2:] == ['check-cli']:
    current = cases(Path(sys.argv[1]).name)
    match, = [c for name, c in current.items() if cli in name]
    assert match['status'] == 'passed' and all(c['status'] == 'passed' for c in current.values())
    print(len(current), 'passed, including', match['fullName'])
    sys.exit(0)

selections = {}

def show(name, rows, select):
    values = []
    for row in rows:
        active = {key: case for key, case in cases(row).items() if select(key)}
        assert active, f'{row}: empty selection'
        group = name.partition(' ')[2]
        expected = selections.setdefault(group, set(active))
        assert expected == set(active), (row, sorted(expected ^ set(active)))
        values.append(sum(c['duration'] for c in active.values()))
    print(name, 'summed case ms', values, 'median', median(values))

for rev, rows in [('main', ['red', 'red2', 'red3']), ('head', ['green', 'head2', 'head3'])]:
    show(rev + ' byte counter', rows, lambda key: 'parses only the ledger bytes' in key)
    if rev == 'head':
        show('head runtime file', rows, lambda _: True)
    show(rev + ' existing Scrub cases', [f'cli-{rev}{i}' for i in range(1, 4)], lambda key: cli not in key)
show('head Scrub file', ['cli-head1', 'cli-head2', 'cli-head3'], lambda _: True)
