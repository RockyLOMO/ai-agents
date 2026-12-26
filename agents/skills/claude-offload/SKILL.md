---
name: claude-offload
description: Use when asked to offload time-consuming tests, log triage, code tracing, diff reviews or docs to a lower-cost model via the local Claude CLI.
---

# Claude CLI offload

Handle quick lookups directly. Keep design, diagnosis, edits, Git, deployment and acceptance with the lead.

- Run from the project root. Set `$SKILL` to this directory. No permission flags are needed.
- All four roles have read-only project tools (Read, Grep, Glob). The CLI may send retrieved text to the configured model (`sonnet`, high effort). Keep secrets and sensitive data out of scope. The helper cannot run commands or write project files. Review drafts in `artifact.md`.
- Python runs the requested test command locally. It may have side effects. Only failures trigger automatic analysis of redacted excerpts. Trust the exit code over the summary.
- Check evidence, unknowns and up to five priority locations. Verify `[UNVERIFIED_REF]` claims against the source.

```powershell
$w = Join-Path $SKILL 'scripts/workflow.py'
python $w run --cmd "npm test -- tests/example.test.js"
python $w delegate --role scout --query "Trace X and its tests"
python $w delegate --role test-analyst --input logs/test.log --query "Group failures"
python $w delegate --role review --input diff.txt --query "Check races and edge cases"
python $w delegate --role docs --query "Draft a handoff with evidence"
python $w status $runId
```
