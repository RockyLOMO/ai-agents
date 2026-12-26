---
name: claude-offload
description: Use when explicitly asked to offload routine work to a lower-cost model via the local Claude CLI, including test runs, log triage, code tracing, large diff reviews and documentation.
---

# Claude CLI offload

Keep design, root-cause decisions, source, test and configuration edits, Git, deployment and acceptance with the lead. Handle one or two targeted reads directly.

- Confirm what may leave the machine. Exclude credentials, private keys and sensitive data. The helper has no write tools. The local CLI maps `sonnet` to the actual model and cost. Default effort is `high`.
- Run from the project root with `$SKILL` set to this directory. Python runs approved tests and owns the exit code and verdict. Add `--analyze` only with permission to share redacted failure excerpts. Use `--long` for long tests and `--full` for full reports or status.
- Use `--authorize` for every delegation. Only `scout` and `review` may use `--repo-read`. Stage documents by default. Add `--apply` only with approval to write the named target.
- Check evidence, `UNKNOWN` items and up to five priority locations. Check `status.json` for invalid references. Verify claims tagged `[UNVERIFIED_REF]` before use.

```powershell
$w = Join-Path $SKILL 'scripts/workflow.py'
python $w run --cmd "npm test -- tests/example.test.js"
python $w delegate --authorize --role scout --repo-read --query "Trace X, callers and tests"
python $w delegate --authorize --role test-analyst --input logs/test.log --query "Group failures and find the first exception"
python $w delegate --authorize --role review --input diff.txt --repo-read --query "Check races and edge cases"
python $w delegate --authorize --role docs --input docs/spec.md --target docs/out.md --query "Document confirmed facts"
python $w status $runId  # Set $runId to the returned RUN_ID
```
