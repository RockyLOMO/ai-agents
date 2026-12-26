# claude-offload

[Usage](SKILL.md) · [Defaults](scripts/workflow.py). Claude CLI resolves `sonnet` and pricing. No automatic model or effort switching.

- `delegate` accepts repeated `--input` files. Describe the desired output in the task. See `artifact.md` for the full result.
- `run` uses PowerShell on Windows and Bash elsewhere. `--timeout` sets seconds (default 120). Keep `output.log` on failure or when the timeout is at least 1800 seconds. The child receives `OFFLOAD_RUN_ID` and `OFFLOAD_RUN_DIR`. Failure analysis has no tools. See `report.txt` for evidence.
- `status` takes the printed `RUN_ID` in the same project. Open `status.json` under `runDir` for details. `claudeCalls` counts CLI launches, not API requests.

Explicit inputs reject symlinks, protected paths and detected secrets. Log filtering covers common credentials, private key blocks and ANSI escapes. The provider may receive unfiltered files read by Claude.

Results live in `%TEMP%\ai\YYYYMMDD\claude-offload-<hash>\runs\<runId>\`. Verify facts, unknowns and up to five priority locations. `scripts/delegate.py` checks distinct references across both outputs. Valid locations alone cannot prove claims.

Test here with `python -m unittest discover -s tests -v`.
