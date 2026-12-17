# Portable Handoff & host ownership
每个 run 保持原始权威计划、需求、决策、验收文件的引用/hash（由主模型维护）；`code-handoff.md`、`test-handoff.md`、`resume.md`、可选 `debug-ledger.md`/`analysis.md`、`manifest.json`、`READY`、`resume-agy.txt`/`resume-codex.txt`/`resume-claude.txt`/`resume-generic.txt`。同一工作区内跨宿主，不需搬运旧 transcript。完整计划/证据按需读取，原始文件不能被辅助模型重写。hash 防意外篡改，不是签名；信任本地工作区。无 Git/不一致时手工核实，不能自动恢复。

## 管理所有权（推荐跨宿主必用）
1. 确认没有其他写入者，在项目根 `owner claim --task-id ID --host agy --session 实际会话ID --confirm-idle`。若宿主未提供 ID，可给本次会话指定本地唯一 ID（Codex queue 和 Claude resume 必须用实际宿主 ID）。保存返回 generation。`owner status` 看状态；每次开始写代码/恢复前核对同一 taskId/session/generation。
2. `pipeline --spec ... --owner-session 实际会话ID --generation N`。受管理 pipeline 独占 reservation；活动 pipeline 时不能 release。CLI 自动监督程序自己管理 claim/release。旧命令没有 owner 时仍可运行（不承诺单写者）。
3. 冷交接节点先执行 detached pipeline，READY 后停止旧模型及其原生任务恢复。`owner release --task-id ID --session 旧ID --generation N --confirm-idle`，再由新宿主 claim（generation 增长，旧 generation 不再有效）。只让新主模型写入；禁止同时启动多个主模型。若后台进程被强杀留下锁/reservation，先人工确认进程/远端任务都停止、备份状态，再人工清理孤儿状态，绝不能盲解除。锁仅协作约束，不能阻止不使用 Skill 的外部程序。
4. `resume RUN --host codex --clipboard`（或 agy/claude/generic），验证 manifest、输入与 Git 工作区；复制提示词，人工新开目标窗口。`SOURCE: VERIFY_REQUIRED` 表示需核对并重验。复制失败可直接读取对应 resume-HOST.txt。不要再次读取完整日志。
5. Codex 经本机验证支持 queue 时可用 `resume-host RUN --host codex --session THREAD --generation N --confirm-idle`；一次投递后仅标记 SUBMITTED_UNVERIFIED。可选 `--detach --queue-on-complete --confirm-idle` 绑定 owner，整条 pipeline 完成后一次尝试；不得同时注册宿主原生完成事件，旧会话不能继续写。失败/超时/不确定均人工检查，不自动重试。冷切换不要用 queue-on-complete。不要把 CLI help 识别当作 Desktop 已连通。
6. Claude CLI 从普通终端 `claude-drive --task-id ID --run-id RUN --confirm-idle`，自动新会话接力，或传 `--session 实际已停止的会话ID` 热恢复。用户明确启用监督程序；不是在活跃的 Claude CLI 内嵌套执行。支持 `--prompt-file` 初始化任务。一次 Opus 调用结束后，才运行 yield 请求指定的 pipeline，完成后自动 resume 或新建会话。每次恢复事件尝试一次。默认上限 12 轮、单次主模型 3600 秒，可分别用 `--max-cycles` 和 `--turn-timeout` 调整。`PRIMARY_EXITED` 表示主模型退出，`CYCLE_LIMIT`/`STOPPED_VERIFY_REQUIRED` 需核对证据。权限默认 `--permission-mode default`，可按本机许可显式选 `acceptEdits` 或 `dontAsk`。用户授权后才启用对应的发布、生产、迁移或外发标志。监督器在 Claude CLI 内接力，跨宿主由用户选择。

## 上下文策略
Desktop 与 Claude CLI 的阈值、有效容量比例和冷却规则见 [上下文默认值](handoff.md#默认值)。Claude CLI 监督器依据真实冷启动历史，并在安全节点处理 `AUTO_COLD_START`。普通交互式 Claude 通过人工接力。
