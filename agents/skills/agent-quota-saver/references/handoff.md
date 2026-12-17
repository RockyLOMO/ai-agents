# Desktop / Generic 交接策略（Claude CLI supervisor 见 portable-handoff.md）

# 多 Profile：冷交接及唤醒策略

半自动默认：普通任务和失败修复仍自动闭环；只有值得冷交接才人工新建会话。全自动显式选择：同一会话自动闭环，按需宿主 Compact。两种都禁止周期轮询、阶段性唤醒。主模型 不得在 Claude 执行期间反复调用 status。宿主完成事件不是脚本可控制的功能；普通任务由宿主注册**整个批次**一次完成通知。宿主支持并已验证时可使用单次看门狗（批次各硬超时之和 + 清理裕量），收到完成即取消。不要猜测 schedule 字段或 IsDaemon 语义；先验证该版本。冷交接不注册任何 主模型 完成事件/看门狗，独立进程结束后本地通知；宿主可能仍有内部强制唤醒，无法保证为零。

## 判定
- `context-policy`: 传当前**有效**上下文与可用容量（实际数据；不是累计使用）。无可靠读数，省略 tokens/capacity，重大里程碑才使用 `--milestone --boundary --seconds ...`。不自动解析 transcript，不用文件大小冒充 token；不为计量增加模型调用。
- feature 默认 256K/384K/512K，bugfix 64K/128K/192K，deep-debug 128K/256K/384K；已知容量按 50%/65%/78% 上限缩小阈值；85% 硬保护。`--debug` 保留同一 Bug 的推理，硬保护例外；`--ending` 不主动重置。`PREPARE` 不停止，只增量维护 主模型 关键事实及计划；`COLD_HANDOFF` 才切换。`PROTECT_CONTEXT` 先到安全边界，必要时宿主自动压缩。
- `--task-id` 从本地独立启动历史计算人工交接预算与间隔（保守计数，包括启动失败）；feature 目标1次、软上限2次、最小90分钟、第二次至少128K增长；bugfix 目标0、软上限1、60分钟/32K，且常规冷交接需优先阈值与长测或重大里程碑；deep-debug 目标1、软上限2、90分钟/64K。`--growth` 用真实新增上下文；无数据不主动第二次冷交接。`--handoffs`/`--elapsed` 可明确传真实值覆盖历史。不要将阈值当成强制中止。
- 全自动加 `--mode full-auto`。Compact feature/deep-debug 冷却30min、最小增长64K；bugfix 20min/32K。真正执行后 `compact-record --task-id ID --tokens <压缩后有效量>`，未知量省略；后续从本地记录推算，或传可靠 --elapsed 和 --growth。没有记录且缺少真实输入（task-id 模式）则不主动压缩；硬保护除外。硬限制优先。主模型 宿主主动/自动压缩可能有额度成本，未公开计费，不保证缓存命中。半自动不主动 compact，必要时允许宿主自动保护。

## 冷交接执行
1. 主模型 先把原始计划、用户约束、技术决策、当前进度/未决问题落盘，作为 spec 的 `handoffInputs`；文件不需要全部通过 主模型 重新生成，增量维护即可。可手工把经过脱敏的会话记录或 diff 作为获授权的附加输入，默认不读取 transcript。
2. 确认本项目没有其它 主模型/构建任务并行修改工作区，调用 `batch --spec ... --run-id <ID> --detach`。授权外发则加 `--authorize`，否则确定性本地交接。返回 LAUNCHED 后结束 主模型 当前轮，不注册轮询。后台工作者在测试前生成 code-handoff.md（按 Profile 的 Haiku/Sonnet 摘要可选），执行全部阶段、分析、生成 test-handoff.md、resume.md、next-prompt.txt、manifest.json。最后原子写 READY；仅 READY 加状态 done 表示交接文件完成，不表示测试 PASS。
3. 本地桌面通知尽力发送（Windows 通知区气泡、macOS 通知、Linux notify-send）；无 GUI/权限时查看 READY 和状态文件。`--no-notify` 禁用。脚本不自动操作 主模型 UI、不自动写剪贴板，避免抢占。Windows 进程组、宿主沙箱、桌面通知必须在实际环境验证。若任务被宿主杀死，可能留 RUNNING，无 READY；用户核实 worker.log，不能将旧报告当新 PASS。
4. 完成后人工在项目根执行 `python "$SKILL/scripts/workflow.py" resume <ID> --clipboard`，或直接复制 next-prompt.txt。校验 manifest、主模型 原始输入 hash、Git 指纹；SOURCE VERIFY_REQUIRED 时先核对再重验。打开同项目新 主模型 会话粘贴，避免旧窗口同时修改。新会话按需读取原始计划和必要源码，不加载完整历史。`resume.md` 最大 feature 24000 / bugfix 8000 / deep-debug 16000 字节（约6000/2000/4000 token 目标，非精确计量）。完整材料留盘。提示词由程序模板生成，不额外调用模型。

全自动使用宿主支持的完成通知，执行器只负责本地批处理；不实现自动 Desktop 新窗口、自动提交提示词、自动 compact 或实际 token 计数。半自动只在安全冷交接节点人工接入，不是每次测试都人工继续。真实额度收益需要对照实测。
