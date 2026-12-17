# 辅助角色与回传协议

| role | 默认 | complex | 工作内容 |
|---|---|---|---|
| scout | haiku | sonnet | 定位、跨模块调用链 |
| index | haiku | sonnet | 模块/符号/测试映射，复杂架构索引 |
| git | haiku | sonnet | diff、影响范围、提交说明建议（复杂提交优先 git-commit） |
| test-select | haiku | sonnet | 已有测试推荐，复杂覆盖关系 |
| test-analyst | haiku | sonnet | 简单日志归类，复杂失败证据 |
| benchmark | sonnet | sonnet | 多维性能对比和异常说明 |
| research | sonnet | sonnet | 已提供资料的综合研究 |
| review | sonnet | sonnet | 初级/独立风险审查 |
| docs | sonnet | sonnet | 既定事实的完整文档；simple 为 haiku |
| context | haiku | sonnet | 恢复摘要、状态整理 |

`--difficulty auto|simple|complex` 显式控制难度；benchmark/research/review 始终 Sonnet。没有计划/实现角色。模型使用 Claude CLI 已配置的 haiku/sonnet 别名；不调用 Opus。`--task-id ID` 继承任务 Profile，也可显式 `--profile`。auto 时 feature/deep-debug 的 test-select、context、docs 用 Sonnet；bugfix 的这三项用 Haiku。复杂任务 --difficulty complex 直接 Sonnet。结构化 delegate 中 Haiku 明确输出 needsMoreAnalysis:true 时同一调用内升级一次 Sonnet，保持原授权范围；仍不足则 ERROR，不应用不完整文档。CLI 错误不盲重试。

## 数据输入
`delegate --role ROLE --query '明确任务' --authorize [--input 路径 ...] [--repo-read] [--run-id ID]`。输入路径必须项目内相对路径，拒绝 symlink 和部分敏感目录。默认无工具，输入合计 256 KiB，超限报错；不要把大量原文送进 主模型 再复制给 Claude。可用本地命令将 Git diff 或结构化结果写入 .agent-workflow，提供路径即可。只在用户授权整个项目可外发时使用 --repo-read（仅 scout/index/git/test-select/review），工具限制 Read/Grep/Glob，无写入/Bash/MCP。非 OS 沙箱，仍有受管配置与数据外发风险。机密项目不要使用。research 不联网，需提供已下载材料。

## 产物
每个角色完整 Markdown 产物落在 `.agent-workflow/runs/ID/artifact.md`，status.json 记录模型、简报、调用次数、状态。主模型 终端只收短摘要和路径。默认 2400 字节摘要、128 KiB 完整响应上限；超限/格式不合法不应用，按文件/问题拆分。不能把同份 artifact 又整体读入 主模型。索引/context 可保留并按新 diff 增量更新；索引生成和更新由 主模型 调度，不是常驻索引器。应核实版本与当前工作区。

## 文档
`--role docs --target docs/foo.md --apply` 仅允许 docs/ 下的普通 Markdown 或根 README.md / CHANGELOG.md；禁止 AGENTS.md、CLAUDE.md、GEMINI.md、SKILL.md 和其他路径。默认不加 --apply 只落盘供审核；--apply 显式授权本地执行器应用完整 Markdown，而不是让 Claude 获得写工具。现有文档作为输入，并检查生成期间目标哈希未变；避免并发编辑同一文件。Markdown 内容仍需核实，不能把文档生成 PASS 当事实已验证。源码/脚本/配置、计划文档仍由 主模型 编写；不要将 docs 角色用于计划。多文档按文件执行。可用独立 run 并行，但不要同时写同一目标。

CLI 参数参考 https://code.claude.com/docs/en/cli-reference 。需要支持 --restricted（>=2.1.248）及其他安全选项。模型输出不可信；运行器不执行产物里的命令。

## 自适应委托与 Git 提交
优先委托预计需要额外读取大量信息、重复整理或生成长文档的辅助工作；已有充分上下文且直接处理更省时省额时可不委托。确定性操作交程序；尽可能合并独立辅助事项，不能绕开角色权限或验收。正常跳过无需逐项说明，重要失败/降级及缺失验收须说明。

用户授权提交后，主模型验收并显式暂存获准文件。复杂变更且用户授权数据共享时，优先 `git-commit --path 文件 [--path 文件...] --authorize --allow-commit [--query 任务]`；Python 获取暂存 diff，Haiku 或 Sonnet 生成 message。已知小改动可用 `git-commit --path 文件 --allow-commit --message "fix: ..."`，无需 Claude 或外发授权；也可在相同安全约束下直接 Git。统一入口两种模式均检查暂存范围、HEAD/index 和提交结果，记录 messageSource、model、claudeCalls 及 SHA。超大 diff 委托仅发送统计与任务描述；敏感数据或模型失败时拒绝委托提交，不自动改用本地模式。只有已授权提交且确认未提交时才可本地降级；提交阶段异常 VERIFY_REQUIRED 先查历史不得盲重试。没有自动 push、amend、初始提交或合并提交。保留本地 Git hooks 与签名配置，禁止并发写 index。
