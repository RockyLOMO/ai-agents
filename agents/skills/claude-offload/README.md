# claude-offload

See [SKILL.md](SKILL.md) for commands and [workflow.json](workflow.json) for defaults. The local Claude CLI uses the `sonnet` alias at `high` effort without automatic model switching or escalation.

| Entry | Inputs and permissions |
|---|---|
| `run` | Python executes the command locally. Only `FAIL` with `--analyze` sends redacted excerpts. The model cannot change the verdict. |
| `scout`, `review` | Explicit inputs. Optional `--repo-read` enables Read, Grep and Glob. |
| `test-analyst` | Supplied logs only. No tools. |
| `docs` | Supplied material and existing target text only. No tools. With `--target` and `--apply`, Python rechecks the target hash before writing a root README.md or CHANGELOG.md, or non-instruction, non-plan Markdown under docs. |

`delegate` checks file existence and line bounds for recognized `path:line` and `path:start-end` references. Invalid references appear in the brief and status. Valid locations alone cannot establish correctness.

The runner rejects symlinks and protected paths under .git, .claude and .gemini for explicit files. It filters common secrets, tokens, private key blocks and ANSI sequences. Raw logs stay local. Confirm repository read scope separately.

Results live under `%TEMP%\ai\YYYYMMDD\claude-offload-<hash>\runs\<runId>\`. Query older runs from their original project. Run `python -m unittest discover -s tests -v` here for self-tests.
