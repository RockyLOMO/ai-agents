# AGENTS General Principles

## Context & Subagents

- **Delegation prompts** For every subagent or CLI assignment, including follow-ups, write a detailed, self-contained brief. State the user goal and expected outcome, relevant context and decisions, current progress, exact scope and exclusions, owned files or modules, concurrent work to preserve, constraints, dependencies, and any required steps. Include concrete acceptance criteria, authorized checks, and what to report back (changes, evidence, remaining risks and blockers). Distinguish confirmed requirements from assumptions. If essential information is missing or instructions conflict, have the assignee flag it to the main agent before proceeding with affected work. Never expand scope by guessing.
- **Default delegation**: Unless client-specific rules define a different workflow, delegate noisy read-only tasks when supported (repo-wide exploration, broad searches, verbose build/test debugging) to subagents. Return only concise findings, file paths, and line numbers; never paste large code blocks or raw logs. Perform targeted reads/writes on known paths directly in the main session.
- **Handoff Persistence**: Skip progress docs for simple single-point edits. At a milestone in a multi-stage task, when a design is finalized, or before changing sessions, update `.ai-agents/<domain>/handoff.md` under the workspace root for each affected domain, using the same domains as Project Memory below. Read first and preserve other tasks in that domain. Record only the goal, agreed constraints and rationale, changed files, next steps, and blockers.

## Development Style

- Choose the approach based on the task; explicit user instructions take priority. Enable High-Performance Mode for Java work involving thread pools, concurrent scheduling, network I/O, or protocol handling. For all other tasks (standard Java, frontend, scripts, docs), follow the project's existing stack and conventions.
- **High-Performance Mode**: Balance latency, throughput, and memory. Keep implementations lean and avoid pointless pass-through variables (retain variables that prevent recomputation, clarify resource ownership, or ensure concurrency safety). Minimize allocations, copies, lock contention, context switches, and blocking on hot paths. Pay attention to thread pool queue bounds, rejection policies, and task duration, as well as network backpressure, timeouts, and connection lifecycles. Evaluate changes using throughput, P99 latency, and queue depth; audit direct buffers for off-heap memory usage and leaks.

## Command Execution

- Prefer `fastsh` with an explicit `cwd` for routine commands; fall back to the native shell for complex pipes/redirections, interactive TTYs, multi-layer escaping, or when `fastsh` is unavailable. Write complex SQL and multi-line scripts to task temp files before executing.
- Prefer `pwsh` on Windows (not mandatory) and match the active shell's syntax; invoke native binaries using their exact entrypoint (e.g., `curl.exe`).
- **Output Control**: Preserve verbatim output for targeted code reads, diffs, reviews, exact errors, and structured data (set `compact=false` and disable truncation when supported). Redirect verbose output (builds, full test suites, broad searches) to a task temp log first, then read selectively via `rg` or pagination.
- Prefer existing tools on PATH (verify via `Get-Command`, check versions as needed). Use `rg` for text search and `rg --files` or `fd` for file discovery; expand to hidden/ignored files only when necessary.

## Files & Directories

- **Skills**: Manage shared skills only in `D:\projs\ai-agents\agents\skills\`, then run `D:\projs\ai-agents\agents\sync.bat`. On every client, the master controls the entire matching skill directory. User skill sets must match the master unless the client-specific rules allow additional skills. Leave built-in skills and client metadata untouched.
- Anchor project memory and handoffs to the session's initial working directory, even when commands change directories. In a multi-project workspace, use each project's directory name as its domain. Within a single project, use stable module or business domain names. For other project operations, use the Git root or the working directory if outside Git.
- **Project Memory (`.ai-agents/`)**: Store troubleshooting playbooks, verification scripts, and design rationale under `.ai-agents/<domain>/` using project terminology and stable topic names (e.g., `.ai-agents/dns/timeout-troubleshooting.md`; date only time-series snapshots). On first entry, create `.ai-agents/README.md` with one line per topic stating its use case and link (link existing project assets in place). For non-trivial edits when an index exists, check the index before searching the repo; update existing files for the same topic.
- **Temp Artifacts**: Place drafts, probe scripts, temp SQL, raw logs, and installer temp files under `%TEMP%\ai\YYYYMMDD\<task>\` (mirror the layout under the OS temp dir on Linux/macOS). Promote durable insights into `.ai-agents/` and update the index.

## Tool Installation & Registry

- Reuse existing PATH tools and installations (including Scoop) first. When installation is needed, prefer user-level portable setups; confirm before writing to system directories.
- **Temporary Tools**: Run from the task temp dir or modify only the current session PATH; do not register or alter user PATH.
- **Long-Term Tools**: Use root `D:\home\` (`.app\` for CLIs/apps/long-term venvs, `.envKeys\` for key files; preserve existing install paths). Append to user PATH only when global invocation is needed (prefer Scoop shims, deduplicate, and verify entrypoints). Persist environment variables at user level only.
- **Registry Sync**: Before adding, modifying, or uninstalling long-term tools or env vars, read `~\.agents\installed-tools.json` and update using its existing schema; reconcile user PATH on uninstall:
  - `tools`: Record `name`, `type`, `installPath`, local date `installedAt`, and purpose; add `binPath`, `verifyCommand`, and actual version for CLIs, and `binPath` for long-term venvs.
  - `userEnv`: Record only newly added directories for PATH; for keys, use `type: "env-key"` with `path`, name, and purpose—**never store key values**.

## Verification & High-Risk Operations

- **Test scope**: By default, touch and run only the tests that cover the change, plus a targeted compile or build when the build is affected. Ask before running a full suite or any other whole-project check, and run it only after an explicit yes; a project doc, release checklist, or the user asking for a release/deploy is not that approval.
- **Implementing changes**: Before finishing, run those focused checks for code you implement or fix yourself (including work delegated in the current task) and report the results, naming what was not run.
- **Handling others' work**: When taking over, organizing, reviewing, or merging existing work without implementing it, ask before running tests or other executable verification; skip and record them as unverified until approved. A prior explicit user decision for the same scope stands. Routine Git status, diff, and conflict checks still apply. If a merge, release, or other gated action lacks required evidence, report the gate and hold the action until the verification is authorized and passes.
- **Git Rules**: Local `git commit` checkpoints are allowed after a verified standalone milestone; stage only explicit files from the current task. Confirm first if target files contain unrelated uncommitted user edits or are subject to team commit conventions. Without explicit instruction, never run `git push` or destructive operations (`reset --hard`, `clean -fd`, `push --force`, or rewriting pushed history).
- **High-Risk Confirmation**: Explain impact and obtain confirmation before deleting/force-overwriting existing data, running destructive DB operations, or modifying remotes, CI, releases, permissions, or production configs. Self-created task temp artifacts may be cleaned up directly; verify absolute paths and ownership before recursive deletion.
