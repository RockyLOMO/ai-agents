---
name: claude-offload
description: Offload slow tests, log triage, code tracing, diff reviews or drafts to a cheaper model via local Claude CLI when requested.
---

Handle quick lookups yourself. Keep design, diagnosis, edits, Git, deployment and acceptance with the lead.

From the project root, set `$w` to this skill's `scripts/workflow.py`.

```sh
python "$w" delegate --role review --query "Check races" --input diff.txt
python "$w" run --cmd "npm test -- tests/example.test.js"
python "$w" status "$runId"
```

- `delegate` uses Read/Grep/Glob only. Choose `scout` for callers and tests, `test-analyst` for failures, `review` for risks or `docs` for drafts. The provider may receive unfiltered source. Exclude sensitive data.
- `run` executes locally and may change files. Only FAIL sends redacted excerpts. Use `--no-analyze` to stay local. Trust the exit code.
- Verify claims in `artifact.md`, especially `[UNVERIFIED_REF]`. See [options and outputs](README.md).
