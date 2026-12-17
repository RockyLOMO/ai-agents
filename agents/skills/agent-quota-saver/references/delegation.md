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
`delegate --role ROLE --query '明确任务' --authorize [--input 路径 ...] [--repo-read] [--run-id ID]`。输入接受项目内相对路径，或本项目运行目录 `runDir` 内直接文件的绝对路径。拒绝 symlink 和部分敏感目录。默认无工具，输入合计 256 KiB，超限报错；不要把大量原文送进主模型再复制给 Claude。只在用户授权整个项目可外发时使用 --repo-read（仅 scout/index/git/test-select/review），工具限制 Read/Grep/Glob，无写入/Bash/MCP。非 OS 沙箱，仍有受管配置与数据外发风险。机密项目不要使用。research 不联网，需提供已下载材料。

## 产物
每个角色完整 Markdown 产物落在 `runDir/artifact.md`，终端输出绝对路径。`status.json` 记录模型、简报、调用次数、状态、`sessionId`/`sessionIds` 和 `cwd`。`cwd` 是主模型启动 `workflow.py` 时的工作目录。每次调用使用新的 `--session-id`，会话保留在该目录对应的 Claude 项目下。默认 2400 字节摘要、128 KiB 完整响应上限；超限/格式不合法不应用，按文件/问题拆分。不能把同份 artifact 又整体读入主模型。索引/context 可保留并按新 diff 增量更新；索引生成和更新由主模型调度。应核实版本与当前工作区。

## 文档
`--role docs --target docs/foo.md --apply` 仅允许 docs/ 下的普通 Markdown 或根 README.md / CHANGELOG.md；禁止 AGENTS.md、CLAUDE.md、GEMINI.md、SKILL.md 和其他路径。默认不加 --apply 只落盘供审核；--apply 显式授权本地执行器应用完整 Markdown，而不是让 Claude 获得写工具。现有文档作为输入，并检查生成期间目标哈希未变；避免并发编辑同一文件。Markdown 内容仍需核实，不能把文档生成 PASS 当事实已验证。源码/脚本/配置、计划文档仍由 主模型 编写；不要将 docs 角色用于计划。多文档按文件执行。可用独立 run 并行，但不要同时写同一目标。

思考档位由 Claude CLI 从本机 `~/.claude/settings.json` 加载。网关、凭据和模型映射遵循 Claude Code 的本机配置，runner 用 `--model` 选择角色对应的别名，用 `--tools`、`--strict-mcp-config`、`--permission-mode dontAsk` 和 `--disable-slash-commands` 控制工具权限。模型输出只作为数据处理。 [Claude CLI 参数](https://code.claude.com/docs/en/cli-reference)

## CLI 失败排查

- `haiku` 和 `sonnet` 使用本机 Claude Code 的模型映射。第三方自定义 ID（包括带 `[1m]` 的 ID）可能触发 stderr 的 `[claude-code:unrecognized_model]`，CLI 仍可正常调用网关并生成结果。以 runner 退出码及 Claude JSON 结果为准。
- runner 消费 Claude CLI 的流式事件。收到生成片段、工具结果或模型回复时重新计时，只在连续无进展时返回 `idle timeout`。`claude.sonnetTimeoutSeconds`（默认 600 秒）、`claude.haikuTimeoutSeconds`（默认 180 秒）及兼容入口的超时字段均为连续空闲秒数。若网关长时间缓冲，客户端无法观测缓冲期间的推理进度。
- `status ID` 返回 [下一步动作](testing.md#恢复)。Claude 启动时即记录会话 ID，收到流式进展后更新 `lastProgressAt`。完成后可查 CLI 退出码 `claudeExitCode`、状态 `claudeResultSubtype` 和轮数 `claudeTurns`。侦察逐项限定模块、符号或调用链，按项返回证据。
- 委托失败时，主模型先从 `status ID --full`、CLI 输出和已有会话日志取证，再将完整可用的脱敏错误正文、失败阶段、runner/CLI 退出码、模型、时间、run ID、session ID 和证据位置记到本轮运行目录或任务记录；缺失字段注明未知。最终简报引用关键原因及记录位置。

## 自适应委托与 Git 提交
在主模型开始大范围阅读或重复整理前，优先评估已授权的外围事项。用本机 Claude CLI 调用配置的第三方模型。在同一业务节点，将同角色、同授权范围的事项列到一个 `--query`，逐项写明输入与预期证据。不同角色按各自权限安排，可纳入现有流水线，或在宿主支持后台命令时集中启动、整批收结果。主模型保留计划、核心判断、代码和验收，并利用等待时间推进无依赖的工作。正常跳过可省略，重要失败、降级及缺失验收须说明。

用户授权提交后，主模型验收并显式暂存获准文件。复杂变更且用户授权数据共享时，优先 `git-commit --path 文件 [--path 文件...] --authorize --allow-commit [--query 任务]`；Python 获取暂存 diff，Haiku 或 Sonnet 生成 message。已知小改动可用 `git-commit --path 文件 --allow-commit --message "fix: ..."`，无需 Claude 或外发授权；也可在相同安全约束下直接 Git。统一入口两种模式均检查暂存范围、HEAD/index 和提交结果，记录 messageSource、model、claudeCalls 及 SHA。超大 diff 委托仅发送统计与任务描述；敏感数据或模型失败时拒绝委托提交，不自动改用本地模式。只有已授权提交且确认未提交时才可本地降级；提交阶段异常 VERIFY_REQUIRED 先查历史不得盲重试。没有自动 push、amend、初始提交或合并提交。保留本地 Git hooks 与签名配置，禁止并发写 index。

授权提交后的两种命令示例；第二种假定暂存区只有指定文件。

```bash
git add -- src/example.java docs/example.md
python "$SKILL/scripts/workflow.py" git-commit --path src/example.java --path docs/example.md --authorize --allow-commit --query "修复接口边界问题"
python "$SKILL/scripts/workflow.py" git-commit --path src/example.java --allow-commit --message "fix: handle null input"
```
