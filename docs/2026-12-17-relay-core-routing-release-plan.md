# Relay Core Routing — 快速上线收口实施计划

- 日期：2026-12-17
- 仓库：`RockyLOMO/ai-agents`
- 目标分支：`relay-core-routing`
- 已核对远端基线：`f3d3d8a57c2a99afbda231cb64f4fb8a5d23d4ec`（build `2026-12-17a`）
- 原计划：`docs/2026-12-17-relay-claude-routing-plan.md`（v3）
- 建议入库路径：`docs/2026-12-17-relay-core-routing-release-plan.md`
- 本计划是原计划的增量收口；发生冲突时以本计划为准。目标是尽快上线，不重新实现已有八个 core 模块。
- 依据：用户最新要求、上述提交实际源码与原计划。未读取生产实时配置，未执行代码修改、测试、提交或部署。

## 1. 目标、范围与发布决策

### 1.1 必须交付（P0）

1. 复用现有 `RouteRule.priority`，统一每条规则的空闲阈值和强制切换截止配置；不新建平行路由引擎，不在入口新增针对某个时段的独立 if 链。
2. 夜间上游限制为最高优先级；高峰期 DeepSeek Flash → GLM-5.4 为次优先级；现有会话绑定、手动指定、Key 池及其他正常功能保留。
3. 修正 GLM/Kimi 双向备用、Kimi 并发重试后兜底、M3.1 Flash 兜底及高峰 GLM 兜底链；移除 M4 原有兜底链，保留 M4 直接调用能力。
4. 夜间 5 分钟为硬截止：截止后不得再向 New API 发起任何新上游请求；已开始的 SSE 正常结束。后续有效 Messages 请求强制尝试 OpenCode，不因未知 mid-loop 兼容性而只等待安全点。
5. 用现有 Mock 夹具验证目标规则、关键边界与失败行为；全量已有回归通过；生成完整新版快照和 manifest，并通过新版部署模板/本地镜像检查。
6. 完成后提供发布候选提交及发布摘要。真实昼夜切换由用户在日常使用中验证；生产发布按用户授权和现有部署流程执行。

### 1.2 本轮不作为发布门槛（P2 / 暂缓）

- Claude Code 真实端到端 R18、真实模型能力探测及跨模型兼容矩阵专项；仅 DeepSeek Flash / GLM-5.4 作为未来需要时的真实验证对象，本轮不要求消耗真实额度。
- Kimi、MiniMax、GLM-5.3 Flash 的真实验证；仅 Mock。
- Command Code、DeepSeek 官方 API、新供应商接入、xiaofan-hub、其他仓库。
- 24 小时压力测试、新性能专项、非必要页面美化及重跑截图。
- 旧版部署兼容、旧单文件回滚、旧状态迁移专项验收。只要求新版完整部署和新版状态读写正常；不得因此删除现有测试以掩盖新版回归。原有兼容实现不必特意清理。
- 不重新设计八模块、不新增第三方依赖、不改变既有管理端认证和安全策略。

## 2. 已核实的现状与最小修改点

| 对象 | 基线现状 | 本轮处理 |
| --- | --- | --- |
| `relay-dashboard/core/model-router.mjs` | `builtinRules` 约 238–253 行；三阶段 constraint/intent/fallback，`priority` 已按降序排序；夜间 1000、manual 900、binding 800、peak 700 | 复用优先级；调成夜间 1000、peak 900、manual 800、binding 700；将迁移阈值按规则编译 |
| 同文件 `MATCHERS` / `compileRules` / `ModelRouter.evaluate` / `resolveIntent` / `validateSwitch` | 已有 `match.idleMinutes`、全局 idle-safe、`switch.mode`、`graceSeconds`；未知工具循环兼容性会拒绝跨模型；特殊 peak-glm-exhausted 优先返回 Flash | 通用化 idle/force；夜间硬截止仅放开未验证 mid-loop 门槛；删除特殊 Flash 回退；不扩大正常跨模型权限 |
| `relay-dashboard/core/config-store.mjs` | `DEFAULTS` 默认 idle=10、night grace=300、policy=aggressive；约 120 行 DFS 禁止兜底关系成环 | 将旧配置映射到规则参数；允许有限的双向候选列表，禁止自指/重复候选；保留配置事务校验 |
| `relay-dashboard/core/provider-router.mjs` | `levels` 展开 provider；`checkAdmission` 从 `snap.night` 判断时段和宽限 | 复用编译后的 constraint / 切换截止，排队及重试实际发送前统一核对；不再增加夜间专用计时逻辑 |
| `relay-dashboard/relay-retry-proxy.mjs` | `compile` 约 274–304 行编译链；普通链与强制链区分；`handle` 约 705 行 crossCheck，804 行判断兜底；886–899 行 403 concurrent 耗尽转 429 | 保留结构；并发耗尽可进入下一模型；保证同请求不循环及总预算；夜间到期强制决策贯通准入/能力校验 |
| `relay-dashboard/core/provider-adapter.mjs` | `classifyError` 约 79–100 行区分 concurrent/key/model-quota/no-channel/pass；403 concurrent 已有分类 | 原分类复用；无需把并发限流伪装为额度耗尽 |
| `relay-dashboard/core/session-store.mjs` | 记录 lastCompleted、active、bindings、gen、want、nightMigrated 等 | 复用，不新建会话存储；必要时仅补齐快照/原因字段，CAS 防旧请求覆盖 |
| 线上实时配置 | 未读取；README 记载旧 M4→GLM→Kimi、Kimi→GLM 等规则，不代表当前服务器文件完全相同 | 由执行 Agent 在授权的部署环境读取脱敏实际配置；确认所有目标模型的 wire ID、分流开关、OpenCode provider 和 Key 池 |

源码链接（固定基线）：
- [model-router.mjs](https://github.com/RockyLOMO/ai-agents/blob/f3d3d8a57c2a99afbda231cb64f4fb8a5d23d4ec/relay-dashboard/core/model-router.mjs)
- [config-store.mjs](https://github.com/RockyLOMO/ai-agents/blob/f3d3d8a57c2a99afbda231cb64f4fb8a5d23d4ec/relay-dashboard/core/config-store.mjs)
- [provider-router.mjs](https://github.com/RockyLOMO/ai-agents/blob/f3d3d8a57c2a99afbda231cb64f4fb8a5d23d4ec/relay-dashboard/core/provider-router.mjs)
- [relay-retry-proxy.mjs](https://github.com/RockyLOMO/ai-agents/blob/f3d3d8a57c2a99afbda231cb64f4fb8a5d23d4ec/relay-dashboard/relay-retry-proxy.mjs)

## 3. 通用 Rule 与迁移策略（P0）

### 3.1 保留现有三阶段与优先级

`constraint` 先执行全部适用规则并求允许 provider 交集（硬约束）；`intent` 按 priority 从高到低选择首条可执行意图；`fallback` 在候选失败后按 priority 展开有限候选。priority 是同阶段内的顺序，不是随机权重。任何 intent/fallback 均不得扩大 constraint 的允许范围。相同 priority 按配置顺序确定性执行。

| phase | rule id | priority | 作用 |
| --- | --- | ---: | --- |
| constraint | `night-limit` | 1000 | 北京时间夜间仅允许 opencode，宽限内仅既有合格绑定可例外 |
| intent | `night-switch` | 1000 | 夜间优先切至允许上游；必要时改为 DeepSeek Flash |
| intent | `weekday-peak` | 900 | 高峰期把符合条件的 DeepSeek Flash 会话切至 GLM-5.4 |
| intent | `manual-force` | 800 | 非更高优先级规则接管时保持手动指定 |
| intent | `existing-binding` | 700 | 延续当前模型/上游绑定 |
| intent | `requested-model` | 0 | 原模型 |
| fallback | `same-model-failover` | 900 | 同模型 Key/provider 优先 |
| fallback | `configured-model-chain` | 700 | 显式有限模型列表 |

停用 `peak-glm-exhausted`，高峰分流后的 GLM 使用相同的 GLM→Kimi 兜底，不再偷偷返回 DeepSeek。保留现有 `routing_rules` 按 id 覆盖配置的能力；夜间规则作为默认最高约束，普通规则不能绕过它。手动指定与高峰分流冲突时，本计划按用户“高峰次优先级”解释为高峰规则胜出，但仅当该会话确实满足其匹配条件；手动指定不丢失，其他时段仍生效。

### 3.2 统一配置结构

推荐的规范化 `switch` 对象（新增字段名为建议实现，不代表当前源码已有）：

```json
{
  "mode": "prefer-safe",
  "idleMinutes": 10,
  "forceAfterSeconds": null
}
```

| 字段 | 类型/范围 | 规则 |
| --- | --- | --- |
| `mode` | `prefer-safe` 或 `force` | prefer-safe 不绕过安全点；force 在强制截止后允许强制尝试迁移 |
| `idleMinutes` | 整数 0–1440，默认 0 | 仅对已有绑定的主动迁移生效；新会话不等待；从最后一个请求结束算，必须 active=0；等于阈值即满足 |
| `forceAfterSeconds` | 整数 0–600 或 null，默认 null | null 表示永不强制；0 表示规则生效即强制；正数从当前匹配时间窗起点计算，不从每个会话开始计时；在本轮仅允许用于有明确时间窗的 force 规则 |

现有 `match.idleMinutes` 是额外匹配条件（min/max），不是新的迁移计时器；保留其通用匹配语义。内置高峰规则统一使用 `switch.idleMinutes` 判定迁移，不要再叠加独立的 10 分钟常量。对兼容旧配置只做最小编译映射：`claude_session_idle_minutes` → 内置 `weekday-peak.switch.idleMinutes`；`night_switch_grace_seconds` / 现有 `switch.graceSeconds` → 规范化 `forceAfterSeconds`。在快照中只保留一个有效截止值，禁止两个值冲突；显式规则覆盖优先于旧全局默认值。夜间 constraint 和 intent 必须共享同一个规范化阈值；配置不一致时拒绝保存，不产生半生效状态。设置页旧字段可继续使用并展示有效值，无需本轮大改 UI。

夜间规则 `night-switch` 与 `night-limit` 的规范化 `switch`：`{"mode":"force","idleMinutes":0,"forceAfterSeconds":300}`；高峰 `weekday-peak`：`{"mode":"prefer-safe","idleMinutes":10,"forceAfterSeconds":null}`。普通规则按默认值编译。对于本轮未使用的无时间窗强制倒计时，不设计新的会话计时状态；配置若要求它则给明确校验错误。

时间算法统一复用 `bjMinute` / `inWindow` / `windowStart`：北京时间 UTC+8、左闭右开、跨午夜支持；同一窗口实例的截止 `deadline=windowStart+forceAfterSeconds*1000`，不会因为每次请求重置；多条约束取最早硬截止。切换决策可返回 `ruleId`、`priority`、`idleMinutes`、`deadline`、`forcedByDeadline`、`reason`，供入口、准入及现有 telemetry 共用。不得用后台定时器主动发起模型调用；只在请求到达、排队后发送、重试/探测准入时检查。

### 3.3 会话通用判定（建议实现边界）

在 `model-router.mjs` 增加小型纯函数（拟名 `evaluateSwitchPolicy`），输入规则、时钟、已有 binding、active、lastCompleted、历史结构；输出 allow/defer/force 以及 deadline/reason。优先复用已有 `inspectHistory`、`SessionStore`、`validateSwitch`，不要新建第二套状态机。

- 新会话：真实 Claude CLI UA + 合法 session ID + 无 assistant/tool 历史，直接应用目标规则，不等待 idle；首次见到但已有历史不能冒充新会话。
- 已有会话：`idleMs=now-lastCompleted`，仅 active=0 时计入空闲；`idleMs>=idleMinutes*60000` 且历史安全点才主动迁移。空闲不等于工具循环结束；未结束且规则无强制截止时保留原绑定。
- 强制截止：只有命中 force 规则且 `now>=deadline` 才允许跨过 safe-point/idle/未知 mid-loop 的等待门槛。不会解除 provider 硬限制、上下文、输出长度、已知缺失的视觉/工具等能力检查。
- 真实请求历史保持原样，除既有必要 model/wire 路由替换，不删除或伪造 thinking/signature/tool_result，不偷偷 `/compact`。确实不兼容时返回明确错误，绝不退回被硬约束禁止的 provider。
- 同一请求的 SSE 已向客户端输出后不重放、不换模型；成功绑定沿用现有 CAS/generation，失败不提前污染绑定。
- 普通故障兜底无需等 10 分钟（idle 仅主动迁移）；但仍走现有跨模型安全校验。未经验证的普通工具循环跨模型仍可能拒绝，此为本轮有意保留的限制。夜间到期强制仅对命中的规则例外，不能将 `midloop_verified=true` 全局写给某个模型。

## 4. 高峰期规则（P0）

时间：北京时间周一至周五 `[09:00,12:00)`、`[14:00,18:00)`；不额外接入节假日服务。启用 `claude_session_routing=true`（源代码默认 false，生产部署务必核对实际值）。

| 场景 | 目标行为 |
| --- | --- |
| 高峰期新 DeepSeek Flash CLI 会话 | 直接 GLM-5.4 @ new-api |
| 已有 Flash 会话、仍在运行/有在途请求 | 保持原 Flash |
| 已有 Flash 会话、空闲 599 秒 | 保持原 Flash |
| 已有 Flash 会话、空闲 600 秒以上且安全点 | 继承同 Session 切 GLM |
| 空闲满足但工具循环未结束 | 保持 Flash，等安全点，不强制 |
| 非高峰新 Flash 会话 | OpenCode Flash |
| 首次见到的带历史会话/非 CLI 或无合法 session ID | 不作为新会话高峰迁移；保持原路由 |
| GLM 成功接管后 | 记录实际绑定，同 Session 后续请求继续 GLM；高峰结束不立即切回 Flash |
| GLM 额度耗尽或可兜底渠道错误 | 同模型 Key 池尝试后走 Kimi；不再走特殊 Flash 兜底 |
| Kimi 成功接管 | 继承同会话并记录实际模型；沿用安全点回探/恢复意图，不在工具循环内反复换模型 |
| count_tokens | 只读绑定/既有硬约束，不创建会话，不推进 lastCompleted，不触发高峰主动迁移 |

高峰规则只作用于原请求/实际绑定符合 Flash 迁移条件的会话，不能误把已有 GLM/Kimi 活跃绑定重置成新分流；GLM 在安全点恢复意图应继续复用已有 `want`/`by`、冷却与回探控制，避免每个 HTTP 请求来回切换。手动指定与高峰的优先级按 §3.1；夜间限制始终覆盖二者。

## 5. 夜间规则（P0）

默认每日北京时间 `[23:00,09:00)`，`forceAfterSeconds=300`，目标 provider `opencode`，目标模型 `deepseek-v4.1-flash`。目标 provider 本来就支持原模型时可保留原模型；当前实际 OpenCode 主要目标为 Flash。

| 时间/状态 | 应用规则 |
| --- | --- |
| 22:59:59 | 正常日间规则 |
| 23:00:00 新会话、新用户回合、安全点 | 立即切 OpenCode |
| 23:00–23:04:59 既有且窗口前已成功绑定 New API 的工具循环 | 可以继续原上游完成当前轮，绝不为新会话开启宽限 |
| 23:05:00 起，仍处工具循环 | 强制尝试 OpenCode；仅未知 mid-loop 兼容性不得阻止发出有效目标请求 |
| 截止时已有 SSE 正在输出 | 允许结束，不取消或重放；其后新请求必须 OpenCode |
| 截止时还未发送的排队请求/重试 | 重新评估当前约束，必要时从原始请求重选夜间目标；绝不发 New API；无法切换则明确失败 |
| 探测、count_tokens、非 Messages、无合格凭证 | 现有安全策略不放宽；到期后 New API 新发送次数必须为 0 |
| OpenCode 无额度/不可用 | 返回相应 429/503 等明确错误，不向 New API 逃逸 |
| 已知硬能力不满足（超上下文/输出、缺必要工具能力等） | 返回明确 400/对应错误，不强行发送无效负载、不走 New API |
| 09:00:00 | 解除夜间限制，在下一安全点恢复原日间绑定/意图，不在工具循环内强制反向切换 |

**关键实现差异：** 基线 `resolveIntent` 对夜间不让步，随后 `crossCheck` 会因为未验证 mid-loop 回 400；仅设置 `switch.mode=force` 目前不能保证实际发送。因此必须让 `forcedByDeadline` 贯通 `validateSwitch` 和 `crossCheck`，仅此路径允许跳过未知 mid-loop 的安全点门槛。不是全局关闭 `model_switch_policy` 或把真实能力标记伪造为已验证。

`provider-router.checkAdmission` 复用规范化 constraint/deadline，在每次 transport.send 前检查（包括排队后、重试、后台探测）；若日间请求跨越截止且尚未开始向客户端输出，允许在总预算内用原始请求体重新计算一次夜间意图并转发，避免只跳过旧候选后错误结束。没有合法候选时按既有 Anthropic 风格错误返回。可使用现有 `generation`/decision，最多因同一窗口截止重路由一次，不能递归无限重入；不增加全局定时器，不抢占正在输出的请求。

真实工具循环是否能被 DeepSeek 理解目前未知。此处强制的是**上游准入与尝试切换**，不是保证所有历史协议必然兼容。用户接受本轮暂不做 R18，将在日常使用中观察；若出现上游协议错误，记录原因供后续专项修复。

## 6. 最终模型兜底与重试规则（P0）

### 6.1 配置

保留现有 `fallbacks` 作为有序、有限的直接候选列表，不递归展开其他模型自己的链。建议生产有效配置（仅显示相关字段，不替换真实 Key/上游配置）：

```json
{
  "claude_session_routing": true,
  "claude_session_idle_minutes": 10,
  "night_opencode_enabled": true,
  "night_opencode_from": "23:00",
  "night_opencode_to": "08:59",
  "night_switch_grace_seconds": 300,
  "night_model": "deepseek-v4.1-flash",
  "night_providers": ["opencode"],
  "fallbacks": {
    "glm-5.4": ["kimi-k3"],
    "kimi-k3": ["glm-5.4"],
    "minimax-m3.1-flash": ["glm-5.3-flash"]
  },
  "retry_waits_ms": [3000, 6000, 12000, 24000, 30000],
  "retry_budget_ms": 120000,
  "max_attempts": 12
}
```

模型逻辑名使用 `canon()`；wire model 保留上游实际写法（如 `MiniMax-M3.1-Flash`），不要擅改已有 wire 映射。配置中的旧 `minimax-m4` 兜底项删除，但模型仍可直接请求、正常换 Key。这里按此前讨论将“去掉”理解为整条 M4 旧链删除；不删除 M4 本身。其他未列出的路由不要擅自新增；生产若存在与本计划无关的额外合法配置，先核对再最小合并，不整体覆盖配置。

### 6.2 双向链不能形成单请求循环

`config-store.mjs` 当前 DFS 把 GLM↔Kimi 判为配置环；本轮改为验证每条直接列表（非空模型名、不自指、归一化后不重复）。`compile` 不递归拼接链，显式源模型配置优先；保留手动强制的现有链推导行为但不得产生重复候选。`ModelRouter.evaluate` 按意图模型选链，fallback 匹配不要把旧 binding 误当失败源；已有 `orderedModels.includes()` 去重，入口模型 level 放弃后不再重新访问该 level（同一 level 内有限 Key 轮换/退避不受影响）。普通模型链仍遵守 provider 硬约束和能力校验。

| 请求实际意图 | 单次请求的最大模型候选顺序 |
| --- | --- |
| M4 | M4 |
| GLM-5.4 | GLM-5.4 → Kimi K3 |
| Kimi K3 | Kimi K3 → GLM-5.4 |
| MiniMax M3.1 Flash | MiniMax M3.1 Flash → GLM-5.3 Flash |
| 高峰期 Flash 分流后 | GLM-5.4 → Kimi K3（不包含 Flash） |
| 夜间 | OpenCode Flash（不能进入 New API 候选） |

### 6.3 Kimi 并发限流后兜底

沿用 `provider-adapter.classifyError` 的 403 concurrent 分类与原退避 3/6/12/24/30 秒（默认累计等待 75 秒）。在入口现有 concurrent 分支：

1. Kimi 初次收到已识别 403 concurrent 时，先在 Kimi 上按现有策略自动重试；不把它计为模型额度耗尽，不设置长时间 quota 熔断。
2. 重试期间 Kimi 恢复 2xx：正常结束，不调用 GLM。
3. 本地退避序列耗尽、或即将耗尽总预算但 GLM 有可用候选：放弃 Kimi level，进入 GLM level，照常校验历史、Key、provider。不可重新进入已放弃的 Kimi level。
4. 预留至少 1 次总尝试机会及建议 10 秒时间预算给下一合法候选（仅存在候选时）；若剩余预算不足，提前结束当前 level 的退避，不突破 `max_attempts` / `retry_budget_ms`。无候选或候选被硬校验拒绝时保持现有标准 429 + Retry-After 行为。不能为了满足重试次数而延长总预算。
5. GLM 也失败：按现有最后错误/预算处理返回，不再绕回 Kimi。真实鉴权 403、非额度 429、普通 400/500 等继续按现有分类透传，不把所有错误都当作可兜底错误。

不引入 Kimi 专属 transport：实现通用“并发退避耗尽 → 下一合法候选”行为，是否存在兜底由规则决定。无兜底的模型维持原行为；可用候选的检查不得额外消耗真实上游请求。所有重试在客户端断开后停止，任何 SSE 已输出后禁止重放。重试预算是现有代理重试控制预算，不新增强行取消正常长时间生成的机制。

## 7. 实施任务与顺序

| 任务 | 文件/模块 | 实施内容 | 依赖 |
| --- | --- | --- | --- |
| T1 配置/规则收口 | `core/config-store.mjs`、`core/model-router.mjs` | 规则参数归一/校验、优先级、双向链、停用特殊 peak fallback | 无 |
| T2 通用迁移及夜间准入 | `core/model-router.mjs`、`core/provider-router.mjs`、入口 `resolveIntent/crossCheck` 调用点 | 共用策略函数、截止判定、强制尝试及发送前硬约束 | T1 |
| T3 并发兜底及绑定 | 入口 `compile/handle`、必要时 `core/session-store.mjs` | 有限候选、预算预留、Kimi 重试耗尽进入 GLM、记录实际绑定 | T1；与 T2 在入口变更处串行合并 |
| T4 Mock 验收 | `.ai-agents/relay-dashboard/scripts/test_routing_core.mjs`、`test_model_switch.mjs`、`test_chain.ps1`、`test_sessions.mjs`、`test_force.mjs`、`test_settings.mjs`、`test_resources.mjs` | 扩展/更新断言；使用 `lib/relay-test-kit.mjs`，旧行为冲突处改为新合同 | T1–T3 |
| T5 快照/文档/发布候选 | `relay-dashboard/README.md`、`.ai-agents/relay-dashboard/测试套件.md`、`部署与回滚.md`、`模型能力核验.md`、handoff、`scripts/snapshot_build.mjs` | 更新规则与发布要求，生成新 build、manifest、回归证据 | T4 |

不要直接改历史 build 快照；先修改开发母本 `relay-dashboard/`，再用既有脚本生成新的 build 目录。以仓库当前最新版本为准选择下一唯一 build ID（建议 2026-12-17b，若已存在则顺延）。不改其他项目、不进行无关重构。多 Agent 可并行编写 Mock 与文档，但入口文件由一个 Agent 收口。

## 8. Mock 验收矩阵（全部必过）

使用现有假时钟、假上游、假 Key 与临时目录。每项断言实际 HTTP 请求的 provider、wire model、Session ID、调用次数/顺序、状态码、会话绑定；不能只断言返回 200。除夜间强制路径专门测试未知兼容性外，正常跨模型用安全历史或测试专用能力覆盖；覆盖不得写入生产配置。

| ID | 输入/故障 | 预期 |
| --- | --- | --- |
| M01 | 双向 GLM/Kimi 配置加载/热更新 | 成功；自指/重复候选拒绝，不覆盖现有有效快照 |
| M02 | M4 正常/额度耗尽 | 正常 M4；耗尽时不调用 GLM/Kimi，原 Key 轮换保留 |
| M03 | GLM 正常/额度错误后其他 Key 成功 | 仅 GLM；Kimi=0 |
| M04 | GLM 所有适用 Key 失败 | GLM→Kimi；Kimi 成功；同 Session 记录 Kimi |
| M05 | Kimi 初次 403 concurrent，退避后恢复 | 仅 Kimi；退避次数正确；无长 quota 熔断 |
| M06 | Kimi 持续 403 concurrent | 先退避，耗尽后 GLM 成功；不得返回首个 403 |
| M07 | Kimi 持续并发限流，总预算较短 | 提前保留兜底尝试机会；不超过全局预算 |
| M08 | Kimi 额度耗尽 | 同模型 Key 优先，随后 GLM |
| M09 | GLM 与 Kimi 均失败，两种起点各测 | 每个模型 level 最多进入一次；无 A→B→A；有界错误 |
| M10 | M3.1 Flash 额度耗尽 | GLM-5.3 Flash 兜底；无 Kimi/M4/GLM-5.4 |
| M11 | 真鉴权 403、普通 400、非额度 429 | 保持既有透传/分类，不盲目跨模型 |
| M12 | 周一/周五高峰新 Flash；周末同时间 | 工作日 GLM；周末 Flash |
| M13 | 高峰边界 08:59:59/09:00/11:59:59/12:00/13:59:59/14:00/17:59:59/18:00 | 符合左闭右开时窗 |
| M14 | 已有 Flash 空闲 599s / 600s、安全点 | 前者 Flash、后者 GLM；同 Session ID |
| M15 | 已有 Flash active>0，即使持续运行 60min | 不主动切；无新 GLM 请求 |
| M16 | 已有 Flash idle 满但末条为 tool_result | 继续 Flash，不因 idle 误判安全点 |
| M17 | GLM 成功接管后跨高峰结束；随后再请求 | 延续 GLM，不无故切回 Flash |
| M18 | 高峰 GLM 全池额度耗尽 | GLM→Kimi，Flash=0；后续绑定实际模型 |
| M19 | 非 CLI、无合法 Session ID、首次见到有历史 | 不当作新 Flash 会话分流；计数请求不新建/刷新会话 |
| M20 | 通用 idle 覆盖改为 2min / 0min | 精确按规则阈值（119s/120s；0 不要求等待但仍需安全点），不读旧硬编码 10min |
| M21 | 夜间与高峰/手动/绑定冲突；人为构造重叠窗 | 夜间最高；高峰次之（满足条件时）；未匹配高峰时手动继续有效 |
| M22 | 22:59:59 / 23:00 / 23:04:59 / 23:05 / 08:59:59 / 09:00 | 夜间准入与 300s 截止准确 |
| M23 | 夜间新会话及已有会话安全点 | 立即 OpenCode，无宽限依赖 |
| M24 | 已有 New API 工具循环，截止前后各一次，midloop_verified=false | 截止前合法宽限；截止后有效请求强制尝试 OpenCode，New API=0；原 tool ID/history 不变 |
| M25 | 截止时 New API 正在 SSE 输出，客户端后续工具调用 | 旧 SSE 正常结束且不重放；下一请求只走 OpenCode |
| M26 | 排队后过截止、退避后过截止、后台探测、count_tokens | 禁止 New API 新发送；可重选者走 OpenCode，不可者明确失败 |
| M27 | 夜间 OpenCode 持续失败/额度耗尽 | 返回明确失败；绝不逃回 New API |
| M28 | 强制截止目标已知硬能力不足 | 明确拒绝；不删除历史、不向 New API 发送 |
| M29 | 自定义 forceAfterSeconds=0/30，null 普通规则 | 立即/精确 30s 强制；null 永不强制；每次请求不重置截止 |
| M30 | 夜间结束，原绑定曾为 GLM 或 Kimi | 安全点恢复日间意图，工具循环中不强制反向切换 |
| M31 | 两个 Session 并行、旧请求晚完成、配置热加载 | 绑定隔离、CAS 有效，配置无半生效，不误清熔断 |
| M32 | 客户端断开、SSE 已输出、重试/排队取消 | 无重复上游发送，资源/槽位释放，沿用现有行为 |
| M33 | Mock 普通跨模型历史未验证 | 仍按现有硬校验拒绝/延后，不因夜间例外全局开放 |
| M34 | 新版状态保存/重启、管理端认证 | 新版会话与统计可恢复；无 Key/历史泄露；401/403/405 语义保持 |

夜间 Mock 必须通过；真实时钟、真实上游的昼夜切换由用户验收，不作为 Agent 本轮自动测试任务。R18 不标记 PASS，明确标记 DEFERRED（用户日常使用观察）。

## 9. 执行命令与发布门槛

在 `relay-core-routing` 独立 worktree（现有 handoff 记录 `D:\projs\ai-agents-relay-core`，实际路径以执行机为准）执行。先核对 `git status --short`、`git branch --show-current`、`git rev-parse HEAD`；若基线已经更新，先合并最新相关变更，不覆盖他人工作。不要使用生产 Key。

```powershell
node --check relay-dashboard/relay-retry-proxy.mjs
Get-ChildItem relay-dashboard/core/*.mjs | ForEach-Object { node --check $_.FullName; if ($LASTEXITCODE -ne 0) { throw "node check failed" } }
# 先跑路由相关套件；按 run_all.ps1 实际参数签名调用
pwsh -NoLogo -NoProfile -File .ai-agents/relay-dashboard/scripts/run_all.ps1 -Only test_sessions.mjs,test_sticky.mjs,test_upstreams.mjs,test_force.mjs,test_settings.mjs,test_model_switch.mjs,test_resources.mjs,test_routing_core.mjs,test_chain.ps1
# 再跑全量
pwsh -NoLogo -NoProfile -File .ai-agents/relay-dashboard/scripts/run_all.ps1
```

`snapshot_build.mjs`、`tplcheck.mjs`、`mirror_local.mjs` 按本分支脚本/部署文档的实际参数运行；不得编造新的参数。基线全量 14 套件均通过、routing_core 388 PASS、model_switch 98 PASS、resources 78 PASS、tplcheck 26/26、本地镜像四个变体通过（来自实施报告，非本轮重跑）。新增规则后计数允许增长或因旧预期替换而变化；逐项记录变化原因，所有适用套件 exit=0。不可删断言/禁用测试以换取 PASS；因旧版兼容场景取消的专项，仅不设为发布门槛，保留其已有测试优先。

### 9.1 发布候选验收（Go/No-Go）

- [ ] M01–M34 全部 Mock 通过，有请求顺序及状态证据。
- [ ] 14 套已有全量回归的适用项目通过，无主流程回归。
- [ ] 夜间截止后所有 New API 新发送 Mock 数=0，未知 mid-loop 的有效强制请求实际到达 OpenCode。
- [ ] GLM↔Kimi 双向配置加载，Kimi 并发耗尽后兜底成功；没有单请求 A→B→A。
- [ ] 新版完整 build（入口+八 core 模块+manifest）生成、SHA256 清单一致；本地部署模板与新版镜像检查通过。
- [ ] 实际生产配置待发布时核对：OpenCode 上游可用、分流开关开启、规则阈值正确、M4 旧链删除、实际 wire 名正确、管理端脚本携带口令；不打印 Key/密码。
- [ ] 更新 README/测试文档/handoff，列出提交 SHA、build ID、测试计数与未验证项目；不宣称 R18 或真实能力已通过。

### 9.2 新版部署（仅在用户授权下）

使用现有新版部署链，同一次部署完整复制入口/core/manifest 并核验同一 build；不混用旧文件。不进行旧版回滚演练或兼容开发。若需要初始化新版状态，采用已有新版配置/状态流程；不擅自删除线上数据。发布后检查进程健康、版本、管理端认证、配置生效和常规请求路径；由用户在日常 Claude Code 中观察高峰/夜间行为。若启动或主流程失败，停止继续发布并报告原因，按现有运维流程处理，不新增旧版兼容专项。

### 9.3 最终交付格式

Agent 汇报：分支/commit/build、规则有效配置摘要、M01–M34 结果、全量测试计数/exit code、模板/镜像/manifest 结果、是否发布、真实调用消耗（预期 0）、未验证项。若任何 P0 失败，明确阻塞，不宣称上线就绪；若 P2 未做，不因此追加开发或延迟发布。

## 10. 本轮明确接受的风险

1. 夜间到期强制尝试跨模型可能遇到真实 Thinking/签名/tool 历史不兼容，Mock 只能证明路由和协议结构转发，不证明模型语义连续；若真实上游拒绝，应保留错误并禁止偷回 New API。
2. 普通跨模型工具循环仍受能力门槛限制，未验证 Kimi/MiniMax 不会因 Mock 被标记为真实兼容；正常安全点和可兼容历史的兜底仍然可用。
3. 10 分钟定义为最后请求结束后的空闲时间（不是累计会话运行时间）；5 分钟定义为当前夜间窗口开始后的绝对宽限（不是每个请求重新计时）。
4. 手动指定优先级低于匹配的高峰规则为本计划根据用户“次优先级”作出的明确解释；如旧测试期望手动覆盖高峰，需按新优先级更新对应断言，其他手动行为保留。
5. M4 去掉的是旧兜底链而不是模型本身；真实生产配置未读取，发布前需核对实际值。R18、真实能力探测、旧版回滚、长压测及截图验收暂缓，不阻塞本轮。
