"""Validate complete selections and exact expected base failures, without editing Vitest's report."""
from collections import Counter
from pathlib import Path
import json
import runpy
import sys

mode, report, code, *selection = sys.argv[1:]
result = json.loads(Path(report).read_text(encoding='utf-8'))
mixed = mode in ('mixed', 'importers-base')
expected = {
    'keeps at most two files of source text alive': ('worktree-walks.test.ts:257', 1),
    'judges a session switch when': ('worktree-walks.test.ts:563', 6),
    'rereads a missed walk in parts': ('worktree-walks.test.ts:738', 1),
} if mixed else {}
check = runpy.run_path(str(Path(__file__).with_name('vitest-judge.py')))['expected_failure']
seen = set()
observed = Counter()
counts = Counter()
problems = []
for suite in result['testResults']:
    path = Path(suite['name']).resolve().relative_to(Path.cwd()).as_posix()
    seen.add(path)
    cases = suite['assertionResults']
    if mode == 'changed':
        print(path, 'ms', suite['endTime'] - suite['startTime'], 'cases', len(cases))
    if suite['status'] == 'failed' and not any(c['status'] == 'failed' for c in cases):
        problems.append(f'{path}: suite failed outside a case')
    for case in cases:
        counts[case['status']] += 1
        if case['status'] != 'failed':
            continue
        name = case['fullName']
        print('failed:', path, name)
        for phrase, (location, _) in expected.items():
            if phrase in name and path.endswith('/' + location.split(':')[0]) and check(case['failureMessages'], ['--line', location]):
                observed[phrase] += 1
                break
        else:
            problems.append(f'{path}: unexpected failure: {name}: {case["failureMessages"]}')
if mode == 'folders':
    missing = [d for d in selection if not any(p.startswith(d + '/') for p in seen)]
else:
    missing = sorted(set(selection) - seen)
if missing:
    problems.append(f'not run: {missing}')
if observed != Counter({key: item[1] for key, item in expected.items()}):
    problems.append(f'expected {expected}, saw {dict(observed)}')
if not counts['passed'] or counts['failed'] != result['numFailedTests'] or counts['passed'] != result['numPassedTests']:
    problems.append('missing passes or inconsistent totals')
if code != ('1' if mixed else '0') or bool(result['success']) == mixed:
    problems.append('unexpected Vitest verdict')
print(f'{mode}: {len(seen)} files, {dict(counts)}, Vitest exit {code}')
if problems:
    raise SystemExit('\n'.join(problems))
