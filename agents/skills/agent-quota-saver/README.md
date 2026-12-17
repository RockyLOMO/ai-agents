# Agent Quota Saver

适用 Antigravity Desktop、Codex Desktop 和 Claude Code CLI。当前主模型负责计划、代码和验收；辅助 Claude 处理获授权的侦察、分析、交接和事实文档。

## 安装与快速开始

需要 Python 3.9+，辅助调用需本机 Claude Code CLI，自动恢复需可验证的 Git 工作区。Python 脚本使用标准库。将目录作为 `agent-quota-saver` 安装到宿主的 Skill 目录后重新加载，启用当前安装。Codex 常见路径为 `~/.agents/skills/`，Claude 为 `~/.claude/skills/`，AGY 使用宿主配置的目录。

令 `$SKILL` 指向安装目录，从项目根执行。Windows PowerShell 用 `py -3`。

```bash
python "$SKILL/scripts/workflow.py" run --cmd "your-test-command"
python "$SKILL/scripts/workflow.py" status RUN_ID --full
```

对长流水线，把 `PIPELINE_SPEC` 指向已准备的 JSON，再执行：

```bash
python "$SKILL/scripts/workflow.py" pipeline-plan --spec "$PIPELINE_SPEC"
python "$SKILL/scripts/workflow.py" pipeline --spec "$PIPELINE_SPEC" --run-id release-r1
```

发布、生产和迁移时，按用户授权为预检和运行添加对应标志。阶段依赖、远端作业、版本就绪、重测和模板见 [流水线](references/pipeline.md)。

## 按任务阅读

| 任务 | 入口 |
|---|---|
| 确定性快测与性能门禁 | [测试](references/testing.md)、[流水线](references/pipeline.md) |
| 侦察、文档、委托失败和 Git 提交 | [委托指南](references/delegation.md) |
| Profile 默认值、完成通知、Compact | [上下文与桌面交接](references/handoff.md) |
| 所有权、Codex queue、跨宿主恢复 | [跨宿主接力](references/portable-handoff.md) |
| 宿主用法 | [AGY](hosts/agy.md)、[Codex](hosts/codex.md)、[Claude CLI](hosts/claude.md)、[通用](hosts/generic.md) |

Claude CLI 全自动从普通终端启动，`task.md` 保存用户原始需求。开始前停止其它主模型写入。

```bash
python "$SKILL/scripts/workflow.py" claude-drive --task-id order-service --prompt-file task.md --confirm-idle
```

`host-capabilities` 对 Claude 或 Codex 执行本机帮助探测。Desktop 连通性、实际 resume、账号和额度以本机验证为准。

## 状态与配置

项目根是命令与会话的工作目录。`status ID` 返回 `runDir`，新产物写入系统临时目录 `ai/YYYYMMDD/agent-quota-saver-<项目标识>/runs/<ID>`。任务状态和所有权锁放在系统临时目录的 `agent-quota-saver/<项目标识>`，已有项目锁沿用原位置和 generation。旧运行记录仍可查询，系统清理后对应临时产物过期。默认值来自 [workflow.json](workflow.json)，兼容已有项目的 `.agent-workflow/workflow.json` 覆盖。

命令接受 `--help`。当前验证和历史证据见 [TEST_RESULTS.txt](TEST_RESULTS.txt)。实际额度收益、桌面通知与接力、Git hooks/签名和生产发布按对应环境验证。
