---
name: agent-quota-saver
description: 当用户明确要求使用 agent-quota-saver，或明确要求通过辅助模型（本地 Claude CLI 的 sonnet / high）承担跑测、侦察、初审、文档等杂活以节省主模型额度时使用。
---

# Agent Quota Saver（精简防幻觉版）

- **分工**：主模型负责计划、根因定性、全部代码/配置修改、Git/部署决策与最终验收；辅助模型统一使用本地 Claude CLI 的 `sonnet` 别名 + `--effort high`（具体底层模型随本机 Claude CLI 映射），只做**可核验的事实型杂活**，不给写工具。
- **止损线（避免幻觉拖慢主模型）**：
  - ✅ 适合委托：跑测试与长日志压缩、跨多文件搜符号/调用链、大 diff 证据型初审、按已确认事实整理文档/交接。
  - ❌ 直接由主模型做：1–2 次读文件就能看清的小范围定位、最终根因定性、方案设计、修改源码或测试代码。
- **防幻觉硬门禁**：
  - 测试退出码与 `PASS/FAIL` 由 Python 确定性锁定，模型只做脱敏日志压缩，无权改判。
  - `delegate` 自动校验输出里的 `path:line` 引用是否存在及行号是否越界，异常项自动标记 `[UNVERIFIED_REF]` 并记入 `status.json`。
  - 所有角色统一三段式输出：`已验证事实（附 path:line 或原行）`、`未知/缺失（直接写 UNKNOWN，严禁脑补）`、`主模型必读清单（最多 5 处）`。
- **安全边界**：调用外部模型前须确认外发范围并显式传 `--authorize`（`run --analyze` 同理）；凭据、私钥与敏感数据留在本地。

## 命令速查（在项目根目录运行，`$SKILL` 指向本目录）

```powershell
# 1) 跑测试（Python 锁定退出码；失败时加 --analyze 让 sonnet high 压缩脱敏日志）
python "$SKILL/scripts/workflow.py" run --cmd "npm test" [--long] [--analyze] [--full]

# 2) 委托 4 类杂活：scout | test-analyst | review | docs
python "$SKILL/scripts/workflow.py" delegate --role scout --query "定位 X 的定义与调用方" --authorize --repo-read
python "$SKILL/scripts/workflow.py" delegate --role test-analyst --query "归类首个失败异常" --authorize --input path/to/output.log
python "$SKILL/scripts/workflow.py" delegate --role review --query "审查本次 diff 的并发与边界风险" --authorize --repo-read --input path/to/diff.txt
python "$SKILL/scripts/workflow.py" delegate --role docs --query "按已确认事实更新说明" --authorize --input docs/spec.md --target docs/out.md [--apply]

# 3) 查询运行状态与产物路径
python "$SKILL/scripts/workflow.py" status <RUN_ID> [--full]
```
