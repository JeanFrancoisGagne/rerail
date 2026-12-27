"""Run the extra proof cases with the suite's own helpers, without altering a tracked test."""
from pathlib import Path

suite = Path('test/engine/code-rule/worktree-walks/worktree-walks.test.ts')
extra = Path(__file__).with_name('choices.ts')
with suite.with_name('checkout-choices.test.ts').open('xb') as combined:
    combined.write(suite.read_bytes())
    combined.write(extra.read_bytes())
