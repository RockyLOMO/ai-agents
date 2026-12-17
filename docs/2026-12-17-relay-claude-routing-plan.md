# Claude Code 专用中转：轻量化安全切换与会话路由实施计划

- 日期：2026-12-17；修订：v3（统一路由规则、全链路复用审查、Command Code 扩展边界）；状态：待实施（本提交仅计划）
- 基线：main / db4a0f73ce3d1119251b06e91119af4948c0ee16，BUILD=2026-12-16h
- 范围：relay-dashboard/relay-retry-proxy.mjs 及拟新增 core 模块、现有测试、README；只保证 Claude Code CLI 的 Anthropic Messages / count_tokens 链路，不扩展其他客户端、OpenAI 协议或多租户。
- 原则：个人使用、内存优先、少磁盘 IO、无新增运行时依赖、无数据库/Redis/消息队列；不重写已经稳定的 gzip、流式上传、HTTP keep-alive、SSE 透传与看板。
- 线上状态：README 记录 16h 已于 12-16 23:44 发布；本计划未连接生产、未使用用户凭据、未执行测试。实际线上配置、模型能力及第三方响应需实施时核实。不得将凭据或真实请求内容提交到公开仓库。此前聊天中暴露的入口凭据需由用户轮换。

## 1. 用户决策与范围冻结

| 项 | 决策 |
|---|---|
| 客户端 | 仅 Claude Code CLI；原客户端模型别名、max effort 等尽量不改 |
| 底层抽象 | ModelRouter、ProviderRouter、KeyPool、SessionStore、ProviderAdapter、Transport 六个路由/转发核心模块，另抽 ConfigStore、Telemetry 两个共用支撑模块；原生 ESM、同进程 |
| 统一路由规则 | 夜间硬切换、手动强制、时段分流、会话绑定、请求默认模型、失败兜底全部收口；新增常见规则仅改配置，不修改 handle/Transport/KeyPool |
| 供应商范围 | 本期仅现有 New API、OpenCode；Command Code 为下一步接入目标，本期用通用适配器与 mock 验证扩展能力；DeepSeek 官方 API 暂不考虑，不配置、不接入、不测试其真实接口 |
| 夜间 | 硬规则：北京时间默认 23:00–次日 08:59（含最后一分钟），可以安全点延迟数分钟，不能长期继续 New API；结束后不强制立刻来回切换 |
| Key 策略 | 删除 random（含其加权/随机组内选择分支）；保留已有组级 sticky（默认保持 300s，兼容可选）；新增 session-sticky 并作为默认；Key 限额/失效时自动换可用 Key |
| 切换模式 | strict / compatible / aggressive 三种，默认 aggressive；任何模式都不得绕过协议和容量硬限制 |
| 额度感知调度 | 本期不实现按剩余百分比预测/降权/预留；现有 OpenCode quota 查询、显示保留；真实明确限额响应仍参与熔断与回退 |
| 内存 | 所有请求体、队列、会话、熔断、统计留内存；不用临时文件承载请求体；只加轻量有限容量保护 |
| 管理鉴权 | 统一现有 Basic Auth（含 health/read/write/save）；移除仅凭 Host 免鉴权；转发入口仍用现有 Bearer/x-api-key 和 allow 规则 |
| 成本统计 | 先准确记录 usage、缓存、实际供应商与切换；价格可配置且明确为估算，不开发预测系统 |
| 发布 | 本计划提交不部署；实施完成先本地/镜像验证，生产切换另行通知用户，不打断正在执行的 Agent |

未指定的数值均为建议默认值，可根据实测调整：夜间宽限 5 分钟、会话 TTL 72h、会话容量 10000、请求内存预算 512MiB、单请求 64MiB、队列 128。重点是防异常，不以复杂限额系统限制个人使用。

## 2. 基线源码核对

以下行号均基于上述 commit，不是实施后的固定行号。

| 位置 | 现状 | 改动 |
|---|---|---|
| L176–205 makeUpstream/routes/nightDest | 一个模型只能映射一个上游，夜间目标取第一个模型 | 同模型可映射多个 provider；显式夜间模型和允许的 provider |
| L220–267 computeHot | 跨上游 fallback 被禁止；random/sticky 两种 Key 策略 | 校验模型/上游能力、通用链及迁移配置 |
| L296–318 hotReload | oldIdle === SESSION_IDLE_MS 时也清除熔断 | 按实际变更局部清理，UI 配置不清状态 |
| L349–518 makePool | 分组权重、冷却、组级 hold；冷却按源模型+层级 | 复用权重，新增会话 Key 亲和；按实际目标模型和真实额度主体冷却 |
| L527–541 bodyModel/swapModel | 首 256 字节优化，只改 model | 保留正常快路径；仅必要时结构化解析与适配 |
| L656–715 auth/acquire/release/readAll | 主池 allow 校验、每上游 FIFO；无队列/请求体硬上限 | 简单内存计数、队列上限及中止清理 |
| L754–900 filterHeaders/StreamBody/sendUpstream | gzip、流式上传、原样 SSE；错误响应收全 | 复用；修复编码头与取消/大小限制，必要时完整缓冲 |
| L924–1048 sessionRouter/sessions | Flash→GLM 时段分流，空闲 10 分钟切；看板和路由共用容量 | 统一会话状态机，识别安全点，路由与展示独立 |
| L1050–1426 handle | 夜间直接改 model，GLM 回 Flash 特例，错误回退与强制探测 | 统一候选链、校验、会话绑定、总重试预算，删除特例 |
| L1430–1454 emergencyForward | 异常时可能原样转发 | 不得绕过夜间、认证或能力检查；异常返回标准错误 |
| L1460–1519 recentAllowed/observeSession/noteRecent | Host 免鉴权，统计以 HTTP 状态为主 | 统一现有鉴权；区分 SSE 完成/错误/中断 |
| L1587–1598 normTok/noteTokens | 以数值相等判断缓存是否重复计数，Int32Array 累加 | provider usage 归一化，Float64Array 计数 |
| L1646–1817 persist | 旧版 session binding 与看板一起落盘 | 兼容读旧快照，新增紧凑元数据；降低写频 |
| L1916–1942 refreshGoQuota | 官方额度查询仅显示 | 保留，不接入本期调度 |
| L2663–2935 admin/server | GET/POST 管理与转发混用入口；health 依赖 Host | 统一鉴权、资源准入、结构化错误 |

## 3. 底层抽象（必须实施，不只是把函数改名）

### 3.1 目标与模块边界

现有 relay-retry-proxy.mjs 同时处理业务路由、Key、网络、看板，未来增加供应商时不能继续在 handle 中增加 if (provider === ...) 分支。采用 Node 原生 ESM、普通函数/对象、Map；不使用依赖注入框架、不引入第三方包、服务进程仍只有一个。以下路径和接口为拟新增，实施时以源码为准；不为每个小函数单建文件。

| 文件（相对 relay-dashboard/） | 职责与最小接口 | 从现有代码迁移/复用 |
|---|---|---|
| core/model-router.mjs | ModelRegistry、ModelRouter、内置 RouteRule registry：resolveIntent(meta, session, policy, now) → 有序逻辑模型候选、允许 provider 集合、切换原因/截止；validateCandidate(meta, targetCapabilities) → allow/deny + reason；inspectHistory(meta) → 安全点/历史能力要求 | canon、peakHours、nightCfg/nightActive、fallback chain、sessionRouter 内模型决策、handle 夜间/force/GLM 特例。只做逻辑模型和约束，不选 Key、不发 HTTP |
| core/provider-router.mjs | ProviderRouter：listCandidates(intent, snapshot, binding) → provider×wire model 有序目标；selectNextAttempt(ctx, failure) → 下一候选或终止；checkAdmission(target, now, policy) → 是否仍满足夜间准入 | routes、跨上游 fallback、handle 中 provider 选择、重试决策；只看配置、已知冷却、会话和并发，不解析凭据、不直接请求网络 |
| core/key-pool.mjs | KeyPool：pick(target, binding, exclude, now)、reportFailure(keyId, target, error)、reportSuccess(...)、reload(snapshot)；输出稳定 Key ID/内部凭据句柄 | makePool、smoothStep、pickSticky、熔断/回探。管理 group 权重、session-sticky 绑定、账户限额主体；禁止了解时段和逻辑模型兜底顺序 |
| core/session-store.mjs | SessionStore：get/peek、begin、commit/abort、scheduleSwitch、evict、snapshot/restore；generation 防旧请求覆盖 | sessions、busy、touchSession、evictSession、binding、force。仅保存元数据，不保存完整历史；与 dashboard recent_page_count 解耦 |
| core/provider-adapter.mjs | 统一 AnthropicAdapter 合约：prepareRequest(meta, rawBody, target)、classifyError(status, headers, boundedBody)、normalizeUsage(event)、inspectResponse(event)、可选 readQuota；通过 adapter registry 按配置取适配器 | swapModel、请求认证头生成、usage 归一、错误匹配；共享通用 Anthropic 实现，仅存在实测协议差异时加小型 provider hook。不是每家重复实现整个协议栈 |
| core/transport.mjs | Transport：acquire/release、send(target, prepared, signal)、stream/abort；独立连接池、缓冲预算、gzip、SSE、超时、头过滤 | makeUpstream 的连接池部分、StreamBody、sendUpstream、readAll、filterHeaders、并发槽。传入已确定的 endpoint/headers/body，禁止自行选择模型、供应商或 Key |
| core/config-store.mjs | ConfigStore：统一配置 schema/default/compile/diff、文件读取/校验/热加载、串行原子写入；公开脱敏视图与 snapshot | CLI/config、computeHot、refreshPool 的文件读取部分、checkConfig、saveSettings、writeFileAtomic、persist 的原子写辅助；不负责选路 |
| core/telemetry.mjs | Telemetry：attempt 生命周期、usage/错误/会话聚合、环形窗口、snapshot/restore、低频日志；提供脱敏只读 view | active/RECENT、noteRecent、noteUsage 的聚合部分、useTok/useQuota、stateSnapshot/Restore、log/flushLogs；不参与路由，不依赖 HTML |
| relay-retry-proxy.mjs | Composition Root：读取配置、组装模块、管理鉴权与 HTTP 入口、handle 编排、看板和现有持久化 | 保留入口与控制面；handle 不再维护多套供应商/模型分支，原 dashboard HTML 不拆、不重写 |

模块间只传普通对象/引用，不做全量 JSON 深拷贝。依赖方向：入口组装 → ModelRouter → ProviderRouter → KeyPool，SessionStore 由入口注入供路由读写；ProviderAdapter 准备协议，Transport 独立执行。核心模块不得反向 import 入口或看板；不通过共享全局变量隐式耦合。统一通过配置快照（带 generation）和注入的 now()、log()、transport() 进行测试；不依赖生产时钟或网络。

### 3.2 最小通用数据契约

- RequestMeta：sessionIdHash、logicalModel、requestedWireName、isCountTokens、historySummary、contextEstimate、maxTokens、requiredCapabilities、originalBody（引用）；只在需要时解析。
- ModelIntent：logicalModelCandidates[]、allowedProviderIds（夜间硬约束等）、policy、reason、deadline、matchedRuleIds、configGeneration；ModelRouter 不含具体供应商认证。
- RouteTarget：logicalModel、providerId、wireModel、adapterId、capabilities、endpointRef、keyPoolRef；实际模型与客户端声明分开，不含密钥明文。
- AttemptContext：target、keyId、sessionGeneration、attemptNo、deadline、signal、committedToClient；密钥仅在适配器组装上游头时通过内部句柄读取。
- AttemptResult：kind（success/rate_limit/quota/auth/model_unavailable/protocol_error/transport_error/incomplete_stream 等）、scope、retryAt、usage、stopReason、responseCommitted；错误分类不得把普通 429 当作账户月限额。
- SessionBinding：session + logicalModel → providerId、keyId、generation、lastCompleted、pendingSwitch；不存完整请求或原始 session ID。

handle 的唯一路径：鉴权/资源准入 → 请求摘要 → ModelRouter.resolveIntent → ProviderRouter.listCandidates → KeyPool.pick → Adapter 校验/适配 → Transport.send → Adapter 分类/usage → SessionStore/KeyPool 更新 → 成功透传或统一回退。每次实际发送（含重试、探测、count_tokens、排队取槽后）必须调用同一夜间准入；已发送响应不重放。所有模块复用一份不可变路由快照，不因重试递归调用 handle。夜间规则属于 ModelRouter/ProviderRouter，不允许写死 OpenCode 作为网络层特例；配置默认只允许 OpenCode。

### 3.3 供应商扩展合约

本期生产仅使用现有 New API 和 OpenCode；Flash 的 provider list 默认只有 opencode。下一步会增加 Command Code：本期通过独立 mock provider 验证仅新增配置即可路由、独立认证/连接池/Key 池、正确 wire model、同模型故障转移、夜间准入和独立 usage；不要求现在购买或启用 Command Code。真实接入时以当时官方文档和最小实测确认 base URL、wire model、Anthropic 认证、count_tokens、Thinking 历史和 usage 格式；如通用 adapter 已兼容，仅改配置；如有差异，仅在 adapter registry 增加小 hook 和 fixture，不修改 ModelRouter、ProviderRouter、KeyPool、SessionStore、Transport 或 handle。DeepSeek 官方 API 本期及下一步明确不纳入，不写专属 adapter、配置样例、真实调用或探测。通用合约保留以后扩展能力，但不提前实现未使用功能。

### 3.4 部署兼容

现有部署及历史 build 为单 mjs，拆分源码必须同步修改部署/测试/镜像/回滚链路，不能漏传模块。保持原入口文件名和 Node 启动参数不变；采用原生 ESM 文件随入口同版本复制（启动时模块加载，不增加逐请求 IO），无需 bundler。新 build 保存入口与 core/ 文件的完整同版本快照，发布前校验清单和 SHA256；禁止新入口搭旧 core。旧 16h 单文件 build 原样保留可独立回滚。实施时检查 Install-RelayProxyTask.ps1、relay-retry-proxy.bat、.ai-agents/relay-dashboard/scripts 下 deploy-rehearsal.tpl.ps1、deploy-switch.tpl.ps1、mirror_local.mjs、preview_setup.ps1 及所有复制单 mjs 的 mock/test 脚本（以实际检索结果为准），统一复用一份文件清单/复制帮助方法，不为每个脚本重新维护模块列表。生产发布仍须先通知用户；本次只提交计划。

### 3.5 统一路由规则（V3 必做项）

不是只把夜间 if 搬到 ModelRouter，而是将全部“什么时候、对哪些会话、使用哪个模型、允许哪些供应商、失败后如何回退”的逻辑收口为规则。普通时间段/工作日/模型分流新增配置即可；新条件类型才在 model-router.mjs 增加小型内置 handler。无需脚本 DSL、eval、数据库、新进程或定时为每个会话运行任务。

#### 3.5.1 通用规则契约

- RouteRule = {id, enabled, priority, phase, match, action, switch}。id 唯一，priority 越大越先，同级保持配置顺序；phase 仅 constraint / intent / fallback。match 为有限内置字段（logicalModels、requestedAliases、originalProviderIds、weekday、timeWindows、sessionState、forcePresent、idleMinutes、failureKinds），字段间 AND、字段值集合内 OR；failureKinds 仅用于 fallback。时间统一北京时间 UTC+8、半开区间、跨午夜；旧配置 08:59 含整分钟归一为 09:00 exclusive。
- action 仅内置类型 restrictProviders、preferModel、keepBinding、useForcedModel、useRequestedModel、appendFallback；可携带 models/providerIds。switch 控制 prefer-safe 和 graceSeconds，最终仍受全局 strict/compatible/aggressive 及协议容量限制。已知硬限制不可由优先级覆盖。无执行任意代码的能力。
- RouteDecision = {matchedRuleIds, intentRuleId, constraintRuleIds, reason, orderedModels, allowedProviders, pendingSwitch, deadline, configGeneration}。看板、日志和测试直接消费该结果，不独立重复计算规则。
- constraint 全部评估，允许 provider 取交集，最早硬截止生效；intent 取最高优先级匹配的有效意图；fallback 只在分类失败或候选耗尽时激活，按配置追加候选并去重，不能扩大约束。无候选返回标准错误，不跳过限制。已有真实绑定的夜间宽限是明确的 constraint 状态，而不是无条件放行。
- ModelRouter 仅产出意图/约束，SessionStore 管状态，ProviderRouter 展开候选，KeyPool 管可用性；ProviderAdapter 负责协议兼容及错误分类。任意真实 send（含后台探测、count_tokens、取槽后、重试）用最新时间/有效硬约束再校验；普通请求使用同一份不可变配置快照，硬约束热更新例外重新检查，旧快照不能绕过夜间截止。

#### 3.5.2 现有规则迁移清单

| ruleId | phase / priority | 匹配与动作 | 原实现 |
|---|---|---|---|
| night-limit | constraint / 1000 | 夜间 provider 白名单，默认 opencode；仅既有 New API 真实绑定可在 300s 宽限内完成当前回合，硬截止后不发 New API | nightCfg/nightActive、handle nightNow/night、probeKeys、emergency |
| night-switch | intent / 1000 | 选 night_model（默认 Flash）；已经使用获准 provider+同名模型则保持；原 force/日间意图保留；安全点或硬截止按模式迁移 | NIGHT_MODEL/NIGHT_AS、handle L1086–1110 |
| manual-force | intent / 900 | 会话手动指定模型，遵循硬约束及协议保护；取消后重新评估意图 | sessionForce/forceAs、forcedModel |
| existing-binding | intent / 800 | 延续已有模型；遇合法日间迁移条件/夜间结束恢复时让出意图，不能阻挡迁移规则；provider/key 亲和由下层实现 | sessionRouter busy/sessions、GLM 绑定 |
| weekday-peak | intent / 700 | 工作日 09–12、14–18，Flash 新会话优先 GLM；既有 Flash 空闲达到阈值且历史在安全点才迁移 | peakHours、claude_session_routing |
| requested-model | intent / 0 | 使用客户端指定逻辑模型；没有匹配分流则正常路由 | bodyModel、routes.get、primary |
| same-model-failover | fallback / 900 | 先原 provider 其他合规 Key，再同逻辑模型的下一 provider；成功后保持新绑定 | weightedPick、candidates、key retry |
| peak-glm-exhausted | fallback / 800 | 仅原时段分流绑定 GLM 且符合现有全池限额条件时回 Flash；不对手动强制/普通 GLM 请求擅自启用 | glmExhausted、quotaReturn/递归 handle |
| configured-model-chain | fallback / 700 | 配置的有序跨模型兜底，强制模型的有效链按现有语义生成；协议/容量通过才使用 | FALLBACKS/CHAINS、FB_FORCE、level/via |

夜间优先于手动强制和时段分流；日间 GLM 绑定跨时段保留，夜间迁移后的恢复按第 5 节；手动指定并不等于允许不兼容切换。用户可继续使用现有看板入口，旧 night_opencode_*、claude_session_*、fallbacks、model_upstreams 配置只在 ConfigStore 编译成以上规则一次；不得同时保留两套生效逻辑。

#### 3.5.3 扩展配置示例（拟定 schema，不是现有可运行配置）

```json
{
  "routing_rules": [
    {
      "id": "night-limit",
      "phase": "constraint",
      "priority": 1000,
      "enabled": true,
      "match": {"timeWindows": [{"from": "23:00", "toExclusive": "09:00"}]},
      "action": {"type": "restrictProviders", "providerIds": ["opencode"]},
      "switch": {"mode": "prefer-safe", "graceSeconds": 300}
    },
    {
      "id": "night-switch",
      "phase": "intent",
      "priority": 1000,
      "enabled": true,
      "match": {"timeWindows": [{"from": "23:00", "toExclusive": "09:00"}]},
      "action": {"type": "preferModel", "model": "deepseek-v4.1-flash"},
      "switch": {"mode": "prefer-safe", "graceSeconds": 300}
    }
  ]
}
```

上例只展示夜间两条规则，不覆盖内置默认、手动强制和回退规则；实施时按 id 归并覆盖，禁止删除必需的 requested-model 默认规则；同一夜间策略的约束和意图共用编译后的时间窗口/宽限，不维护两份时钟判断。若旧字段与显式规则冲突，显式规则按 id 优先，启动/保存时给出明确冲突提示（同一规则只生效一次）；设置页旧控件写入同一规则源。校验未知模型/供应商、重复 id、无效时间、空白名单、环形 fallback，原子拒绝非法快照。常用日间分流/模型偏好只通过配置添加，不编写 handler 分支。未来 Command Code 启用后，仅修改 Flash provider 列表及明确需要的夜间白名单，不增加夜间专用代码；DeepSeek 官方仍不纳入。

### 3.6 全链路复用专项（基于 16h 源码再次审查）

以下为本期一并收口的具体重复点；原先已有的良好实现（HTTP keep-alive、gzip、分组权重、原子快照、看板图表）迁移复用，不重新造轮子。

| 复用项与源码证据（基线行号） | 统一归属及实施内容 | 不做 |
|---|---|---|
| 配置：L154–171 CLI、L220–318 computeHot/hotReload、L2696–2729 checkModelUpstreams/checkConfig、L2775–2838 saveSettingsNow 各自校验及默认值；L2781 仍写 random | ConfigStore 统一 defaults/schema、CLI override、normalizeLegacy、compile/validate、diff；启动/热加载/设置保存共用，区分 hot vs restart。对非法快照保留旧值；文件存在但校验失败不能因 mtime 未变而谎报已生效 | 不引入 JSON Schema 库或通用配置平台 |
| Key 文件：L586–611 refreshPool、L2707–2709 校验、L2755–2769 权重保存各自读/解析；刷新整个池丢状态 | ConfigStore.readPoolConfig 统一 token_file 与 keys.json；KeyPool.reload 以稳定 ID 合并；组权重修改复用同一 snapshot/diff，保留冷却、绑定；删除 Key 立即不可选；不因格式/无关设置清状态 | 不把凭据复制到持久化统计 |
| 时间/状态：L271–286 nightActive、L924–927 peakHours、L1012–1048 sessionRouter、L1086–1110 强制/夜间、L1154–1159 特例 | ModelRouter RouteRule + SessionStore，统一注入 now，避免多个时钟口径、多个 binding；取消递归 handle 与按模型写死的条件 | 不新增 cron、每会话 timer |
| 失败路径：L1204–1347 403/401/503/429 各自冷却、重选、重置 attempt，L1407–1423 网络重试 | Adapter.classifyError → KeyPool.reportFailure → ProviderRouter.selectNextAttempt 一条循环；统一 Retry-After、全局预算、scope/cooldown、trace 原因；gzip/chunked 降级是 transport retry，不污染额度 | 不用通用复杂熔断框架 |
| 上游调用：L622–635 upAsk 独立 http.request/readAll，L636–651 probeKeys 只在整轮开始判夜间，L869–900 sendUpstream，L1928–1942 refreshGoQuota 另用 fetch | Transport.send / requestSmall 复用连接、取消、超时、有界读与发送前 admission；Adapter 可选 probeMetadata/readQuota，统一小请求调度（每 provider 单 flight、TTL、失败退避），保留 OpenCode 额度仅展示；probeKeys 在每个请求实际发送前重新校验，跨 23:05 后不继续发主站。usage endpoint 可走独立可信 host 配置，不跨域转发客户端凭据 | 不新增供应商额度预测、不要给所有 provider 强制探测；Command Code 真实探测后续才启用 |
| 请求/响应解析：L521–541 model 首块、L1001–1011 role 字符串扫描、L723–752 usage 片段扫描、L1383–1405 SSE 透传 | Adapter 统一 request metadata 和惰性 JSON 解析；SSE 事件读取共用一份增量 decoder，处理 event/data 多行、CRLF、UTF8、跨 chunk、message_stop/error、usage 与 stopReason；解析只服务状态/统计，原字节透传不变；非流式使用相同事件结果契约。保留首块快路径，普通请求不强制 JSON.parse 全文 | 不缓存整个 SSE，不全量重序列化 |
| 生命周期：L695–715 acquire/release/readAll、L787–865 StreamBody、L1188–1200 finish、L1398–1423 error/end/close、L1430–1454 emergency、L2923–2935 server close | Transport 封装每 attempt 的幂等 release、abort、上传/排队计数和有界读取；统一 finalization，异常不把半截请求当成功，响应已提交绝不重发；Telemetry 按一次 attempt/一次 logical request 独立归档 | 不为每条事件建多个状态机/定时器 |
| 统计：L1476–1519 observeSession/noteRecent、L1561–1645 多个 ring/map、L1646–1817 state restore/import、L1828–1915 usageData、L1999 recentData | Telemetry 共用 bounded ring 的 slot/epoch、counter、snapshot/restore；分开 attempt 与 request；实际 provider×model 作为归属，不以 UI 推断；同一 snapshot 供 health/recent/json/ajax/settings 读，渲染仅展示；不修改历史图表布局 | 不引入全链 tracing、指标数据库 |
| 管理：L1466–1473 recentAllowed、L2663–2687 serveJsonPost、L2840–2901 serveWrite/serveRecent、L2907–2919 health | 入口内统一 admin endpoint dispatch、Basic Auth、大小限制、标准 replyJSON/replyError/escapeHtml；健康、读、写统一鉴权，未知管理路径不透传，save 等改变状态的动作使用 POST（现有部署调用同步迁移，旧 GET 不产生写入）。管理视图只用脱敏字段和统一配置编译结果 | 不换 UI 框架，不另起管理端口 |
| 磁盘：L547–571 log/flushLogs、L1776–1817 savePersist/loadPersist、L2730–2739 writeFileAtomic | ConfigStore 共用 async atomicWrite（同目录、保留 BOM/EOL 约定、短重试、串行每文件写；不同路径无全局锁）；Telemetry 复用持久化 helper，dirty/generation 检查，无变化不写。日志沿用批量滚动，不在热路径同步 IO；配置仍每 2s 轻量异步 stat，变化才读取，不做持续全量读；手工保存时才写 | 不做跨文件事务日志；设置+分组权重分别文件提交，部分失败明确返回 changed/failed，不谎报全部回滚 |
| 测试：test_sessions/test_force/test_settings/test_persist/test_sticky/test_upstreams 重复 write/start/stop/wait/health/state、假时钟、auth、请求体 | 新增 .ai-agents/relay-dashboard/scripts/lib/relay-test-kit.mjs：createSandbox、copyBuild、start/stop、waitUntil、fakeClock、mockProvider、request/health/state、fixture（脱敏 Claude CLI messages/Thinking/tool blocks），先迁移上述六套，保留原断言；新 test_routing_core/test_model_switch/test_resources 全部复用；mock_chain 复用必要 fixture，PowerShell 现有套件继续跑 | 不把现有测试全改成新框架，不删除专项断言 |
| 构建/发布：原入口单文件复制多处，V2 已要求模块同版本 | 第 3.4 节统一一份 build 文件清单及复制/校验 helper；测试使用相同清单；Windows 脚本保留入口和运行方式，旧单文件 build 可回滚 | 不引入 bundler、npm 依赖或自动生产部署 |

补充边界：配置与统计可调用同一个原子写辅助，但不反向依赖路由；Telemetry 只订阅入口显式结果，不允许日志/统计异常影响请求；管理操作不直接修改 KeyPool 内部 Map；SSE 只由 Transport 处理 I/O、Adapter 解码事件。所有抽象以实际复用为验收，不允许仅新增同名 facade 而旧逻辑仍在 handle 中执行。

## 4. 配置与模型能力

### 4.1 推荐配置语义（字段名为实施提案）

| 配置 | 默认/规则 |
|---|---|
| model_switch_policy | aggressive；仅接受 strict/compatible/aggressive |
| routing_rules | 可选按 id 覆盖的内置规则配置，缺省从旧字段编译；仅允许第 3.5 节字段/动作；非法整份拒绝 |
| key_pick | session-sticky；sticky 仍可配置；旧 random 迁移到 session-sticky 并告警一次，设置页移除 random |
| key_hold_seconds | 300；仅 sticky 使用 |
| session_max / session_ttl_minutes | 10000 / 4320；不受 recent_page_count 影响 |
| claude_session_idle_minutes | 保留 10；仅辅助判断，不等于安全点 |
| night_opencode_enabled/from/to | 保留 true / 23:00 / 08:59 |
| night_switch_grace_seconds | 300；合法范围 0–600；到期强制执行夜间准入 |
| night_model | deepseek-v4.1-flash（归一名）；night_providers 默认 [opencode]；未来启用 Command Code 后，只有明确配置才允许夜间使用它 |
| max_request_bytes / max_buffered_bytes | 67108864 / 536870912；包含原始请求、改写副本、gzip 和保留缓冲的预算，允许配置但不能无限 |
| max_queued / queue_timeout_ms | 128 / 120000；按上游队列，总量受内存预算约束 |
| upload_idle_timeout_ms | 120000；仅上传阶段，SSE 长响应不受此限制 |
| retry_budget_ms / max_attempts | 120000 / 12；仅代理内部重试阶段，从首次尝试算起，不限制成功流的生成时间 |
| persist_interval_s | 默认建议 300（已有显式配置保留）；无变化不写；可关持久化 |

配置示例不含凭据，沿用 key 文件和 allow；路径不变。新增 model_providers 映射每个逻辑模型到有序 provider 列表（本期 Flash: [opencode]；未来启用 Command Code 后可变为 [opencode, commandcode]）。provider 内含 adapter_id、base_url、key_pool_file/token_file、max_concurrent；每个 provider×model 映射单独含 wire_model、capabilities。配置与运行时凭据分离，不含密钥明文。New API 可仍是主站，按模型映射多个能力条目。旧 model_upstreams/fallbacks 在启动时转换为统一内部结构，原配置无需立即迁移；旧链如 kimi-k3 → glm-5.4 以及 minimax-m4 → glm-5.4 → kimi-k3 保留，以实际文件为准。去环、去重并禁止未知 provider/重复目标；无凭据的备用 provider 不启用；明确限制账户范围，仅使用获授权的渠道与配额，不把同账户多 Key 当成额外额度。

### 4.2 能力注册表

最小每个实际 model × provider 记录：context_window、max_output_tokens、thinking(enabled/adaptive/off)、effort 支持等级、vision、tool_use、parallel_tool_use、tool_search/tool_reference、count_tokens、history_compat_group（经验证才能相同）、usage_format。未知为 unknown，不以客户端声明替代。初始只维护当前实际使用：

| 逻辑模型 | 当前/计划 provider | 客户端别名 | 核验项 |
|---|---|---|---|
| deepseek-v4.1-flash | OpenCode；Command Code 后续接入（本期仅 mock 扩展验证） | Opus、默认 | 1214 实际版本、1M 及输出限制、thinking/effort、图片和工具协议 |
| glm-5.4 | New API | Fable | 实际上下文/输出、adaptive/effort、tool_reference |
| kimi-k3 | New API | Sonnet | 同上，特别是 thinking 历史 |
| MiniMax-M3.1-Flash | New API | Haiku | 同上 |
| minimax-m4、kimi-k2.6 等 | 仅现存兜底链实际启用项 | 手动/兜底 | 每一实际模型分别测；不为未使用模型提前建设 |

执行 agent 查官方文档并以每个实际网关的脱敏小请求、工具循环和 count_tokens 复核，记录版本、测量时间、实测结果。没有证据不把所有模型填成 1M / 64K / adaptive。客户端配置中的 [1m] 仅用于识别逻辑名与客户端窗口；wire_model 由 provider 配置决定（是否带 [1m] 分开验证）。原始请求保留，修改只作用于该次尝试的副本。

## 5. 会话路由和强制夜间迁移

### 5.1 状态

每个合法 x-claude-code-session-id 哈希对应一条会话，沿用已有 SHA256，不存原文。字段：lastSeen/lastCompleted、activeCount、boundModel、boundProvider、boundKeyId（稳定标识，不用数组下标；不落盘 Key）、generation、pendingSwitch{target,reason,deadline}、lastSwitchAt、force、lastObservedStopReason。主会话与共享 ID 的 subagent 默认同一 provider 亲和；不同逻辑模型可以有独立的绑定项（session+逻辑模型），不能把 Haiku 子任务误当成主任务强制绑定。显式的会话级强制及夜间覆盖仍适用于全部相应请求。识别不出子任务时保守按请求历史检查，不猜 agent ID。不带有效 ID 的 Claude 请求不建立伪粘性，允许经原认证正常路由；严格应用夜间规则。

路由 Map 和 dashboard 最近记录分开：每 60 秒扫一次不活跃/过期条目，满时先淘汰最久未活动、未强制的记录；活跃不能淘汰；全部活跃时返回有界过载错误，不无限增长。强制记录随独立元数据持久化（同一个现有状态文件）；删除/过期语义在看板明示。count_tokens 只读取/预判当前路由，不刷新活跃时间、不占用迁移状态、不计生成使用量；必须通过相同的能力/认证/夜间限制，若目标无计数接口，返回明确不支持，不偷偷改发 New API。

### 5.2 三种模式

| 模式 | 行为 |
|---|---|
| strict | 已建立会话不跨逻辑模型；允许同模型换兼容 provider/Key；夜间需要跨模型时先等待安全点，但到硬截止仍不允许跨模型，返回明确夜间策略错误，引导新会话（不能继续 New API） |
| compatible | 新会话或安全点才跨模型，且能力/历史验证通过；夜间截止若未验证可迁移，拒绝请求，不回主站 |
| aggressive（默认） | 安全点优先；额度/故障或夜间截止时允许在工具循环中跨模型，但必须满足能力及历史适配的硬校验；不允许静默删消息、假造工具结果或发送不兼容 payload |

夜间为全局硬准入，不是可被 force 或 emergency 覆盖的偏好。strict/compatible 与硬规则冲突时拒绝而非偷偷用旧模型；默认 aggressive 尽最大努力强制切换。任何模式都不得因追求连续性而伪造历史或扩大真实上下文容量。

### 5.3 具体时间线（北京时间，固定 UTC+8，不依赖机器时区）

- 22:59:59：已在 New API 的现有会话正常。
- 23:00：新会话和已到安全点的请求立即选夜间 Flash；其他已绑定会话标记 pending，deadline=23:05（配置宽限）。无会话/无法证明历史绑定的请求不享受宽限。
- 23:00–23:04:59：仅既有会话为完成当前工具循环可以继续使用原绑定；每次都检查安全点，不能让新任务/新会话进入 New API；一旦切换成功不可在夜间回 New API。
- 23:05 起：不再发起任何新的 New API 上游请求，包括排队后才拿到槽位的请求、重试、count_tokens、探测/回退及 emergency；后台 New API 探测也暂停。已发送并在生成的 SSE 不强断，允许自然结束；结束后的下一次请求必须走夜间 provider。若用户未来要求截止即终止在途请求，另设显式开关，本期不做。
- 夜间无兼容 provider/额度耗尽：允许同模型其他显式 night_providers，不能逃回 New API；返回标准 429/503（按原因，给准确 Retry-After 或明确无可用渠道）。上下文/协议不兼容返回明确 400 并提示 compact/新会话，不把它当瞬时错误无限重试。
- 次日 09:00：新会话按现有 peakHours（工作日 09–12、14–18）及 force 规则；已夜间迁移的活跃会话在安全点恢复原始意图，避免立刻反向切换。force 记录保留，不覆盖夜间硬规则。跨午夜和周末覆盖夜间规则，节假日不自行假设。
- 取消/更改夜间时段热加载时重新计算 pending；临界点以实际发送时间复核，不能只用到达时间。重启后没有可信绑定的会话夜间不享宽限；根据请求历史安全校验。

### 5.4 安全点判定与适配

- 安全点候选：无 assistant 历史的新会话；上一轮 assistant 无未结束 tool_use，最后一条 user 为新用户输入而不是 tool_result；已验证的 compact 后的独立历史。activeCount=0 只是辅助条件，不证明工具执行结束。
- 遍历真实 messages/content blocks（不是 regex 扫任意 role 字符串），记录末端 assistant stop 信息、tool_use id 与对应 tool_result、thinking/redacted_thinking/signature、图片/tool_reference、并行工具。末端 user 含 tool_result 表示还在工具循环。无法可靠识别一律按不安全处理；禁止只因空闲 10 分钟跨模型。
- 不改变原始会话历史；同模型/同兼容组原样转发；跨组时只允许针对目标 provider 验证过的转换，如明确支持的 thinking 参数降级、effort 映射、允许省略的历史推理块（仅在已完成轮次且目标协议允许时，保留 tool_use/result 及文本顺序）。不得全局删除 thinking/signature 或拼接伪造推理内容。
- 对正在进行的工具回合：只有 mock+真实小流量证明目标能够接收历史且不丢工具关联时才允许 aggressive 迁移；否则在截止返回可操作错误，而不是继续调用 New API。无法保证任意模型无损中途切换，计划明确承认此边界。
- 校验 input tokens + 请求输出预算 <= 目标上下文，并校验 max_tokens <= 目标输出；以同目标 count_tokens 的可用结果或已经验证的保守估算为依据；未知/超限不允许跨模型。不得静默截断用户消息或让网关额外发模型调用做摘要。允许按配置安全收紧 max_tokens，但须保留正常生成预算并记录；已存在上下文超限时由 Claude Code compact 或新会话解决。
- 工具能力、视觉、tool_reference 等不支持时不发请求；客户端 ENABLE_TOOL_SEARCH=true 是否实际兼容需要测，不默认关掉所有模型的 thinking。仅可对验证过的参数作适配。普通同模型请求保留快速流式路径；只有切换/能力疑义才完整解析，避免每个大请求 JSON stringify。
- 变更绑定采用 generation/CAS 式同步更新（Node 单事件循环即可）；并发请求捕获 generation，旧请求响应不能覆盖较新绑定。发起时暂定，成功后确认；失败时按候选回退；共享 session 的在途分支分别校验各自历史，不串改请求体。

## 6. Provider / Key 选择和熔断

顺序：认证 → 夜间硬约束 → 手动强制/现有分流/会话意图 → 同模型已有 provider/Key → 同 provider 其他可用 Key → 同模型下一 provider → 已配置跨模型 fallback（策略允许且能力通过）→ 标准错误。原优先级的夜间 > 强制 > 按时段分流不变。所有候选使用同一条路径；删除 handle 中 GLM 全池额度耗尽递归 handle 特例，将其改为显式 GLM→Flash 候选（仅对原本有此行为的路由）。不得因为一个渠道 429 就在成功请求后反复切回；同模型故障转移成功后保持新绑定，到安全点或新会话再回优先渠道。

- 分组权重用于新绑定分配，复用 smoothStep；组内按现有正权重平滑选择，没有权重则确定性轮询。session-sticky 在正常情况下固定 provider/group/Key，不因 300s 到期换；sticky 仍保持原组级 300s 逻辑。
- Key ID 使用稳定哈希/配置 ID；同账户的多个 Key 共用明确的账户额度主体；池热加载保留仍存在 ID 的熔断与绑定，移除/禁用的 Key 立即不可选。在途请求持有原快照，晚到错误只更新仍对应的真实 Key/额度主体，不污染别的 Key。
- 每上游仍有独立并发槽；组内不把所有新会话挤在已满 Key，若有 per-key_concurrency 配置则轻量检查，没有就不引入假限额。失败换 Key 必须更新会话绑定；不要按每个请求轮询。
- 分类：401/明确无效/封禁 → Key 冷却（沿用 60/30min）；403 无模型权限 → Key×实际模型 30min；403 并发/429 瞬时 → 尊重 Retry-After，优先其他合规可用 Key，再退避；429 明确五小时/周/月/余额耗尽 → 对应账户及模型/套餐作用域冷却至可信 reset，未知则原短冷却。OpenCode 普通 429 不一律等价月额度用尽。503 明确无渠道 → 现有组/模型机制；其他 5xx/网络 → 短暂错误，不污染长期额度；400 协议/容量 → 不熔断 Key。
- 仅真实错误决定冷却；已有 quota 查询暂不参与候选权重。本期不做额度预测。明确未到期的硬额度耗尽不强制探测；瞬时熔断每 provider/model/额度主体只允许一个 half-open 请求（沿用 probeAt，新增 inProbe 标记），成功 2xx 且协议正常再解除；不能对所有冷却请求 pickForced。无候选则立即回最近标准错误及重试时间。
- 统一 max_attempts、retry_budget_ms；保留现有退避序列上限但不在换 Key 时重置全局预算；加入小随机抖动防多 Agent 同步重试。发送前复核取消、夜间、冷却、并发；等待可中止；客户端断开释放所有槽位。
- 已经给客户端发送响应头/SSE 内容，不透明重放；网络失败在未下发响应前可有限重试（上游可能已处理/计费，记录不确定重复成本）。SSE 中 error/缺 message_stop/断流只记录失败或不完整，交给客户端恢复，不重新执行工具。HTTP 200 不自动视为完整成功。回探失败不解除冷却。
- 修复 hotReload L315 的条件：按配置实际差异仅失效受影响的映射/冷却；改 UI、备注、刷新时间不清熔断。旧版行为测试若依赖全清需更新为新语义。

## 7. 单用户内存、网络与管理鉴权

坚持全内存，不增加任何请求体落盘、缓存文件或数据库。保护只需几个计数器：
- 入口先认证可接管流量；单请求最大 64MiB，Content-Length 预判并对 chunked 实际字节计数，超限 413；错误响应缓冲限 64KiB（统计日志仅现有限长摘要），不无限收。预算同时计入排队请求、正在上传和已保留可重试请求体、JSON/压缩临时副本；变更 model 时预留额外空间，释放幂等；不得仅用 Node heapUsed 代替 Buffer 占用。
- 全局保留 Buffer 预算 512MiB，队列上限 128；内存不足/队列满返回 503 + Retry-After，不挤掉正在生成的请求。排队超时 120s，上传无进展超时 120s；上传成功后取消上传计时器。使用 AbortSignal 清理等待、请求、gzip、response listeners；保留长 SSE 的 idle timeout 和现有 20min 客户端设置。默认不降低既有生产 max_concurrent，实际根据上游配置。
- HTTP Agent 现有 maxSockets=64；若上游并发上限 >64，应明确这是 transport 的实际限制，统一配置并保证监控区分本地队列/连接池等待；无需另造连接池。
- filterHeaders 删除 hop-by-hop header；只在实际解压/重编码时去 content-encoding，原样流必须保留正确编码，向上游明确请求 identity；遇压缩错误体先有界解压再分类，否则只透传原编码内容。处理 readAll error/abort 不把半截 JSON 当完整请求。普通 SSE 不额外缓存全文。
- 管理 GET/POST（health、recent、json/ajax/settings、force、note、save）全部走现有 recentAllowed Basic Auth，禁止 Host 免鉴权。若未配置管理口令则管理端点默认关闭并输出一次本地提示；不要将其转发到上游。部署/测试/健康检查脚本改用从本地安全配置或环境读取现有凭据，绝不写入 repo。现有数据面认证（Bearer/x-api-key、allow）维持；不得泄露上游 key、口令哈希或完整 session ID。日志脱敏覆盖 sk-/oc_ 等所有真实凭据，以现有 key 值做替换并保留末 4 位显示约定；不要输出原始请求/思考。
- emergencyForward 必须受相同认证、容量、夜间准入；若路由/协议校验异常返回 502，不能旁路发主站；无需改入口 FRP 或部署结构。

## 8. 轻量统计和磁盘 IO

复用现有 recent、useTok、useQuota、24h 环形窗口和页面，不新增数据库或逐请求磁盘文件：
1. 每 attempt 记录 provider、actual model、key tag、失败分类、耗时、是否切换及原因；聚合重试放大率、切换后首个请求缓存命中率、协议失败、SSE 完成/中断、当前排队和 bufferedBytes/peakBufferedBytes。按 session 记录最近一次/累计计数，不保留全量历史。
2. normalizeUsage 按经验证 provider 格式归一化 uncached_input/cache_read/cache_create/output（thinking 已计入 output 时不再相加），不能用 input==cached 猜测；未知格式显示 unknown，原有统计不伪造。SSE message_start/message_delta 按字段累计语义解析，跨 chunk/UTF8 边界测试；区分实际消耗和成功任务。未得到 usage 的失败重试显示未知成本。
3. Token 环形槽改 Float64Array（整数在安全范围内准确）；dense/restore 支持超过 Int32 上限的合法 token，普通次数槽保留 Int32。看板加 provider×model、session 缓存率及切换计数；价格表可选配置，有日期/币种/时段及来源，按真实 usage 算等效 API 价并标估算；无法取得真实套餐扣费时不称实际成本。现有 OpenCode 余额/窗口查询照常，仅展示；额度预测、智能权重、账单对账延期。
4. 状态仍用现有单 JSON 原子写入；默认 300s、有 dirty 才写、退出时 best effort，现有显式 interval 可保留。可选关闭 persist（允许重启丢统计/绑定）；只持久化有限元数据、强制记录和统计，不持久化 body/key/待执行工具。增加 schema 版本，旧 16h state 可读，未知记录安全忽略，重启后的在途状态全部归零。对旧版回滚不覆盖原快照；按现有部署备份/回滚流程。
5. 日志保持异步批量与现有滚动，成功请求不新增多条日志；高频事件聚合/限频，详细 debug 默认关；不额外定时写日志文件。生产盘写入仅已有配置变更、日志和可选低频快照。

## 9. 实施顺序与交付文件

阶段 A（先安全与基础，独立可验）：抽 ConfigStore、Transport 共用配置/资源生命周期、原子写辅助、管理鉴权与 bounded read；迁移 computeHot、readAll/StreamBody/acquire/release/sendUpstream、recentAllowed、emergencyForward；完成 Host 鉴权收口、缓冲预算、熔断及重试预算、热加载修复。增加 test_resources.mjs（建议新文件）。不调整线上配置、不部署。
阶段 B（底层抽象为强制交付项）：完成第 3 节六个路由/转发核心模块及 ConfigStore/Telemetry 支撑模块的边界（A/D 分别完成支撑迁移），迁移 routes/makePool/sessionRouter/handle 的相应职责，定义统一数据契约，完成 RouteRule 三阶段规则注册表与旧配置编译，建立 ModelRegistry、SessionStore、provider 列表及 session-sticky；迁移旧配置、去掉 random；补充 test_sticky、test_sessions、test_upstreams，新增纯函数测试 test_routing_core.mjs，先落地共享 relay-test-kit.mjs 并迁移六套重复 fixture；删除 GLM 特例及重复路由逻辑。现有 New API/OpenCode 先通过；随后新增 Command Code 形态的 mock 配置验证扩展，不启用真实账户。同步修正模块复制/部署/镜像/回滚文件清单。
阶段 C（跨模型/夜间）：增加 inspectHistory/prepareForRoute/夜间 pending/deadline/能力验证；改 test_force、test_settings、test_chain；新建 test_model_switch.mjs，模拟真实 Anthropic 内容块、SSE 和时间。实际 provider 小流量核验独立于 mock；未验证的适配不得默认开启。
阶段 D（统计与回归）：抽 Telemetry、统一 SSE 事件结果和 attempt/request 生命周期，迁移 noteRecent/normTok/stateSnapshot/stateRestore/dashboard 相关函数；扩展 test_recent、test_persist、test_ajax；README 增配置、模式、硬夜间边界、失败行为与迁移说明。更新 .ai-agents/relay-dashboard/测试套件.md、部署与回滚.md 及 run_all.ps1，复用既有脚本。核对第 3.4 节的模块部署/回滚文件清单。既有脚本不被静默绕过。
阶段 E（发布前）：node --check、所有本地 mock、现有全量回归与有限真实渠道测试通过；记录版本和测试证据，用户确认后按部署文档发布。不得将计划完成误认为实现完成。

A、B 的纯状态/资源测试可并行编写，B 依赖 A 的重试/认证契约，C 依赖 B 的路由接口，D 可与 C 并行开发统计但最终统一 trace 字段。仅一个 agent 合并修改核心 mjs，避免相互覆盖；使用同一基线及独立 worktree，不在生产实例做开发验证。

## 10. 可执行验收清单

使用 .ai-agents/relay-dashboard/scripts 的真实 mock 风格、随机空闲端口、临时目录及假时钟，绝不调用生产 Key。已有 test_sessions / test_force / test_sticky 等断言当前行为，需有意识更新预期而不是删除覆盖。测试编号和最小断言如下：

| ID | 场景 | 验收 |
|---|---|---|
| R01 | 50 个合法 session，各 20 次正常请求，跨 300s | session-sticky 100% 同 Key/provider（无故障/配置变化）；组权重在足够样本接近设定 ±10个百分点 |
| R02 | 一个 Key 返回 429/401/无模型权限 | 合规备用 Key 自动接替，后续同 session 保持；同账户共享硬额度不绕过 |
| R03 | OpenCode 限额，同模型有 Command Code 形态 mock | 先同模型再跨模型；模型 wire ID 与 provider 匹配；没配置的 provider 不发 |
| R04 | strict / compatible / aggressive，完整及未完成工具循环 | 三种模式符合 5.2；不兼容历史不送上游；工具 ID 和结果顺序完整 |
| R05 | 假时钟 22:59:59、23:00、23:04:59、23:05、次日 08:59:59、09:00 | 夜间新会话立即迁移；宽限仅既有会话；截止后 New API 新请求数=0；已在途 SSE 正常结束 |
| R06 | 夜间 force GLM、GLM fallback、count_tokens、排队、后台探测、emergency | 截止后全部不调用 New API；夜间目标不可用标准错误；恢复后 force 仍保留 |
| R07 | 工具运行 20min、同 session 并发主/子任务、旧请求后结束 | 不把空闲当安全点；不同逻辑模型不串绑；旧 generation 不覆盖新状态 |
| R08 | 400K/500K 上下文 → 更小模型；64K 输出超限；图片和 tool_reference | 校验拦截或已验证适配；不丢消息、不盲目发送、不熔断 Key |
| R09 | 全池明确月额度耗尽，50 并发；瞬时熔断恢复 | 硬冷却期间请求数=0（不含先前已发送）；单一 half-open 探测；不出现强制请求风暴 |
| R10 | 连续 403/429/503/网络错误，替换多个 Key | 总尝试≤12；内部重试预算≤120s（测试用短参数）；SSE 已输出后重放数=0；全部槽位释放 |
| R11 | 配置刷新/备注/夜间开关、Key reorder/删除 | 无关变更不清冷却；稳定 ID 正确，旧响应不污染新 Key |
| R12 | 看板 recent_page_count=5，创建 100 个 session | 路由状态仍在，活跃不被淘汰；TTL 后清理；内存元数据有上限 |
| R13 | 64MiB+1、chunked 超限、半途上传断开、队列满、压缩错误 | 413/503 正确；无临时文件；无槽位/Buffer 泄漏；压缩响应可正确解码 |
| R14 | 50 并发×5MiB、100 并发×5MiB（mock）、慢上游 | 保留缓冲不越预算；压力大时明确拒绝；请求结束后计数回到 0，RSS 不持续线性增长 |
| R15 | Host=localhost 无口令、伪造 Host、错误/正确 Basic、管理各路径 | 无凭证/错误凭证均 401，正确凭证成功，健康脚本正常；无配置时管理关闭 |
| R16 | SSE error、缺 message_stop、断流、正常完成，usage 分片 | 成功/不完整/失败分别记录；不重放；缓存和输出归一值与 fixture 精确一致 |
| R17 | 单槽累计 3,000,000,000 token，存盘重启、旧 state | 不溢出，统计正确；旧记录兼容；无变化不写；快照不含 Key、body 或原始 session |
| R18 | 原生 Claude Code CLI 当前版本真实链路 | 固定模型完成 Read/Edit/Bash/子 Agent；跨模型在新回合/compact 后及已验证工具循环继续；未知兼容情形按策略拒绝，禁止声称无条件连续 |
| R19 | 性能对比基线，同机同负载，5MiB 原样请求 | 保留 gzip/流式上传；正常快路径 p95 代理新增开销目标≤基线+10%或20ms（取较宽者），不新增逐请求同步磁盘写 |
| R20 | 全量脚本、镜像、回滚 | 所有适用套件 exit=0，生产不被碰；新入口与 core 文件完整同版本，旧单文件 build 可回滚，配置备份/旧 state 路径可用 |
| R21 | 新增第三个 Anthropic mock provider（模拟未来 Command Code），不修改核心源码 | 仅配置即可注册模型、wire ID、独立 Key 池、认证、连接池、冷却和 usage；故障转移顺序正确；未显式允许时夜间调用次数=0；允许后能同模型兜底 |
| R22 | 模块边界与依赖检查 | 八个 core 模块可独立 import/测试，无入口反向依赖、无第三方依赖；handle 无供应商专属选择分支，Transport 不选路；原生产只配置 New API/OpenCode 即可启动，无 Command Code/DeepSeek 官方真实探测 |
| R23 | 统一规则表：夜间/force/peak/binding/默认/失败链同时命中、跨午夜、冲突约束 | 优先级与第 3.5 节一致，fallback 不放宽白名单；增加普通工作日时段分流仅改配置；旧字段与新规则仅生效一次 |
| R24 | 配置三入口同一合法/非法 fixture，热加载失败、Key reorder、保存部分失败 | 启动/热加载/管理保存共用 schema；合法结果一致、非法保留旧快照且不误报；无关 diff 不清状态；多文件部分失败可见 |
| R25 | 探测循环跨 23:05、错误/超大响应、SSE 跨 chunk/多行/UTF8、取消 | 所有发送使用共同 admission；无夜间主站请求；bounded read/slot/abort 正确；事件解码只处理一次，不改变透传字节 |
| R26 | 共用测试夹具及磁盘回归 | 六套旧测试迁移后断言数不减少（有语义变更须列明）；新增测试共享 fixture；普通请求不新增同步磁盘操作，无 dirty 不写快照，旧单文件 build 可独立运行 |
| R27 | 代码结构审查：删除旧分支、增加新规则/供应商 | handle 无 night/GLM/provider 名称特例或递归，Transport/KeyPool 不包含时段模型策略；管理和看板只消费共享结果；无平行重复配置默认值/失败分类 |

最小命令（Windows pwsh，仓库根目录；新脚本完成后纳入 all）：
- node --check relay-dashboard/relay-retry-proxy.mjs
- pwsh -NoLogo -NoProfile -File .ai-agents/relay-dashboard/scripts/run_all.ps1 -Only test_sessions.mjs,test_sticky.mjs,test_upstreams.mjs,test_force.mjs,test_settings.mjs,test_model_switch.mjs,test_resources.mjs,test_routing_core.mjs
- pwsh -NoLogo -NoProfile -File .ai-agents/relay-dashboard/scripts/run_all.ps1
- 真实 Claude Code 测试需使用独立测试入口、临时 workspace 及授权的最小额度，脱敏记录各 provider 版本、count_tokens/usage、HTTP/SSE 结果；不使用用户聊天中披露的 Key。

完成标准：R01–R27 有测试证据，未通过/不可测项单独标记并限制相应功能；不得为了通过测试删除硬约束。特别是夜间已过硬截止、且目标无法兼容时，宁可返回明确错误也不能偷用 New API；不能承诺所有历史都能被任意模型接续。

## 11. 本期明确不做

DeepSeek 官方 API（不配置、不适配、不调用）、Command Code 真实付费接入（后续单独启用）、其他客户端、OpenAI 协议转换、多租户、账号管理系统、分布式调度、Redis、数据库、请求体落盘、自动摘要模型、完整账单系统、额度预测/智能调权、动态 GPU 调度、全量 tracing、生产自动部署、为未用模型建立适配器。尽量复用现有功能；不建设通用规则脚本 DSL、动态插件加载、复杂依赖注入、通用 UI 组件库。新增一个小 Map/计数器能解决的事，不引入独立服务。

## 12. 回滚与执行注意事项

保留 16h build、旧配置及状态备份，遵守 .ai-agents/relay-dashboard/部署与回滚.md。实现时新增开关可关闭跨模型适配/使用 strict，但关闭夜间硬规则不是默认回滚手段；如果必须回旧 build，明确旧版夜间直接改 model 的风险。变更仅限仓库代码与文档，生产发布前通知用户，不自动重启现有 Agent。实施 agent 最终更新 README 与 handoff，给出 commit、测试结果、配置迁移说明、实测能力矩阵和剩余风险。
