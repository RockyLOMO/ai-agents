## Antigravity workflow

- Keep the main model for planning, root-cause analysis, code/config edits, Git and final acceptance. Honor required remote/CI gates (e.g. TestHub). In every project, route all local tests (unit, integration, E2E), targeted build/test checks, verbose test-log triage and failure summaries through the local Claude CLI. Report CLI or `sonnet` unavailability to the user before falling back.
- From the project directory, pipe a self-contained UTF-8 brief with exact authorized commands, working directory, acceptance checks and temp log path under `%TEMP%\ai\YYYYMMDD\<task>\`. Omit secrets and credentials. Stdin avoids shell quoting and the 3s wait.

```powershell
$OutputEncoding = [Text.UTF8Encoding]::new($false); $brief | claude -p --model "sonnet" --effort high --no-session-persistence --disallowedTools Edit,Write,NotebookEdit
```

- Restrict the CLI to authorized commands and read-only source/log inspection under shared verification rules. No scope expansion, source/config edits, Git writes or destructive commands.
- Require exact commands, exit codes, PASS/FAIL counts, failing test names, key errors (≤20 lines) and raw log paths in a concise structured report.
