# Relay-hub：OpenCode Go 免费模型池自动发现、评分与多级兜底计划

- 日期：2026-12-18；v1；状态：待实施。
- 仓库 RockyLOMO/ai-agents，分支 relay-core-routing，基准 ec4524527f8c8671df69b1898cd3686d6b19a641（build 2026-12-17f）。
- 用户本次称 relay-hub，交接文档称 reply-hub；物理目录继续用 relay-dashboard。本计划独立于已有17f发布收口，不迁移目录、不部署、不实施生产代码。
- 已确认：用户需求、下文明确引用的基准源码和公开官方文档。拟定：未标明已确认的结构、参数、策略与新路径。待验证：实际账号、收费属性、协议可调用性、性能。不得把计划或 mock 当真实可用证明。

## 1 需求与关键边界

| ID | 优先级 | 需求 |
|---|---|---|
| R-01 | MUST | 新增逻辑模型 free，一次配置持续使用，自动映射当前最强且可用的免费模型；显式指定真实免费模型也能使用。不受普通时段、手动付费强制或夜间模型替换影响。 |
| R-02 | MUST | 自动发现 Go/OpenCode 可见目录，严格区分真正免费、不消耗套餐额度的模型与套餐内付费模型；自动支持新候选、下架及价格变更。 |
| R-03 | MUST | 按40/25/15/20评分，轻量工具调用探活，定期刷新，排序与恢复；不固定某一个模型。 |
| R-04 | MUST | 免费候选之间不断兜底，耗尽时可显式选择 Go 主力模型作末级 fallback，默认不偷用 Go 额度、余额或主站。 |
| R-05 | MUST | 会话粘性、工具循环、上下文、原鉴权、硬准入和所有资源/重试预算不退化；不重复已开始的响应，不绕过上游限额。 |
| R-06 | MUST | 自动更新 Relay 内模型快照，无需重启或反复修改客户端 opencode.json；管理端查看首选、候选、切换原因、成本/健康状态；支持安全热加载。 |
| R-07 | MUST | 完成 mock、真实能力独立验证、回归、上线与回滚门禁；没获准的免费模型不能上线。保留正常 Go 路由。 |
| R-08 | SHOULD | LiteLLM、公开基准补充证据；首选切换/空池/恢复通知复用既有通知设施（若无，不新建平台）。 |
| R-09 | OUT | 原生生图、其他供应商免费池、修改套餐/自动充值/绕平台限制、通用协议翻译重构、批量自动改客户端配置、部署实际系统。 |

### 1.1 官方接口核对与现实限制

核对日期 2026-12-18。以下是已确认的文档规则，不代表真实账号当前目录已有可调用条目。
- https://opencode.ai/docs/console/api/models/ ：认证后的 GET https://opencode.ai/inference/go/v1/models 可列出该 key 所在工作区可见的 Go 模型；GET https://opencode.ai/inference/v1/models 是 OpenCode Models 目录。未认证只代表公开目录，不能证明账号许可。工作区目录另有 /console/api/v1/models；服务账号需 Models Read 权限。
- https://opencode.ai/docs/console/api/inference/ ：免费层聊天模型限制在 OpenCode 内调用，其他客户端可能出现 403，即使使用 API key。**Relay 是外部客户端，不能把免费模型列表中的条目视作外部调用获准。** 仅自动启用官方明确许可 Relay/外部调用的零费用模型；若没有，free 池应为空。不伪造 User-Agent/设备信息、私有认证头、Cookie，不执行 CLI 包装来规避客户端限制，不切账号规避限额。需要仅原生客户端的免费模型时，用户可在官方 OpenCode 内直接选用，不能称作 Relay 已成功转发。
- https://opencode.ai/docs/console/go/ 与 https://opencode.ai/docs/console/harnesses/ ：Go 付费模型共享订阅限额，使用 Go 与按量结算不同基址，Go 需要稳定的会话 ID；保留现有合法会话 ID 转发。订阅内不额外付费不等于不扣套餐额度。若末级 Go fallback 有余额支付/Use balance 风险，不能自动调用。
- https://opencode.ai/docs/models/ ：OPENCODE_DISABLE_FREE_MODELS=1 或 true 会禁用免费模型；尊重组织禁用策略，不擅自改设置。
- 目录成本按美元/百万 token 表示，cost.text.input.price、cost.text.output.price、cost.text.input.cache.read/write；官方说明缺 cache 字段表示无 cache 价格，缺 input/output 不等于0。Go 元数据可能带 go.monthly_usage、training、zdr、limited_regions。用户示例 subq-savant-1.4-free、4M context 未核实账号当前可见性、价格、额度与外部权限，不写死；DeepSeek/GLM 末级同样须验证。

**真实激活门禁 B-01：** 缺少官方外部推理许可、真实零金额/零 Go allowance 依据、隐私/区域策略、合法账号目录时，不发真实探针，不开启生产 free。实施者可先完整实现 mock、状态与空池行为。若平台未提供获准外部免费模型，本功能真实 free 不可用是上游限制，不声称完成真实推理。Go paid fallback 另外需要可信账号额度和禁止余额补充的设置证据；不能证明则关闭。计划阶段没有读取密钥、没有产生真实调用。

## 2 基准 review

已读取基准 commit 的 .ai-agents/handoff.md、17f 文档和相关源码；本地17f源码 git hash-object 与 GitHub blob 一致。根 AGENTS.md、CLAUDE.md 和 relay-dashboard/AGENTS.md 未在此 ref 找到。17f 交接记录15套 mock 全通过、未发布、独立 Linux F5 尚未补测；本次不是实测结果。

| 已确认位置 | 现状/差距 | 任务 |
|---|---|---|
| relay-dashboard/core/model-router.mjs：canon、ModelRegistry.providersOf/target/caps、ModelRouter.evaluate/resolveIntent、builtinRules、validateSwitch | 专用上游静态登记；未知逻辑模型默认主站，夜间1000、高峰900、强制800等规则。未识别免费意图，不能直接把 free 当未知模型。 | T-02/T-04 |
| core/provider-router.mjs：levels/checkAdmission | 有序逻辑模型展开 provider×wire；夜间发送前硬约束统一，须复用而非复制。 | T-04/T-05 |
| relay-retry-proxy.mjs：checkModelUpstreams、registryFor、compile、handle、plan、crossCheck、reroute、admitted、passThrough、refreshGoQuota、routingInfo、serveHealth、settingsInfo | model_upstreams 启动期静态；普通 fallbacks 校验禁止专用渠道混入。现有 Anthropic Messages/count_tokens 与重试闭环。动态免费池不能污染普通链；不可假设支持其他客户端协议。 | T-02～T-06 |
| core/provider-adapter.mjs：authHeaders、classifyError、swapModel、getAdapter | 仅 anthropic；专用渠道 Bearer，清除客户端凭证。部分429按key级处理，免费模型限流需精确作用域。 | T-03/T-05 |
| core/key-pool.mjs：candidates、modelExhausted、earliestKey、tryProbe、noteQuota、probeDone | 已有选 key、半开、shunned 过滤。复用，禁止绕过资格换 key。 | T-03/T-05 |
| core/session-store.mjs：confirm、snapshot、restore | 按请求模型绑定实际应答；非流完整、合法SSE start 才确认。旧绑定不能证明免费资格。 | T-04/T-05 |
| core/config-store.mjs：DEFAULTS、HOT_KEYS、validateConfig；core/transport.mjs | 校验/热加载/资源和发送前准入已有；不得旁路。 | T-02～T-05 |
| .ai-agents/relay-dashboard/测试套件.md、部署与回滚.md；.ai-agents/handoff.md | 既有快照、测试、发布与回滚流程。 | T-06/T-07 |

后文 core/、入口均相对于 relay-dashboard/；scripts/ 相对于 .ai-agents/relay-dashboard/scripts/。新增路径均拟定。

## 3 总体设计与用户入口

一次静态设置客户端的逻辑模型 free，经 Relay 内部动态展开候选：

账号目录 → FreeModelPool（过滤/资格/评分/健康/快照）→ ModelRouter（意图/历史）→ ProviderRouter（展开目标/发送准入）→ KeyPool/Transport/原 handle 重试 → 成功绑定与看板。只新增一个 core 模块，不新增进程、数据库或 Cron 平台，不自动写 opencode.json。

| model | 首选 | fallback |
|---|---|---|
| free | 健康免费池评分最高（已有合格绑定按粘性规则保留） | 其他兼容免费模型，全不可用明确错误 |
| free-go | 同样先 free 池；管理员明确启用 paid_fallback.enabled 才接受 | 免费耗尽后配置的合法 Go 订阅模型；绝不主站 |
| 精确目录免费ID，例如 xxx-free 或 opencode-go/xxx-free | 该候选优先，若失效或不兼容安全转其他免费 | 仅 free 池 |
| 其他原有模型 | 原17f路由 | 原配置不变 |

- alias 采用完整匹配 free/free-go（沿用 canon 的客户端窗口后缀处理）；实际 ID 采用目录中唯一精确 ID/经过验证的一对一 provider 前缀，保留 wireModel 原值、大小写，不把 free 发到上游。ID 1–120字符，允许 A-Za-z0-9._-；其他合法格式需依据官方规范扩展及测试。名称包含 free、contributor、∞ 只用于发现，不能作为任意请求路由通配符。带明确免费后缀但未知的目标404 free-model-not-found，绝不默认主站；若与已有静态配置冲突，旧配置保留并告警、动态条目拒绝注册；已知退役ID保留拒绝 tombstone。
- 先执行原鉴权/constraint，再锁定显式 free 意图，高于 night-switch、weekday-peak、manual-force、普通 existing-binding 的付费替换及 fallback_force；强制记录不删除，普通请求仍旧规则。夜间硬约束 night-limit 不改变：当前默认允许 opencode，因此合格 opencode 免费模型 24h 可用。若其他合法 provider 未来加入，须管理员明确加入夜间名单，不自动放行。
- “不限制”指不受业务时段和普通自动模型替换限制，不等于无认证、无限重试、无额度、无并发或无历史校验。
- free-go 是拟定的单独付费兜底意图，默认关闭；显式 free 绝不调用付费项。若没有可信账单/余额关闭/套餐额度证据，free-go 可先用免费池，但不能发 Go fallback。若 feature 关闭两种意图皆拒绝。只有明确 free-go 才能消耗订阅额度；未授权或平台禁止的请求不得借它绕限制。

### 3.1 配置契约：新增顶层 free_models

默认 disabled；以下示例是拟定配置结构，不是生产配置：

    {
      "free_models": {
        "enabled": false,
        "provider": "opencode",
        "refresh_seconds": 21600,
        "max_age_seconds": 21600,
        "max_candidates": 64,
        "probe_top": 3,
        "probe_timeout_ms": 12000,
        "probe_daily_max": 12,
        "max_attempts": 3,
        "min_switch_delta": 5,
        "tiers": {},
        "eligibility": {},
        "paid_fallback": {
          "enabled": false,
          "models": ["deepseek-v4.1-flash", "glm-5.3-flash"]
        }
      }
    }

| 字段 | 默认/校验及语义 |
|---|---|
| enabled/provider | boolean false；provider 必须为已登记专用Go渠道（不得主站）；变更 provider 按已有启动配置边界。 |
| refresh_seconds/max_age_seconds | 默认21600秒；整数300–21600且max_age>=refresh；临近过期提前60秒刷，过期不可用。 |
| max_candidates/max_attempts | 整数1–64/1–8，默认64/3；尝试次数含 Go 末级，取与全局剩余预算的最小值。 |
| probe_top/probe_timeout_ms/probe_daily_max | 1–3 / 1000–30000ms / 0–24整数；默认3/12000/12。UTC自然日；0禁主动探测。 |
| min_switch_delta | 0–20整数分，默认5；健康首选评分相差不够不抖动；不适配/权限失效即时剔除。 |
| tiers | 最多64条，以 provider/精确ID 为 key，值{tier:"S/A/B/C",source:可追溯评估链接或编号,verified_at:ISO8601}；来源最长256字符，90日后视为未知 U；禁止凭空维护成绩。 |
| eligibility | 最多64条，以 provider/精确ID 为 key，值{external_api_allowed:true,zero_allowance:true,source:官方明确许可或授权证据编号,verified_at,expires_at,privacy:"zdr/no-training/opt-in"}；显式证明期限最长7日、未过期，不能推翻平台明确客户端限制；opt-in 需账号所有人授权，未知隐私默认拒绝。若官方目录明确返回同等资格字段则自动获取，无需人工逐模型配置。 |
| paid_fallback | enabled 默认false；models 为1–3个去重的实际已登记Go逻辑模型，启用时核验账户有权、非别名、非主站；不支持某项必须删掉它而不是静默走主站；总尝试中最多1次付费发送，要求最新可用的套餐额度及余额风险门禁。 |

采用 ConfigStore 校验/热加载；无效配置拒绝整个更新并保留上个有效快照；禁止新密钥、任意自定义远程 URL，授权/禁用变更即时影响发送前检查。缺失字段保原行为。若禁用免费池，已开始响应正常结束、不重放，新请求拒绝。

## 4 T-01/T-02：目录发现、免费识别、快照

### 4.1 数据源与资格

优先用已有 opencode provider 授权凭证访问官方 Go catalog；仅发送必要身份凭证，权限不足明确 Models Read，401/403不自动改账号。可对照按量目录和工作区目录发现名称/证据，不跨基址推理；模型必须有合法 Go provider 路径。models.dev/LiteLLM 仅补充经精确ID对应的能力及基准线索（不上传真实请求、凭证），不能覆盖官方价格/权限，opencode_go/ 是辅助目录前缀而非实际 wire ID。

每次完整扫描时：
1. 解析合法 OpenAI list data 对象；官方 authenticated 列表存在、enabled/非 deprecated。免费提示为显式0价格，或名称ID命中 -free/_free/free 单词、contributor、可信∞；此时只是 discovered。
2. 硬过滤需同时满足：工作区/地区允许、外部客户端推理明确允许、实际 Go 基址可达且适用既有 Anthropic 协议、组织未禁用、隐私允许；cost.text.input.price 和 output.price 严格数值0，cache 字段缺失依官方无额外价格，否则数值0；任何其他已声明阶梯/时段/计费维度可能非零或语义不明排除；有证据表明0 Go allowance、0余额扣费，不能将已付订阅或价格缺失当免费。
3. type=chat、输出 text、capabilities.tools.supported=true，limit.context/output 正整数且未冲突；记录 limit.input、reasoning、modalities/vision、structured output（未知不给分）、thinking、history能力未知不可视为兼容。
4. 主原因按稳定优先级标 blocked：disabled/deprecated → unsupported-external-client / unauthorized / region-unverified / privacy-unverified → unknown-price / nonzero-price / unknown-allowance → unsupported-adapter / no-tools / unknown-limits。权限或账单证据冲突先闭锁。平台明确 native-only 候选不探活。价格字段只剩 id 等基础信息即 unknown。
5. 完整有效目录里删除的模型即时退休；重复ID、无效JSON、响应截断当刷新失败，不假定全下架。不同账号的可见性不得相互继承；若现有 key 池含多工作区，按经证实的 accountScopeId/KeyPool稳定ID区分，仅选择取得资格证据的 key。key 删除/更新即时撤销。禁止存密钥进快照、日志或文件。

网络与调度：官方 HTTPS host/path 白名单，禁止跨域/携凭证重定向，不从目录 api.base_url 接受任意地址。每个GET超8秒或 >2MiB 拒绝，每轮最多3个 GET 串行；只接受白名单字段，拒绝原型污染键。初次启动刷新、每6h刷新、过期前60秒提醒、目录模型404/费用/权限异常立即隔离再去抖刷新，手动刷新同60秒频率下限。失败按60/120/240/480/900秒退避（不早于有效Retry-After），恢复清零；只允许1个 refresh in-flight，合并定时/手工触发，后台 timer.unref，关闭清理。请求热路径禁止同步目录获取，用已发布快照；失败保留仍有效条目，过期 fail closed。不同目录不可代替账号权限。

### 4.2 数据契约（拟新增 core/free-model-pool.mjs）

    FreeCandidate {
      id, providerId, wireModel, name, accountScopeId, catalogSource,
      catalogAt, expiresAt, type, contextTokens, inputTokens, outputTokens,
      tools, reasoning, structuredOutput, vision, thinking, historyCompatGroup,
      price: {input,output,cacheRead,cacheWrite,allowance:"zero|unknown|nonzero"},
      access: {externalAllowed,regionAllowed,privacyAllowed,evidenceRef,expiresAt},
      state, reason, skillPoints, featurePoints, contextPoints, availabilityPoints, score,
      probe: {at,toolOk,ttftMs,rttMs,samples,consecutiveFailures},
      cooldownUntil,lastSuccessAt
    }
    FreeSnapshot {
      generation, createdAt, sourceFreshUntil, refreshStatus,
      candidates, orderedReadyIds, preferredId, sourceErrors, probeBudgetUtc, stats
    }

唯一键 providerId/wireModel + accountScopeId；保留原 wire ID。账号 ID 为本地非敏感稳定标识。动态登记只存在于只读 overlay，不修改 START_UPSTREAMS、model_upstreams.models、普通 fallbacks 或 registry 静态清单；未知动态模型绝不默认 primary。完整校验后原子发布不可变 snapshot（不泄漏可变 Map/数组引用），generation++；请求持有排序起始版本，发送前查最新价格/权限/时段。读取旧缓存只给页面状态，不得用作重启后资格，须重新取账号目录。

状态：discovered→eligible（资格全通过）→probing→ready（有效工具应答）或 cooldown/blocked；ready→cooldown（暂时429/503）/blocked（真实价格或许可问题）/retired（下架）；cooldown到期须仍合格、原半开锁下受限回探；blocked/retired 仅凭新的有效目录与证据重新 eligible，不能靠时间解除权限/收费问题。tombstone 保留7天≤128条；候选≤64，超限按预评分及稳定ID截断，保留截断计数；已明确免费后缀退役名继续拒绝。快照上限256KiB；最近健康样本每候选≤20。复用现有原子持久化（可选 v2 字段，兼容旧状态）；探针 UTC 日预算需独立小文件/现有存储持久化，即使 persist_file 关闭也要保留预算；部署指定受限路径，无法可靠落盘则关闭主动探针。重启不重置预算，不保存用户提示、响应、密钥。

## 5 T-03：模型能力评估与探活（执行算法）

资格过滤在评分前；综合 S=B+F+C+H。

| 维度 | 算法 |
|---|---|
| B 编程/推理40 | 可信同版本 SWE-bench、LiveCodeBench、Aider 等或人工有证据 Tier：S=40/A=32/B=24/C=16/U=12（未知）。记录证据和时间，不混合不同标尺百分比、不编造基准。 |
| F Agent25 | 合法工具探活15；reasoning明确true+5；structuredOutput明确true+5，未知0。预排序可将官方tools=true作为潜力15；没有实际成功不得 ready。 |
| C context15 | 15×clamp(log2(contextTokens/32768)/log2(4000000/32768),0,1)，32k为0、约1M为10.67、4M为15。窗口硬校验另做。 |
| H 可用性/速度20 | 最近24h最多20个有效样本，12×success/max(1,total)；客户端取消/用户无效参数不计；加8×clamp((6000-p50TTFTms)/5500,0,1)，未知TTFT给0（测到的仅完整响应时间可作保守代理并标明）；无样本0。 |

每维最后保留2位小数，总分降，B降，context降，稳定identity字典序升。模拟例：A tier A、tools+reasoning、1M、4/5成功、TTFT1500ms，约32+20+10.67+9.60+6.55=78.82；B tier B、tools+structured、4M、5/5、500ms，24+20+15+12+8=79。A若是健康首选，短期差0.18<5分不切；A失效即时剔除。新会话始终选当前公布首选；有会话另遵守§6.2。

探活：
- 首次有效刷新选预评分 Top3 eligible/ready，串行一次一模型；随后每轮保留 Top2 复核，第三个名额优先给尚未验证且预评分最高的 eligible 候选（probe_top=1 时有未验证项则每两轮探一项；=2 时按1个复核+1个探索）。若已无未验证项，恢复按 Top N。连续两轮优先组全部失败时，下轮直接取下一批合格且尚未冷却候选，直到扫描完毕或目录变更；每轮仍≤probe_top，不无限探测。剩余候选保持 eligible，不可因为名单存在直接发用户请求。
- 资格完整且有外部 API 许可后才能探测。复用既有 KeyPool、Transport、provider admission；优先低，由原 transport 原子尝试获取全局与provider的空闲槽，任一不足立即释放另一个，不排队、不抢已有用户队列名额，最多1并发；完成/拒绝/abort统一释放；调用前原子扣 UTC 日预算，失败/取消不退，不重试。max_tokens=96，固定人工微任务目标输入≤300 token；单次完整超时12秒。
- 使用允许的 Anthropic POST /v1/messages（该 provider 真实已有规范端点、合法 bearer、稳定独立 probe 会话，不冒充原生客户端）；不执行工具，测试体如下：

    {"model":"<verified-wire-id>","max_tokens":96,"stream":true,
     "messages":[{"role":"user","content":"Return the sum 2+3 by calling report_sum exactly once with n=5."}],
     "tools":[{"name":"report_sum","description":"Report integer sum","input_schema":{"type":"object","properties":{"n":{"type":"integer"}},"required":["n"],"additionalProperties":false}}],
     "tool_choice":{"type":"auto"}}

- HTTP200 且完整有效 SSE 的 message_start、tool_use、input_json_delta、content_block_stop、message_stop；恰好一个 tool_use report_sum 参数{"n":5}。返回普通文本/截断/JSON错误/超时=失败。TTFT 自发送到首个有效工具或内容事件（排除 heartbeat），RTT 到完整结束。结果不写用户会话、无真实工具执行。
- 有任何证据显示实际费用/额度大于0或价格不一致，立即 quarantine、暂停该渠道探针并提示管理员核对；数据未知不得开通真实资格。不得为得到证据先尝试无授权模型。
- 默认日≤12次、输出≤1152 token，输入约≤3600 token（估算，实际记录）；重启不重复预算，忙时跳过。业务成功更新健康分，不替代初始合规验证。主动探活超预算/关闭仍可使用已探活、最新合格的 ready 候选；无ready则不发。

## 6 T-04/T-05：路由与故障处理

### 6.1 复用现有路由与模型注册表

1. 入口 handle 在 bodyModel/canon 后识别显式 free intent，按 dedicated 执行原 allowed 鉴权，未经授权401且0上游；防止 fallback 到 forwardPlain/default primary。仅支持现有 /v1/messages、/v1/messages/count_tokens，不声称支持 OpenAI /v1/chat/completions。未支持协议携免费 model 明确拒绝；非免费原路径不变。
2. ModelRegistry 增加只读动态 lookup，providersOf/target/caps 读本请求快照；target 的 logicalModel/wireModel/providerId 精确；只在动态免费意图访问 overlay。unknown/retired free 不默认 primary。保留普通 registryFor/compile 与原配置。
3. ModelRouter.evaluate/resolveIntent 增加 free-intent，在约束之后、普通 intent 之前，构造 RouteDecision：recordRequested=原 alias 或显式ID，fromModel=实际绑定，orderedModels=首选+免费候选、fallbacks=明确允许失败类型；不套 night-switch/普通付费链。ProviderRouter.levels 展开精确目标，将已有实际绑定排前（不覆盖显式真实模型首选的约束），free-go 按授权追加 Go 静态模型。普通 routing_rules 不修改。
4. 每个候选在发送前使用原 inspectHistory/historyNeeds/estimateContext/validateSwitch 校验 context、input 限制、max_tokens、vision、thinking、tools、mcp_tool_use_history。适配不通过的候选在安全条件允许时跳过，不截断用户历史，不伪造能力；全部不兼容400，提示 /compact 或重开会话。真实 4xx 不因此隐形改写。
5. 入口所有重试、排队、异步gzip以及 Transport.send 的最终 admitted 调用都复核最新 free snapshot（enabled/expiry/实际ID/provider/权限/价格/key scope/cooldown；只有已获单例半开名额例外），同时保留最新 night-limit、key、attempts、budget、client checks。被本地拒绝不计真实尝试；在未给用户发响应时共用已有 reroute 最多重算一次，不递归，不延长总预算。再变动即503，零无资格上游命中。
6. free 实际发送次数<=min(free_models.max_attempts,全局剩余max_attempts)，还受全局 retry_budget_ms（现默认120秒）、队列、内存及provider并发。free-go 总次数同样受限，启用合法 Go 备用时有多于1次名额可保留最后1次，至少先尝试一次可用free；空池时允许直接符合授权条件的Go。最多一次Go发送，按 configured Go list 顺序取首个已知有额度且兼容的实际模型，不继续普通链。账户级拒绝/功能关闭则不尝试。无额外余额保证/额度未知、不允许；账单异常警报。
7. count_tokens 不刷新、不探活、不写入绑定/状态、不付费。仅同快照且已验证支持 count_tokens 的当前目标，已有 binding优先；不支持501，不尝试下一模型、不追加Go，不伪造数值；普通count原行为不变。

### 6.2 会话粘性、安全点

SessionStore 复用 confirm/snapshot/restore；binding key 分别为请求 canon free、free-go、显式真实ID；实际 target.model/provider/key ID 记录真实应答，不把 alias 当真实历史来源，不把旧绑定当资格。已有合法 binding 不因微小评分变化更换；新会话按首选，安全点且空闲≥现有 idleMinutes 同时领先>=min_switch_delta 时可改更强，也可在当前目标不再合格的安全点改选。工具循环保留仍合格的原真实模型；不可用只能在已证实历史兼容且旧 policy 允许时 fallback。工具探针通过不证明跨模型工具历史兼容，默认 history_compat_group=""、midloop_verified=false，不借夜间硬截止强制跨免费历史。未知历史（无法识别、会话丢失、已有消息没有真实来源）严禁猜模型/跨模型，返回400；无session且纯新请求可以选。free-go 从 Go 恢复免费遵循安全点与资格；工具循环中 Go 资格/余额风险变化即闭锁。

真实响应确认严格沿用17f：非流完整成功，流合法完整 message_start 才 confirm；断流不重放、有效start后不回滚绑定。探针无用户session，不产生绑定。使用现有资源/守卫，不能改17f shunned、Buffer、slot、abort、SSE清理的正确语义。

### 6.3 失败矩阵

| 上游/本地情况 | 冷却或状态 | 处理 |
|---|---|---|
| 429 模型频限 | 候选+账号，尊重 Retry-After 秒或HTTP日期；缺失默认60秒，不截短真实截止 | 立即下一兼容免费候选，禁止轮换账号规避限额 |
| 503明确不可用 | 单候选60×2^(连续失败数-1)秒上限900，成功重置 | 下一免费候选；若证明账号/渠道级错误则阻断该范围 |
| 404/410 model_not_found | retired，去抖目录刷新 | 下一合格免费模型，未重新授权前不发退役目标 |
| 401/403真实鉴权、客户端限制、政策或地区限制 | 按 key/账号/目标证据 blocked，停对应探针 | 只允许独立已授权其他候选，不重试权限范围，不伪装 |
| 403明确并发或额度限流 | 复用原 classifyError 的并发429归一，真实作用域冷却，保留正常Go key | 受预算限制，下一合格目标 |
| 尚未发送请求字节的连接错误，或上游明确未处理 | 候选30秒冷却 | 只有 Transport 能证明安全才重试；不确定已处理不重放 |
| 真实400/413、无效用户输入/未知工具历史 | 不熔断健康模型 | 无可安全切换则原样错误/400，前置能力筛选可跳过不适配 |
| 200后已向用户输出、SSE/incomplete、非流半截 | 原17f资源/应答与绑定处理 | 绝不重试其他模型；释放资源 |
| 全部限流/冷却 | 429 rate_limit_error，Retry-After为最早可信恢复至少1秒；未知15秒 | free终止；free-go合规才Go |
| 无合格、刷新过期、未启用/权限不明 | 503 api_error，free-pool-unavailable 或 free-disabled；建议刷新延迟≥15秒，最大提示3600秒，不等于自动放行 | 按§3 free-go gate；disabled或账号级禁止完全停止 |
| free-go 未开启 paid_fallback | 400 free-paid-fallback-disabled | 0推理 |
| 价格/额度证据由0变未知/非零 | 同步 quarantine，暂停该候选/范围探针，提示核对 | 停未发请求，其他合格免费候选才可接手 |

普通失败分类不能被改为“所有403/429都换 key”。免费模型级错误不得误伤正常 Go 模型；账号限额不能靠同账号另一 key 扩张。原全局 max_attempts/retry_budget 胜过本功能，半开每候选+账号最多1，复用 KeyPool.tryProbe/probeDone 与 shunned。成功响应既有 x-relay-proxy-model=实际模型、x-relay-proxy-upstream=provider；新增 x-relay-proxy-requested-model=逻辑输入、x-relay-proxy-free-route=free/explicit-free/go-fallback，失败 x-relay-proxy-reject=稳定代码。普通请求头不变，响应正文不伪造。

## 7 T-06：管理端与运维

复用现有 serveHealth/serveRecent/settingsInfo/routingInfo 和管理鉴权，不新建公共端点。JSON 新增 freePool：
enabled、generation、lastRefreshAt、nextRefreshAt、expiresAt、status(disabled/empty/ready/refreshing/stale/blocked)、preferred、eligibleCount、readyCount、blockedCount、attemptsToday/maxAttemptsToday、paidFallbackEnabled、lastSwitchAt/reason、候选行（最多64，id、provider、四分项与总分、state、reason、cooldownUntil、价格资格时间）。健康页仅返回摘要，不含 key/详细账号；管理页复用原授权下的详细列表。
- 设置页“免费模型池”，沿用路由JSON保存与校验；说明 free仅免费、free-go可使用Go额度；显示当前首选、列表(得分降序)、各候选状态和资格原因；已启用时模型选择器新增 free 和合格真实免费ID，free-go 显式开启才显示。普通模型顺序不变，强制付费记录不能抢 explicit free。
- 空池提示“无获准通过 Relay 调用的免费模型，未转发至付费模型”；过期“目录过期，等待刷新”；禁用提示。现有页面刷新频率即可，页面访问不触发远程刷新。
- 拟新增现有管理写入口 POST ?free_refresh=1，鉴权沿用 Basic 管理；JSON {}，沿用原长度校验；202 {status:"refreshing",generation}，合并在途，频率<60s则429+Retry-After，关闭409，未授权原401/403。按钮运行中disabled；结果显示旧快照/错误，不允许输入任意URL、key或伪造资格。
- 复用 telemetry：记录 requested alias、真实模型/provider、候选次序、失败种类、score、switchReason、priceState，真实 free vs Go fallback 的用量/额度仅按可靠上游字段，未知=unknown，不把 token 数当费用；不得将探针算作用户会话，不改原 Go 统计意义。首选切换、池空、恢复、收费异常产生脱敏日志；同类事件10分钟聚合，可选复用已存在的通知设施，无则日志满足本期，不新增Webhook服务器。
- 热更新不写opencode.json、不修改 model_upstreams.models。回滚先关 enabled 并核查未再发free，再按现有部署文档 drain inFlight/queued，使用17f完整快照与配置备份；旧版不认识的新字段移除或按现有兼容策略忽略，备份状态，验证旧 v2/旧binding 不污染；不自动部署、合并 main 或 force push。

## 8 任务拆分与代码定位

| 任务、依赖 | 变更及执行步骤 | 产物、边界和验收 |
|---|---|---|
| T-01 P0 无依赖，M1 | NEW docs/free-model-provider-evidence.md（拟），记录脱敏/模拟目录样本、官方资格、价格/额度/隐私、实际基址及协议；核对真实账户须另获授权，不打印key；区分 mock、公开和账号证据 | 文件记录 B-01，缺真实权限不阻塞 mock，不实际探活；A-01～03、A-20 |
| T-02 P0 T-01契约后，M1 | NEW core/free-model-pool.mjs；MOD core/config-store.mjs DEFAULTS/HOT_KEYS/validateConfig、入口 compile/registryFor/refreshPool；实现§3.1、§4发现/资格/原子发布/调度/持久预算 | 开关默认关闭，静态路由不变，无效更新保旧有效快照、过期闭锁；A-01～05、A-17 |
| T-03 P0 T-02，M2 | MOD core/free-model-pool.mjs、core/provider-adapter.mjs（探针/免费错误分类 hook，不改变原分类）、入口复用 Transport/KeyPool/SSE；实现§5评分、预算、真实协议探针 | 分数可复现，只探获准免费；不执行工具、不写用户会话；A-06～08、A-13 |
| T-04 P0 T-02/T-03，M2 | MOD core/model-router.mjs、provider-router.mjs、入口 handle/plan/crossCheck，必要时 core/session-store.mjs restore 兼容真实动态 ID；实现§6.1/6.2 | exact alias、动态target、会话安全复用；夜间硬约束不变；A-09～12、A-16 |
| T-05 P0 T-04，M2 | MOD 入口 handle/admitted/reroute，core/provider-router.mjs checkAdmission、provider-adapter.mjs、必要时 key-pool.mjs 冷却scope；复用 Transport 和17f shunned，实现§6.3 | 无无资格上游请求、有限重试、不重放、Go兜底授权，资源闭环；A-11～16、A-18 |
| T-06 P1（MUST）T-04/T-05，M3 | MOD 入口 routingInfo/settingsInfo/serveHealth/serveRecent/管理写、core/telemetry.mjs、README、部署与回滚；实现§7 | 真实映射/成本/错误可观测、管理权限及热关闭、兼容回滚；A-05、A-17～19 |
| T-07 P0 全部任务，M3 | NEW scripts/test_free_models.mjs；MOD test_routing_core.mjs、test_model_switch.mjs、test_release_routing.mjs、test_settings.mjs、test_resources.mjs、test_persist.mjs、run_all.ps1；按§9测试，更新测试套件/handoff/build快照与manifest（snapshot_build.mjs、tplcheck.mjs现有流程） | 全量无回归；B-01真实资格不通过只可宣称 mock 功能完成、生产激活阻塞；A-01～20 |

M1预计1开发日；M2预计1～2日；M3预计1日含回归。真实资格可能长期无法满足，不列入工期承诺。先冻结 FreeSnapshot/RouteDecision 与 mock fixture 契约再改路由；共享入口/配置/快照同一集成人负责，其他独立测试可同步写但现有测试共端口仅串行执行，不改17f上线目标。任务依赖无循环，不引入通用重构。

## 9 测试与量化验收

默认本地 mock、假时钟、假key、localhost目录与Anthropic假上游；由测试依赖注入而非放宽生产域名。fixture 免费A/B/C（free-a/free-b/free-c，仅模拟），Go G、New API N。A/B初始完整资格、C用于负例，目录/费用/额度严格指定，断言实际网络请求次数、wire、顺序、账号、header、状态和消息/tool ID不变，而非仅看页面；拒绝场景对错误目标0命中。

| ID | Given / When / Then | 测试位置 |
|---|---|---|
| A-01 | A全价格0且许可，C名字free但output=1，G订阅或∞标签；刷新只有A合格；额外阶梯/缓存非零、缺价格、额度未知均排除 | test_free_models |
| A-02 | public可见/workspace不可见、native-only、区域/组织限制、no tools、隐私未知、401/403各变种，0推理；账号2不能借账号1授权 | test_free_models |
| A-03 | 完整目录删A、真实404/410、价格升高/权限撤回、key删除；立即停止A，合格B接手或池空，不走主站 | test_free_models/release_routing |
| A-04 | 3个触发同时仅1轮；非法JSON、2MiB超限、跨域302、429按退避；旧快照仅有效期内可用、到期闭锁、重启缓存不当授权 | test_free_models |
| A-05 | 热更新/非法配置/关闭与重开，旧合法配置保留，generation原子切换、不重启、关闭零新免费请求 | test_free_models/settings |
| A-06 | §5两案例+相同分数/未知tier、context低于32k/超过4M，误差≤0.01，差0.18不切健康首选、≥5可更新 | test_free_models |
| A-07 | 3候选分别合法tool、200纯文本、SSE截断，只有合法者ready；连续失败后推进候选；0实际tool执行 | test_free_models |
| A-08 | 假UTC日界、12次预算及重启、槽满、超时：第13次0真实请求，重启不重置，全局/provider不超并发，无用户绑定 | test_free_models/resources/persist |
| A-09 | 工作日高峰、22:59、23:00、23:05、09:00，free请求另有手动强制G，均A@opencode；N夜间0命中；非允许provider夜间拒、未授权401 | test_release_routing |
| A-10 | free-b明确B优先、free选首选A、精确前缀可映射、unknown-free拒绝、冲突不覆盖静态模型、未支持协议不转发alias | test_routing_core/free_models |
| A-11 | A429/503/404、B合格安全→序列[A,B]；A冷却不重选，全冷却429+Retry-After、全无资格503，G/N0命中 | test_free_models/release_routing |
| A-12 | 已绑定A，B评分升，工具循环留A、安全点满足空闲/差值才切；A下线未知历史拒绝，绑定未伪造 | test_model_switch |
| A-13 | A模型级429不熔断B/Go，同账号级限额阻断范围，Retry-After生效，half-open只1次，shunned不回选 | test_free_models/routing_core |
| A-14 | free-go关400；开但余额/额度未知不发G；合规开启且free耗尽才发一次G；free成功不发G；普通free全失败仍无G | test_release_routing |
| A-15 | 排队中撤权、异步gzip后价格变更、重试中关开关：发送前0过期请求，局部拒不计尝试，最多1次重算；预算1/3与总时间均不越界 | test_resources/release_routing |
| A-16 | context/input/max_tokens、vision、thinking、tool history不匹配→兼容候选或400；count_tokens不支持501/支持时只用该目标、0探针/绑定/付费 | test_model_switch/routing_core |
| A-17 | 非授权管理不可见详情；刷新202合并/429/409、状态/原因/真实映射正确，日志与响应不含key、原prompt/response | test_settings/free_models |
| A-18 | 已开始SSE断流、abort、非流半截、预算不足、关闭，按17f语义0重放，槽/队列/Buffer/active归零，成功边界确认绑定 | test_resources/release_routing/persist |
| A-19 | 默认未配置、显式关闭时与17f普通路由/模型顺序及旧头一致；旧状态可读、回滚无污染，15套+新套全回归 | run_all、tplcheck、mirror_local |
| A-20 | 仅官方确证且真实账号授权、人工批准后1个零费用合法模型1次微探针，核对额度/余额不变；无证据/403/收费→B-01阻塞，不再真实调用，不发布。普通Go实盘另审批 | 实盘门禁记录 |

现有测试位置/命令（新套件拟加入）：

    Set-Location <repo>/.ai-agents/relay-dashboard/scripts
    node test_free_models.mjs
    pwsh -NoLogo -NoProfile -File ./run_all.ps1 -Only test_routing_core.mjs,test_model_switch.mjs,test_release_routing.mjs,test_resources.mjs,test_settings.mjs,test_persist.mjs,test_free_models.mjs
    pwsh -NoLogo -NoProfile -File ./run_all.ps1
    node tplcheck.mjs

mirror_local.mjs 依据既有部署文档核对 active+persist+live，改页面/模板时执行完整适用变体。现有端口4018/8419/8420共用，仅串行，PowerShell UTF-8，-OutDir 保存日志；所有 exit=0、FAIL=0，无 Exception/not recognized/Cannot find。共享路由/配置/资源/重试改动必须最终全量；新增断言先确认基准缺口，禁止放宽旧断言。17f历史15套约960秒，不是本次结果；独立Linux F5按17f门禁另补，不编造。仅提交计划不运行产品测试。

性能拟定目标：同机Node版本一致，17f baseline vs 新build，localhost mock，预热200次，每轮5000条约2KiB Messages、并发16，独立重复3轮。feature off、feature on普通Go及free分别测p50/p95/p99、CPU、Wall、RSS、存活heap、真实上游命中；额外用1核768MiB约束进程一轮。普通路径P95增量<=max(1ms,5%)、CPU<=基线+5%、额外存活堆<=8MiB；free热路径仅缓存筛选O(≤64)，无网络/同步磁盘；刷新/探针不饿死正常业务，资源最终全归0；原17f F5测试协议和阈值不放宽。目标未实测。

## 10 追踪表及交付检查

| R | T | A | 状态 |
|---|---|---|---|
| R-01 | T-04/T-05 | A-09/A-10/A-12 | 待实施 |
| R-02 | T-01/T-02 | A-01～04/A-20 | 待实施，实际资格待核 |
| R-03 | T-02/T-03 | A-06～08 | 待实施 |
| R-04 | T-04/T-05 | A-11/A-13/A-14 | 待实施 |
| R-05 | T-04/T-05 | A-09/A-12/A-15/A-16/A-18 | 待实施 |
| R-06 | T-02/T-06 | A-03～05/A-17/A-19 | 待实施 |
| R-07 | T-01/T-07 | A-01/A-02/A-18～20 | 待实施，生产激活 B-01 |
| R-08 | T-01/T-03/T-06 | A-06/A-17 | 可延期 |
| R-09 | 全任务 | A-02/A-10/A-14/A-19 | OUT |

交付门禁：代码/配置示例/脱敏模拟目录/真实资格说明；新旧测试日志与性能指标、候选评分与失败分类；README、测试套件、部署回滚、handoff、完整build snapshot/manifest；默认关闭的正常Go回归；生产仅在已证实当前账号、零费用/零套餐消耗、真正允许外部调用的情况下开启，缺任何一项则明确阻塞。最终交付报告区分代码完成、mock、实际模型、正式发布。严禁将“官方仅原生客户端可用”“当前目录没有合格项”伪报为真实免费兜底成功。

计划自审：9条需求（7 MUST、1 SHOULD、1 OUT），7实施任务、20验收组。MUST全部映射；实存和拟新增代码定位区分；数值、默认、异常、权限、状态、依赖、恢复闭合。未验证真实账号目录、价格、外部调用与探针结果，已明示B-01，不虚构许可或实测。仅提交本计划。
