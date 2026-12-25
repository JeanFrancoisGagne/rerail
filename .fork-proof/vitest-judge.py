"""Check the selected cases in a raw Vitest or Playwright JSON report and the process's exit.

For a Vitest failure, give a literal message fragment or a file:line in a stack frame.
With neither, existing callers still get the assertion-only check.
Usage: python3 -I -B remote/vitest-judge.py <report> <name-regex> <passed|failed> <case-count> <raw-exit> [--message <text> | --line <file:line>]
"""
from collections import Counter
import json
import os
from pathlib import Path
import re
import sys
from typing import NamedTuple

VITEST_INACTIVE = {"pending", "skipped", "todo"}
EXIT_FOR = {"passed": "0", "failed": "1"}
PROMISE_FRAME = re.compile(
    r"^[ \t]+at _?Assertion\.__VITEST_(?:REJECTS|RESOLVES)__ \("
    r"(?:[^\r\n]*[\\/])?node_modules[\\/](?:vitest|@vitest[\\/]expect)[\\/]dist[\\/]"
    r"[^\r\n]+:\d+:\d+\)\r?$",
    re.MULTILINE,
)
ANSI_SGR = re.compile(r"\x1b\[[0-9;]*m")
PLAYWRIGHT_EXPECT = re.compile(
    r"\AError: (?:[^\n]+\n\n)?expect\([^\n]*\)\.(?:(?:not|resolves|rejects)\.)*"
    r"\w+\([^\n]*\)(?: failed| // [^\n]*)?\n"
)
EXPECTED = re.compile(r"^(?:Expected(?: [\w -]+)?:|- Expected(?: +- +\d+)? *$)", re.MULTILINE)
RECEIVED = re.compile(r"^(?:Received(?: [\w -]+)?:|\+ Received(?: +\+ +\d+)? *$)", re.MULTILINE)
MATCHER_ERROR = re.compile(r"^Matcher error:", re.MULTILINE)


class Case(NamedTuple):
    name: str
    status: str
    messages: list[str]
    assertion: bool = False


def first_line(message):
    return message.partition("\n")[0].removesuffix("\r")


def expected_failure(messages, evidence):
    return bool(messages) and all(expected_message(message, evidence) for message in messages)


def expected_message(message, evidence):
    text = ANSI_SGR.sub('', message).replace('\r\n', '\n')
    if not evidence:
        # Vitest reports promise assertions as Error. The matcher frame identifies them across wordings.
        return text.startswith('AssertionError:') or (text.startswith('Error:') and PROMISE_FRAME.search(text) is not None)
    option, value = evidence
    if not value.strip():
        return False
    parts = re.split(r'\n[ \t]+at[ \t]+', text)
    if option == '--message':
        return value in parts[0]
    location = value.replace('\\', '/')
    if option != '--line' or not re.fullmatch(r'.+:[1-9]\d*', location):
        return False
    frame = re.compile(r'(?:^|[/ (])' + re.escape(location) + r'(?::\d+)?\)?$')
    return any(frame.search(part.split('\n', 1)[0].replace('\\', '/')) for part in parts[1:])


def vitest_report(report, evidence):
    cases = []
    for suite in report["testResults"]:
        for case in suite["assertionResults"]:
            status = case["status"]
            if status not in VITEST_INACTIVE:
                messages = case["failureMessages"]
                cases.append(Case(case["fullName"], status, messages, status == "failed" and expected_failure(messages, evidence)))
    summary = (f"{report['numPassedTests']} passed; {report['numFailedTests']} failed; "
               f"{report['numPendingTests']} skipped")
    errors = []
    failed = sum(c.status == 'failed' for c in cases)
    if failed and (report['numFailedTests'] != failed or report['numPassedTests'] != 0):
        errors.append('The report totals disagree with the selected failures')
    return cases, summary, errors


def playwright_message(error):
    return ANSI_SGR.sub("", error.get("message") or error.get("stack") or "").replace("\r\n", "\n")


def playwright_assertion(message):
    # A matcher timeout with a comparison is an assertion. A locator or test error without one is not.
    header = PLAYWRIGHT_EXPECT.match(message)
    if not header:
        return False
    body = message[header.end():]
    return bool(EXPECTED.search(body) and RECEIVED.search(body) and not MATCHER_ERROR.search(body))


def playwright_case(name, test):
    results = test["results"]
    if not results:
        return Case(name, "not run", [])
    attempts = [run for run in results if run["status"] != "skipped"]
    if not attempts:
        return Case(name, "skipped", [])
    statuses = {run["status"] for run in attempts}
    status = statuses.pop() if len(statuses) == 1 else "mixed"
    errors = [[playwright_message(error) for error in run.get("errors", [])] for run in attempts]
    # One case can have retries. Every recorded attempt must prove the same result.
    assertion = status == "failed" and all(messages and all(map(playwright_assertion, messages)) for messages in errors)
    return Case(name, status, [message for messages in errors for message in messages], assertion)


def playwright_cases(suite, parents=()):
    for spec in suite.get("specs", []):
        name = " ".join((*parents, spec["title"]))
        for test in spec["tests"]:
            yield playwright_case(name, test)
    for child in suite.get("suites", []):
        yield from playwright_cases(child, (*parents, child["title"]))


def playwright_report(report):
    cases = list(playwright_cases(report))
    counts = Counter(case.status for case in cases)
    summary = "; ".join(f"{counts[status]} {status}" for status in ("passed", "failed", "skipped", "not run"))
    active = [case for case in cases if case.status not in {"skipped", "not run"}]
    errors = [playwright_message(error) for error in report.get("errors", [])]
    return active, summary, errors


def print_report(runner, active, summary, errors, exit_code):
    for case in active:
        print(f"{case.status}: {case.name}")
        for message in case.messages:
            print(first_line(message))
    for message in errors:
        print(first_line(message))
    print(f"{runner} exit {exit_code}; {summary}")


def verdict(active, pattern, status, count, exit_code):
    return (bool(active) and exit_code == EXIT_FOR.get(status) and len(active) == int(count)
            and all(case.status == status and re.search(pattern, case.name) for case in active)
            and (status != "failed" or all(case.assertion for case in active)))


def main(argv):
    # A redirected Windows stream can use cp1252 even when the report is UTF-8.
    for stream in (sys.stdout, sys.stderr):
        stream.reconfigure(encoding="utf-8", errors="backslashreplace")
    os.environ["PYTHONUTF8"] = "1"
    if len(argv) not in (5, 7):
        raise SystemExit(__doc__.strip().splitlines()[-1])
    report, pattern, status, count, exit_code, *evidence = argv
    runner = "Vitest"
    try:
        result = json.loads(Path(report).read_text(encoding="utf-8"))
        if isinstance(result, dict) and "testResults" not in result and "suites" in result:
            runner = "Playwright"
            active, summary, errors = playwright_report(result)
        else:
            active, summary, errors = vitest_report(result, evidence)
        print_report(runner, active, summary, errors, exit_code)
    except (OSError, ValueError, KeyError, TypeError, AttributeError) as error:
        raise SystemExit(f"No {runner} result: {error}") from error

    if evidence and (runner != 'Vitest' or status != 'failed'):
        raise SystemExit('Expected failure evidence needs a failed Vitest selection')
    if errors or not verdict(active, pattern, status, count, exit_code):
        raise SystemExit("The selected cases did not produce the expected verdict")


if __name__ == "__main__":
    main(sys.argv[1:])
