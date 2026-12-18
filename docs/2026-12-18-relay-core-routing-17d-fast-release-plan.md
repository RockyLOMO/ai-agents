# Relay Core Routing 17d — 上线阻断项最小修复与发布计划

- 日期：2026-12-18
- 仓库 / 分支：`RockyLOMO/ai-agents` / `relay-core-routing`
- 已确认基准 HEAD：`14d00d6b954e4859d430eeac3a4c46bfae9bb827`（BUILD `2026-12-17c`）
- 上一版计划：[17c 最小发布收口](2026-12-17-relay-core-routing-17c-minimal-release-plan.md)
- 目标 BUILD：`2026-12-17d`；状态：待实施、待发布。**本文件只定义实施与上线验收，不表示已经修复或部署。**
- 用户目标：尽快上线，只修核心问题。本文优先于旧计划中要求重复验证或新增专项的部分；旧计划的业务行为、现有安全机制、已通过的有效断言仍须保持。

## 1. 执行边界（必须遵守）

**本轮只有 3 个必须修复的 P1，不再开启下一轮一般性全项目 Review。** 达到第 5 节发布门槛即停止开发，交付可上线版本。若实施期间发现新的问题，仅当有源码与复现证据证实会导致生产并发失控、请求丢失/错误重放、路由硬约束被绕过、会话真实绑定或持久化损坏、鉴权/凭证泄漏、无法启动或无法按既有步骤回滚时才作为发布阻断项；先记录影响和最小补丁，不扩大为重构。其他问题记为待办，不影响上线。

| 需求 ID | 优先级 | 本轮交付 |
| --- | --- | --- |
| R-01 | MUST | 非 Anthropic 请求只有真正持有并发槽时才释放，排队满/超时/取消不得影响其他请求。 |
| R-02 | MUST | 非流式 2xx 完整结束后才确认绑定/恢复；SSE 只在完整且有效的 message_start 事件后提交，不被半截事件误触发。 |
| R-03 | MUST | 本地未发送的路由重算/准入拒绝不消耗真实上游尝试次数；满足剩余预算时必须尝试合法夜间目标。 |
| R-04 | MUST | 版本、最小回归、一次现有全量回归、发布包核验和上线保护；获得授权后尽快按现有流程部署。 |
| O-01 | OUT | P2-01：forwardPlain 最终 429 标记统一及其历史错误选择专项；保留现有 429/Retry-After 行为，不主动扩展。 |
| O-02 | OUT | P2-02：tr.sentAt 回滚与性能指标精度专项。 |
| O-03 | OUT | Command Code/DeepSeek 官方新渠道、同模型跨 provider 能力校验、分时计费与额度调度、模型硬能力或 Thinking 协议重构。 |
| O-04 | OUT | 真实模型全兼容矩阵、真实跨昼夜专项、长期 24h 压测、旧版迁移/回滚专项演练、UI/截图美化、无关代码清理、第二次全量泛化 Review。 |

**不得调整既有业务决策：** 夜间 1000 > 高峰 900 > 手动 800 > 已有绑定 700 > 原请求 0；北京时间工作日 09:00–12:00/14:00–18:00 高峰 Flash 新会话分流 GLM，已有会话空闲满 10 分钟且安全点才迁移；GLM-5.4 → Kimi K3，Kimi K3 → GLM-5.4（单请求去重，无无限链），M3.1 Flash → GLM-5.3 Flash，M4 无跨模型兜底；夜间 23:00–次日 09:00，合格实际绑定宽限最多 300 秒，23:05:00 起绝不新发 New API（原有在途不打断）。保留已确认的 by/want、restore、按 requested 隔离、CAS、count_tokens 只读、现有能力硬检查、版本化持久化以及 Basic Auth/脱敏规则。不得修改历史消息、thinking 或 tool_result 来使 Mock 通过；不新增配置项、模块或依赖。

## 2. 基线证据与差距

已通过 GitHub 读取上述 commit 的母本入口、8 个 core 模块、测试与部署文档；远端 HEAD 对应 17c。17c 报告 15 套件 exit=0；审查端独立运行 `test_release_routing.mjs` 210 项、`test_model_switch.mjs` 113 项，均通过；9 个源码文件与该版本 manifest 一致（入口 277567 bytes，SHA256 EBC4A2ED5328B5347152A918C853DA0C354711304F013370638AFDFE1BD07227）。以下 3 个 P1 已用该母本、本地 Node v24、假上游/假 Key 和假时钟独立复现，不是推测；复现脚本未提交，实施者把证据转为现有测试套件中可重复的断言。17d 尚未运行测试。线上实际版本、配置与进程未重新核验；交接记录为 16h，必须在获授权发布前确认。

| 项目 | 17c 实际效果 | 新要求 |
| --- | --- | --- |
| 并发槽 | max_concurrent=1、max_queued=1；请求 A held，B 排队，C 被 queue-full 拒绝；B 提前进上游，两个请求结束后 inFlight=-1 | C 不释放；A 结束前 B 不进上游；最终归零 |
| 绑定恢复 | 白天 GLM → 夜间 Flash（restore=GLM）→ 次日 GLM 200 响应头 + 半截 JSON 后断流；客户端 terminated，而实际绑定已变 GLM、restore 消失 | 非流式完整成功前不确认，失败保留原 Flash/restore/gen |
| 重试计数 | max_attempts=1、retry_budget_ms=600000；22:59:58 发起第二请求排队，23:00:01 获槽；New API、OpenCode 对该请求均零命中，最终 503“重试预算用完” | 未真实发送不扣尝试；重算后必须用这次预算发 Flash@OpenCode |

## 3. 三个修复任务：在同一入口内串行实施

下述路径和函数均已确认存在于基准提交，行号仅用于定位。开发母本 `relay-dashboard/relay-retry-proxy.mjs`（下称入口），不要直接编辑历史快照。三个任务默认由同一 Agent 按 T-01 → T-02 → T-03 串行执行，防止修改同一文件冲突。

### T-01 / R-01：并发槽所有权（发布阻断）

位置：入口 `forwardPlain`（约 L632–700，重点 L644–680）；复用同文件 `handle` 已有的 `released/slot` 模式（L941–946）；`core/transport.mjs` 的 acquire/release（L69–87）直接复用，不重构 Transport。

1. 每次 forwardPlain 尝试初始化 `slot=false, released=false`。仅在 `await transport.acquire(dest, clientReq.relaySignal)` 正常返回后同步置 `slot=true`；失败时仍为 false。
2. 幂等 finish：首次调用只标记 released；仅 slot=true 时 release(dest)，之后不得再次释放。acquire 拒绝（queue-full、queue-timeout、aborted）没有槽位，不调用 release；保留现有 503/Retry-After 或客户 abort 无应答行为。
3. 持槽期间夜间准入拒绝、失败响应读取、调用失败、客户端 abort、正常非流式/SSE end/error 继续沿现有流程 finish；透传时仍交给 passThrough 直到实际响应生命周期结束，不重新引入 17b 提前释放问题。
4. 不靠给计数强行 clamp 到 0 修复；不修改 max_concurrent/max_queued/queue_timeout 默认值。保持 FIFO 及全局/endpoint 计数同时正确。

验收 D01、D02：见第 4 节。特别断言全程不出现负值，Mock 真实同时在途不超过配置上限；不允许只看最后归零。

### T-02 / R-02：仅有效应答确认真实绑定与恢复目标（发布阻断）

位置：入口 `passThrough`（L591–629）、`handle` 中的 bind 回调（L986–994）；复用 `core/session-store.mjs` 的 confirm/CAS（L65 起），保持持久化格式不变。SSE 复用 `core/provider-adapter.mjs` 的 sseDecoder，不要求全局修改解码器。

| 应答情形 | 确认规则 |
| --- | --- |
| 非 SSE：2xx 响应头到达，body 未结束 | 不执行 bind，实际 binding/gen/restore 保持 |
| 非 SSE：正常完整 end（HTTP 传输完整，无 aborted/error） | 调用 bindNow 恰好一次，按当前 CAS 确认 |
| 非 SSE：body 中断/上游错误/客户端先 abort | 丢弃 pendingBind，无恢复提交、不重放已经输出的响应 |
| SSE：完整空行分隔的有效 message_start | 立即沿现有语义调用 bindNow 一次，无需等 message_stop |
| SSE：没有有效 message_start 就 error/abort/end | 不确认、不清 restore |
| SSE：已有有效 message_start 后断流 | 保持 17c 语义：已确认不回滚、不重放；outcome 继续记录 |

实施：
- 删除 passThrough 中 `if (pendingBind && !tr.isSse) bindNow()` 的头部确认，移到非 SSE 正常 end 路径，在释放槽/收尾之前确认；若 `res.complete === false` 或此前已 abort/error/客户端关闭，则作废 pendingBind。不额外缓存整个响应体，不改变转发字节，不新增全量 JSON schema 验证（本轮只保证 HTTP 完整结束）。
- SSE bind 的触发必须是 sseDecoder 正常接收到完整事件（空行结束）；解析 data JSON，要求对象 `type==='message_start'` 且 `message` 为非 null 的对象（非数组；不强制要求 id/usage 字段）。若有 event 名称则必须是 message_start；无 event 名时使用 JSON type；JSON 解析失败、仅有 event 行、截断 JSON、其他事件类型均不能提交。
- sseDecoder 的 push.end() 会尝试 flush 半截事件；在 error/abort/close 及 SSE 正常 end 时、调用 push.end() 前使尚未确认的 pendingBind 作废，避免 flush 将未完整结束的事件误当有效起始应答。统计仍可按原有路径 flush；不修改 SSE 原始字节。
- 保留已有 `store.confirm(..., binding.gen, ..., nightRestore)` 和 clearRestore 条件；不要用恢复目标代替 actualBinding，不修改 CAS、不改变现有按 requested 隔离语义。2xx 仅 HTTP 完成之后的确认失败（CAS 过期）不得重试覆盖。
- 普通响应和恢复场景都适用。非 Anthropic 及 count_tokens 本无 bind callback，行为不变；不等非流式完成再开始向客户端输出（必须保留透传）。

验收 D03、D04：包括恢复成功、失败、中断、有效/无效 SSE 与 CAS/既有回归。无需真实模型探针。

### T-03 / R-03：真实上游尝试次数与本地路由动作分离（发布阻断）

位置：入口 `handle` 的 `plan/reroute/giveUp/activate`（约 L791–892）、外层重试循环（L894 起）、排队后 checkAdmission（L944–953）、发送前计数与 admitted 拒绝（L971–980、L1106–1127）、并发预留计算（L1006–1010）；复用 `core/transport.mjs` send 的现有 admitted（不增加网络接口）。

1. 外层循环的 **真实尝试预算以已有 sends 为唯一计数依据**，而不是循环经过多少次。保留 sends 在发送前计数、真正创建 request 前的 admission-denied / 本地 budget 拒绝回滚这一约定；真实建 request 后网络错误/连接失败计一次尝试。排队失败、候选跳过、Key 在排队期间被熔断、重新选择 Key、plan/reroute、发送前准入拒绝不扣一次真实尝试。
2. 将 `attempt >= maxAttempts` 和与初次/后续尝试有关的计数判断改为使用当前 sends，删除仅用于抵消外层循环递增的 attempt-- 特例；重试日志序号用真实发送数（不要扩大到 P2 指标重构）。保留原有等待序列、failover 激活条件、quota 分类及网络重试策略。
3. 并发错误发生在一次真实发送后，要保留“至少给下一层 1 次尝试 + 10,000ms”的规则。例如已经发送 1 次、max_attempts=3，剩余 2 次时允许再退避后尝试当前层（仍须满足时间预留）；剩余 1 次时直接让给兼容下一层。不能把新计数代入旧的零基下标公式导致 off-by-one。无合法下一层保持原退避上限。
4. 保留 `rerouted` 每请求最多一次，`t0` 原始起点不重置。首次正常发送仍遵守既有上传/排队超时语义；**发生 reroute 或进入实际重试后**，在下一次发送前必须再检查 `Date.now()-t0 > retry.budgetMs`（超过预算时返回现有结构化 503 + Retry-After，零新增上游请求）。若 maxAttempts 真用完则按既有 giveUp/真实最后错误处理，不能借 reroute 增加预算。不得在已经响应或客户断开后重放。
5. 不能因不计本地尝试而产生空转：沿用候选 done/ui 递进、单次 reroute、队列超时、原有 abort 机制；需要重复选 Key 或本地重新检查时受同一总时间预算约束，无新候选即 giveUp。最后同步 admitted 仍然有效，不得绕过夜间硬准入。若预算未耗尽、目标合法，则必须尝试一次 OpenCode；否则明确拒绝。
6. 修改仅限现有入口的尝试计数与相关判断。不要引入统一重试框架，不修改 provider 能力位、retry 默认值、夜间窗口。forwardPlain 的 P2-01 单独延期，不以本项为由改其错误标记体系；不得使 17c 现有响应行为倒退。

验收 D05、D06，必须结合旧 C03/C05/C06/C08 和重试预算测试回归，不能把 `max_attempts=1` 的场景改为 2 来通过。

## 4. 最小新增回归矩阵（D01–D06）

使用既有脚本 `.ai-agents/relay-dashboard/scripts/`、relay-test-kit 的真实 local proxy + Mock upstream、fakeClock、freePort、waitUntil 和管理端点。禁止真密钥/真 API；每场独立 boot/reset、关闭子进程与连接。受控 barrier/hold/end 和假时钟决定事件顺序，不用真实等待到夜间。必要时断言持久化绑定数组与计数；gen 不落盘，使用可观察 SessionStore 单元断言/真实 CAS 回归，不新增生产调试接口。

| 编号 | 任务 / 落点 | 输入 / 操作 | 必须断言 |
| --- | --- | --- | --- |
| D01 | T-01 / test_resources.mjs | GET /v1/models，max_concurrent=1、max_queued=1、queue_timeout_ms=3000；A held、B 排队、C 发起 | C 503 queue-full + Retry-After；Mock A 未结束时只有 1 个真实在途，B 尚未发送，inFlight=1、queued=1；放行 A 后 B 才发送，最终在途/queued/buffered=0 |
| D02 | T-01 / test_resources.mjs | 两个独立场景：A held，B 排队后超时（queue_timeout_ms=300）或主动 abort，A 仍在途；随后新请求 C 排队 | B 超时 503 或 abort，无上游命中；A 的 inFlight=1 未被扣；C 不提前发送，A 结束后正常 200；所有计数归零且从未负数。旧 Anthropic C01/C02 保持 |
| D03 | T-02 / test_release_routing.mjs | 22:59 GLM 成功绑定、23:06 迁 Flash 并保存 restore=GLM、次日 09:00:10 安全点；主站返回 200 + Content-Length 比实际大、半截 JSON 后断开；再正常恢复 | 只收到 200 头时原绑定不变；断流后客户端未完成、Flash/restore 不变且无重复上游请求；随后完整成功才变 GLM 并清 restore；旧 C12/C13/C14 保持 |
| D04 | T-02 / test_release_routing.mjs | 分别以独立迁移会话测试：SSE event: message_start 无 data 截断；message_start + 非法 JSON 的完整事件；有效 JSON 但未发完整空行后断线；有效 JSON 但未发完整空行、HTTP 正常 end；有效完整 message_start 后断流 | 前四例均不提交绑定或清 restore；第五例在 message_start 后即确认，随后断流不重放；有效 start 到 end 正常仍成功，已有 CAS/隔离测试不变 |
| D05 | T-03 / test_release_routing.mjs | max_concurrent=1、max_attempts=1、retry_budget_ms=600000；22:59:58 A 占主站槽，B 新 GLM 会话排队；假时钟改 23:00:01 后释放 A；OpenCode 回 200 | B 只打 OpenCode 1 次且 200；B 新增 New API=0，实际 attempts=1，原消息/会话/工具 ID 不变；资源归零；相同输入改变时钟让总预算超限时不新增任一上游请求，503 + Retry-After |
| D06 | T-03 / test_release_routing.mjs + 原 test_routing_core.mjs | 现有 C03 完整 body/gzip/最后 admitted 跨截止再补 max_attempts=1；另测真实首发 403 concurrent 或额度错误，max_attempts=1；max_attempts=3 下有兼容下一层 | 本地未发送不会扣次数；真实请求累计不超过上限，真正耗尽无额外调用；限流 429、真正 403 不变；下一层保留 ≥1 次与 ≥10s；夜间主站截止后新增=0 |

测试条件：D01/D02 中 held 指在 Mock 上游已收到请求但暂不结束；D03/D04 验证 bind 前后状态，不能只断言客户端 status==200。各用例记录实际 PASS 数、上游命中数和失败时日志；不删除、伪造或简化原断言。对于旧测试中仅要求“HTTP 200 头即确认”的错误预期，可按 R-02 更新并说明原因。

### 测试运行顺序：快失败、最后只做一轮完整回归

1. 开发阶段优先仅跑新增所在套件及直接依赖，每个任务可单独执行；改完版本、代码及断言后 `node --check relay-dashboard/relay-retry-proxy.mjs`，对本轮改动的 .mjs 逐一 `node --check`。局部验证指令（仓库根，PowerShell）：

   ```powershell
   pwsh -NoLogo -NoProfile -File .ai-agents/relay-dashboard/scripts/run_all.ps1 -Only test_resources.mjs,test_release_routing.mjs,test_model_switch.mjs,test_routing_core.mjs
   ```

2. 候选冻结后执行一次全量（共享入口影响全部 15 个套件，不能用已有 17c 的报告替代候选回归；脚本会串行运行共享端口的测试）。`-OutDir` 设为此次独立的日志目录，例如 `$env:TEMP/ai/20261218/relay17d/suites`。以退出码、实际通过数和 FAIL 日志为准。

   ```powershell
   pwsh -NoLogo -NoProfile -File .ai-agents/relay-dashboard/scripts/run_all.ps1
   ```

3. 若定向通过后此前已针对同一候选运行全量，则复用其证据，不为报告/格式再跑一轮。全量失败先针对失败套件修复；核心代码变化后最终候选必须有完整全量通过证据。不得“跳过失败套件”换取快上线；确属测试环境偶发问题，隔离并只重跑该套件一次，附第一次和重跑日志，不能掩盖不确定性。禁止同时跑占用同机器资源的 Edge 镜像与真实性能断言。
4. 原上线模板保持不改；`tplcheck.mjs`（Bash、NO_PROXY=127.0.0.1,localhost）跑一次，原 26 项全部通过。17c 镜像四变体已有证据，17d 不改页面/部署模板/配置结构，**本轮仅复跑 active + persist + live 一个变体**（既有 46+8 检查；合计行 PASS 不是新增用例）：
   ```bash
   NO_PROXY=127.0.0.1,localhost node .ai-agents/relay-dashboard/scripts/tplcheck.mjs
   NO_PROXY=127.0.0.1,localhost node .ai-agents/relay-dashboard/scripts/mirror_local.mjs relay-dashboard ./tmp-relay17d-mirror active persist live
   ```
   若修改波及页面、模板、配置结构或其它镜像变体的行为（本计划不允许主动扩大），必须恢复相应影响面的验证，不以缩短验证为理由隐藏风险。无需截图、无需 24h 压测、无需额外新套件/全量 Review。镜像目录为临时目录，不能提交。

## 5. 发布门槛、交接与上线（T-04 / R-04）

### 5.1 必须通过的候选门槛

- 三个 P1 修复、D01–D06 每行证据齐全且通过；原有效断言继续通过。
- 17d 最终候选全量 15 个套件 exit=0、failed=0；tplcheck 全通过；active 镜像现有验证全通过。
- 最小变更：入口及上述测试；必要版本断言、README、`.ai-agents/relay-dashboard/{测试套件.md,部署与回滚.md}`、`.ai-agents/handoff.md`。本轮不要求修改八个 core 模块；若发现修复必须修改某一 core，必须写出原因和受影响测试，不许借机重构。
- BUILD 更新 `2026-12-17d`，相关版本断言同步，不删除版本检查；运行 `node .ai-agents/relay-dashboard/scripts/snapshot_build.mjs` 生成 `.ai-agents/relay-dashboard/builds/relay-retry-proxy.2026-12-17d/`，入口 + 8 个 core 共 9 个源码文件，另含 manifest.json；逐一验证字节数/完整 SHA256 与母本、清单一致，记录实际入口哈希。既有 17a/b/c 快照原样保留。
- Git 只提交本轮代码/测试/必要文档及 17d 快照；push 当前 `relay-core-routing`，核对远端 HEAD。禁止合并 main、force push、夹带无关文件。提交前确认当前分支与新计划所在 commit，若别的 Agent 已推进同一文件则先协调、不要覆盖。版本/哈希/测试计数以实际运行结果记录。
- **达成以上门槛即停止扩大工作，直接交接发布，不再生成一轮 Review 计划。** 记录延期项目、是否已授权部署、未验证真实模型能力的剩余风险。

### 5.2 生产上线（已有流程，不另建发布系统）

本计划的提交不是生产操作授权。若已有用户明确的本次上线授权且具备相应访问权限，门槛通过后直接执行；没有授权时仅报告“可上线”，请用户确认一次，不在未授权情况下读取或改动 AnZhi-PC/线上配置/进程。

有授权的发布执行者按 [.ai-agents/relay-dashboard/部署与回滚.md](../.ai-agents/relay-dashboard/部署与回滚.md) 17c 节和「换 build 的安全步骤」进行 17d 切换：

1. 核对线上实际 BUILD 与在途状态，正常备份当前二进制/脚本、配置及状态文件（保存备份路径与哈希，不输出 Key、口令或完整凭证）。确认可按原版本恢复。本来交接为 16h；若线上已变或存在未交接修改先辨别，避免覆盖新版本。
2. 配置有效规则：删除 fallbacks.minimax-m4；glm-5.4=[kimi-k3]、kimi-k3=[glm-5.4]、minimax-m3.1-flash=[glm-5.3-flash]；claude_session_routing=true，有效 idleMinutes=10；夜间 enabled=true、23:00–08:59、有效 forceAfterSeconds=300、night_model=deepseek-v4.1-flash、night_providers=[opencode]。检查 routing_rules 没启用旧 peak-glm-exhausted、未改变目标/优先级；OpenCode token 文件和上游同步，管理口令和外部脚本 Basic Auth 正常；fallback_error_pattern 至少含 1308、保留既有 2056/Token Plan/使用上限/公平使用，1310/1313 按实际证据确认，不通配所有 429。保存后从健康检查复核，不能把 Mock 配置视为线上配置。
3. 暂存入口 `.mjs.new` + `core.new/` + `manifest.new.json`，完整核验入口哈希、9 个源码文件集合/字节数/完整 SHA256；按模板彩排。夜间彩排遵守原 New API 禁入，绝不为测试临时关闭夜间规则；使用既有彩排授权与预算，不新增额外付费探针。
4. 等在途归零（不能强杀已开始输出的流）、`POST ?save=1` 保存成功后 Stop/替换/Start；不拆分 core 和入口部署。核对健康检查 build=2026-12-17d、有效配置/夜间/落盘及并发无负数；`node verify_page.mjs 2026-12-17d`、`node test_live.mjs` 按既有真实环境脚本验收。不要求真模型专项压测、截图或完整跨昼夜观测后才上线。
5. 启动失败、健康检查不通过、关键路由不符合预期、并发出现负数、持续无法完成正常请求或状态损坏时停止继续发布，使用切换前备份按原文档回滚；若回滚到 16h，**恢复切换前的原配置与 v1 状态备份**，先备份/移走 17d 写出的 v2 状态；16h 使用旧单文件暂存，不混新 core/manifest。保留失败日志，不在生产环境临时尝试未经验证的新补丁，也不开展旧版回滚专项演练。
6. 正常上线后使用日常流量观察；不把 24 小时观察当事前阻塞。报告线上实际 BUILD、切换时刻、健康和只读验收结果、备份/回滚可用性、未验证项。不宣称真实跨模型能力已验证。

## 6. 追踪、自审与任务终止

| 需求 | 任务 | 验收 | 当前状态 |
| --- | --- | --- | --- |
| R-01 | T-01 | D01/D02 + C01/C02 | 17c 独立复现，待修 |
| R-02 | T-02 | D03/D04 + C12/C13/C14/CAS | 非 SSE 断流独立复现，SSE flush 风险经源码确认，待修 |
| R-03 | T-03 | D05/D06 + C03/C05/C06/C08 | 17c 独立复现，待修 |
| R-04 | T-04（依赖 T-01～03） | 最终候选全量、模板、单镜像、9 文件哈希、授权的生产验收 | 待验证/授权 |

交接至少包含：(1) 三项修复和 D01–D06 结果；(2) 全量/模板/镜像日志、实际计数与 exit；(3) BUILD/manifest/SHA256/commit/远端 HEAD；(4) 线上实际状态（若没授权就写未部署、未重新核验）；(5) 四类延期事项与真实模型能力未验证说明。**不需要实现 O-01～O-04 才算完成，也不需要制定 17e 计划；若无发布阻断项，直接进入上线。**

### 可直接给执行 Agent 的提示词

> 以当前分支 relay-core-routing 最新 HEAD 为基准，严格执行本文件的 17d 最小上线方案。只修 T-01～T-03 的三个发布阻断问题，补 D01～D06，不做新渠道、新架构、UI、长期压测、泛化 Review 或 P2 优化。先完成定向回归，最终候选只跑一轮必要的现有全量及指定的部署检查，生成 17d 快照，提交并 push 当前分支，不合并 main、不 force push。若上线授权已明确且可访问生产环境，门槛满足即按现有部署与回滚文档执行；否则一次性报告“可上线”及授权需求。任何新发现的非上线阻断问题只记录，不扩大范围；没有阻断项即收口，不再提出下一轮优化计划。
