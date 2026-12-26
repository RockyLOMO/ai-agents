# claude-offload

Use the [examples](SKILL.md) from the project root. [workflow.json](workflow.json) defaults to `sonnet` at high effort. The local Claude CLI determines the underlying model and cost. There is no automatic escalation.

| Command | Default | Optional control |
|---|---|---|
| `delegate` | All roles get Read, Grep and Glob. The provider may receive retrieved project content. | None. |
| `delegate --role docs` | Save a draft in the run directory. Never update the project. | `--target` supplies context for a full draft. |
| `run` | Execute locally. Only FAIL sends redacted excerpts for a tool-free summary. Python owns the result. The child receives `OFFLOAD_RUN_ID` and `OFFLOAD_RUN_DIR`. | `--no-analyze` skips the model. `--long` changes the timeout from 120 to 1800 seconds. |
| `status` | Use the printed RUN_ID from the same project. | `--full` expands status or the run report. |

Do not pass secrets. Explicit inputs reject symlinks, protected paths and detected secrets. Log filtering covers common credentials, private key blocks and ANSI sequences. Files read by the CLI do not pass through this filter.

Check `status.json` for invalid path or line references. Valid locations alone cannot prove a claim. Results live in `%TEMP%\ai\YYYYMMDD\claude-offload-<hash>\runs\<runId>\`. Test from this directory with `python -m unittest discover -s tests -v`.
