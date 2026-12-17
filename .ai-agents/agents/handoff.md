# agents 交接

- 目标：以仓库内的 `agents/` 为主版，分发 Claude Code、agy、Grok、Codex、TRAE 国内版、WorkBuddy 国内版与国际版。
- 约束与理由：交接按工作目录下的领域隔离。以此仓库为工作目录时使用本文件。用户目录只接收规则和技能。`agents/sync-skills.ps1` 按主库整目录更新同名技能，仅 Claude Code CLI 可额外保留独有用户技能。保留内置技能及客户端配置元数据。
- 已改文件：从用户目录导入规则、技能、工具清单与安装说明，更新 `agents/AGENTS.md`、`agents/AGENTS-zh.md`、`agents/sync.bat`、`.gitignore` 和交接索引。已移出用户目录的同步脚本和路径配置。Claude 专属规则位于 `~/.claude/rules/no-claude-attribution.md`。
- 待办：修改规则或技能后只运行仓库内的 `agents/sync.bat`。
- 阻塞点：无。七端规则和每端 266 个技能文件哈希已核对，未逐端验证会话加载。
