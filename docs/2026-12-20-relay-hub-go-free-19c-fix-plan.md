# relay-hub · Go 免费路由 19c 修复与发布验收计划

2026-12-20 · v1.0 · main · 待实施 · 候选 BUILD 拟用 2026-12-19c

**发布判断**　建议暂缓发布 19b。当前有三类阻断风险，分别是将不确定收费的候选判为免费、点名被禁用模型时错发到主站、网关超时后重复提交。连接监听器累积影响普通请求，单独关闭免费池无法规避。

## 1. 基线、范围与交付结果

已核实 [main 87aa776](https://github.com/RockyLOMO/ai-agents/commit/87aa7768766aa76d8bf33762623fef5209f5a270)，BUILD 2026-12-19b，入口 359369 字节，SHA-256 前缀 `D7670ABDBC66D420`，入口与 9 个 core 文件均匹配 [构建清单](../.ai-agents/relay-hub/builds/relay-retry-proxy.2026-12-19b/manifest.json)。本文接续 [原始路由计划](./2026-12-19-relay-hub-go-free-routing-plan.md) 和 [19b 修复计划](./2026-12-19-relay-hub-go-free-19b-review-fix-plan.md)，下文编号仅在本文内有效。此次仅提交计划与文内复现脚本，所有修复、测试增量与发布步骤均待执行。

### 1.1 已验证与未验证

- Node v24.24.0、Linux、本地假上游。19b 计划附录的 19 项断言全部通过，原混合目录、点名、撤权和嵌套结算继续作为回归。另已通过 model_switch 131、release_routing 367、resources 154、persist 144 项与 sessions 177 次请求。sessions 出现 MaxListenersExceededWarning，见 T-07。
- 19b 原版 test_go_free 在 A-15 因历史统计累计失败。仅在临时副本改为比较本次增量后通过 110 项。test_routing_core 受本机缺少 pwsh 影响，临时排除 J9 后其余 549 项通过。仓库 handoff 记录了 Windows 16 套件通过。19c 必须重新跑完整套件，不沿用该结论。
- 文末新增独立复现共 **17 项，5 项通过、12 项失败**。多个失败断言可能指向同一缺陷，P2 的跨平台问题由原仓库套件单独复现。文内错误、价格、额度均为合成输入。没有真实账号扣费证据，未执行原计划 A-32 或部署。
- 本次不增加第三方依赖、客户端配置、后台服务、管理写接口或新凭据。保留服务端选模、40/25/15/20 评分、单请求预算、夜间硬约束、会话恢复与已同意训练的选择。`allow_training` 不构成免费证据。`subscription_fallback=null` 保持默认，原 B-02 余额门禁不放宽。

### 1.2 行为边界

| 输入 | 必须保留的路径 | 终止条件 |
| --- | --- | --- |
| `go-free` | 安全点按合格候选降序，工具循环优先续接合法绑定 | 只对明确可恢复且可安全重试的失败换不同 ID，不自动补主站或套餐 |
| 具体免费 ID，含无后缀及受支持的 Go 前缀 | 锁定该 ID、Go 渠道和合格 key | 禁用、冲突、无资格均本地拒绝。明确独立凭证 401 仍只允许同 ID 换一把已核验 key，计数不换 |
| `glm-5.4`，外层显式配置 `["go-free","kimi-k3"]` | 父条件成立才展开免费段。A 模型级限流可走 B。B 成功即停。合格模型均明确可恢复地耗尽时才按父规则尝试 Kimi | 送达不明、工作区级拒绝、取消、预算耗尽或响应已提交均停止整链。不得在嵌套段转套餐 |
| 普通模型 | 保留静态注册、路由规则、粘性及透传授权检查 | 未命中免费身份的常规路径不扫描目录、不分配临时集合、不做同步 I/O |

### 1.3 需求与验收索引

每行均为本期 MUST。优先级用于排期，所有行都要验收。A 编号对应第 4 节脚本断言，C 编号对应必须补进仓库的用例。

| 需求 | 优先级 | 已复现问题 | 任务 | 验收 |
| --- | --- | --- | --- | --- |
| R-01 | P0-01 | 嵌套正价及套餐字段类型变化导致误放行 | T-01 | A-02～05、C-01 |
| R-02 | P0-02 | 首次发现的无后缀免费 ID 已被 deny 却转发主站 | T-02 | A-01、C-02 |
| R-03 | P0-03 | 已收到 A 的 504 又向 B 发送正文 | T-03 | A-06～07、C-03 |
| R-04 | P1-01 | 模型错误码覆盖显式 workspace 范围 | T-04 | A-06、08、09、11、C-04 |
| R-05 | P1-02 | 工作区 429 或 403 只停当前链，下一次 B 仍发送 | T-05 | A-09～12、C-05 |
| R-06 | P1-03 | 计数影响生成冷却，未验证计数能力的 key 也会收到请求 | T-06 | A-13～16、C-06 |
| R-07 | P1-04 | 复用 socket 时 connect 与 secureConnect 监听器逐次累积 | T-07 | A-17、C-07 |
| R-08 | P2-01 | 测试跨进程复用持久化文件却断言绝对计数 | T-08 | C-08，仓库 19b-A-14/15 |

定位缩写沿用仓库。E = [relay-retry-proxy.mjs](../relay-hub/relay-retry-proxy.mjs)，C = [relay-hub/core](../relay-hub/core/)，F = [go-free-pool.mjs](../relay-hub/core/go-free-pool.mjs)，P = [provider-adapter.mjs](../relay-hub/core/provider-adapter.mjs)，T = [transport.mjs](../relay-hub/core/transport.mjs)，S = [.ai-agents/relay-hub/scripts](../.ai-agents/relay-hub/scripts/)。行号以 87aa776 为准。下述新增字段、错误原因、策略和时间值均为拟定方案，现有协议约束另有说明。

## 2. 目录、身份与发送边界

### T-01　免费证据必须同时满足价格和用量条件

**位置**　F.inspectPricing（102～152）、normalizeModel（215～280）、_processKeyCatalog、_recomputeEvidence、_collectCurrent、_probeOne、admitAttempt。复用现有逐 key 记录、metaSig、探针缓存和两阶段发布。与 T-02 一起改目录处理顺序。

1. 先提取 ID、证据来源、价格与用量状态，再判发送资格。`cost.text.input.price`、`cost.text.output.price` 必须均为数值型有限 0。沿用缓存、阶梯、推理、图像、音频、视频字段，按已知路径检查对象及数组内的每项。已知金额叶子为正即 paid，负数、null、字符串、未知收费结构、深度超限均为 unverified。当前 checkNode 遇到未知嵌套对象会跳过，改为保守拒绝。仅白名单位置的 currency、unit、note、description、threshold、min_tokens、max_tokens 可当作元数据跳过，禁止把非价格阈值当作费用。缺失可选分支允许，已出现但无法解释的收费分支拒绝。
2. 本期自动免费准入采用保守规则，要求 `go.monthly_usage` 字段存在且显式为 null，另须零价与现有免费证据同时成立。正数为 subscription，含正值的对象、数字字符串、0、负数、缺失、布尔值、数组、未知对象均不得凭官方活动表直接放行，未确认形状记 unverified-usage。`∞` 仍为 infinity-unverified。保留原生类型，禁止 Number 强转或把缺失推成 null。若真实目录使用其他免费形状，先提供脱敏样本并补正反例才扩展。此选择可能缩小候选池。
3. `OFFICIAL_FREE_EVIDENCE`、`-free`、`go.free=true` 只参与身份或活动证据判定，不覆盖收费及不确定状态。已保护 ID 变为正价时撤销发送资格并保留点名保护。已知跨 key 收费冲突按原策略隔离该 ID。未知价格的 key 不借另一把的资格。普通套餐模型仍可按原静态路线使用。
4. 新目录使旧候选失去资格时立即移出可服务集合，清对应探针缓存和待探任务。刷新中的旧探针、排队请求或旧绑定不能恢复它。新目录重新满足条件后重新探测，通过再发布。可用数量、leader、实际候选和最终准入必须一致。合规失败不得消耗探针预算。诊断区分 paid、subscription、unverified-price、unverified-usage，不打印完整目录。

### T-02　先识别受保护身份，再执行 deny

**位置**　F.normalizeModel（236）、classifyGoRequest（77）、classifyRequest（738）、_processKeyCatalog（1095）、buildFreeSegment（1757）、admitAttempt（1645），E 入口 goClass 分支。依赖 T-01 的证据拆分。

- 现状在识别 `go.free` 前因 deny 提前返回，导致无后缀 ID 既未受保护也不走 pinned 分支。拟将受保护身份和可调用性分成两个结果。先归一大小写，剥一次合法 Go 前缀。将有免费证据但被禁止的 ID 加入本代保护集合，沿用先保护、持久化成功后才可放行的 v1 机制，deny 只阻止调用，不消除身份。
- 将 deny 归一为按配置引用缓存的集合。首次目录尚未完成时，明确列入 deny 且未注册为普通路由的 ID 也不得透传。仅因出现于 Go deny 列表不得误伤已注册且无免费证据的普通模型。真实静态重名冲突仍隔离，返回 403 go-free-collision。已保护且被禁用的 ID 返回 403 go-free-forbidden，功能关闭时保持原 503 保护。禁止向主站、Go 业务端点、计数端点和探针发送。
- 热加载新增 deny 时立即撤候选、取消未发探测、复核已排队请求。移除 deny 后等待新目录和有效探针，不复用被禁期间旧资格。新增身份落盘失败保留内存拦截并重试。不得删除已知身份、清空状态或把冲突目标交给普通 fallback。

### T-03　区分真实未接通、明确拒绝与送达不明

**位置**　P.classifyGoFailure（115、147）、E 的免费错误处理（1612～1668）、catch 中 sendState（1863）、activate、giveUp、settleFreeSegment。复用 T.attachSendState 和原发送次数记账。与 T-04 共用同一分类函数。

| 事实 | 拟定分类与处理 | 允许新增发送 |
| --- | --- | --- |
| 已创建请求，客观确认未接通、无响应、客户端仍在 | 维持现有连接前失败分支。点名返回 502 | 只有逻辑池可尝试下一个不同的 ID |
| 明确模型级 429 | 按 T-04 分类，按模型冷却 | 仅逻辑池按序继续 |
| 收到明确的模型过载拒绝 503 | 仅接受原测试的精确 model busy、overloaded 或已核实的 model_busy、model_overloaded、model_capacity 错误码。要求完整错误体、无工作区/政策冲突、无已生成或送达不明信号 | 逻辑池继续。保留 15 秒起步、指数增长、300 秒封顶的原冷却 |
| 500、502、504，或无明确拒绝证据的 503 | 默认 delivery-unknown。保留原上游错误状态，按现有有界规则转交。裸 504 即使未收到首个 token 也终止 | 0，禁止换 key、B、Kimi、套餐或通用网络重试 |
| 写后断开、错误体截断、上游半截或下游已提交 | 没有完整响应且仍能应答时 502，已提交时结束流。客户端已取消时仅清理 | 0 |

模型级 503 的文字只在完整、独立的拒绝消息上精确匹配，不做任意子串、代理 HTML 或用户原文匹配。保留政策拒绝优先级。未知送达不标记为模型失败或全池耗尽，记录单次失败原因并立即退出外层。共用原发送总次数 12、重试总预算 120000 ms 的默认值和首发语义。禁止重置预算、二次结算、写成功绑定或泄漏半开令牌。原 A-13 的 A429 → B 明确 model busy → C 成功必须保留。

## 3. 工作区、计数与资源生命周期

### T-04　统一处理冲突的错误范围

**位置**　P.classifyGoFailure（115～154）、parseRetryAfterMs，E 免费错误分支。T-03 已明确哪些 HTTP 结果禁止重放。本节规范 429 与 403 的作用范围。

1. 分别读取 `x-ratelimit-scope` 和 `x-error-scope`，去空白并转小写。不得用第一个非空值遮蔽另一头。解析已有 JSON error.code、type、message，保留证据来源作为脱敏的枚举值。
2. 任一可信范围为 workspace、account、organization 或全局，就优先按对应较宽范围停链，即便错误码为 model_rate_limit。账号配额、余额、月额度、策略拒绝与模型提示矛盾时不能缩成模型级。已知不同范围互相冲突时取限制更严一侧。两个头都缺失且仅有模糊描述时维持保守停链。
3. 仅明确、无更宽范围冲突的模型级限流可触发 `model-rate-limit`。模型级权限拒绝仅撤对应项，继续遵守点名不换模型。保留模型级 429 的 Retry-After 与全池最早可恢复时间。账号 429、403 维持原错误状态，不能由 fallback 变成 200。工作区状态在释放并发槽前写入，详见 T-05。

### T-05　让工作区限制在下一次请求继续生效

**位置**　F._healthKey、_activeKeys、_liveProbeRec、_runProbeRound、_probeOne、refreshCatalog、nestedFreeStatus、buildFreeSegment、admitAttempt、summary，E 免费段激活、排队唤醒、错误结算。复用 C/key-pool.mjs 已解析的 account 和已有 key 代次。依赖 T-04。

- **状态归属**　拟在 GoFreePool 内以 provider 和 account 为维度维护内存 Map，缺少 account 的 key 统一归入实例内未标识组，不按模型或 key 切碎。无法确定账户边界的全局拒绝覆盖当前实例全部 Go 免费请求。记录 kind、untilMs、generation、reason，不记录原始 key、正文、账号名称或完整错误体。仅影响免费池，保留普通静态模型原鉴权及配额规则。该状态进程内共享，重启仍须按现有流程重新发现并探测，本期不修改 v1 文件结构。
- **429**　工作区级或不明限流保守停止，记录绝对截止时间。秒数或 HTTP 日期沿用解析器，缺失回退 60 秒，下限 1 秒。同范围重复限制取较晚截止时间。`now < untilMs` 时返回 429 与 `max(1,ceil((untilMs-now)/1000))`，不发业务、计数或工具探针。目录成功不提前清限流。到期后同工作区最多 1 个恢复试请求，复用既有单飞思想，成功清除，仍为 429 则重新计时，取消或异常释放试请求所有权。计数不取得试请求资格。
- **403**　明确工作区权限拒绝或不明身份拒绝按现有保守范围暂停，返回 403。失效该范围的旧资格与探针，递增代次。只能由拒绝发生后发起的合法认证目录刷新重新授予探测资格，随后当前 key×ID 的受控探针成功才可恢复该组合。目录失败、旧刷新迟到、无对应 ID、探针失败都不能放行。受限期间禁止重复业务试探。目录自身的单 key 401/403 保留 19b 逐 key 撤权，除非明确识别为更广范围。
- **并发与路由**　当前链收到账号限制立刻终止，不在同一请求中换 key、换工作区、转 Kimi 或套餐。新请求仅能选独立获准的其他工作区。若可选项全受限则本地拒绝，403 优先于 429，只有 429 时按最早可用的独立工作区返回等待值。预览不抢令牌。队列、压缩、半开后的最后准入都应重新检查。旧在途成功不能清新限制。热更新同账号换 key 不清状态，定时清理过期且无引用的记录。健康页只返回聚合数、原因和剩余秒数。

### T-06　按 key 校验 count_tokens，隔离生成健康

**位置**　F.buildFreeSegment 的 pinned 和 pool 计数分支（1791、1827）、admitAttempt（1666），E 的 count 路径、confirmFreeSuccess、错误分类、网络 catch 和统计收尾（1589、1615、1863）。依赖 T-01、T-04、T-05。

1. 计数先固定目标，点名用该 ID，虚拟请求用仍有效的已确认绑定，无绑定用本轮首选。移除为了计数能力跨 ID 搜索的逻辑。不能拿最佳记录的 caps 替其他 key 证明能力。按每条 live.keyEntries 的 `caps.count_tokens === true`、最新探针、地域、用量、deny 与工作区状态求交集，再做粘性选择。没有已确认计数 key 时返回 501 count-tokens，只有被限流的合格 key 时按对应冷却本地拒绝。不能为计数临时探测。
2. 绑定真实 ID 与已选 key 到最终准入。排队期间能力消失则零发送，返回 501 或对应更严的资格拒绝。只准一次 count POST，401 不换 key，不切 ID，不走普通链、外层后继或套餐。合法成功透传上游 input_tokens。
3. 将计数结束路径从生成健康和会话写入分离。成功、模型级 429、5xx、断连及取消均不影响生成的 TTFT、失败样本、排名、冷却、半开、绑定和逻辑池生成成功/耗尽计数。保留请求级审计和资源释放。独立凭证确实失效或明确工作区级拒绝仍执行安全撤权和范围限制，计数端点自身模型级限流只返回本次原错误。复查早退分支与 finally，不能只改成功回调。

### T-07　消除复用 socket 上的监听器累积

**位置**　T.attachSendState（20～30）、Transport.send（219）、StreamBody.send（369），E 的 sendState 判定。可与目录任务并行，合并时与 T-03 一起回归。

1. 已取得 socket 且连接已建立时，只标记已连接并立即返回。req.socket 已存在直接处理，否则使用一次性 request 的 socket 事件，防止同一个请求重复绑定。新连接只监听 sendState 判定所需的 TCP connect，TLS 仍由 Node 正常握手。TCP 已接通后即按可能送达保守处理。禁止把缺少 secureConnect 当成未送达证据。
2. 每个请求拥有独立清理函数。连接成功、请求创建异常、abort、error、close、超时、正常响应都必须幂等移除自己安装的监听器，避免长连接持有旧 state。不得 removeAllListeners、调高监听上限、全局屏蔽警告或关闭 keep-alive。保留流式和普通请求的 onCreated 顺序，维持 T-03 送达判定。
3. 回归覆盖普通模型、直调与嵌套，启用和关闭免费池均测。内存指标之外直接比较同一 socket 的监听器数量。19a 同条件为 0/0，19b 为 99/100。该问题在单条长连接存活期累积，不能由短时平均堆增量排除。

### T-08　让跨平台测试以单次请求增量判断

**位置**　S/test_go_free.mjs 的 persist19、boot19b、19b-A-14/15（641、652、708～714）。沿用 S/test_model_switch.mjs 中 19b-C-07g 的统计增量方法。可先独立提交测试修正。

- 相同 persist_file 被多次启动复用。Linux 正常 SIGTERM 会保存此前两次免费成功，下一进程恢复得到初值 2/0。当前断言比较绝对值 0/1，实际为 2/1。先在 boot19b 完成后、run19(G19) 之前从 manage19 读出独立数字快照，再从本轮 recent 和 tele 读取结果。
- 比较本次 entered、succeeded、exhausted 增量分别为 1、0、1，并保留最终非免费、实际 Kimi、精确发送顺序、HTTP 200 断言。用独立测试目录分别验证初值 0/0 与 2/0，不依赖子进程被杀后是否写盘。保留无后缀身份跨重启保护和已有持久化专测，不能靠删文件、关闭持久化、跳过 Linux 或硬编码 2/1 过关。

## 4. 复现与验收矩阵

假模型 A 为 alpha-free，B 为 bravo-free，Q 为 subq-savant-1.4-free，V 为 go-free，GLM 为 glm-5.4。夹具的 main 表示本地主站，go 表示本地 Go，业务命中与目录、探针分开统计。`[GLM,A]` 表示仅主站 GLM、Go A 各一次。A 编号按脚本输出顺序，脚本内 D1/P1/P2/T1/S1/S2/C1/C2/L1 是测试标签，优先级见第 1.3 节。

### 4.1 提取文末脚本

从仓库根执行，Node 24。命令只写入随机临时文件，用完删除。若当前工作树不含本计划，将 plan 改为本文件绝对路径。脚本从当前工作目录加载实现，分别在 87aa776 和候选工作树执行，勿把 19b 计划附录与本计划附录混用。基线期望退出 1，修复后必须退出 0。启动失败、模块缺失、退出 2 或断言总数不等于 17 均不得作为预期复现。

```powershell
$plan = './docs/2026-12-20-relay-hub-go-free-19c-fix-plan.md'
$repro = Join-Path ([IO.Path]::GetTempPath()) ("relay19c-" + [guid]::NewGuid() + ".mjs")
node -e "const fs=require('node:fs'),s=fs.readFileSync(process.argv[1],'utf8').replaceAll('\r',''),a=s.split('<!-- BEGIN-19B-REPRO -->').at(-1).split('<!-- END-19B-REPRO -->')[0].split('\n'),b=a.slice(2,-2).join('\n')+'\n';if(require('node:crypto').createHash('sha256').update(b).digest('hex')!=='460503ad0bd0188b1cc54ed9b3f763033f73845a7ae9f704f06de53886298fe1')throw Error('script hash mismatch');fs.writeFileSync(process.argv[2],b,{flag:'wx'})" $plan $repro
if ($LASTEXITCODE -ne 0) { throw 'extract failed' }
try {
  node --trace-warnings $repro
  $result = $LASTEXITCODE
  Write-Output "review exit=$result"
} finally {
  Remove-Item -LiteralPath $repro
}
```

| 断言 | 输入 | 19b 观察 | 19c 要求 |
| --- | --- | --- | --- |
| A-01 | 首次目录发现 demo-nosuffix，free=true、零价、deny 已配置 | 主站 200 | 403，本地拦截，业务 0 次 |
| A-02 | A 的 cost.text.input.cache.read.short.price=0.05 | 探 A、发 A | 不探 A，只发 B |
| A-03 | Q 的 monthly_usage 为数字 10 | 通过，仅 B | 不探 Q，只发 B |
| A-04 | Q 的 monthly_usage 为 {"go":10} | 探 Q、发 Q | 不探 Q，只发 B |
| A-05 | Q 的 monthly_usage 为字符串 "10" | 探 Q、发 Q | 不探 Q，只发 B |
| A-06 | GLM 配额错误，A 明确模型级 429 | 通过，GLM→A→B | 200，B 成功即停 |
| A-07 | GLM 配额错误，A 收完正文后 504 | B 又收到正文，最终 200 | 返回 504，仅 [GLM,A] |
| A-08 | A 的 429 头为 workspace，错误码为 model_rate_limit | 改发 B，最终 200 | 返回 429，仅 [GLM,A] |
| A-09 | V 首次收到明确工作区 429，90 秒 | 通过，仅 A | 保留 429，当前链停止 |
| A-10 | 紧接 A-09 点名同工作区 B | B 返回 200 | 本地 429，业务 0 次 |
| A-11 | V 首次收到明确工作区 403 | 通过，仅 A | 保留 403，当前链停止 |
| A-12 | 紧接 A-11 点名同工作区 B | B 返回 200 | 本地 403，业务 0 次 |
| A-13 | V 计数 A 返回模型级 429 | 通过，计数一次 | 仅发一次并返回 429 |
| A-14 | A-13 后发普通 V | 改发 B | 仍首选 A，200 |
| A-15 | 点名 A 计数 12 次，仅 key1 声明能力 | 6 次给 key2 | 12 次均成功且仅给 key1 |
| A-16 | V 计数 12 次，同上 | 6 次给 key2 | 12 次均成功且仅给 key1 |
| A-17 | 单条连接复用 100 次 | 残留 connect 99、secureConnect 100 | 连接数 1，监听器相对初始值增量均为 0，无告警 |

脚本只验证最初复现的基本条件。正式回归必须落实表中更严格的状态码、零探测、完整序列、并发、错误头和监听器增量，不能将脚本里的宽松判断直接当最终门槛。

### 4.2 必须补进仓库的测试

复用 S/lib/go-free-19b-kit.mjs、S/lib/relay-test-kit.mjs，新增标签统一为 `19c-`。沿用原 16 套件组织，下面文件均相对 S。所有测试只使用临时沙箱、假密钥、匿名编号、本地上游与可控时钟。不得记录真实 key、正文、Authorization 或用户配置。

| 用例 | 测试落点 | 操作与通过标准 |
| --- | --- | --- |
| C-01 | test_routing_core.mjs、test_go_free.mjs | 固化 A-02～05。加零价+null 正例、正价阶梯、未知对象、金额 null、已知 threshold 正数、跨 key 冲突。A 从可用切到收费时挂住旧探针和队列，放行后 A 新增业务与探针均 0，恢复免费后必须新探通过 |
| C-02 | test_go_free.mjs、test_persist.mjs | 固化 A-01。首次启动、冷启动等待目录、热加 deny、重启、取消 deny 各测无前缀及两种 Go 前缀。查真实序列、拒绝头、持久化身份。普通 GLM、Kimi、Flash、M4 保持原渠道，不扩大保护集 |
| C-03 | test_release_routing.mjs、test_resources.mjs | 固化 A-06/07。交叉直调、点名、嵌套，注入 500、502、模糊 503、504、截断、SSE 开始后断开。送达不明时追加业务命中 0，active 与缓冲回基线。保留明确忙碌 503、明确模型级 429、未接通可换下一 ID 的正例 |
| C-04 | test_routing_core.mjs、test_go_free.mjs | 固化 A-08/09/11，分别反转两个 scope 头的值，测试账号头加模型码、无头模型码、含月额度文字、普通 403 和未知 429。断言 kind、stopChain、实际发送顺序、Retry-After、Kimi 与套餐均未误触发 |
| C-05 | test_go_free.mjs、test_resources.mjs、test_sessions.mjs | 固化 A-10/12。两把 key 同 ws1、一把独立 ws2。倒计时 90 秒测 0、89999、90000 ms，阻塞恢复请求并观察 20 个并发，放行前同工作区最多新增 1 次，重复 20 轮。403 后旧 GET、旧探针、排队请求不得恢复权限，重新认证并通过新探针后才恢复。独立 ws2 可供新请求使用 |
| C-06 | test_model_switch.mjs、test_go_free.mjs、test_sessions.mjs | 固化 A-13～16，反转两 key 顺序并把未验证改为显式 false。冷却、无能力、排队中撤权、计数 200/401/429/504、取消分别断言 POST ≤1、未授权 key 0、绑定与生成健康不变、无附带探针。明确工作区拒绝仍按 T-05 |
| C-07 | test_resources.mjs、test_sessions.mjs | 固化 A-17。HTTP 与本地 TLS 夹具均覆盖普通 Buffer 和 StreamBody。各先建连接并记基线，强制单连接复用 100 次，扩展至 1000 次，每 100 次采样，connect 和 secureConnect 增量均为 0。加新建失败、取消、流断开，警告 0。TLS 仅读取本地测试证书并在夹具内单独信任，禁止关闭全局验证 |
| C-08 | test_go_free.mjs、test_persist.mjs | 使用独立状态文件，分别预置成功/耗尽 0/0 和 2/0，重启验证恢复，再模拟 GLM→B429→Kimi。两组增量都为 0/1，最终成功 1 次。Linux 正常退出和 Windows 显式保存后重启各通过，保留原 A-16/17 身份保护断言 |

## 5. 执行顺序、回归与回滚

### 5.1 执行提示词

> 在 RockyLOMO/ai-agents 的 main 最新工作树核对 87aa776 之后的变更，按本文修复 relay-hub。先用第 4.1 节复现并记录实际失败，再固化第 4.2 节用例。先完成 T-08 测试隔离和 T-07 连接清理，接着完成 T-01→T-02、T-03→T-04→T-05，最后 T-06 整合。目录与错误分类可分别开发，涉及 F 的发布和准入、E 的发送与结算必须串行合并。T-07 与 T-03 合并后复查发送边界。保持普通模型快路径、点名锁定与 GLM 嵌套兜底。不得通过降低断言、更新预期为错误结果或禁用警告通过测试。每项提供源码位置、失败前后数据、上游命中及剩余风险。完成模拟回归、性能与构建核验后输出候选版本和发布判断。不要调用真实账号、修改训练设置或部署线上。

### 5.2 验收命令和门槛

在仓库根依次运行第 4.1 节和 19b 计划第 5.1 节的脚本。候选分别要求 17/17 与 19/19，退出码 0。随后从根目录执行下列命令。共享端口与负载敏感套件串行运行，使用 Node 24、PowerShell 7 及支持 `:modal` 的 Chrome。Windows 验证还需要系统 PowerShell 5.1。模板脚本期间临时还原系统模块搜索机制，结束后恢复原值。

```powershell
Set-Location .ai-agents/relay-hub/scripts
$only = 'test_go_free.mjs,test_routing_core.mjs,test_model_switch.mjs,test_release_routing.mjs,test_resources.mjs,test_persist.mjs,test_sessions.mjs,test_settings.mjs,test_ajax.mjs'
pwsh -NoLogo -NoProfile -File ./run_all.ps1 -Only $only
if ($LASTEXITCODE -ne 0) { throw 'targeted regression failed' }
pwsh -NoLogo -NoProfile -File ./run_all.ps1
if ($LASTEXITCODE -ne 0) { throw 'full regression failed' }
$oldModulePath = $env:PSModulePath
try {
  $env:PSModulePath = $null
  node tplcheck.mjs
  if ($LASTEXITCODE -ne 0) { throw 'template failed' }
  node deploy/guardtest.mjs
  if ($LASTEXITCODE -ne 0) { throw 'guard failed' }
} finally {
  $env:PSModulePath = $oldModulePath
}
$mirrorRoot = Join-Path ([IO.Path]::GetTempPath()) ([guid]::NewGuid().ToString())
foreach ($variant in 'off','default','pending','active') {
  node mirror_local.mjs ../../../relay-hub (Join-Path $mirrorRoot $variant) $variant persist live
  if ($LASTEXITCODE -ne 0) { throw "mirror failed $variant" }
}
```

1. 定向 9 套及全量 16/16 全部退出 0，保留原断言，C-01～08 全绿。test_go_free 至少覆盖原 110 项、test_routing_core 至少覆盖原 550 项含 J9。一并检查子进程 stderr，出现 MaxListenersExceededWarning 即失败。模板 SYNC，guardtest 与四个本地镜像均 0 FAIL。环境不满足必须记录具体缺项，不得把删掉 J9 的临时结果标为全绿。
2. **性能**　复用 19b 计划第 6.2 节六场原协议。17g 基线、19c 关闭、19c 开启但未使用三个场景按 123、231、312 交错，同机同 Node，1927 字节 JSON、预热 1000、并发 16、每场 5000 请求 × 3 轮。以三轮各指标中位数比较，后两组相对 17g 的 P95 增量 ≤ max(1 ms, 基线 P95 × 5%)，CPU/请求增幅 ≤ 5%，存活堆增量 ≤ 8 MiB。直调命中、GLM→A、GLM→A429→B 另测，校验每轮实际路径，六场请求内同步目录与探针调用均 0。记录逐轮 P50、P95、P99、RPS、CPU、堆及监听器数量。不能用吞吐达标代替 C-07。
3. **交付**　先检查 BUILD 与快照目录是否空闲，若 19c 已占用则顺延唯一后缀并同步版本断言。门槛通过后在 S 运行 `node snapshot_build.mjs`，核验入口、9 个 core 模块的字节数及 SHA-256。17g、19a、19b 历史快照 diff 必须为空。同步 relay-hub/README.md、.ai-agents/relay-hub/ 下的 测试套件.md、模型能力核验.md、部署与回滚.md 及 .ai-agents/handoff.md。将本地验证、远端提交、真实资格和生产版本分列，保存脱敏证据。
4. **真实核验与回退**　当前只做模拟。获准后按原 A-32 先查实际部署版本与认证目录，核对免费证据和用量结构。只允许对已证实合格的首选发一次固定工具探针并核对前后明细，不发送用户代码。价格不清、无候选或异常扣额均保持关闭。获准上线时先备份已验证版本、配置及每端口状态，依次验普通路由、点名、V、嵌套。错投、重放、异常费用或连接监听器累积任一出现即停。先关闭免费池、撤新增链引用，并在入口拦截受保护 ID。若涉及共享 Transport 必须恢复已核实稳定构建，不能仅靠关闭免费池。回退到不认识虚拟名的版本前停发相关请求，不删除 v1 状态。验证普通路径、进程 BUILD、预算与连接状态后再恢复流量。

## 附录　review-go-free-19b.mjs

仅供本地模拟。下列 LF 文本的 SHA-256 为 `460503ad0bd0188b1cc54ed9b3f763033f73845a7ae9f704f06de53886298fe1`。使用第 4.1 节命令直接提取，无需另外下载脚本。

<details>
<summary>展开 17 项新增断言</summary>

<!-- BEGIN-19B-REPRO -->
```js
// 87aa776 的增补回归。Node 24，在 ai-agents 仓库根目录运行 node review-go-free-19b.mjs。
// 使用本地夹具、独立临时目录和假凭证。所有目录与错误都是模拟的，不代表真实账号价格或行为。
// exit 0 = 全绿，1 = 发现差异，2 = 测试环境异常。
import { pathToFileURL } from 'node:url';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
const kit = await import(pathToFileURL(path.resolve('.ai-agents/relay-hub/scripts/lib/go-free-19b-kit.mjs')).href);
const {createGoFreeFixture, catalogItem, publicFree, GF_A:A, GF_B:B, GF_V:V, GF_GLM:G, GF_Q:Q} = kit;
let pass = 0, fail = 0;
function check(label, got, expected) {
  const ok = isDeepStrictEqual(got, expected);
  if (ok) pass++; else fail++;
  console.log(ok ? 'PASS' : 'FAIL', label, JSON.stringify(got), ok ? '' : 'expected '+JSON.stringify(expected));
}
const quota = {status:429,body:{error:{message:'[1308] quota exhausted'}}};
const rate = {status:429,headers:{'x-ratelimit-scope':'model','retry-after':'60'},body:{error:{message:'model rate limit'}}};
const workspace = {status:429,headers:{'x-ratelimit-scope':'workspace','retry-after':'90'},body:{error:{message:'workspace quota exceeded'}}};
const prefix = ['main/'+G,'go/'+A];
async function fixture(label, test) {
  const fx = await createGoFreeFixture('review19b-'+label);
  try {
    fx.setClock('12:00:00',19);
    fx.setCatalog([publicFree(A),publicFree(B)]);
    await test(fx);
  } finally { await fx.close(); }
}
try {
  await fixture('deny', async f => {
    const id = 'demo-nosuffix';
    f.setCatalog([catalogItem(id,{go:{free:true}}),publicFree(B)]);
    await f.boot({over:{go_free:{deny:[id]}},waitEligible:1});
    const r = await f.ask(id);
    check('D1 首次目录明确免费且被 deny，无后缀点名本地拒绝',[r.status>=400,f.seq()],[true,[]]);
  });
  await fixture('price', async f => {
    const item = publicFree(A);
    item.cost.text.input.cache = {read:{short:{price:0.05}}};
    f.setCatalog([item,publicFree(B)]);
    await f.boot({waitEligible:1});
    const r = await f.ask(V);
    check('P1 嵌套缓存价格为正或未知，不探测 A，不发送给 A',
      [f.probeHits.some(h=>h.model===A),r.status,f.seq()],[false,200,['go/'+B]]);
  });
  // 使用同一官方活动 ID 与零价外形，仅改变认证目录中的套餐用量字段。
  for (const [label,usage] of [['number',10],['object',{go:10}],['string','10']]) {
    await fixture('usage-'+label, async f=>{
      const item=publicFree(Q);
      item.go.monthly_usage=usage;
      f.setCatalog([item,publicFree(B)]);
      await f.boot({waitEligible:1});
      const r=await f.ask(V);
      check('P2 套餐用量有正值或类型不明时隔离候选 '+JSON.stringify(usage),
        [f.probeHits.some(h=>h.model===Q), r.status,f.seq()],[false,200,['go/'+B]]);
    });
  }
  const scenarios = [
    ['control',rate],
    ['timeout',{status:504,body:{error:{message:'upstream timed out after request was sent'}}}],
    ['scope',{...workspace,body:{error:{code:'model_rate_limit',message:'workspace quota exceeded'}}}],
  ];
  for (const [name, response] of scenarios) {
    await fixture(name,async f=>{
      await f.boot({waitEligible:2});
      f.on(h=>h.model===G ? quota : h.model===A ? response : undefined);
      const r=await f.ask(G);
      if(name==='control') check('对照 GLM 额度耗尽，A 模型级限流，B 成功',[r.status,f.seq()],[200,[...prefix,'go/'+B]]);
      if(name==='timeout') check('T1 A 收完正文后返回网关超时，禁止重放',[r.status>=500,f.seq()],[true,prefix]);
      if(name==='scope') check('S1 工作区范围优先于模型错误码',[r.status,f.seq()],[429,prefix]);
    });
  }
  for(const code of [429,403]) await fixture('ws'+code,async f=>{
    await f.boot({waitEligible:2});
    f.on(h=>h.model!==A ? undefined : code===429 ? workspace :
      {status:403,headers:{'x-error-scope':'workspace'},body:{error:{message:'workspace access denied'}}});
    const first=await f.ask(V);
    check('对照 工作区 '+code+' 当前链终止',[first.status,f.seq()],[code,['go/'+A]]);
    f.resetHits();
    const second=await f.ask(B);
    check('S2 工作区 '+code+' 未恢复时同工作区点名 B 不发送',[second.status>=400,f.seq()],[true,[]]);
  });
  await fixture('count', async f=>{
    await f.boot({waitEligible:2});
    f.on(h=>h.url.includes('count_tokens') ? rate : undefined);
    const count=await f.ask(V,{count:true});
    check('对照 计数只发一次',[count.status,f.seq()],[429,['go/'+A]]);
    f.resetHits();
    const r=await f.ask(V);
    check('C1 计数端点 429 不应改变生成路由',[r.status,f.seq()],[200,['go/'+A]]);
  });
  await fixture('key', async f=>{
    const k1='go-key-0001', k2='go-key-0002';
    f.setKeys({go:[{key:k1,group:'a',account:'ws1'},{key:k2,group:'a',account:'ws2'}]});
    f.setCatalogByAuth({
      ['Bearer '+k1]:{status:200,data:[publicFree(A)]},
      ['Bearer '+k2]:{status:200,data:[publicFree(A,{countTokens:false})]}
    });
    await f.boot({waitEligible:1});
    await f.refresh();
    for(const model of [A,V]){
      f.resetHits();
      let successful=0;
      for(let i=0;i<12;i++) if((await f.ask(model,{count:true})).status===200) successful++;
      check('C2 '+model+' 计数只允许已确认计数能力的 key',
        [successful,f.hits.length,f.hits.filter(h=>h.auth==='Bearer '+k2).length],[12,12,0]);
    }
  });
  // 直接使用生产 Transport，检查复用连接上已完成的连接事件是否仍被订阅。
  const {Transport}=await import(pathToFileURL(path.resolve('relay-hub/core/transport.mjs')).href);
  const {createServer}=await import('node:http');
  const {once}=await import('node:events');
  const server=createServer((req,res)=>{req.resume();res.end('ok')});
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  const t=new Transport({gzip:{level:0}});
  const ep=t.addEndpoint('local','http://127.0.0.1:'+server.address().port,1);
  try {
    const sockets=new Set();
    let sock;
    for(let i=0;i<100;i++){
      const {req,res}=await t.send(ep,{method:'POST',path:'/mock',headers:{},body:Buffer.from('{}')});
      sock=req.socket;
      sockets.add(sock);
      for await(const _chunk of res){}
    }
    const listeners=[sock.listenerCount('connect'),sock.listenerCount('secureConnect')];
    console.log('socket 数、connect 和 secureConnect 监听器数',sockets.size,...listeners);
    check('L1 单条复用连接的连接事件监听器数量不持续增长',
      [sockets.size,listeners.every(n=>n<5)],[1,true]);
  } finally { ep.agent.destroy(); server.close(); }
  console.log({pass,fail});
  if(fail)process.exitCode=1;
} catch(e) { console.error(e); process.exitCode=2; }
```
<!-- END-19B-REPRO -->

</details>
