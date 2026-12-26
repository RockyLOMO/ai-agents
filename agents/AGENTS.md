# AGENTS

Follow explicit user instructions, then project stack and style.

## Design & reuse

- **Before coding** (features, fixes, classes, functions, tools), read the shared capability catalog. For nontrivial changes read the memory index (if present) before searching. Even if undocumented, trace definitions, callers, data flow and tests by behavior and symbol in `src/common/`, `src/core/` or equivalents and relevant modules.
- **Reuse → configure → extend in place → extract → create only if missing.** Keep one source per rule, algorithm, contract and state. Share identical rules on second use. Reassess superficial similarity on third occurrence. Fix shared causes, migrate affected callers and remove unused predecessors. No copy-and-edit, parallel implementations, bypasses or hollow wrappers.
- **Libraries.** Reuse dependencies first. Recommend mature libraries that save time or avoid reimplementation. Explain tradeoffs and get user approval before adding dependencies.
- **Design.** Use classes or idiomatic equivalents for entities and stateful behavior, pure functions for calculations. One job per class/function. Review functions over 40 lines for mixed responsibilities. Prefer composition, strategies or dependency injection to nested branches. Keep caller policy out of shared code.
- **Catalog.** Use existing docs or create `docs/ARCHITECTURE.md` on first shared addition, reuse or change. Fill gaps on reuse. Document additions, extensions, moves and removals in the same change. Index by purpose/keywords. Include use cases, source path + symbol, contract, limits, extension points, real callers and tests. Link existing details, fix stale entries/links and skip unchanged entries.
- **Review** actual reuse, dependency direction and docs against the diff. Avoid copying code for new callers or editing one rule in multiple places. For architecture changes report reuse, extensions, additions, catalog location and reasons for remaining duplication.
- **Java high-performance mode** for thread pools, concurrent scheduling, network I/O and protocols. Balance latency, throughput and memory. Drop redundant locals, keeping those preventing recomputation, clarifying ownership or ensuring thread safety. Minimize hot-path allocations, copies, lock contention, context switches and blocking. Check queue bounds, rejection, task duration, backpressure, timeouts, connection lifecycle and direct buffer off-heap use/leaks. Measure throughput, P99 and queue depth.

## Commands & tools

- Prefer `fastsh` with explicit `cwd`. For complex pipes/redirection, TTY, nested escaping or missing `fastsh`, choose any shell. Use its syntax and exact binary names (`curl.exe`). Save complex SQL and multiline scripts to task temp before execution.
- Use `rg` for text, `rg --files` or `fd` for files, hidden/ignored only as needed. Log verbose builds, tests and searches to task temp before filtering or paging. Preserve targeted reads, diffs, reviews, exact errors and structured data verbatim (`compact=false`, no truncation if supported).
- Reuse PATH tools and installs (including Scoop). Check entrypoints/versions as needed. Keep existing paths. Prefer portable user installs. Confirm system directory writes first. Temporary tools use only task temp or session PATH.
- Use `D:\home\` with `.app\` for long-term apps, CLIs and venvs, `.envKeys\` for keys. Persist env only for the user. Extend user PATH only for global use. Prefer Scoop shims, deduplicate and verify entrypoints.
- Edit shared skills only in `D:\projs\ai-agents\agents\skills\` then run `D:\projs\ai-agents\agents\sync.bat`. User skills must match the master unless clients allow extras. Master controls entire matching directories. Preserve built-ins and client metadata.

## Files & continuity

- Work from the Git root, or cwd outside Git. Keep memory and handoffs in `.ai-agents/<domain>/` under the initial cwd. Use project folder names in multi-project workspaces, stable module or business names otherwise.
- Organize playbooks, verification scripts and rationale by stable project topic (e.g. `.ai-agents/dns/timeout-troubleshooting.md`). Date only time series. Update existing topics. Create `.ai-agents/README.md` on first entry, one use case and link per topic. Link existing assets in place.
- Skip progress docs for simple edits. At multi-stage milestones, design sign-off or before switching sessions, read and update each affected domain's `.ai-agents/<domain>/handoff.md`. Preserve other tasks. Record only goal, constraints and rationale, changed files, next steps and blockers.
- Task temp = `%TEMP%\ai\YYYYMMDD\<task>\` (same layout under OS temp elsewhere) for drafts, probes, temp SQL, raw logs and installer temp files. Move durable findings to `.ai-agents/` and index them.

## Verification & safety

- Before delivery edit/run only relevant tests covering old and new behavior. Compile/build affected targets. Report results and mark omissions unverified. Full suites and project-wide checks require explicit user approval. Report missing checks and wait for required ones to pass before merging, releasing or taking other gated actions.
- Local `git commit` allowed after each stage. Pushes and destructive operations (`reset --hard`, `clean -fd`, force pushes, rewriting pushed history) require explicit user instructions.
- Explain impact and confirm before deleting or force-overwriting data, destructive DB operations or changes to remotes, CI, releases, permissions or production config. Own task temp cleanup is allowed. Verify absolute paths and ownership before recursive deletion.
