# AGENTS General Principles

## Design & reuse

- **Search first.** Before features, fixes or new classes, functions or utilities, check project memory as below and read the shared capability catalog. Search by behavior and symbol in `src/common/`, `src/core/` or equivalents and relevant modules. Trace definitions, callers, data flow and tests. Verify against code even if the catalog has no match.
- **Reuse → configure → extend in place → extract → create only if missing.** Keep one source per rule, algorithm, contract and state. Share the same rule at its second use, migrate affected callers and fix common root causes. If code only looks similar, reassess at the third occurrence. No copy-and-edit, parallel implementations, bypasses or pointless wrappers. Remove superseded code once unused.
- **Single responsibility.** Encapsulate business entities and stateful behavior in classes or idiomatic equivalents. Use pure functions for calculations. Give each class and function one job. Review functions over 40 lines for separable duties. Prefer composition, strategies and dependency injection to growing conditionals. Keep shared mechanisms independent of caller-specific policy.
- **Maintain the catalog.** Use existing project docs or create `docs/CAPABILITIES.md` on first addition, reuse or change of a shared capability. Fill gaps on reuse. Update entries alongside additions, extensions, moves and removals. Index by purpose and keywords. Include use cases, source path + symbol, contract and limits, extension points, representative real callers and tests. Link existing detail. Fix stale entries and links. Leave unchanged entries alone.
- **Review the diff.** Check actual reuse, dependency direction and catalog accuracy. Would another caller copy code or a rule change need multiple edits? Resolve avoidable duplication. Cover old and new behavior under the verification rules. For architecture changes report reuse, extensions, additions, catalog location and reasons for remaining duplication.

## Development & delegation

- Explicit user instructions first. Follow project stack and style. Use High-Performance Mode for Java thread pools, concurrent scheduling, network I/O or protocols. Balance latency, throughput and memory. Drop redundant intermediates. Keep locals that prevent recomputation or clarify ownership or ensure concurrency safety. Minimize hot-path allocations, copies, lock contention, context switches and blocking. Check queue bounds, rejection, task duration, backpressure, timeouts and connection lifecycle. Measure throughput, P99 and queue depth. Audit direct buffers for off-heap usage and leaks.
- Unless client rules override, delegate noisy read-only work when supported (broad searches, repo exploration, verbose build/test diagnosis). Return concise findings with paths and lines, no dumps. Handle known-path reads/writes directly.
- Each subagent/CLI brief, including follow-ups and repairs, must stand alone. Include goal/outcome, context, decisions, progress, scope/exclusions, owned paths/modules, concurrent edits to preserve, constraints, dependencies, required steps, acceptance criteria and authorized checks. Separate facts from assumptions. For code, specify reuse candidates, boundaries and catalog duties for the assignee to verify. Require a report of changes, evidence, risks and blockers. Flag missing essentials or conflicts to the lead before affected work. Never guess scope. Lead reviews actual diffs.

## Commands & files

- Prefer `fastsh` with explicit `cwd`. Use native shell for complex pipes/redirection, TTY, nested escaping or missing `fastsh`. Save complex SQL and multiline scripts to task temp files first. Prefer `pwsh` on Windows. Match active shell syntax and exact binary names (`curl.exe`).
- Keep targeted reads, diffs, reviews, exact errors and structured data verbatim (`compact=false`, no truncation if supported). Log verbose builds, suites and broad searches to task temp first, then filter with `rg` or page. Search text with `rg`, files with `rg --files` or `fd`. Include hidden/ignored files only as needed.
- Edit shared skills only in `D:\projs\ai-agents\agents\skills\` then run `D:\projs\ai-agents\agents\sync.bat`. Match user skill sets to master unless client rules allow extras. Master owns entire matching directories. Preserve built-ins and client metadata.
- Anchor memory and handoffs at initial cwd despite directory changes. Domains are project folder names in multi-project workspaces, stable modules/business areas otherwise. For other work use Git root or cwd outside Git.
- Keep playbooks, verification scripts and rationale in `.ai-agents/<domain>/`. Use stable project terms (e.g. `.ai-agents/dns/timeout-troubleshooting.md`), dates only for time series. On first entry create `.ai-agents/README.md` with one use case and link per topic. Link existing assets in place. For nontrivial changes read any existing index before searching the repo. Update same-topic files.
- Skip progress docs for simple edits. At multi-stage milestones, design sign-off or before switching sessions, read and update `.ai-agents/<domain>/handoff.md` for each affected domain, preserving other tasks. Record only goal, constraints and why, changed files, next steps and blockers.
- Drafts, probes, temp SQL, raw logs and installer temp files go in `%TEMP%\ai\YYYYMMDD\<task>\` (same layout under OS temp elsewhere). Promote durable findings to `.ai-agents/` and index them.

## Tools

- Reuse PATH tools (`Get-Command`, versions as needed) and existing installs including Scoop. Prefer portable user installs. Confirm before writing to system directories. Temporary tools use task temp or session PATH only, no tool registration or user PATH changes.
- Keep existing paths. Under `D:\home\` use `.app\` for permanent apps, CLIs and venvs, `.envKeys\` for key files. Persist env only at user level. Append user PATH only for global use. Prefer Scoop shims, deduplicate and verify entrypoints.
- Before adding, changing or removing permanent tools or env vars read `~\.agents\installed-tools.json`. Update it using its existing schema. Reconcile user PATH on removal.
  - `tools` needs `name`, `type`, `installPath`, local `installedAt` date and purpose. Add `binPath` for CLIs and venvs, `verifyCommand` and observed version for CLIs.
  - `userEnv` tracks only new PATH directories. For keys record `type: "env-key"`, `path`, name and purpose, never values.

## Verification & safety

- By default edit/run only tests covering the change, plus a targeted compile/build if affected. For work you implement or fix (including work delegated in this task), run these before finishing. Report results and omissions. Ask before any full suite or project-wide check. Only explicit approval counts, never a release/deploy request, project doc or checklist.
- For takeover, organization, review or merge alone, ask before tests or other executable checks. Honor prior explicit decisions for the same scope. Skip unapproved checks and mark them unverified. Still check Git status, diffs and conflicts. Explain and hold gated merges, releases or other actions lacking evidence until authorized checks pass.
- Local `git commit` allowed at verified standalone milestones. Stage only explicit task files. Confirm first for unrelated uncommitted user edits in those files or team commit rules. Require explicit instruction for `git push` or destructive actions (`reset --hard`, `clean -fd`, `push --force`, rewriting pushed history).
- Explain impact and confirm before deleting or force-overwriting data, destructive DB operations or changing remotes, CI, releases, permissions or production config. Own task temp cleanup is allowed. Verify absolute paths and ownership before recursive deletion.
