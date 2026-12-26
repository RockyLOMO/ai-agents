---
name: claude-offload
description: Offload slow tests or read-only work (tracing, log triage, reviews, drafts) to a cheaper model via local Claude CLI when requested.
---

Handle quick lookups yourself. Keep design, diagnosis, edits, Git, deployment and acceptance with the lead.

From the project root, point `$w` to this skill's `scripts/workflow.py`.

```sh
python "$w" delegate "Check races and cite lines" --input diff.txt
python "$w" run "npm test"
python "$w" status "$runId"
```

Sonnet defaults to `high`. Add `--effort max` to either task for deeper analysis.

- `delegate` uses Read/Grep/Glob only. Keep sensitive data out of scope. Verify `artifact.md` claims, especially `[UNVERIFIED_REF]`.
- `run` executes locally and may change files. Only FAIL sends redacted excerpts. Trust the exit code. Use `--no-analyze` to skip Claude.

[Options and outputs](README.md)
