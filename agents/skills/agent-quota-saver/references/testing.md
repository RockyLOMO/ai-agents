# 测试、性能、恢复（按需）

主模型 制定测试计划和验收门禁，亲自编写适配器及所有测试/业务代码。快测默认 120s，长测 1800s，测试进程独立；不执行故意吞失败的命令。POSIX 用进程组，Windows taskkill 尽力清理，远端/脱离进程需独立超时。所有运行独立 ID；同工作区共享构建目录仍需串行或隔离。

- 快测默认只输出状态、退出码、耗时、报告位置。失败额外最多 8 行本地证据或授权后的辅助摘要，简报 2400 字节。完整报告本地 8 KiB / 40 行，成功快测日志默认删除；失败和长测日志默认保留。`--full` 显式显示完整精简报告。
- `--haiku` 显式授权将脱敏失败日志片段发送给 Claude；每次调用单独授权。旧配置 haiku.shareLogs 仅为兼容保留，不能授权外发。haiku.enabled=false 仍可禁用辅助调用。正则脱敏不能保证已移除所有敏感信息。复杂失败由 主模型 选择 `delegate --role test-analyst --difficulty complex --input ...`，只发送获授权的报告或清理后的证据。
- `--gates` 指向 主模型 预先创建的 JSON，执行前加载并写入本轮 gates.json。测试命令从 `QUOTA_RUN_ID`、`QUOTA_RUN_DIR`、`QUOTA_METRICS_FILE` 取本轮路径，适配器生成 metrics.json。不能拿旧运行输出填充本轮。context 应记录场景、环境、单位、采样/预热、基线标识。必须由实际适配器如实填充；程序只能比对字段，不能证明测量环境真实性。
- 指标名使用场景及单位，如 `weak.p99_ms`。数值有限；相对基线必须正数，阈值非负。min/max 表示绝对界限；max_increase_pct 限制增长，max_decrease_pct 限制下降。重复门禁、缺值、非数、上下文或 ID 不匹配不判 PASS。FAIL 优先于 INCONCLUSIVE；详见 acceptance.json。命令失败不执行门禁。退出 0 且全部门禁通过才是本轮性能 PASS。
- 没有 --gates 的长测只判命令退出码；ACCEPTANCE: NOT_EVALUATED 明确提示不能推出性能通过。缺指标或环境不一致为 INCONCLUSIVE（退出126）。测试 FAIL 可与执行器保留退出码重叠，以 status.json 为准。
- Sonnet benchmark 角色读取本轮指标、验收和基线整理长报告，不修改阈值、不代替程序。全部达标时通常不必唤醒 主模型 读取详细报告。

## 示例
`examples/gates.json` 和 `examples/emit_metrics.py` 是演示，不是真实压测。将实际测试适配器接入 `QUOTA_METRICS_FILE`，自行设定真实门禁。不要把演示数值作为生产基准。

## 恢复
按宿主的整批完成事件推进。需要核对运行时执行 `status ID`，由 Python 返回 `nextAction`。

| nextAction | 处理 |
|---|---|
| `WAIT` | 运行者仍持有活动锁，继续等待。Python 根据阶段硬超时或 Claude 流式空闲超时处理停滞。 |
| `READ_RESULT` | 读取终态、验收结果或错误。对应 run 需要 ID 一致、phase=done、status=PASS、退出码成功才推进。委托 PASS 表示产物就绪。 |
| `VERIFY_INTERRUPTION` | 运行者已释放活动锁，磁盘仍无终态。核对宿主取消记录，保留现场供恢复。 |
| `VERIFY_ACTIVITY` | 活动锁证据暂不可用，例如旧 run 或后台 worker 启动中。由宿主报告状态。 |
| `VERIFY_REQUIRED` | 检查可能已生效的操作，例如确认 Git 提交历史，再决定后续。 |

主模型无需按等待时长决定是否终止。长测前 checkpoint 记录计划、commit/工作树身份、基线、run ID。完成后核对受测代码，变更后重验。宿主支持完成事件时只等待整批一次，缺少后台能力时同步执行或下次交互恢复。
