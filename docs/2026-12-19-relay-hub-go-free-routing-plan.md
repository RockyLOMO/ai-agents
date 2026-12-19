# relay-hub · OpenCode Go 免费模型发现、排序与 go-free 路由实施计划

2026-12-19 · v1 · 待实施 · [RockyLOMO/ai-agents 的 main 基准 64418908](https://github.com/RockyLOMO/ai-agents/tree/64418908015689740ce205b1a71cd94d22f5c26f) · BUILD 2026-12-17g

本次只提交计划。下文中用户指定的行为、源码基准和官方资料分别标明。其余接口、参数、阈值和测试目标均为拟定值。本文没有调用用户账号、改动线上服务或验证真实推理。

## 1. 用户能观察到的行为

**只有路由经过逻辑节点 `go-free` 才能在多个免费模型之间切换。** 它既能作为直接请求，也能作为普通模型兜底链中的一个节点，二者共用同一份免费池。直调时客户端只需设置一次这个名字，外层兜底时客户端仍发原模型名。Relay 在每次允许重新选模时按当前评分降序选择。指定具体免费模型，相当于锁定这个模型，失败也保持锁定。用户已确认在 OpenCode 开启训练数据授权，允许 `go.training=true` 的合格模型参与这两条路径。

假设当前请求能用的模型依次为 A、B、C，三者均为测试代号。

| 请求体的 model | 上游实际发送次序 | 终点 |
|---|---|---|
| `go-free` | A 返回模型级 429 → B 返回 503 → C 成功 | 立即停止，记录实际 C |
| `go-free`，A 不能处理本次图片 | B → 仅在允许的失败时尝试 C | A 收到 0 次 |
| `subq-savant-1.4-free`，假定它是 B | 仅 B | B 限流就返回限流，B 下线就报不可用。A、C、付费模型均为 0 次 |
| `opencode_go/subq-savant-1.4-free` 或 `opencode-go/subq-savant-1.4-free` | 与裸 ID 完全相同 | 上游只收到目录原始 ID |
| 已确认免费的无后缀 ID，如 `beam-contributor` | 仅该 ID | 不因名称无 free 而改走普通路由 |
| `go-free`，无可用免费模型 | 默认没有其他发送 | 返回明确错误及可用的重试时间。仅 §6 明确开启的套餐末级例外 |
| `glm-5.4`，外层配置 `["go-free","kimi-k3"]` | GLM 合格失败 → A → B → C → 仅在可继续且免费池耗尽时 Kimi | 任一成功立即结束。内层不能自行插入套餐末级 |
| 未配置该节点的普通模型，如 `deepseek-v4.1-flash` | 沿用 17g | 不自动转入免费池 |

### 需求及优先级

| ID | 级别 | 交付契约 |
|---|---|---|
| R-01 | MUST | 唯一逻辑入口 go-free，逐个尝试全部合格免费候选，受原请求预算和响应边界限制 |
| R-02 | MUST | 点名始终只发同一真实模型，兼容两种前缀，冷启动、禁用、下线及价格变化均防止误投 |
| R-03 | MUST | 认证 Go 目录自动发现，区分免费、套餐额度、余额、权限及隐私。训练授权已开启，不因训练标志降级或减分 |
| R-04 | MUST | 可解释的 40/25/15/20 排名、工具调用探针、定时刷新、失败恢复和新模型轮转 |
| R-05 | MUST | 保持 Relay 鉴权、硬准入、历史兼容、会话、并发、流及资源约束，未引用 go-free 的普通业务路由不变 |
| R-06 | MUST | 直接请求默认只用免费池，提供仅直调 go-free 可显式开启的套餐内末级，禁止隐式余额消费和池内主站回退 |
| R-07 | MUST | 内存原子切换、可审计状态、手动刷新、配置热更新、首选变更提示及回滚 |
| R-08 | MUST | 脱敏复现、单测与代理级回归、真实资格核验、发布门禁分开记录 |
| R-09 | MUST | 本期完整交付嵌套兜底。普通模型可把 go-free 放在兜底链任一位置，内层有序尝试，耗尽回到外层后继，共享预算、准入、去重、绑定与审计 |
| R-10 | SHOULD | 本地引入经过核对的榜单快照和 LiteLLM 能力提示。无导入数据仍能完整工作 |

本期不增加第二个虚拟模型，不重写用户的 opencode.json，不轮换客户端默认模型，不做生图、跨供应商免费池、协议转换服务或外部通知平台。用进程定时器、内存路由和现有看板替代原草案中的 Cron、客户端文件改写和外发通知。配置一次后可在服务端自动切换，保留用户点名的语义。

## 2. 已核实的现状与差距

### 2.1 仓库与旧方案

1. [17f 修复计划](2026-12-18-relay-core-routing-17f-review-fix-release-plan.md) 中的请求体释放和 shunned 过滤在当前代码已存在。沿用，[交接记录](../.ai-agents/handoff.md) 与 [README](../relay-hub/README.md) 记录 17g 已改目录并支持组权重 0。目录以 main 为准。
2. [旧分支草案 0d37c4d3](https://github.com/RockyLOMO/ai-agents/blob/0d37c4d3cb367aa8e1730f5d0bf5c89e081d7e93/docs/2026-12-18-relay-hub-opencode-free-model-pool-plan.md) 只在 relay-core-routing 上找到。保留目录、探针、排序、预算和资格核验思路。旧稿的 free/free-go 双别名、点名失败改选、旧目录和逐项隐私确认方式均由本文取代。无需合并旧分支。
3. 当前代码中未见 go-free 动态池。已有静态路由、额度查询、管理页与测试工具可复用。以下路径从仓库根起算，后文简写 E 为 `relay-hub/relay-retry-proxy.mjs`，C 为 `relay-hub/core/`，S 为 `.ai-agents/relay-hub/scripts/`。

| 已核实位置 | 现有行为与具体差距 | 任务 |
|---|---|---|
| E 的 checkModelUpstreams、registryFor、compile、refreshPool、refreshGoQuota | model_upstreams 与 model_providers 启动读取，普通 fallbacks 禁止跨专用上游。Go 已有 Bearer、usage 和连接池，缺动态目录。不要反复重写静态注册表 | T-01、T-02 |
| C/config-store.mjs 的 DEFAULTS、HOT_KEYS、validateConfig、writeFileAtomic | 已有整份校验和热更新。缺 go_free 及冲突校验 | T-01 |
| C/model-router.mjs 的 canon、ModelRegistry.providersOf/target、ModelRouter.resolveIntent、inspectHistory、validateSwitch | 未注册模型默认 primary，canon 会剥窗口后缀。直接塞入新名字会有误投风险。需在普通意图前识别，单独保留原始 ID | T-04 |
| C/provider-router.mjs 的 levels、checkAdmission，E 的 handle、plan、crossCheck、reroute | 首目标能力不符可直接拒绝，普通重算能重选目标。免费池要先逐项筛选，重算不得扩展点名请求 | T-04、T-05 |
| C/provider-adapter.mjs 的 bodyModel、swapModel、authHeaders、classifyError、sseDecoder，C/transport.mjs 的 requestSmall、send | 适配器仅 anthropic。小请求固定截断至 ERR_MAX 65536 字节。某些 429 会按 key 处理。需独立目录上限、模型级分类和最终准入 | T-02、T-03、T-05 |
| C/key-pool.mjs 的 candidates、earliestKey、tryProbe、noteQuota，C/session-store.mjs 的 confirm、snapshot、restore | 已有 key 粘性、冷却、绑定与恢复。缺按目录限定的 key 集合、免费会话资格复查 | T-04、T-05 |
| E 的 routingInfo、serveHealth、serveRecent、serveWrite、settingsInfo、saveSettingsNow，C/telemetry.mjs | 已有管理鉴权、配置及请求统计。缺真实候选、排名、资格和切换原因 | T-06 |
| S/lib/relay-test-kit.mjs、run_all.ps1、snapshot_build.mjs、lib/relay-build.mjs | 有本地代理、假时钟、15 套串行回归、按 core 文件收集构建的能力。新增一套，核查写死数量的位置 | T-07 |

### 2.2 官方证据与实际账号的边界

2026-12-19 核对 [Go 文档](https://opencode.ai/docs/console/go/)、[模型目录说明](https://opencode.ai/docs/console/api/models/)、[推理接口](https://opencode.ai/docs/console/api/inference/) 和[公开 Go 目录](https://opencode.ai/inference/go/v1/models)。公开样本随时间变化，只用作解析夹具，不写死名单与排名。

| 公开样本 ID | 上下文 token | 训练 | 影响 |
|---|---:|---|---|
| subq-savant-1.4-free | 4194304 | 否 | 限时免费，非零留存，目录推荐 Responses，工具选择列有 auto/none。必须验证 Go Messages 路径，避免强制 tool_choice 造成误判 |
| iceman-contributor-free | 1048576 | 是 | 公开样本另列输入 917504、输出 131072。已授权训练，参与筛选 |
| beam-contributor | 1048576 | 是 | 官方列为免费，存在地区限制，官方说明包含中国大陆、港澳不可用。只依据真实部署地区和工作区权限判定，不从用户语言推定出口 |

- **已确认** 用户在 OpenCode 开启了训练授权。Relay 无须登录、修改工作区或再次索要这项同意。训练授权只影响训练过滤，地区限制、模型下架、数据留存及客户端许可单独展示。
- **待验证 B-01** 官方允许 Claude Code 使用 Go，另有通用免费层聊天模型仅供 OpenCode 客户端的限制。Go 目录可见不保证同一 ID 在当前 Go key、地区、Relay 的 Anthropic 路径下可用。仅使用官方允许的 Go 接入，明确仅限原生客户端的条目直接排除。合法 Go 调用遭 403 时区分范围，绝不改用普通 Console 端点、伪造客户端或切地区。没有可用项就展示空池。
- **待验证 B-02** 推理响应 cost=0 也可能只是使用了订阅额度。Go 的 monthly_usage 为 null、∞、含 free/contributor、第三方零价格均不足以单独证明不扣额度。官方 Use balance 开关可以使超额转用余额，额度接口本身不能证明开关关闭。§6 只在有可靠证据时允许套餐末级。

## 3. 配置与目录契约

### 3.1 配置一次，服务端维护排序

拟新增 `relay-proxy.config.json` 顶层节。以下为该用户启用后的示例。旧配置缺节时 enabled=false，其他字段按示例补齐。仅新增一个零依赖模块 C/go-free-pool.mjs，管理候选、探针和快照。E 注入时钟、Transport、KeyPool 和准入函数，不新建常驻进程。

```json
{
  "go_free": {
    "enabled": true,
    "allow_training": true,
    "refresh_minutes": 360,
    "probe_top": 3,
    "probe_daily_limit": 24,
    "tiers": {},
    "deny": [],
    "pinned_ids": ["beam-contributor"],
    "subscription_fallback": null
  }
}
```

- enabled、allow_training 必须是布尔值。allow_training=true 为本用户的明确选择，false 时排除训练型和训练状态未知的候选。true 时未知状态标明未知，仍遵守上游许可。deny 永远优先。关停时终止后台刷新并禁止未发出的新尝试，已开始的响应排空。
- refresh_minutes 为整数 15–720，probe_top 为 1–10，probe_daily_limit 为 0–100，0 停止主动探针，不把未验证候选视作成功。tiers 为真实 ID 到整数 0–100 的映射，最多 128 项。deny、pinned_ids 为每项 1–120 字符的唯一 ID 数组，各最多 128 项。pinned_ids 只保留点名识别，不能授予免费资格。subscription_fallback 只允许 null 或 §6 的单一模型 ID。
- 未知键、非法类型、归一后重名、非法递归引用、把 go-free 放入静态 models、model_providers、wire_models、fallbacks 的起点、night_model 或意图改写目标，均拒绝并返回字段路径。允许在 fallbacks 的值或 appendFallback.models 中显式引用 go-free，规则见 §7。启用时校验启动生效的 opencode 和待重启配置均使用可信 Go 端点。保存与热加载复用整份校验，失败保留上次有效值。订阅末级只有显式配置才可能使用。
- 服务端自动更新的是候选快照。Claude Code 连接原 Relay，调用 `claude --model go-free` 或在请求体指定 model。OpenCode 如走本 Relay，使用已指向 Relay 的自定义 Anthropic provider 注册 go-free。原生 `opencode-go/...` 直接连官方，无法识别 Relay 的虚拟名。`OPENCODE_DISABLE_FREE_MODELS` 影响客户端展示，不决定 Relay 目录资格。

### 3.2 目录请求与状态

**数据流** 为已配置的 opencode key → 认证目录 → 免费和权限过滤 → 能力探针 → 评分快照 → 请求级筛选 → 同一发送循环。普通请求不等待刷新。

1. 在启动、开关打开、有效 Go key 集变化、定时到期或手动刷新时启动异步任务。按稳定 key ID 分区，只有活动且组权重大于 0 的 key 可参与。每个 key 使用自己的 Bearer 发 `GET https://opencode.ai/inference/go/v1/models`，无请求体、无重定向、5 秒绝对超时、只收 200 JSON，要求 object=list、data 为数组。用 requestSmall 的同源绝对路径，不能拼成 /anthropic/v1/models。新增可选 maxBytes=2097152、truncate=false，目录请求使用 identity 编码。旧调用保持 65536 字节默认值。超限或未完成响应一律整批失败。
2. key 内去重，最多 2048 条目录对象，超过即拒绝本批。ID 仅允许 `^[A-Za-z0-9][A-Za-z0-9._-]{0,119}$`，按小写索引，保留原文发包。大小写冲突、相同 ID 元数据矛盾隔离该 ID。不同 key 不互借权限或能力。最多 128 个免费 ID，超限停止发布新增项并报警，仍立即撤掉已知下架和涨价项。
3. 分区间串行，每进程同一时刻至多一轮刷新。相同触发合并，变更时递增 configEpoch 与 keyEpoch，取消旧任务，旧回调不得覆盖新值。相同 key 的手动刷新不得抢在上游要求的冷却结束之前。基于完成时间安排下轮，失败重试为 1、5、15 分钟，之后每 15 分钟，429 至少等待 Retry-After。后台 timer 用 unref，退出取消请求并清理定时器。探针无可用空槽时延后 60 秒，不抢在排队用户之前。
4. 成功目录先同步发布撤销结果，再异步增加通过探针的候选。有效空数组立即清空该 key 的候选。401/目录 403 立即冻结该 key 的资格，更新凭证或下次授权成功后恢复。网络、5xx、格式错误保留上次可信快照至 fetchedAt + refresh_minutes + 15 分钟，超过即停止发包。若已知活动截止日更早，以截止日为准。条目退化到仅有 ID、价格字段缺失或为正，立即停止该项，不拿旧零价格补齐。
5. 只在内存保留不可变快照。generation 每次发布递增，按 keyId + 真实 ID 索引，存 wireId、fetchedAt、expiresAt、priceState、training、zdr、limitedRegions、caps、evidence、probeAt、scoreParts、reason。另存可变健康记录，含 coolUntil、最近 8 次结果和首个有效增量耗时。时间均为 UTC epoch 毫秒，UI 显示北京时间。重启后重新取目录和探针，旧会话只提供历史来源。
6. 在 PERSIST.file 所在目录（未配置时用 cfgPath 所在目录）增加私有 `go-free-<端口>/go-free-state.v1.json`，仅保存 version=1、已识别真实免费 ID 集、UTC 日期及当日全局已发探针数，禁止保存认证信息、账单、响应或提示词。只在监听成功、persistOwn=true 后启动任务，按实例端口隔离不同进程的状态子目录。单写队列复用 writeFileAtomic。新 ID 先持久化再可路由，最多 4096 个，不自动淘汰旧 ID。超限拒绝新 ID，启动读损坏或写失败时关闭新探针及新增放行并告警，保留已知拒绝记录。首次部署空文件缺失按空集初始化，状态损坏未恢复时，对无法识别的名称暂停自动转发并提示恢复备份，避免退役 ID 泄漏。纯旧配置且从未启用功能时不创建文件。关闭功能不删除识别记录。每日预算在发送前原子预占，失败也记账，时钟回拨不重置。

### 3.3 免费判定与准入顺序

- 仅认 Go 认证目录中可用的 chat 文本模型。排除嵌入、决策、媒体生成、显式禁用、不可用地区、已知仅原生可用、禁止工具、deny 和已到期项。limited_regions=true 表示需要核对地区，不能据此拒绝所有地区。按工作区实际可见性、官方限制和授权结果判断。
- 自动候选要求 cost.text.input.price 与 cost.text.output.price 同为有限数字 0，已提供的缓存读写、分层和适用模态收费无正值或不明分支，且存在 Go 免费证据。证据取官方明确免费活动，或 Go 认证目录的零价、go.monthly_usage=null 与明确免费标识（精确 -free 结尾或官方免费说明）同时满足。禁止把未知字段转为 0。已知套餐扣减、任一适用正价或冲突证据优先剔除。公开说明只作为带日期、ID、来源链接的版本化证据表，初始三项取 §2.2，每次刷新仍验证账号数据。∞ 单独标识为待核查。
- type、价格、上下文、输出限制缺失均标记 unverified，不探测、不发用户内容。工具能力显式 false 剔除，未知可用受控探针补证。输入与上下文上限均从 limit 取正安全整数。辅助能力提示可由本地导入，任何第三方价格都不能放行。目录中返回的 api.base_url 只作展示，绝不作为请求地址。
- 同一真实 ID 多 key 时保留独立资格。先选当前请求合格的粘性 key，否则用已验证 key 中最高分作为该 ID 的排名分，相同分值再用原 key 策略。发现同一 ID 的免费与付费证据冲突时隔离冲突项并重新刷新，不能从其中一个 key 推导另一个的免费性。首次看到非免费且无免费标志的普通付费模型，不写入免费 ID 集。

## 4. 探活与排序

### 4.1 只探可合法使用的免费候选

复用 opencode 的真实 Anthropic 适配器和发送前准入，`POST https://opencode.ai/inference/go/anthropic/v1/messages`，Bearer、application/json、anthropic-version 2023-06-01，真实标识 relay-hub/<BUILD> 与独立探针会话。正常转发保留 Claude Code 原生会话头。下例为测试夹具，A 必须替换成真实 wireId。

```json
{
  "model": "A",
  "max_tokens": 256,
  "stream": true,
  "messages": [{"role":"user","content":"Compute JS [2,3].reduce((a,b)=>a+b,0). Call report_sum once with the result. No prose."}],
  "tools": [{"name":"report_sum","description":"Report sum","input_schema":{"type":"object","properties":{"value":{"type":"integer"}},"required":["value"],"additionalProperties":false}}],
  "tool_choice": {"type":"auto"}
}
```

- 不带真实历史，不执行任何工具。绝对超时 20 秒，首有效增量限 12 秒，响应最多 128 KiB，HTTP 200 还须有合法 message_start、唯一 report_sum、拼接完整参数恰为 {"value":5}、stop_reason=tool_use、message_stop 且正常结束。验证 SSE 分片及初始 input，不把心跳、空块、首包头当 TTFT。耗时从实际发送至第一个非空语义增量或带名工具开始。解析错误、只回文本、工具名错、截断均失败。工具探针不自动证明图片、count_tokens 或跨模型工具历史兼容。
- 每轮按预评分取前 probe_top 个不同模型，同分时优先覆盖未验证或即将到期项。初始健康分按 10 分占位，未知工具按假定探测通过计算预分，正式入池必须通过。池外余项每轮再轮转 1 个，先未探，后按最久未探、ID 升序，已通过的低排名项也能续期。若前列有失败，继续按预分补位直至有 probe_top 个可用项或本轮达 2×probe_top+1 次。多 key 同模型的附加资格使用轮转位，不能借另一个 key 的成功放行。
- 每个 key×模型每轮最多一次，每进程探针并发 1，间隔至少 2 秒。全局日限 24 次，按 UTC 日计，刷新、手动操作、冷却恢复共享额度。按默认间隔估算每日 4 轮、前 3 加轮转 1，正常最多 16 次，留 8 次恢复空间。探针资格有效 24 小时且受目录期限限制。冷却结束后排入下一次恢复探测，最近成功仍有效的瞬时故障也可放行一次半开业务请求。探针不建用户绑定、不污染普通熔断与用户计费统计。
- probe、目录和转发均受最新开关、key、硬准入限制。尚未获准的模型不发送探针。目录字段或渠道变更导致免费、协议、能力证据变化时，撤销资格再探。明确指名尚未验证项时只排入该模型的受控验证，立即返回 503 go-free-unverified，不同步试其他模型。

### 4.2 排名可复算

每个已验证候选的总分为 B + F + C + H，满分 100，用原始分排序，展示到小数点后两位。每次刷新或健康状态变化后重算。**“最强”是编码场景的综合评分，不把上下文长度或一次算术探针当作实测编程实力。**

| 项 | 公式与数据来源 |
|---|---|
| B，编程与推理 40 | 0.4 × tier。优先 tiers 精确 ID，再用本地同版本、同评测口径的公开榜单百分制成绩，最后用中性 50 并标未评测。可选本地表按 ID、版本、来源 URL、日期、基准名、分值记录，最多 90 天内有效。固定优先顺序 SWE-bench Verified、LiveCodeBench、Aider，同基准用最新记录，不混算不同测试 |
| F，Agent 能力 25 | 工具验证通过 15 分，capabilities.structured_output=true 加 5 分，capabilities.reasoning.supported=true 加 5 分。未知附加项 0 分 |
| C，上下文 15 | 15 × clamp(log2(context / 32768) / 7, 0, 1)。32768 为 0，262144 为 6.4286，4194304 及以上为 15 |
| H，可用性与速度 20 | 12 × (成功次数+1)/(有效样本数+2) + 8 × clamp((12000−中位 TTFT 毫秒)/11000,0,1)。取最近 24 小时最多 8 次探针及合格业务样本，成功流取 TTFT 中位数，偶数取中间两项均值，无延迟样本按 6500ms。排除客户端取消、权限错误、本地排队和无效请求，429/5xx 计失败 |

clamp 将结果限制在闭区间。测试 A 的 tier=90、三项能力齐、4194304 上下文、8 次全成、TTFT=1000ms，得 36+25+15+10.8+8=94.8。B 保持其他条件相同但 tier=80，得 90.8。C 再降至 tier=70，得 86.8。同分按 B、F、上下文降序，最后按归一 ID 字典序升序。训练与是否带 free 后缀不加减分。同一真实 ID 的 key 选择见 §3.3。排行榜和审计同时显示 tier 来源与样本量。

## 5. 请求处理与失败边界

### 5.1 请求入口与目标构造

对现有 `POST /v1/messages` 和 `POST /v1/messages/count_tokens` 的 JSON 请求生效。沿用原客户端授权头、体积限制及响应协议。model 为必填非空字符串，messages 按原 Anthropic 契约，推理请求沿用 max_tokens、stream、tools。响应体保持成功上游原文，调用记录区分 requested 与 actual。其他路径保持原处理，本期不为 Chat Completions 或 Responses 新设入口。

1. 在 E.handle 的 bodyModel 之后、dedicated、seenNames、primary.pool.knownSources 和普通 resolveIntent 之前调用拟新增 classifyGoRequest(raw, snapshot)。先 trim 并按既有 canon 处理大小写与单个窗口标记。只有归一后完整 `go-free` 进入 pool。带 provider 前缀的 go-free 拒绝 400，`free` 与 `free-go` 不注册为本功能别名。测试 `go-free-extra` 不得命中池。
2. 对具体模型剥一次精确 `opencode_go/` 或 `opencode-go/`。已登记的免费 ID、pinned_ids、历史保留 ID、明确 -free 后缀均进入 pinned。未识别且带上述前缀的模型若为已配置普通 Go ID，沿用其普通逻辑，否则报 404。上线前把所有既知无后缀免费 ID 写入 pinned_ids。首次从未见过且无免费标识的 ID，须用 provider 前缀点名才能确保冷启动识别。静态普通路由与动态 ID 冲突时隔离冲突 ID，禁止静默迁移或发往主站，告警并要求解除冲突。
3. pool 与 pinned 均按专用渠道要求 clientKeyAllowed，未通过先回 401。未启用、无快照或过期返回 503，明确未知/退役点名 404，涨价或访问受限 403，模型冷却 429 或 503。始终拒绝将这些名称作为普通未知主站请求。forceModelList 过滤保留名称，旧强制记录和普通路由规则不能向免费意图注入异名目标，普通请求仅可通过 §7 的显式配置进入该节点，不可由陈旧绑定引入。
4. 复用现有 whole、parseRequest、inspectHistory 获取不可变原始输入，检查 model 真实类型和首部解析一致性，异常返回 400。每次通过 swapModel 从原始体替换顶层 model，保留历史、工具 ID、签名、图片、system、流标记及未知扩展字段。不得串改上一候选的请求体。只有免费路径需要提前读取完整历史，仍走原 Buffer 预算。
5. 拟新增 ModelRouter.resolveGoIntent 及 ProviderRouter.levels 的受限分支。请求冻结 `{mode,requested,pinnedId,generation,orderedIds,eligibleKeyIdsByModel}`，每层一个真实 ID，目标 `{logicalModel:id,wireModel:wireId,providerId:"opencode",adapterId:"anthropic",keyPoolRef:"opencode",caps}`。禁止调用未知模型默认 primary 路径。固定 ID 限制写到最终 admitted 检查。抽出可单测断言，对 pinned 强制 actual===pinnedId，对 pool 强制属于本请求冻结序列且未尝试。
6. 先做历史和功能匹配再排尝试顺序。复用 validateSwitch、estimateContext、historyNeeds，对每个目标核对上下文、独立 limit.input、输出、视觉、工具、MCP 历史、thinking 关闭能力和工具选择约束。估算输入 + max_tokens 不大于 context，等于边界放行。估算未知、历史非法不当成零。能力冲突用更保守的值，未知能力不可假定。第一个不兼容时 pool 跳过，pinned 返回明确 400，不能由原 plan 针对首目标提前否决整个 pool。
7. 复用 key 层过滤及 authHeaders，只发送该目标获准的 Go key，清除客户端凭据和 Cookie。candidates、earliestKey、tryProbe、重试与半开使用相同资格交集和 shunned。最新目录只允许删去本次候选，不在重试中加入新 ID。最后一次异步操作后、创建上游 request 前再同步查最新开关、版本、价格、资格、同名限制、模型冷却、key、取消及 checkAdmission。拒绝时沿用 Transport 的发送次数回退，释放槽与预算。排队期间模型被撤销，pool 继续下一个，pinned 明确失败。

### 5.2 会话与路由优先关系

- 鉴权及夜间硬约束优先。Go 在准入名单内时，免费请求 24 小时使用 opencode，无需夜间迁移。名单不允许 opencode 时 503 加 Retry-After，不借宽限发送到其他 provider。直接请求免费模型时不套用高峰、手动强制、自动绑定改名、fallback_force 和普通 fallbacks。原夜间 1000、高峰 900、手动 800、绑定 700、原请求 0 的普通链不变。
- 新会话和 inspectHistory.safe=true 的新回合重新按当前分数排，恢复首选时不等额外空闲时长。工具循环未结束优先保持同一有效实际模型，失效才检查跨模型资格。strict 禁止中途切换，compatible 要同一非空 history_compat_group，aggressive 还允许目标 midloop_verified=true。不得用 forcedByDeadline 绕过免费池检查。若无可信来源且处在工具循环，直接请求 go-free 不猜测上轮实际模型，返回 400 history。明确点名且能够原样承接历史时只允许原目标。
- 仍按合法 Claude Code 会话摘要和归一 requested 隔离。go-free 绑定保存实际 `id@opencode`，点名字面前缀归一至同一真实 ID。A 失败 B 成功只确认 B。复用 store.begin/end、generation/CAS、confirm、passThrough 的非流完整结束及 SSE 合法 message_start 边界。未确认请求不覆盖绑定。恢复旧状态时重新验证资格，过期绑定只用于历史能力判断，不复活已下架目标。无会话请求不创建持久绑定。
- count_tokens 只读一次当前合格绑定，若无绑定则用同一选择函数的首选。该目标 count_tokens 未确认可用时回 501。不可因计数切换、消耗套餐、触发探针、变更排名或写绑定。仅该目标启用能力时转发一次，成功响应沿用上游 input_tokens。

### 5.3 错误分类与尝试算法

在 E 的 needBody、classifyError、giveUp、reroute、transport.send 共用循环中加免费分支，避免复制一套网络栈。先判作用域，再决定能否换模型。按真实 ID 去重，正常每个 ID 一次。唯一额外机会是明确独立凭证失效的 401，最多再选一把已经验证同 ID 的合格 key。不能以换 key 绕过同一工作区限流。已发请求用 sends 计数，沿用默认 max_attempts=12、retry_budget_ms=120000 和首发语义，耗尽不重置、无递归。即使还有更弱候选也要停止。

| 情况 | go-free | 点名 | 恢复或冷却 |
|---|---|---|---|
| 明确仅模型级 429、模型级繁忙 | 直接下一 ID，不在 A 反复退避 | 429，不改名 | 解析 Retry-After 秒或 HTTP 日期，最少 1 秒，缺失 60 秒。有重置时间取较晚者 |
| 模型已退役的 404、明确模型级地区/权限 403 | 撤销该项，只可继续其他独立获准的免费项 | 返回对应 404/403 | 触发合并刷新，重新获准且探针通过后恢复 |
| key 无效 401 | 只按上述规则换同 ID key，无合法 key 则停止 | 同左 | 调用原 key 失效机制，清该 key 资格，禁止扩大授权 |
| 平台/账号级 429、未识别 429、客户端级或不明 403 | 停止整条链，禁止套餐末级 | 同左 | 429 尊重 Retry-After，默认 60 秒。403 记录受限至授权重新核验，不重复探测被禁止的路径 |
| 可确认未生成的模型级 500/502/503/504、连接建立前失败 | 未向客户端提交且可安全重试才转下一 ID | 返回原错误或 502 | 同 ID 连续故障第 n 次冷却 min(300,15×2^(n−1)) 秒，成功清零 |
| 普通 400/413/422、平台政策拒绝、无法判定是否已处理的写后超时 | 直接终止，不把用户错误归入模型健康 | 同左 | 不熔断其他项，不自动重放 |
| 已发送响应头、SSE 已开始、非流半截、下游断开、上传失败 | 0 次重放，按原错误/中断收尾 | 同左 | 释放上游、计数、探针槽、缓冲和定时器 |
| 本地排队满、缓冲超限、夜间硬拒绝、禁用 | 沿用本地拒绝，不能转套餐或主站 | 同左 | 有明确恢复时间才设置重试提示 |

仅 free 分支扩展错误体有界读取与分类，避免 17g 把特定 429 扩散为整把 key 冷却。模型冷却按已知工作区+ID 共享，未知工作区按本实例同一 opencode+ID 保守共享，授权资格仍按 key 隔离。每个冷却 ID 到期最多一个半开，成功恢复，失败重新计时。冷却 15、30、60、120、240、300 秒依次封顶。没有任何已发送请求时，不得引用其他请求的 lastErr 作为本次实际错误。

本地错误使用原 errorBody 和 `x-relay-proxy-reject`。示例为 503、头 go-free-empty，正文如下。

```json
{"type":"error","error":{"type":"api_error","message":"No eligible OpenCode Go free model is available."}}
```

若全部因历史/能力被筛掉，返回 400 go-free-incompatible。全部模型限流回 429 和最早可恢复秒数，临时不可用或预算耗尽回 503。目录不可用回 503 go-free-catalog，提示稍后刷新。已明确收到的点名失败保留 HTTP 状态和 Retry-After，错误摘要脱敏。审计区分 skipped、attempted、blocked、exhausted，避免“只探了前三名”被误报为“全部免费模型均已失败”。

## 6. 套餐末级的严格边界

按用户强调的免费范围，拟定默认 `subscription_fallback=null`。保留原草案的可选末级，只允许配置 `deepseek-v4.1-flash` 或 `glm-5.3-flash` 二选一，必须已经在当前 opencode 启动注册表和认证目录中存在，不自动添加静态模型。

- 仅客户端直接请求 go-free、非嵌套、非 count、当前为安全点、本轮已尝试至少一个免费模型、可用免费项全部因模型级限流或明确暂时不可用而耗尽、无仍待验证的潜在候选、请求预算充足、下游未开始，才可评估一次末级。空目录、过期、权限、价格冲突、历史不兼容、禁用、账号级故障、未耗尽即预算不足均不触发。点名无条件排除。
- 复用 refreshGoQuota 结果，所选 key 的 rolling、weekly、monthly 均须新鲜度不超过 60 秒、stale=false、remaining>0、未限流。另需可靠确认服务端禁止余额透支，不能用百分比、环境变量或用户的训练授权替代。**B-02 未解决时，即使配置了模型也拒发并显示 balance-unverified。** 不为本任务自动开启余额、修改订阅或要求升级。
- 只锁定 opencode 目标且只发一次，重新检查能力及硬准入，不递归走 Flash 高峰规则、普通链或主站。独立记录 subscription 扣额类别。下一安全回合重新从免费第一名开始。若套餐模型产生工具调用，未结束回合不得自动继续扣额，无法安全回免费时明确返回历史不兼容错误。

## 7. 嵌套兜底必须在本期交付

**一个外层位置对应一个完整的免费池。** 只展开这一类逻辑节点，不将所有普通模型的兜底链递归拼接。GLM 与 Kimi 互相兜底的既有配置仍在一次请求内终止。直调和嵌套共用同一个 buildFreeSegment 方法，点名使用长度最多为 1 的序列。不能只交付一个能接收 go-free 字符串的独立 HTTP 分支。

### 7.1 用户配置

以下为两份互斥的局部示例，实施时合并到既有 fallbacks，保留未涉及的源模型。默认不自动改写用户线上 GLM 顺序。验收必须真实加载两种配置。

**方案 A，GLM 失败后仅尝试免费模型**

```json
{"go_free":{"enabled":true,"allow_training":true},"fallbacks":{"glm-5.4":["go-free"]}}
```

**方案 B，先免费再回到原有 Kimi 兜底**

```json
{
  "go_free": {"enabled":true,"allow_training":true},
  "fallbacks": {
    "glm-5.4": ["go-free","kimi-k3"],
    "kimi-k3": ["glm-5.4"]
  }
}
```

同样允许 `["kimi-k3","go-free"]`，必须尊重书写顺序。若只在 GLM 配额耗尽时进入免费池，可在启用 go_free 后改用下列单条规则，保留原 GLM→Kimi 链且不再在 fallbacks 重复写 go-free。按现有 configured-model-chain 优先级 700，下面 750 排在它之前。

```json
{"routing_rules":[{"id":"glm-quota-free","phase":"fallback","priority":750,"match":{"logicalModels":["glm-5.4"],"failureKinds":["exhausted"]},"action":{"type":"appendFallback","models":["go-free"]}}]}
```

### 7.2 编译与运行

1. **配置校验。** C/config-store.mjs 的 validateConfig 保持自指、重复校验。E.checkModelUpstreams 只为目标位置的精确 go-free 提供虚拟节点语义，不放宽任何真实专用上游跨链限制。C/model-router.mjs 的 compileRules 仅在 fallback 阶段 appendFallback.models 接受该别名，禁止同条规则重复，禁止混写 chain 或 sameModel。不能全局把它当作普通 known 模型。拒绝 go-free 作为链起点、指向自身、点名免费 ID 作为新的链节点以及通过 wire_models 转回别名。错误返回具体字段。启用配置须有有效 opencode，关闭功能时允许保留合法链引用，运行时跳过节点。
2. **外层选路。** E.compile 构造 fb/chains 时，go-free 可作为序列成员，不能被推导为 chains 的源。ModelRouter.evaluate 的实际意图、手动强制派生链、时段、已有 ruleId 与 failureKinds 保留。高峰 Flash 若实际被派到 GLM，则复用 GLM 这条链。只能在原规则允许放弃 GLM 后进入，GLM 正常返回、不可重试 400、响应已开始均不得触发免费后备。按当前 allowedProviders 检查 opencode，不能调用 providersOf("go-free") 得出默认主站。未授权使用 Relay 专用渠道的透传客户端直接跳过此节点，不得借主站失败取得 Go key。
3. **内部表示。** 先得到有序外层节点数组。普通节点沿用现有模型层，虚拟节点持有 `{kind:"pool",id:"go-free",parentIntent,outerIndex,ruleId,kinds,entry:"fallback"}`。直调时 entry=direct。对首次命中的虚拟节点一次性展开为连续子层，附 `{segmentId,innerIndex,actualId,eligibleKeyIds,generation}`。最终放进原 levels/units 数组。无目标时保留跳过原因，绝不制造一个 wireModel=go-free 的空目标。
4. **激活与推进。** 在 E.plan、activate、nextCandidate、giveUp 统一处理。冻结进入外层时的失败分类，父节点条件只判一次，子层共享结果。示例中 GLM 的 exhausted 可以打开整段，A 随后返回 503 仍然允许 B。每个真实子层独立检查兼容、冷却、硬准入与资格。不能用 decision.fallbacks.find(f.model===真实子模型) 的查找失败来绕过父条件。nextCandidate 只看剩余可激活项，预看不能消耗槽位、修改访问记录、发送探针或永久置 checked。免费模型的失败不得调用普通 GLM 的 noteQuota。
5. **退出。** 任何子项成功即结束整条请求。禁用、目录未就绪、无候选、全部不兼容或模型级可恢复失败耗尽，返回外层下一个已配置且允许的节点。只有外层明确列出 Kimi 时才可切 Kimi，嵌套始终禁用 §6 套餐末级。后继的 any 可匹配整段不可用，其他条件保留父请求原有失败事实，内层失败单独记录，不伪造 GLM 配额耗尽。权限整组拒绝、取消、不可重放、预算耗尽按 §5.3 终止。若原已选普通目标因夜间截止改变，依原机制最多一次 reroute，重新遵守硬约束。没有后继时，内层有实际尝试则按 §5.3 聚合，零实际尝试则返回外层最后有效错误，二者均无才回 503。
6. **全局预算。** 同一请求只有一套 t0、sends、shunned、AbortSignal、Buffer 账、lastErr 和响应提交标记。增加 visitedSegments 与 attemptedFreeIds，前者记录逻辑节点已展开，后者记录已实际尝试的免费 ID。多个规则重复引用只保留最高优先级第一个匹配位置，重新选路不得再次展开已消费的段或重试已发的 ID。配置相同父链中重复写节点在编译时拒绝。401 的同模型换凭证例外仍计入总次数。普通层保留原换 key 规则，不使用模型全局去重误伤同模型换 key。一次请求最多一层嵌套，禁止内部 HTTP 回调自身。
7. **绑定与下一轮。** 记录 requested、parentIntent、via=go-free、actual、providerId、ruleId 和已有 generation。绑定仍写在原 requested 下，保留 want=外层原意图，by 不丢失高峰或手动来源。恢复时检查该外层仍显式包含 go-free 且实际 ID 仍合格。工具循环中合格 B 直接续接 B，不重跑 GLM→A。B 不可用按 §5.2 从同一段的其他合法项判断。安全点从外层重新选路，GLM 恢复则回 GLM。删除链引用或关闭功能后不再给 B 发新请求，历史无法迁移则明确报错。直调 go-free、点名 B 和 GLM 三个 requested 的绑定互不覆盖。

### 7.3 模拟请求的完整记录

假定 GLM 和 Kimi 各有一把可用 key，A、B、C 都合格，配置 B。逻辑节点本身消耗 0 次上游请求。

| 前置或返回顺序 | 预期实际调用 | 结果 |
|---|---|---|
| GLM 200 | GLM | 不尝试免费模型 |
| GLM 额度耗尽，A 429，B 200 | GLM → A → B | 3 次，实际绑定 B，C 与 Kimi 为 0 |
| GLM 耗尽，A、B、C 依次模型级限流 | GLM → A → B → C → Kimi | 5 次。Kimi 再失败不回 GLM |
| GLM 耗尽，免费池为空 | GLM → Kimi | 2 次，记录 empty，不发别名 |
| max_attempts=3，前三次均可重试失败 | GLM → A → B | 3 次，C 和 Kimi 均为 0 |
| GLM 耗尽，A 已送出 SSE 后断流 | GLM → A | 不重放，B、C、Kimi 均为 0 |

### 7.4 一次调用的最小实现约束

```text
outer = directFree ? [goFreeNode] : pinned ? [onlyRequested] : existingDecision.nodes
for node in outer:
    if not activated(node, outerFailureFacts): continue
    if node.isGoFree:
        if alreadyVisited(node) or not allowedForGo(request): continue
        segment = buildFreeSegment(frozenCatalog, originalHistory, binding)
    else:
        segment = pinned ? onlyPinnedTarget : existingTargets(node)
    result = advanceWithinExistingSendLoop(segment, sharedRequestState)
    if result.success or result.terminal or responseCommitted: return result
    if node.isGoFree and directFree: return finishDirectFree(result, section6)
    if node.isGoFree: recordSegmentExit(result)
    else: updateOuterFailureFacts(result)
return finishWithLastRelevantError()
```

这里的循环描述现有 plan/activate/units 的推进关系，不能再开一层网络重试。pinned 与 directFree 互斥。动态模型真实 ID 不再查自身的 fallbacks。直调首次成功、外层未激活和已提交响应路径均不得调用套餐末级。

## 8. 看板与维护接口

沿用 E.serveAdmin 的 Basic Auth、no-store 与 serveJsonPost，管理口令未配置 403、凭据错误 401，未知管理路径 404。补齐 serveAdmin 和 serveWrite 两处动作识别，禁止多个写动作混用。所有展示字符串转义，动态节点只用 textContent。不得记录密钥、Cookie、原始会话 ID、真实请求正文、工具参数、探针结果正文或原始上游错误。

| 方法与路径 | 输入及返回 |
|---|---|
| GET /__relay_proxy_health 和 GET /__relay_proxy_recent?json=1 | 无正文，200。扩展 routing.goFree，含 enabled、state、generation、lastRefreshAt、expiresAt、nextRefreshAt、leader、eligibleCount、probeUsed、probeLimit、lastErrorCode。recent 另加 candidates 与近期路由轨迹 |
| GET /__relay_proxy_recent?settings=1 | 200，routing.go_free 返回已保存安全配置。无配置按 §3.1 说明展示关闭状态 |
| POST /__relay_proxy_recent?settings=1 | application/json，最多 65536 字节。按原字段合并，例如 {"routing":{"go_free":{"enabled":true,"allow_training":true}}}，go_free 子对象整节替换，未给的子字段按默认值，null 恢复默认关闭。200 含 changed、settings。校验错误 400 保留旧配置，写失败 500 |
| POST /__relay_proxy_recent?go_free_refresh=1 | 拟新增，application/json 空对象，最多 4096 字节。202 返回 {"accepted":true,"coalesced":false,"generation":7}。运行中合并返回 coalesced=true，不再起一轮。关闭或未配置有效 Go 渠道回 409，空闲且距上次手动发起不足 60 秒回 429 加 Retry-After。无效正文 400，超长 413，类型不符 415 |

- 在现有 Go 卡片下新增可折叠「Go 免费模型」区域。首行显示当前首选、可用/发现、上次刷新、训练授权、手动「刷新目录」。状态枚举 off、loading、ready、stale、empty、blocked。关停、启动未完成、可用、刷新失败仍在有效期、有效目录无合格项、鉴权或过期停止分别对应一态。刷新中禁用按钮，沿用页面刷新节奏，未返回结果时不清旧表。
- 展开按正式排名列模型 ID、总分与四项、tier 来源、上下文、工具验证时间、TTFT、训练、ZDR、地区标志、最近失败、冷却剩余秒。不可用项置后，按原因、ID 排。最多显示 128 项。720px 及以下改为单列详情，操作按钮最小 40×40px。首选变更、空池、恢复复用 Toast 和结构日志，相同状态不重复，手动刷新不清空限流证据。
- 调用记录保留外层请求、实际意图、逻辑节点、每次实际模型、结果、顺位、失败作用域、耗时、预算和最终路径。例如 `glm-5.4 → go-free → B@opencode`。每条轨迹至多 100 次发送，跳过原因按计数汇总。继续按实际模型计用户 token，池仅计进入/成功/耗尽，不重复记账。确认免费、套餐、未知分别标注，禁止把估算价当作余额扣款证据。

## 9. 任务清单与执行顺序

表内路径别名见 §2。新增代码符号均为拟定。各行以上述章节为数据、失败处理与兼容契约，任务均为本期交付，T-03 的可选外部资料导入除外。

| 任务 | 优先级 / 依赖 | 位置及动作 | 可验证产出 |
|---|---|---|---|
| T-01 配置与名称 | P0 / 无 | 修改 C/config-store.mjs、E.checkModelUpstreams/compile/registryFor，新增 C/go-free-pool.mjs 的 classifyGoRequest、validateGoFreeConfig。冻结 §3、§5、§7 的类型和校验，先加负例 | 老配置不变，别名无主站路径，点名与外层引用可区分。A-01～03 |
| T-02 发现与缓存 | P0 / T-01 | 在新模块实现 refreshCatalog、normalizeModel、publish、状态读写。修改 C/transport.mjs 的 requestSmall 可选上限，E.refreshPool 与监听/退出处理接入，复用 writeFileAtomic | 真实字段夹具正确，旧回调不能复活撤销对象。A-04～08 |
| T-03 探针与评分 | P0 / T-02 | 在新模块实现 probeCandidate、score、rank、预算预占和半开调度。复用 C/provider-adapter.mjs 的 sseDecoder、C/transport.mjs 的 send、C/key-pool.mjs 的资格过滤。可选榜单留在本地，按 §4.2 读取 | 可复算排名、轮转、过期与训练授权生效。A-09～12 |
| T-04 请求与会话 | P0 / T-01～03 | 修改 E.handle/plan/crossCheck、forceModelList，C/model-router.mjs、C/provider-router.mjs，增加 resolveGoIntent 和 buildFreeSegment，复用 C/session-store.mjs 的 confirm/restore，补充动态历史来源检查 | 直调、点名和 count_tokens 共用真实目标校验，绑定隔离。A-13～17 |
| T-05 错误与最终准入 | P0 / T-04 | 修改 E 的 admitted、needBody、reroute、giveUp 和错误处理，C/provider-adapter.mjs 增加 classifyGoFailure，C/key-pool.mjs 三个选 key 入口限定资格。复用 Transport 和 passThrough。接入 §6，默认无套餐 | 有界尝试，无隐性换名、误扣或重复响应。A-18～22 |
| T-06 看板与配置写入 | P1 / T-05、T-08 | 修改 E 的 ROUTING_KEYS、serveAdmin、serveWrite、settingsInfo、saveSettingsNow、routingInfo、recentData、pageParts、recentHtml 及 C/telemetry.mjs 汇总，按 §8 完成读写与脱敏 | 能看清直调和嵌套实际路径，刷新不触发并行风暴。A-23～24、A-30 |
| T-07 集成与交付 | P0 / 全部功能 | 新增 S/test_go_free.mjs，修改 S/run_all.ps1 和 §10 列出的既有测试。更新 relay-hub/README.md、.ai-agents/relay-hub/ 下测试套件.md、模型能力核验.md、部署与回滚.md 和 .ai-agents/handoff.md。按 §11 核对全构建 | 一份可复现的测试证据、实际资格结果、兼容和回滚说明。A-01～32 |
| T-08 嵌套节点 | P0 / T-04、T-05 | 修改 C/model-router.mjs 的 compileRules/evaluate、C/provider-router.mjs 的 levels、E.compile/plan/activate/nextCandidate/giveUp/reroute，复用 buildFreeSegment 和同一发送循环。C/session-store.mjs 的 snapshot/restore 在原绑定数组第 10 项追加可选 {via,parentIntent}，缺第 9 项时补 null。旧数组照读，未知扩展忽略，恢复时复核父链 | §7 两种配置和条件规则全部可用，内层耗尽继续外层，预算、绑定、去重共用。A-25～30 |

S/test_go_free.mjs 的 fixtures 与外部行为断言可先在测试侧定义，禁止改动历史 build 本体。执行顺序为 T-01 → T-02 → T-03 → T-04 → T-05 → T-08 → T-06 → T-07。T-07 的模拟数据及失败断言从 T-01 起先行，最终回归等所有代码合并后执行。测试夹具和文档可独立准备，同一个 E、C/go-free-pool.mjs 和共享路由接口按表述顺序串行修改。不要将 T-08 排入下一版本。

## 10. 验收协议

### 10.1 环境和用例

S/lib/relay-test-kit.mjs 的 sandbox、serve、fakeClock、call、sid、LOOP_OPEN、LOOP_DONE、SSE_DONE 提供基座。全部在临时副本用假 key、本机随机端口和假时钟，测试副本注入 opencode 假端点，生产不放宽 origin。模拟主站、Go 目录、Go Messages 和 usage，分别记录操作种类、目标 ID、请求顺序、次数和结束状态。业务次数剔除探针并另断言探针数。每例清除状态和时钟，finally 关闭代理、mock、定时器与临时目录。

夹具 A/B/C 对应 alpha-free、bravo-free、charlie-free，均 chat，tier 与 §4 算例一致，价格及缓存为 0，monthly_usage=null，A 与 C 可训练，B 不训练。D 为 delta-free，tier=60，其余同 C。默认都已过探针、单 key、关闭套餐、允许 opencode、预算 12，个别用例显式覆盖。所有成功与失败断言同时核对**实际请求序列、禁止目标 0 次、最终状态、绑定变化**。

| 用例 | 输入与操作 | 必须观察到 |
|---|---|---|
| A-01 | 17g 配置缺节、enabled=false，直接发 go-free 和已知点名，再发普通 GLM | 前两者 503，后台 0 次，GLM 走原路径 |
| A-02 | GO-FREE[1m]、两个合法前缀、无后缀保留项、相似字符串、前缀别名 | 只有归一后的 go-free 进池，真实 ID 原文发送，相似名不入池，前缀别名 400 |
| A-03 | 错误类型、probe_top=0、重复 ID、虚拟源、静态同名、非法专用上游跨链 | 启动拒绝或热更新整份拒绝，原配置不变，目标字段定位准确 |
| A-04 | 认证目录含 §2.2 三项、付费 Flash、仅名字带 free、价格缺失、∞、嵌入 | 无权限限制的三项为待探候选，其余不得向推理接口发送 |
| A-05 | 训练开关 true→false，地区限制拒绝、deny，随后再开启 | 已授权训练候选按分参选。关闭立即撤销训练资格。地区和 deny 不被重新放行 |
| A-06 | 70 KiB 合法目录、超过 2 MiB、残缺 JSON、有效空数组、旧批次晚到 | 合法大目录成功。错误批次只在有效期内暂存。空数组立即撤销，晚到批次无效 |
| A-07 | 两把 key 仅第一把见 A，排队后删除第一把或令权重为 0，目录 401/403 | 不向第二把借用 A，不用已撤销 key，其他模型健康不受污染 |
| A-08 | 成功目录含无后缀免费项，随后涨价、下架、重启、状态损坏、刷新失败越过有效期 | 拒绝记录跨重启，禁止误发，过期关闭，损坏告警，成功恢复再验证 |
| A-09 | 分片 SSE 工具调用正确、纯文本 200、错误参数、工具重复、无 stop、首增量超时 | 仅合法流通过，工具执行 0 次，心跳不计 TTFT，探针无用户绑定 |
| A-10 | 注入 §4.2 样本、同分与无榜单记录、外部分数过期 | A/B/C 为 94.80/90.80/86.80，顺序稳定，未知用 50 并注明依据 |
| A-11 | 四个候选、首三项失败，轮转至 D，重复手动刷新、跨重启、跨 UTC 日 | D 可被发现。后台并发 ≤1，日调用 ≤24，重启不清零，新日恢复 |
| A-12 | 429 带 Retry-After=90，假时钟推进至 89.999 秒和 90 秒，同时 20 个请求 | 到点前 0 次 A，到点至多一次半开，成功回归。连续失败冷却不超 300 秒（上游明确要求更长时除外） |
| A-13 | go-free，A 模型级 429、B 模型级 503、C 成功。再令 C 也失败且 D 已验证 | 第一次严格 A→B→C。独立第二例 A→B→C→D，不限于 Top 3 |
| A-14 | 点名 B，分别返回 429、503、地区 403、下架 404，附带已有 A 绑定和强制 GLM | 仅 B，返回对应错误，不发 A/C/GLM/套餐。下架已知时连 B 都不发 |
| A-15 | A 上下文上限恰好及超 1 token，输出、输入、图片、MCP、工具选择逐项不兼容 | 临界值可发，超出跳到合格 B，点名 A 报 400，保留工具历史与参数 |
| A-16 | B 已绑定且 A 恢复，分别送 LOOP_OPEN、LOOP_DONE、并发晚到确认、重启恢复 | 工具中续 B，安全点重选 A。strict/compatible/aggressive 各按 §5.2 验证，旧响应不覆盖新绑定 |
| A-17 | count_tokens 已绑定 B，能力 true/false/未知，另测无授权请求 | 支持时仅 B 一次，不支持或未知 501，未授权 401。无用户状态、探针或套餐变化 |
| A-18 | 401 有第二把同 ID 合格 key，另测工作区 429、未知 403、通用 400 | 401 最多同名补一次，其余立即终止，禁止以换模型绕过整组限制 |
| A-19 | 高峰、手动强制、夜间名单允许/不允许、排队或 gzip 期间改价及热关闭 | 直调不被改成付费模型，最终硬拒绝 0 次发送，取消不占真实发送数 |
| A-20 | 全部模型级限流，另测 max_attempts=2、时间用尽、无目录、全部不兼容 | 分别为 429、最多 2 次、无超时后新尝试、503、400。主站与套餐均 0 |
| A-21 | 客户端取消、上游 SSE 已开始断流、非流中断、上传中断、缓冲超载 | 0 重放，最后队列、槽、active、buffered、半开标志全部归零 |
| A-22 | 末级 null、显式开但余额证据未知、额度过期、全部证据满足的 mock、点名失败 | 仅证据齐全且符合 §6 的直调最多一次 Go 末级，不触发峰时 GLM，点名始终 0 |
| A-23 | 管理未配置、错误认证、正确读写、刷新并发与 60 秒内重复、65537 字节设置 | 403/401/200、202 合并、429、413。日志、页面、状态无真实密钥和正文 |
| A-24 | 首选变化、空池恢复、360px 及 1280px 视口和恶意目录文本 | 状态与计数正确，无页面横向溢出或脚本注入，重复刷新不重复提示 |
| A-25 | §7.1 方案 A，GLM 成功、GLM 400、GLM 合格失败后 A 限流 B 成功 | 前两例仅 GLM，第三例 GLM→A→B，实际 B，Kimi 0 |
| A-26 | 方案 B 重放 §7.3 全表，另测首选 Kimi 顺序、空池后无外层后继 | 每行发送序列精确匹配。换序时 Kimi 在池前，空池无后继保留 GLM 错误 |
| A-27 | 条件规则 exhausted，分别给 GLM 并发失败、额度耗尽后 A 503、峰时 Flash→GLM | 非额度不进池，额度例 A 后仍有 B，高峰按 GLM 链。nextCandidate 预看不得提前消费 |
| A-28 | 多规则重复引用、Kimi→GLM 对向配置、reroute、嵌套时开启套餐、无 Relay 授权 | 单段一次，不递归、不重复 A，不自动插付费层，未授权 Go 0 次 |
| A-29 | 原 GLM 经池绑定 B，工具循环、重启、下一安全点 GLM 恢复、撤销链引用 | 合格时工具续 B，安全点回 GLM，撤销后不借旧绑定发 B，点名/直调绑定互相独立 |
| A-30 | GLM→A→B、GLM→空池→Kimi，查看调用、健康、日志、统计 | 路径完整，外层规则、子层顺位和跳过原因清楚，token 不重复累计 |
| A-31 | 新旧基线、完整套件、镜像、负载、撤销配置及回滚 | 满足 §10.2 和 §11，未开启时原主站与 Go 无行为退化 |
| A-32 | 真实账号具备合法 Go 资格时按 §11 进行独立核验 | 分别记录目录、地区、协议、工具、用量证据。未具备条件就明确记录阻塞，不以 mock 替代 |

### 10.2 运行方式与量化门槛

遵循[测试套件](../.ai-agents/relay-hub/测试套件.md)。先让新增外部行为断言在 17g 快照的临时副本上出现预期 FAIL，不以找不到新模块、版本号不符充当复现。原断言不减少，测试共享端口串行执行。下列命令从仓库根进入 S，test_go_free.mjs 及其 run_all 注册为拟新增，其余运行器已存在。

```powershell
Set-Location .ai-agents/relay-hub/scripts
node test_go_free.mjs
pwsh -NoLogo -NoProfile -File ./run_all.ps1 -Only test_go_free.mjs,test_routing_core.mjs,test_model_switch.mjs,test_release_routing.mjs,test_resources.mjs,test_settings.mjs,test_persist.mjs,test_sessions.mjs
pwsh -NoLogo -NoProfile -File ./run_all.ps1
node tplcheck.mjs
$mirrorRoot = Join-Path ([System.IO.Path]::GetTempPath()) ([guid]::NewGuid().ToString())
foreach ($variant in 'off','default','pending','active') {
  node mirror_local.mjs ../../../relay-hub (Join-Path $mirrorRoot $variant) $variant persist live
  if ($LASTEXITCODE -ne 0) { throw "mirror failed $variant" }
}
```

- S/test_go_free.mjs 承担 A-01～15、A-18～20、A-22、A-25～30 的端到端假上游断言。S/test_routing_core.mjs 覆盖校验、排序、分类和外层激活。S/test_model_switch.mjs、test_sessions.mjs、test_persist.mjs 覆盖 A-15～17、A-29。S/test_release_routing.mjs、test_resources.mjs 覆盖 A-18～21、A-25～28。S/test_settings.mjs、test_ajax.mjs、verify_page.mjs 和本机镜像覆盖 A-23～24、A-30。A-31 执行全量。A-32 独立于自动测试。
- 每条命令检查退出码，失败停下保留日志。核对完整 run_all 为原 15 + 新增 1 套共 16 套全部 exit=0，failed=0，无遗漏套件、未处理异常、命令不存在或残留代理进程。镜像工作目录使用每次唯一临时路径，脚本会先清理该目录，禁止指向仓库或运行目录。旧版本断言仅更新版本常量，不下调阈值。
- A-31 性能目标为拟定值。相同主机、同 Node 版本、同假上游和 2 KiB 请求，记录 CPU、内存、OS。每组预热 200 次，16 并发 × 总计 5000 请求，独立 3 轮。对比 17g 与新版本关闭功能、启用但未引用、直调池、GLM 成功未进池、GLM 失败转池。前两种普通请求 P95 增量不超过 max(1ms,基线 5%)，CPU/请求增幅 ≤5%，额外存活堆 ≤8 MiB。其余记录 P50/P95/P99、RSS、实际发送数，热路径目录/探针同步调用为 0。保留原 F5 资源门槛，不能靠跳过历史验证提速。

## 11. 发布、风险和恢复

1. **开发完成** 要求配置、排序、点名、嵌套和完整模拟回归全通过。按[模型能力核验](../.ai-agents/relay-hub/模型能力核验.md) 区分文档、探针和已验证工具循环。不能用 probe 成功自动设置 midloop_verified。
2. **真实核验 A-32** 在允许使用真实凭证的环境，先只读认证 Go 目录并核对实际地区和隐私字段，保存脱敏字段与时间。优先核对 subq-savant-1.4-free，当日不存在则使用最强合法候选。仅向获准的免费 Go 模型发一次 §4 固定探针，核对实际 Messages 返回、工具调用、用量明细和前后额度。若官方或工作区禁止、403、未证实免费、检测到扣额，则立即隔离该项，不发送用户代码。百分比没变仅为辅助信息。若只有一个真实模型，真实多级切换标为未验证。零个可用时明确报告空池。B-01 阻止真实启用，B-02 仅阻止套餐末级，均不阻止模拟开发。
3. **准备发布** 使用新的唯一 BUILD，在 S 运行 `node snapshot_build.mjs`，禁止覆盖 17g 存档。预期当前基准加一模块共 9 个 core、1 个入口，manifest 覆盖 10 个源码文件。核对构建、模板及部署记录里 core=8 的固定假设，改为读取清单。按[部署与回滚](../.ai-agents/relay-hub/部署与回滚.md) 独立安排发布，本文不触发发布。
4. **灰度顺序** 备份原配置和状态 → 功能关闭验证原路由 → 只启用免费池、套餐末级保持 null → 验证直调及点名 → 再将选定外层链加入配置。生产配置不自动替换 GLM→Kimi。若发生一次点名异名发送、非授权套餐发送、跨工作区误投、已提交响应重放，或新版本普通路径持续超出 A-31 阈值，立即停用。
5. **回滚** 先让直调客户端停止使用新别名及动态 ID。移除所有父链和规则中的 go-free，恢复原 fallbacks、routing_rules 并关闭 go_free，核对新尝试为 0，等待在途排空。回退二进制前恢复完整旧配置和兼容状态，旧版不能接收保留名称或带新字段的配置。按清单恢复整个旧 build，核对普通 GLM、Kimi、Flash、夜间门禁及管理鉴权。独立缓存不喂给旧版。保留脱敏故障证据，不动凭据或训练设置。

## 12. 需求追踪与交付清单

| 需求 | 任务 | 验收 | 交付状态 |
|---|---|---|---|
| R-01 | T-01、T-04、T-05 | A-02、A-13、A-20 | 待实施 |
| R-02 | T-01、T-02、T-04、T-05 | A-01～03、A-08、A-14、A-18 | 待实施 |
| R-03 | T-01、T-02、T-07 | A-04～08、A-32 | 训练已授权，具体账号模型待核 |
| R-04 | T-02、T-03 | A-09～13 | 待实施 |
| R-05 | T-04、T-05、T-08 | A-15～21、A-29、A-31 | 待实施 |
| R-06 | T-05、T-08 | A-20、A-22、A-28、A-32 | 默认关闭，B-02 待核 |
| R-07 | T-02、T-06 | A-06、A-08、A-23～24、A-30 | 待实施 |
| R-08 | T-07 | A-01～32 | 待实施，B-01 待核 |
| R-09 | T-01、T-04、T-05、T-08、T-06、T-07 | A-25～31 | 本期必做，待实施 |
| R-10 | T-03 | A-10 | 可选资料，默认无外部依赖 |

交付时分别提供配置差异、脱敏目录和排名、每个验收组的断言日志、直调与嵌套实际发送顺序、普通链回归结果、性能对照、真实可用项及限制、构建清单和恢复步骤。分开报告代码实现、模拟通过、真实账号验证和部署状态。本文件仅定义这些交付要求。
