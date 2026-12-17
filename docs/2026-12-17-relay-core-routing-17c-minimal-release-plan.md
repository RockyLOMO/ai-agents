# Relay Core Routing 17c — 最小可发布修复计划

- 日期：2026-12-17
- 仓库 / 分支：`RockyLOMO/ai-agents` / `relay-core-routing`
- 核对基线：`fbc782e5bebac727634bfea5c8fac401f474073e`（2026-12-17b，远端 HEAD）
- 前置计划：`docs/2026-12-17-relay-core-routing-release-plan.md`
- 本计划仅处理 17b Review 的 5 项主流程问题，目标版本 `2026-12-17c`。与原计划冲突时以本计划的发布范围和验收要求为准。
- 以下源码行号均基于 fbc782e；实施时以函数和实际最新行号定位。已静态核对源码和测试；未独立重跑 17b、未读取生产配置、未执行真实 API 调用。

## 1. 发布范围与不变约束

17b 已经报告通过 15 套全量回归、release_routing 176 项、routing_core 439 项、tplcheck 26/26 和本地镜像四变体。不要重新做已完成的路由重构。只修改本计划 P1-01～P1-05 及其直接关联测试、必要发布配置/文档/快照。

保持下列行为：

| 规则 | 最终行为 |
| --- | --- |
| 优先级 | 夜间 1000 > 高峰 900 > 手动 800 > 已有绑定 700 > 原请求 0 |
| M4 | 只调用自身；无跨模型兜底 |
| GLM-5.4 | GLM → Kimi K3 |
| Kimi K3 | 同模型并发退避，耗尽/触及预留预算 → GLM-5.4 |
| M3.1 Flash | → GLM-5.3 Flash |
| 高峰 DeepSeek Flash | 工作日北京时间 09:00–12:00、14:00–18:00；新会话直接 GLM，已有会话空闲满 10 分钟且在安全点才主动迁移，活跃会话保持；GLM → Kimi，不退回 Flash |
| 夜间 | 北京时间 23:00–次日 09:00；新会话立即切 OpenCode；合格旧会话最多宽限 300 秒；23:05 起不再发起任何新的 New API 请求 |
| 夜间强制 | 截止后允许尝试继承未验证的工具循环；保留必要硬能力检查，不修改或伪造历史；不可用时明确失败，不逃回 New API |
| 普通跨模型 | 保持 17b 未验证工具循环限制；不修改能力矩阵使 Mock 通过 |
| 部署 | 只按新版入口 + 8 个 core 模块 + manifest 部署；不做旧版兼容/回滚专项 |

通用 `switch={mode,idleMinutes,forceAfterSeconds}` 以及现有 priority、假时钟、资源限额、Basic Auth、Key 池、SSE、CAS 全部复用；不要增加新架构或新供应商。

## 2. P1-01：正常响应释放并发槽过早

**现状（已核实）**：`relay-dashboard/relay-retry-proxy.mjs` L972 的 `if (!needBody) { finish(); return passThrough(...); }` 在响应体尚未转发完时释放槽位、删除 active；L581–617 的 passThrough 自身已有 end/error/close 清理。

**实施**：

1. 删除正常透传分支的提前 finish；由 passThrough 持有已取得的槽位直到上游响应 end/error 或客户端 close/abort。
2. 错误响应有界读完、排队失败、发送前拒绝等现有路径仍按各自生命周期释放；保留幂等 released/slot 防双释放。同步抛错和客户端断开也必须清理。
3. 正常长 SSE 不以总重试预算强制结束，不增加定时器，不修改 SSE 字节；保留 active 集合到响应结束。forwardPlain 同样不得提前释放。
4. 本项仅修正槽位和 active 生命周期，不调整默认最大并发数、不重做指标体系。

**验收**：max_concurrent=1，A 已返回 SSE header/message_start 且暂不结束时，B 必须排队，mock 上游收到的 B 请求数=0，inFlight=1；A message_stop/end 后 B 获准；正常结束/断流/客户端 abort 三路径最终 inFlight=0、queued=0、active 无残留。非流式慢响应同样持槽。

## 3. P1-02：真正发送前补齐夜间硬准入

**现状（已核实）**：入口 L928–959 在 acquire 后检查，但之后存在 await whole()、模型改写、Transport.send 内异步 gzip；`core/transport.mjs` L173–194 直到 ep.transport.request 才真正发请求。forwardPlain（入口 L620 起）只在 handle 初始判断夜间，排队/退避后不复核。requestSmall 已有 admitted 回调，可复用思路。

**实施**：

- `core/transport.mjs`：给 send 增加内部可选 admitted 回调（无配置项）；在所有异步准备完成后、真正创建上游 HTTP request 之前同步调用。覆盖 Buffer/gzip、StreamBody.send（L296 起）及 StreamBody.full 降级；拒绝时抛明确 TransportError（建议 code=admission-denied），不创建 socket/request，不计上游尝试。不要在 Transport 内选模型、调用路由器或引入循环依赖。
- `relay-retry-proxy.mjs` handle：把当前 target、有效 grace、实时 Date.now() 传入该回调，仍由 ProviderRouter.checkAdmission（读取最新 SNAP）决定。捕获 admission-denied：释放本次已占槽/探测/active 及本次临时压缩资源；未向客户端输出时复用 reroute，最多一次重算；检查最新时段/规则，必要时发 OpenCode。保持原始请求体、工具 ID、凭证和 Session；已发送响应不得重放。
- 保留原入口/候选/出队检查用于快速拒绝。最终检查必须在最后一个 await 之后，直到 request() 之间不得再次 await；已在截止前创建并发送的在途 HTTP/SSE 继续结束。
- forwardPlain：非 Anthropic 请求没有夜间宽限；每次真正发送前检查 primaryAdmitted()，23:00 起不得新增 New API 请求（含原来在日间进队列或退避的请求）。拒绝时回夜间 503 + 合理 Retry-After，不试图改造成 Anthropic 请求。
- 后台 requestSmall 保持现有 admitted 机制；不新增探测功能。全局 max_attempts / retry_budget_ms 不重置；预算已经用完时返回明确错误且不得发送 New API；不以强制切换为由无限重试。

**验收**：复用假时钟与受控 promise/barrier，不靠真实等到 23 点。分别让排队后读完整请求体、异步 gzip、流式准备、forwardPlain 退避跨边界；以 mock 收到 HTTP 请求/实际 transport 创建 request 的时刻断言截止后 New API 新请求=0。合规 Anthropic 请求仍有预算且目标能力满足时必须尝试 OpenCode；非 Anthropic 返回 503；现有 M25/M26 继续通过。

## 4. P1-03：并发限流不得泄漏原始 403

**现状（已核实）**：入口 L849 giveUp 依赖 concurrentGaveUp；L877 总预算/尝试上限可能先触发，L982 仅标 lastErrConcurrent，只有 L997 让给下一层才标 concurrentGaveUp。L1088 以及 remembered error 也存在直接透传路径。

**实施**：

1. 复用 provider-adapter.classifyError 的 concurrent 识别，将已分类的 lastErr/remembered error 或最终透传路径统一归一：403 + concurrent = 429 rate_limit_error、保留现有 final_retry_after_s/Retry-After 和标记；不能把所有 403 改成 429。
2. 覆盖 giveUp（次数/时间预算、没有兼容兜底、全部候选不可用）、upstream-aborted/upstream-too-large 使用 lastErr、缓存报错透传、forwardPlain；若后续候选确实返回其他错误，则按最后真实有效错误处理，不用旧并发错误覆盖真正鉴权错误。
3. 不将并发限流记为 Key 或模型额度耗尽、不因该错误长时间熔断；保留当前退避和下一层预留 ≥1 次尝试 + 10s。无需新增重试策略。
4. 夜间禁止发送导致的本地拒绝优先按夜间规则返回；已开始的 SSE 不重新包装、不重发。

**验收**：持续 Kimi 403 concurrent + max_attempts=1；总预算在退避中耗尽；工具循环兜底被安全校验拒绝；普通 403 鉴权；缓存/最后错误分支。前三类在无其他真实错误且未开始输出时最终 429，真正鉴权仍 403，均无无限重试。原 Kimi 退避成功、耗尽后 GLM 接管及双向不循环测试保持通过。

## 5. P1-04：夜间宽限以实际 Session 绑定判断

**现状（已核实）**：`core/model-router.mjs` L456 使用 bindingOf(day.model)，但 `SessionStore.confirm` 及入口 L968 是以 requested 为绑定键。原请求 Flash 被分流到 GLM 后，绑定键仍为 Flash；查 GLM 会找不到或找到其他请求的绑定。

**实施**：

- 在 evaluate 内明确保留当前 requested 对应的真实绑定（actualBinding），不要用目标 model 当绑定键。夜间宽限的依据必须是同一 requested 的实际已确认 model/provider、trusted、since、窗口起点、固定截止；与入口 graceBinding 的复核使用同一绑定语义。
- 宽限期内且工具循环未完成时，继续实际绑定的 model/provider，而不是高峰/手动规则算出的另一个模型。安全点可以立即迁移；未绑定、窗口后才绑定、非可信绑定不得取得宽限；23:05:00 整无宽限。不要把宽限变为按请求重新计时。
- 同一 Session 若有其他 requested 的绑定，不得借用其宽限。保留新会话即时 OpenCode 和 17b 的夜间最高优先级。

**验收**：15:00 Flash→GLM（实际绑定键 Flash），22:59:59 保持 GLM，23:00/23:04:59 工具循环仍为 GLM，23:05:00 新请求仅 OpenCode；再测同 Session 另有 GLM/Kimi 绑定时不串；安全点提前迁移、非可信/新绑定无宽限。断言实际 provider、model、固定 deadline、原 Session ID 和历史内容。

## 6. P1-05：夜间结束后恢复目标与实际绑定分离

**现状（已核实）**：`session-store.mjs` L75 仅 cur 存在且 model 改变时写 nightMigrated；新建 GLM 夜间会话没有旧绑定。model-router L398–405 在求意图时把 binding 替换成 prev，导致 fromModel 可能不是真实历史来源；入口 L720 在发送前 restoreNight，甚至 count_tokens 可触发，恢复失败仍提前改写绑定。

**实施**：

1. 区分实际来源和恢复目标：actualBinding/fromModel 始终代表当前 requested 最后一次已确认实际应答的模型及 provider；恢复目标只参与意图决策，不能作为历史来源。保持原 Rule 优先级，白天匹配的高峰/手动规则仍参与决策。
2. 夜间首次成功迁移时保存白天恢复目标：已有真实绑定则保留迁移前 binding（含 by/want）；夜间新建非 Flash 会话没有 cur 时，从 night-switch 计算出的白天意图建立恢复目标，不得伪造已确认的白天绑定、Key 或 trusted。原本就走 OpenCode 的会话不产生无意义恢复记录。
3. 恢复目标必须按 requested 隔离。优先复用 SessionStore 现有 bindings / nightMigrated；如单个 nightMigrated 无法表达多个 requested，最小扩展为按 requested 保存的恢复记录（或现有 binding 的可选字段，二选一即可，禁止两套状态同时维护）。当前版本 persist/save/restart 必须保留该记录；不要求重做旧格式迁移。
4. 夜间结束后仅正常 messages 到安全点才尝试恢复；工具循环未验证时继续当前实际绑定等待安全点。count_tokens 只读当前绑定/意图，不调用 restoreNight、confirm 或消耗恢复标记。跨模型恢复使用真实 fromModel/provider 及目标能力做既有硬校验；不借用夜间 forcedByDeadline。
5. 删除入口 L720 的发送前写入。将恢复提交放到实际目标成功接管的确认路径，沿用 CAS generation；HTTP 4xx/5xx、发送前拒绝、连接失败均保留实际绑定及恢复目标；SSE 若在确认有效响应前失败也不提交恢复。不要把旧 gen+1 覆盖当前 gen；每次确认单调增加、旧请求不能覆盖新请求。若已收到有效响应后中途断流，禁止重放，沿用现有流结果语义。若恢复目标失败但其他合法兜底模型成功接管，记录实际应答模型，恢复目标保留至安全点重评。
6. 只有目标已成功确认或更高优先级的合法白天意图成功替代时才清除相应恢复记录。禁止恢复失败就盲目循环切换、丢历史或修改 tool_result。

**验收**：
- 原 GLM、原 Flash→GLM 会话夜间迁移后，09:00 工具循环仍使用 Flash；安全点恢复 GLM，实际来源明确为 Flash，目标为 GLM。
- 02:00 新建原请求 GLM/Kimi 会话，夜间 Flash，09:00 后安全点回各自白天模型；02:00 新建原请求 Flash 会话不因夜间规则恢复到其他模型（正常高峰规则另行判断）。
- 恢复目标 429/503/400 且无成功兜底：实际 binding 与恢复记录不变；随后目标恢复可用，安全点成功后才更新；count_tokens 不改变绑定/gen/恢复记录；目标硬能力不足不得假装同模型跳过校验。
- 同 Session 多个 requested 各自恢复、CAS 旧响应不覆盖新绑定，当前版 save/restart 后仍可恢复。沿用已有 SessionStore 测试，不做旧版本 state 兼容专项。

## 7. 最小实施顺序与文件清单

| 顺序 | 工作 | 已核实文件 |
| --- | --- | --- |
| 1 | 修 P1-01、P1-02（共享发送/资源路径，先做） | relay-dashboard/relay-retry-proxy.mjs；core/transport.mjs；必要时 core/provider-router.mjs |
| 2 | 修 P1-03 | 同入口；必要时 core/provider-adapter.mjs、core/key-pool.mjs（错误归一/历史错误） |
| 3 | 修 P1-04、P1-05（共享绑定语义，串行） | core/model-router.mjs、core/session-store.mjs、同入口 |
| 4 | 补测试，跑定向/全量，改版本和发布文档，生成快照 | 下节列明 |

不新增核心模块、不重做 ConfigStore/Telemetry、不过度抽象；允许在现有文件内增加小型纯 helper。步骤 1/2 与 3 若并行必须协调入口文件，避免两个 Agent 同时覆盖 handle；推荐单 Agent 顺序完成。不要改动其他项目或无关分支。

## 8. 必须新增的最小 Mock 回归（复用现有套件）

每行至少有一条有效断言；计数按实际新增断言更新文档，不把用例编号当通过数。统一本地假 Key，测试时钟可控，严禁访问生产 Key。

| 编号 | 断言 | 优先落点（现有脚本目录 .ai-agents/relay-dashboard/scripts） |
| --- | --- | --- |
| C01 | SSE header 已到、message_stop 未到，第二请求继续排队；A 结束 B 才发 | test_resources.mjs |
| C02 | SSE abort/error 及慢非流式响应，槽位持有、释放恰好一次 | test_resources.mjs |
| C03 | 合格 Anthropic 请求完整 body 准备跨 23:05，截止后 New API=0，改发 OpenCode | test_release_routing.mjs |
| C04 | gzip/StreamBody 真正创建 request 前跨截止，admitted 拒绝且无发送 | test_routing_core.mjs 或 test_release_routing.mjs |
| C05 | 非 Anthropic 请求排队/退避跨 23:00，最终 503，主站无新增 | test_release_routing.mjs |
| C06 | 并发 403 + max_attempts=1/总预算耗尽，最终 429，不泄漏 403 | test_release_routing.mjs |
| C07 | 并发 403 + 兜底不兼容/后续异常/历史错误，429；真正鉴权 403 不改 | test_release_routing.mjs |
| C08 | Flash→GLM 的实际绑定在 23:00、23:04:59 有宽限，23:05:00 无宽限 | test_release_routing.mjs |
| C09 | 同 Session 多 requested 不借用宽限；安全点/新会话立即切 | test_model_switch.mjs |
| C10 | 夜间新建 GLM/Kimi，结束后按安全点恢复；原 Flash 不误恢复 | test_release_routing.mjs |
| C11 | 夜间旧绑定恢复，工具循环等待；真实来源为 Flash，能力不足明确拒绝 | test_model_switch.mjs |
| C12 | 恢复失败保持实际 binding、gen、目标；成功才确认 | test_release_routing.mjs |
| C13 | count_tokens 只读；CAS 旧响应不能覆盖新绑定；多个 requested 隔离 | test_routing_core.mjs |
| C14 | 当前新版保存/重启恢复标记仍在；不做旧版迁移演练 | test_persist.mjs 或 test_routing_core.mjs |

定向回归先跑：`pwsh -NoLogo -NoProfile -File .ai-agents/relay-dashboard/scripts/run_all.ps1 -Only test_release_routing.mjs,test_resources.mjs,test_model_switch.mjs,test_routing_core.mjs,test_persist.mjs`。

最终发布门槛：改 BUILD 后跑现有全量 `pwsh -NoLogo -NoProfile -File .ai-agents/relay-dashboard/scripts/run_all.ps1`（15 套件全部 exit=0，无 FAIL）；保留原有效断言。旧断言若恰好在验证被修复的错误语义（例如 restoreNight 提前改状态），更新为新正确行为并列明原因，不删除测试覆盖。已有 17b 其他功能不回退。脚本输出日志目录、退出码和实际通过数要写入 handoff。

## 9. 17c 发版检查与交付

1. `relay-dashboard/relay-retry-proxy.mjs` BUILD 改为 `2026-12-17c`，相关版本断言同步。更新 README、.ai-agents/relay-dashboard/{测试套件.md,部署与回滚.md}、.ai-agents/handoff.md；能力文档仅注明仍未实测，不填写假验证。
2. 执行现有 `tplcheck.mjs`（26/26 或新增后全部通过），按 17b 的本地镜像命令跑 `mirror_local.mjs`（off/default/pending/active，现有 verify_page/test_live 全过）。不重新设计页面、不补截图专项。
3. 用现有 `snapshot_build.mjs` 生成 `.ai-agents/relay-dashboard/builds/relay-retry-proxy.2026-12-17c/`；入口 + 8 个 core 文件共 9 个源码文件，另有 manifest。核对文件集合、字节数、完整 SHA256 与母本一致，快照不得手工复制错误版本；记录入口哈希前 16 位。
4. 生产配置核对（目前未读取实际配置；由有授权的发布执行者核对，不把 Mock 配置当线上配置）：删除 fallbacks.minimax-m4；glm-5.4=[kimi-k3]、kimi-k3=[glm-5.4]、minimax-m3.1-flash=[glm-5.3-flash]；claude_session_routing=true、有效 idleMinutes=10、夜间 enabled=true、23:00–08:59、有效 forceAfterSeconds=300、night_model=deepseek-v4.1-flash、night_providers=[opencode]。检查 routing_rules 覆盖项没有启用旧 peak-glm-exhausted 或更改目标/优先级。OpenCode 上游及 token 文件同步、管理口令和外部脚本 Basic Auth 正常。fallback_error_pattern 必须覆盖实际 GLM 额度码（至少 1308；保留既有 2056/Token Plan/使用上限/公平使用及已配置规则，按实际错误确认 1310/1313；不要用通配所有 429）。保存后核对健康检查有效规则与配置，不输出 Key。
5. 只按新版部署：入口 .mjs.new + core.new/ + manifest.new.json 完整同步/核验，按现有部署文档彩排、等待在途结束、POST save、Stop/替换/Start、健康检查及管理页验证。不要扩展旧版部署与回滚机制；基本配置/状态备份是正常发布保护，不增加专项演练。未获明确生产部署授权，不触碰 AnZhi-PC/线上进程/配置；达到可发布状态后报告，由用户决定上线。若用户授权上线，按既有流程完成，不新增真实模型专项测试或未经授权的付费探测。
6. Git commit 并 push 当前分支，核对 origin/relay-core-routing 与 HEAD；不得合并 main、force push。最终报告：修复点、C01–C14 对照证据、全量日志、build/manifest、commit、线上实际状态、未验证项。若遇阻塞如实报告，不声称发版成功或 Mock 证明真实模型兼容。

## 10. 明确暂缓 / 终止条件

R18、真实模型兼容性矩阵、真实昼夜切换（用户日常使用验证）、24 小时压力测试、旧版迁移/回滚专项、UI 美化、通用规则引擎扩展、历史注释/peakGlm 清理、手动与高峰反复竞争专项、Command Code、xiaofan-hub 接入及 OpenCode 免费模型发现全部暂缓。保留已有资源和安全机制。

只要 P1-01～P1-05 的必要修复、C01–C14、现有全量回归和新版部署核验完成，即停止扩大范围，交付可发布 17c。真实模型接续仍未验证；夜间截止的强制尝试可能收到目标模型错误，此风险按用户已确认的上线策略接受，但绝不允许绕回 New API。
