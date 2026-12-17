# 上下文预算与桌面交接

Desktop 和 Generic 默认半自动，普通任务及失败修复由宿主等待整个批次一次完成，冷交接才人工开新会话。显式全自动在同一会话按需 Compact。已验证的宿主可注册单次完成通知或观察用看门狗，收到完成即取消。参考阶段硬超时与清理裕量估算等待，Claude 辅助调用按流式空闲超时。内部唤醒、schedule 和 IsDaemon 以本机验证为准。后台冷交接由进程结束后本地通知，主模型在等待期间无需轮询。Claude CLI 监督模式见 [跨宿主接力](portable-handoff.md)。

## 默认值

Desktop 和 Generic 使用 [workflow.json](../workflow.json) 的 Profile 配置。Claude CLI 的上下文阈值还受 `scripts/pipeline.py` 中各 Profile 的上限约束。下表列出默认值。

| Profile | Desktop/Generic 准备／候选／优先（Ki token） | Claude CLI 上限（Ki token） | 人工目标／软上限 | 人工间隔／最小增长 | Compact 冷却／最小增长 | 恢复简报上限 |
|---|---|---|---|---|---|---|
| feature | 256 / 384 / 512 | 128 / 256 / 384 | 1 / 2 | 90 分钟 / 128 Ki token | 30 分钟 / 64 Ki token | 24,000 字节 |
| bugfix | 64 / 128 / 192 | 64 / 96 / 128 | 0 / 1 | 60 分钟 / 32 Ki token | 20 分钟 / 32 Ki token | 8,000 字节 |
| deep-debug | 128 / 256 / 384 | 128 / 192 / 256 | 1 / 2 | 90 分钟 / 64 Ki token | 30 分钟 / 64 Ki token | 16,000 字节 |

长任务默认 900 秒。已知有效容量时，准备、候选、优先阈值分别限制在容量的 50%、65%、78%，85% 触发硬保护。恢复简报的 24,000／8,000／16,000 字节目标约为 6,000／2,000／4,000 token，精确限制按字节。

## 判定
- `context-policy --host HOST --task-id ID --tokens TOKENS --capacity CAPACITY --seconds SECONDS --boundary` 使用当前有效上下文、可用容量和整条流水线预估。只有真实读数才传 `--tokens` 和 `--capacity`；无读数时可用实际重大里程碑 `--milestone --boundary --seconds ...`。计量使用宿主数据，避免基于 transcript 文件大小估算或另起模型调用。
- `--debug` 保留同一 Bug 的连续推理，`--ending` 保留即将交付的上下文，硬保护优先。 `CONTINUE` 继续，`PREPARE` 增量维护事实与计划，`COLD_HANDOFF` 在安全节点交接，`AUTO_COLD_START` 由 Claude CLI 监督器处理。`PROTECT_CONTEXT` 先到安全边界，必要时由宿主自动压缩。
- `--task-id` 从本地独立启动历史计算人工预算和间隔（含启动失败）。`--handoffs`、`--elapsed` 和 `--growth` 可传真实值；第二次主动交接需确认增长。Bugfix 的常规冷交接需达到优先阈值且存在长任务或重大里程碑。阈值仅用于安全节点建议。
- 全自动加 `--mode full-auto`。`COMPACT` 由宿主执行，完成后调用 `compact-record --task-id ID --tokens <压缩后有效量>`，未知量省略。后续可用本地记录或可靠的 `--elapsed`、`--growth`；缺少证据时只做硬保护。压缩与缓存的额度效果以实测为准。

## 冷交接执行
1. 主模型 先把原始计划、用户约束、技术决策、当前进度/未决问题落盘，作为 spec 的 `handoffInputs`；文件不需要全部通过 主模型 重新生成，增量维护即可。可手工把经过脱敏的会话记录或 diff 作为获授权的附加输入，默认不读取 transcript。
2. 确认本项目没有其它 主模型/构建任务并行修改工作区，调用 `batch --spec ... --run-id <ID> --detach`。授权外发则加 `--authorize`，否则确定性本地交接。返回 LAUNCHED 后结束 主模型 当前轮，不注册轮询。后台工作者在测试前生成 code-handoff.md（按 Profile 的 Haiku/Sonnet 摘要可选），执行全部阶段、分析、生成 test-handoff.md、resume.md、next-prompt.txt、manifest.json。最后原子写 READY；仅 READY 加状态 done 表示交接文件完成，不表示测试 PASS。
3. 本地桌面通知尽力发送（Windows 通知区气泡、macOS 通知、Linux notify-send）；无 GUI/权限时查看 READY 和状态文件。`--no-notify` 禁用。脚本不自动操作 主模型 UI、不自动写剪贴板，避免抢占。Windows 进程组、宿主沙箱、桌面通知必须在实际环境验证。若任务被宿主杀死，可能留 RUNNING，无 READY；用户核实 worker.log，不能将旧报告当新 PASS。
4. 完成后人工在项目根执行 `python "$SKILL/scripts/workflow.py" resume <ID> --clipboard`，或直接复制 next-prompt.txt。校验 manifest、主模型原始输入 hash、Git 指纹；SOURCE VERIFY_REQUIRED 时先核对再重验。打开同项目新会话粘贴，保持单写入者。新会话按需读取原始计划和证据；`resume.md` 上限见上表，完整材料留盘。提示词由程序模板生成。

全自动使用宿主支持的完成通知，执行器只负责本地批处理；不实现自动 Desktop 新窗口、自动提交提示词、自动 compact 或实际 token 计数。半自动只在安全冷交接节点人工接入，不是每次测试都人工继续。真实额度收益需要对照实测。
