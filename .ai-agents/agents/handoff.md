# agents 交接

- 目标：以仓库内的 `agents/` 为主版，分发 Claude Code、agy、Grok、Codex、TRAE 国内版、WorkBuddy 国内版与国际版。
- 约束与理由：交接按工作目录下的领域隔离。以此仓库为工作目录时使用本文件。用户目录接收规则、按需文档和技能。`agents/sync-skills.ps1` 按主库整目录更新同名技能，仅 Claude Code CLI 可额外保留独有用户技能。保留内置技能及客户端配置元数据。
- 已改文件：从用户目录导入规则、技能、工具清单与安装说明，更新 `agents/AGENTS.md`、`agents/AGENTS-zh.md`、`agents/sync.bat`、`.gitignore` 和交接索引。已移出用户目录的同步脚本和路径配置。Claude 专属规则位于 `~/.claude/rules/no-claude-attribution.md`。
- 按需文档：`agents/guides/` 中的 `java-perf.md`、`tools.md`、`skills.md` 三个英文文件统一分发到 `~/.agents/guides/`，各端按通用规则中的触发条件读取。增删文件时同步调整双语规则和 `sync.bat` 的 `GUIDES` 清单。
- 中文查阅：`agents/AGENTS-zh.md`、`agents/guides/*-zh.md` 和 `agents/reference/claude-offload-zh.md` 仅保留在仓库。两种同步模式均不分发这些文件，也不删除旧的本地中文副本。`claude-offload` 的英文说明和运行时提示在 `agents/skills/claude-offload/`，中文参考放在技能目录外。
- 委派使用 `claude-offload`。`delegate` 接收只读任务，`run` 本地执行测试并仅在失败时分析脱敏摘录。两者默认 `sonnet` 和 `high`，可按次传 `--effort max`。`status` 按当前项目和自动生成的 ID 查摘要，详情见运行目录。完整同步时 Claude Code 只归档与旧主库完全匹配的旧版，保留有本地改动的副本并提示。
- 待办：在 Windows 仓库内运行 `agents\sync.bat --rules-only` 更新规则及按需文档。技能变更时运行 `agents\sync.bat` 完整同步。
- 12 项单测、模拟 CLI 和分发检查通过。Windows 实机同步和真实 Claude CLI 尚待验证。
