# claude-offload

[Usage](SKILL.md) · [Defaults](workflow.json). Claude CLI resolves `sonnet` and pricing. Both tasks accept `--effort high` (default) or `--effort max` per invocation. No automatic switching.

- `delegate` accepts repeated `--input` files. Describe the desired output in the task. Full results go to `artifact.md`.
- `run` sets `OFFLOAD_RUN_ID` and `OFFLOAD_RUN_DIR` for the child. `--long` raises the timeout from 120 to 1800 seconds. Automatic failure analysis has no tools.
- `status` takes the printed `RUN_ID` in the same project. Add `--full` to `run` or `status` for details.

Explicit inputs reject symlinks, protected paths and detected secrets. Log filtering covers common credentials, private key blocks and ANSI escapes. The provider may receive unfiltered files read by Claude.

Results live in `%TEMP%\ai\YYYYMMDD\claude-offload-<hash>\runs\<runId>\`. Check facts, unknowns and up to five priority locations. `status.json` counts distinct valid references across brief and artifact and lists invalid ones. A valid location alone cannot prove a claim.

Both commands use `scripts/workflow.py` for run locking and status. `scripts/delegate.py` builds the read-only prompt and checks references. Test here with `python -m unittest discover -s tests -v`.
