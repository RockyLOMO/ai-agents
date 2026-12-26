# agents 交接

- 目标：以仓库内的 `agents/` 为主版，分发 Claude Code、agy、Grok、Codex、TRAE 国内版、WorkBuddy 国内版与国际版。
- 约束与理由：交接按工作目录下的领域隔离。以此仓库为工作目录时使用本文件。用户目录接收规则、按需文档和技能。`agents/sync-skills.ps1` 按主库整目录更新同名技能，仅 Claude Code CLI 可额外保留独有用户技能。保留内置技能及客户端配置元数据。
- 已改文件：从用户目录导入规则、技能、工具清单与安装说明，更新 `agents/AGENTS.md`、`agents/AGENTS-zh.md`、`agents/sync.bat`、`.gitignore` 和交接索引。已移出用户目录的同步脚本和路径配置。Claude 专属规则位于 `~/.claude/rules/no-claude-attribution.md`。
- 按需文档：`agents/guides/` 中的 `java-perf.md`、`tools.md`、`skills.md` 统一分发到 `~/.agents/guides/`，各端按通用规则中的触发条件读取。增删文件时同步调整双语规则和 `sync.bat` 的 `GUIDES` 清单。
- 待办：在 Windows 仓库内运行 `agents\sync.bat --rules-only` 更新规则及按需文档。技能变更时运行 `agents\sync.bat` 完整同步。
- 阻塞点：无。先前已核对七端规则和每端 266 个技能文件哈希。此次按需分发尚待 Windows 实机和各端会话验证。
