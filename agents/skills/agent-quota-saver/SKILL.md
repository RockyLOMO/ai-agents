---
name: agent-quota-saver
description: 当用户明确要求使用 agent-quota-saver，或明确要求通过辅助模型节省主模型额度时使用。支持 Antigravity Desktop、Codex Desktop 和 Claude Code CLI。
---

# Agent Quota Saver

- 主模型负责计划、根因、全部代码和配置、Git 与部署决策以及最终验收。辅助模型承担侦察、分析、初审、交接或基于已确认事实的文档。一次本地检查足以回答时，直接检查。
- 启用技能后仍需单独取得外发授权。按获准范围使用 `--authorize`，快测日志使用本次调用的 `--haiku`。凭据和真实用户数据留在本地。提交、部署和迁移各按用户授权执行。
- 委托前明确证据范围。同一角色、同一授权范围的独立问题合并提交。简单任务用 Haiku，复杂分析用 Sonnet。主模型读简报，按需核对本地原始证据，报告辅助模型、失败和未验证事项。额度收益以实际计量为准。

从项目根调用 `python "$SKILL/scripts/workflow.py" ...`，`$SKILL` 指向安装目录，Windows 可用 `py -3`。按任务选读：

| 当前任务 | 入口 |
| --- | --- |
| 定位、审阅、委托失败或 Git 提交 | [委托指南](references/delegation.md) |
| 选择工作量与升级条件 | [局部修复](profiles/bugfix.md)、[复杂排障](profiles/deep-debug.md)、[功能开发](profiles/feature.md) |
| 单次快测或批量验收 | [测试](references/testing.md)、[流水线](references/pipeline.md) |
| 上下文预算、宿主通知或跨会话恢复 | [桌面交接](references/handoff.md)、[跨宿主接力](references/portable-handoff.md) |

宿主适配和项目示例分别在 `hosts/` 和 `projects/`，只读当前任务对应的文件。用 `status ID` 获取本轮证据目录和下一步。
