---
name: ai-handoff
description: Transfer coding work to a new Codex, ChatGPT, Claude Code, or other agent session. Use when the user asks for a coding handoff, a context summary for continuing work, a next-session prompt, or a saved handoff document. Supports requests such as 生成交接文档、交接一下、换个会话继续、新会话接续、上下文满了精简转移.
---

# AI Handoff

## Purpose

Create compact, durable handoff notes for continuing coding work in a fresh Codex, ChatGPT, Claude Code, or other agent session. Preserve only the facts needed to resume work: goal, repo state, implementation status, decisions, changed files, commands, validation, blockers, risks, and next prompt.

## Default Behavior

When the user asks for a handoff, session summary, context transfer, new-chat continuation, or next-agent prompt:

1. If the user asks to save, persist, write, or generate a file, write the handoff to a content-named file under `docs/ai-handoff/` unless another path is specified.
2. Do not use `docs/ai-handoff.md` as the default target because repeated sessions can overwrite unrelated handoffs.
3. Default file pattern: `docs/ai-handoff/<content-slug>-<YYYYMMDD-HHMM>.md`.
4. If date/time is unavailable, use `docs/ai-handoff/<content-slug>.md`; if that file already exists, append `-2`, `-3`, or another short disambiguator.
5. If the user explicitly asks to update a specific handoff file, update that file. If the user says only "update the handoff", inspect `docs/ai-handoff/` and update the most relevant existing file by topic; if relevance is unclear, create a new content-named file instead of overwriting.
6. If the user does not ask to save a file, produce the handoff in the response using the same structure.
7. Keep the handoff concise but operational. Prefer durable facts over conversation history.
8. Distinguish verified facts from assumptions. Mark uncertain items as `Assumption:` or `Needs verification:`.
9. Do not commit, push, delete, reset, or run destructive commands unless the user explicitly requests it.
10. Never include secrets, tokens, cookies, credentials, private keys, full environment dumps, or sensitive personal data. If such values appear in context, write `[redacted]`.

## File Naming Rules

When choosing `<content-slug>`:

1. Derive it from the actual work being handed off, not from generic words like `handoff`, `summary`, or `session`.
2. Prefer a short ASCII, kebab-case slug of 3 to 8 words, for example:
   - `thread-pool-stability-scan`
   - `feign-cycle-detection`
   - `order-refund-api-refactor`
   - `physical-delete-governance`
   - `nextcloud-file-manager-apk`
3. Include the repo area, feature, bug, migration, or investigation topic when known.
4. Translate Chinese task names into a short English slug when practical. Keep exact Chinese titles inside the handoff body if they matter.
5. Sanitize the slug to lowercase letters, numbers, hyphens, underscores, and dots. Replace spaces and other punctuation with hyphens.
6. Trim repeated hyphens and keep the slug under about 60 characters.
7. If the task is truly generic, use `repo-state` or `<repo-name>-work-in-progress`, still with a timestamp.

Examples:

- User says: `生成交接文档，后面继续治理线程池问题`  
  Use: `docs/ai-handoff/thread-pool-governance-<YYYYMMDD-HHMM>.md`
- User says: `handoff for the Feign circular call scan`  
  Use: `docs/ai-handoff/feign-circular-call-scan-<YYYYMMDD-HHMM>.md`
- User says: `update docs/ai-handoff/order-api-refactor-20260711-1430.md`  
  Update that exact file.

## Context Collection Workflow

Before writing the handoff, inspect enough repository state to avoid stale or misleading notes.

Run safe read-only commands when available:

```bash
git rev-parse --show-toplevel 2>/dev/null
git branch --show-current 2>/dev/null
git status --short
git log --oneline -n 5
git diff --stat
git diff --name-only
```


If the working directory is not a git repository, state that explicitly in the Current State section and reconstruct the changed-file list from the conversation instead of failing silently.

When persistence is requested, also inspect existing handoff files without overwriting them:

```bash
find docs/ai-handoff -maxdepth 1 -type f -name '*.md' 2>/dev/null | sort
```

Then inspect relevant files selectively:

- `AGENTS.md`, `.agents/`, `.codex/`, `README*`, `docs/`, and project planning files.
- Existing files under `docs/ai-handoff/` when updating or continuing related work.
- Build files such as `pom.xml`, `build.gradle`, `package.json`, `pnpm-lock.yaml`, `yarn.lock`, `requirements.txt`, `pyproject.toml`, `go.mod`, or similar.
- Files changed in the working tree, especially files listed by `git diff --name-only` and `git status --short`.
- Test, lint, and run commands documented in project files.

Avoid dumping very large diffs. Summarize important changed hunks and file-level intent. If there are many changed files, group them by feature area.

## Handoff Output Structure

Use this structure unless the user provides a different template. Always fill `Target file` with the actual content-named path when writing to disk.

````markdown
# AI Handoff - <project-or-repo-name>: <task-topic>

Generated: <date/time if known>
Repository: <repo path or name>
Branch: <branch if known>
Target file: docs/ai-handoff/<content-slug>-<YYYYMMDD-HHMM>.md
Related: <optional path to a previous related handoff, if any>

## 1. Goal
<What the user is trying to accomplish. Include the business/product goal and coding task goal.>

## 2. Current State
<What exists now. Include repo cleanliness, current branch, relevant implementation status, and whether work is complete/partial.>

## 3. Work Completed This Session
<Concrete completed changes. Prefer bullets grouped by area.>

## 4. Durable Decisions
<Decisions that should not be re-litigated without reason. Include the reason/constraint behind each decision.>

## 5. Relevant Files
- `<path>` - <why it matters, current status, and any important notes>

## 6. Commands Run and Results
- `<command>` - <result summary, pass/fail, important output>

## 7. Validation Status
<Tests/lints/builds run, not run, blocked, or recommended. Be explicit.>

## 8. Known Issues and Blockers
<Unfixed issues, failing tests, open questions, missing dependencies, unclear requirements.>

## 9. Risks and Assumptions
<Risks, compatibility concerns, migration concerns, hidden coupling, performance/security concerns, assumptions that need confirmation.>

## 10. Next Steps
1. <most important next action>
2. <next action>
3. <next action>

## 11. Ready-to-Paste Prompt for Next Session
```text
You are continuing work in repo `<repo>`, branch `<branch>`.
First read `<actual handoff file path>` and any relevant `AGENTS.md` instructions.
Goal: <one-sentence goal>.
Current state: <one-to-three sentence status>.
Next task: <specific next action>.
Constraints: <important constraints>.
Before editing, inspect current git status and relevant files; do not assume the handoff is perfectly up to date.
```
````

## Update Rules for Existing Handoffs

When updating an existing handoff:

1. Read the existing file first.
2. Merge new verified facts into the correct sections.
3. Remove stale or contradicted instructions instead of appending a second summary below the old one.
4. Preserve useful historical context only when it affects future implementation decisions.
5. Update `Generated`, `Branch`, `Target file`, command results, validation status, blockers, risks, and next prompt.
6. If the update changes the task topic substantially, create a new content-named handoff file and mention the older file as related context.

## Quality Rules

- Make the handoff useful to an agent that cannot see the previous conversation.
- Preserve exact file paths, commands, branch names, errors, and TODO identifiers when known.
- Include why a decision was made, not only what was decided.
- Prefer `not run` over vague phrases like `should pass` when validation has not actually been executed.
- For partial work, explicitly state what is done, what remains, and where to continue.
- Keep the next prompt short enough to paste directly into a new Codex/ChatGPT/Claude Code session.
- When writing a file, briefly report the saved path and the top remaining next step in the final response.

## Common Invocation Examples

Use this skill for prompts like:

- `$ai-handoff 生成交接文档，后面继续治理线程池问题。`
- `$ai-handoff 生成 docs/ai-handoff/feign-circular-call-scan-20260711-1430.md，方便我新开 Codex 会话继续写代码。`
- `$ai-handoff summarize the current repo state and create a next-session prompt.`
- `$ai-handoff update the handoff after these code changes; include commands run and remaining tests.`
- `我要换到 Claude Code，生成一个交接文档和下一轮 prompt。`
