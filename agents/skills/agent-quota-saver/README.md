# Agent Quota Saver

通用主模型省额度开发 Skill（自适应委托）。适用 Antigravity Desktop、Codex Desktop、Claude Code CLI (Opus)。计划、架构、代码实施、根因与最终技术验收始终由当前主模型负责；Haiku / Sonnet 仅辅助；Python 承担可确定执行的构建、部署、测试、门禁和状态管理。

## 安装
Python 3.9+、Git（自动恢复需可验证 Git 工作区）、可用 Claude Code CLI（辅助调用需要支持严格只读参数）。无 pip 依赖。将本目录复制至对应宿主支持的 Skill 目录（名称 `agent-quota-saver`），重新加载。不同版本安装路径以本机文档/设置为准；Codex 常见 `~/.agents/skills/`、Claude `~/.claude/skills/`，AGY 使用其配置中的 Skill 目录。只启用本 Skill。项目 `.agent-workflow` 保存当前任务状态；自动投递要求完整 manifest 和目标宿主提示词。项目执行目录始终是项目根。

设定 `$SKILL` 为安装后的绝对目录，以下 `workflow.py` 代表 `$SKILL/scripts/workflow.py`；Windows PowerShell 用 `py -3` 及实际路径。启用指令：**使用 agent-quota-saver Skill 自动选择任务 Profile，优先节省当前主模型额度。**

## 宿主策略
| 宿主 | 默认 | 普通任务 | 冷交接 |
|---|---|---|---|
| AGY Desktop | 半自动 | 宿主原生完成事件（需验证） | 人工新窗口，复制提示词 |
| Codex Desktop | 增强半自动 | 原生完成事件，或经本机验证的 queue | 人工新窗口；不强行占用活跃 thread |
| Claude Code CLI Opus | 推荐全自动 supervisor | Opus 退出后执行，自动 resume 同 ID | 自动新 Opus session |
| Generic | 半自动 | 宿主整批完成 | 人工恢复 |

`host-capabilities --host claude` / `--host codex` 本地 help 探测，不调用模型；并不能确认真实 Desktop 连接、账号、模型额度或实际 resume。宿主规则在 `hosts/`；选中即可，不加载全套。Claude CLI 同套餐可能共用额度，不承诺套餐整体省额。

## Profile
| Profile | Desktop 准备/候选/优先（Ki token） | Claude CLI 准备/候选/优先 | 人工目标/软上限（Desktop） |
|---|---|---|---|
| feature | 256/384/512 | 128/256/384 | 1/2 |
| bugfix | 64/128/192 | 64/96/128 | 0/1 |
| deep-debug | 128/256/384 | 128/192/256 | 1/2 |

有效容量按 50/65/78% 限制，85% 硬保护；不猜累计 token。目标非强制停止线，安全节点、任务将结束、同一根因调试、交接预算及冷却共同决定。`task-profile --task-id ID --profile bugfix`；三次失败或 `--complex-symptom concurrency` 等事实升级 deep-debug，保留 taskId。`context-policy --host claude --task-id ID --tokens 300000 --capacity 800000 --seconds 1800 --boundary` 输出动作。只有实际数据才填 tokens/capacity。项目类型 library/backend/frontend/fullstack/infrastructure/generic 独立由主模型判断。

## 执行：构建、发布、测试合并为一次 pipeline
```bash
python "$SKILL/scripts/workflow.py" pipeline-plan --spec .agent-workflow/pipeline.json --allow-deploy
python "$SKILL/scripts/workflow.py" pipeline --spec .agent-workflow/pipeline.json --run-id release-r1 --allow-deploy
```
用户未明确授权发布时不得加发布标志；生产/迁移额外授权。编译→发布→远程 job 查询→新版本健康就绪→API/E2E/benchmark→集中分析及交接，一次性完成；中间**零主动主模型轮询**。Python 可轮询远端。批次独立测试失败继续，阻塞失败停止相关阶段。 `previousRun` 仅作增量对比；已发布版本的重测用 `existingDeployment:true` 并再次验证版本，不自动继承 PASS 或自动重部署。具体配置见 `references/pipeline.md`。`examples/backend-pipeline.json` 是模板，必须由主模型替换命令和版本，不是真实发布环境。

## Claude CLI 全自动（推荐从普通终端启动）
```bash
python "$SKILL/scripts/workflow.py" claude-drive --task-id order-service --prompt-file task.md --confirm-idle
```
`task.md` 写用户原始需求。启动前停止其他主模型。可按用户明确授权增加 `--authorize`（辅助数据外发）、`--allow-deploy`、`--allow-production`、`--allow-migration`。默认 permission-mode=default，需本机许可；可显式选 acceptEdits/dontAsk，不绕过权限。Opus 在长任务边界调用 `yield-pipeline --spec 路径 [--cold] [--authorize]` 后结束当前轮。Supervisor 在 Opus 退出后执行整条 pipeline，再根据请求热恢复原会话或冷启新会话。每轮产物落盘；主模型不会在发布或测试中间唤醒。最多12轮、每主模型轮3600秒，可调整；失败/未知状态不重试，检查 `.agent-workflow/control/driver-*/status.json`。真实 Claude CLI 权限及会话恢复需本机测试，交互式普通 CLI 不等同于 supervisor。初次接力可改 `--run-id RUN`；旧已停止真实会话热恢复另加 `--session UUID`。不要从 Opus 会话内递归启动 supervisor。

## 跨宿主接力
同一 Git 工作区使用通用 handoff。先 `owner claim --task-id ID --host agy --session S1 --confirm-idle`；受管理 pipeline 加 `--owner-session S1 --generation N`。冷交接在安全节点保存原始计划/决策（spec `handoffInputs`），Desktop `pipeline --detach`；READY 后停止旧主模型，`owner release --task-id ID --session S1 --generation N --confirm-idle`。新宿主 `resume RUN --host codex --clipboard` 后新会话 claim；Claude 自动接力用 `claude-drive --task-id ID --run-id RUN --confirm-idle`。禁止两主模型同时写入；generation 防旧受管理会话接力，不能阻止外部不遵守 Skill 的写操作。`resume-host RUN --host codex --session THREAD --generation N --confirm-idle` 仅一次 queue 尝试，需要真实 thread、已验证本机能力。可选自动 `pipeline --detach --queue-on-complete --confirm-idle`，不要与原生完成事件同时启用。不确定时人工恢复，见 `references/portable-handoff.md`。

## 执行与配置
`run` 定向快测、`delegate` Haiku/Sonnet 路由与文档、benchmark 确定性门禁、`batch` 分批入口、debug-ledger、compact-record。`workflow.json` 默认配置，项目 `.agent-workflow/workflow.json` 可覆盖既有字段。主模型简报默认 2400 字节，原始日志/报告不回传。测试标准、设计、源代码由主模型完成，只有确认过的事实文档可委托。参阅 `references/testing.md`、`references/delegation.md`、`references/batch.md`、`references/handoff.md`（Desktop Compact 规则）及 `profiles/`。运行命令支持 `--help`。

## 自适应委托与提交
委托优先但不强制次数。已有充分上下文或一条本地命令即可解决时允许直接处理；复杂辅助任务直接 Sonnet，简单辅助任务 Haiku；尽量与现有流水线合并。正常跳过无需逐项审计，重要失败、降级及未验收项必须说明。程序状态记录实际委托与提交，不虚构次数。

用户授权提交后先审查并只暂存本次明确批准的文件。复杂变更且授权数据共享时：
```bash
git add -- src/example.java docs/example.md
python "$SKILL/scripts/workflow.py" git-commit --path src/example.java --path docs/example.md --authorize --allow-commit --query "修复接口边界问题"
```
已知小改动无需 Claude，使用相同安全入口：
```bash
python "$SKILL/scripts/workflow.py" git-commit --path src/example.java --allow-commit --message "fix: handle null input"
```
第二个示例假定暂存区只有该文件。两种模式均校验暂存范围与提交结果，返回 SHA、messageSource 与实际模型，不回传完整 diff；也允许主模型在同等安全约束下直接 Git。禁止自动 push、amend、盲重试或额外暂存。委托失败不自动提交；确认未提交且用户授权提交时可本地降级。只支持已有 HEAD 的普通提交。Git hooks/signing 保留；校验不是操作系统级隔离。

## 验证与边界
见 `TEST_RESULTS.txt`。Python 本地回归和模拟 CLI、真实本地 HTTP 探针测试；未在真实 AGY/Codex Desktop、Windows PowerShell、Claude 账户或生产发布环境端到端验证。程序不会伪造宿主上下文占用/缓存/额度，也不保证宿主没有内部唤醒。没有官方通用 Desktop 自动新窗口接口，因此默认手工接力；不修改内部会话文件、不模拟 GUI。远端发布适配器由主模型提供，远程作业可能在本地超时后仍继续。正则脱敏和协作锁不是绝对安全隔离。发布与外发必须由用户授权。
