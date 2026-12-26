# claude-offload

[Usage](SKILL.md) · [Defaults](workflow.json). Claude CLI resolves `sonnet` (high effort) and pricing. No automatic escalation.

- `delegate` accepts repeated `--input` files. Only `docs` accepts `--target` as context for a complete draft. It never overwrites the target.
- `run` sets `OFFLOAD_RUN_ID` and `OFFLOAD_RUN_DIR` for the child. `--long` raises the timeout from 120 to 1800 seconds. Automatic failure analysis has no tools.
- `status` takes the printed `RUN_ID` in the same project. Add `--full` to `run` or `status` for details.

Explicit inputs reject symlinks, protected paths and detected secrets. Log filtering covers common credentials, private key blocks and ANSI escapes. CLI reads bypass this filter.

Results live in `%TEMP%\ai\YYYYMMDD\claude-offload-<hash>\runs\<runId>\`. Check facts, unknowns and up to five priority locations. `status.json` counts distinct valid references across brief and draft and lists invalid ones. A valid location alone cannot prove a claim.

Both commands use `scripts/workflow.py` for run locking and status. `scripts/delegate.py` defines roles and checks references. Test here with `python -m unittest discover -s tests -v`.
