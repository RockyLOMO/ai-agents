# relay-hub · 19d 免费路由修复与验收计划

2026-12-20 · v1.0 · main · 待实施 · 候选 BUILD 拟用 2026-12-19d

**发布建议**　保留现有普通路由，免费池保持关闭。优先堵住两个会把用户正文送到错误渠道的入口，再处理免费资格、工作区限制、错误分类和计数副作用。本文仅提交计划与复现脚本，未修改生产代码、启用免费池、核验真实账号或操作部署。

## 1. 已核实的基线

- [main 634637f](https://github.com/RockyLOMO/ai-agents/commit/634637f1ede14c1b885d0f667a66be6fce172428) 是部署记录提交，记录的实现提交为 69bb658。19c 入口 363388 字节，SHA-256 前缀 `5E32C1DEBE5ED165`。入口与 9 个 core 文件匹配 [19c 构建清单](../.ai-agents/relay-hub/builds/relay-retry-proxy.2026-12-19c/manifest.json)。
- [交接记录](../.ai-agents/handoff.md) 记载 2026-12-20 12:34 已在 AnZhi-PC 部署 19c，`go_free.enabled=false`，原 A-32 尚未验证。[README](../relay-hub/README.md) 开头与 19c 小节仍有相互矛盾的上线描述。上线前须读取当时的进程版本和开关，不能依据历史记录判断实时状态。
- 在 Node v24.24.0、Linux、独立假上游中，前两轮附录 19/19、17/17 通过。test_go_free 143、test_resources 159、test_model_switch 131、test_release_routing 389 通过。test_routing_core 因缺少 pwsh 在 J9 失败，临时副本仅排除 J9 后其余 581 项通过。复用一条连接 100 次，connect 和 secureConnect 残留均为 0。
- 本次新增附录 **24 项，7 项通过、17 项失败，退出码 1**。17 个失败断言归为 6 个问题。探针、价格字段、错误正文与历史消息均为本地模拟输入，未证实生产发生过错投或扣费。

### 1.1 不得改变的用户行为

1. 客户端指定 `go-free` 时，安全点按已验证候选的 40/25/15/20 评分由高到低选择。具体免费 ID 锁定真实模型及 OpenCode Go 渠道，不能跨 ID。普通模型未命中免费身份时保留现有快路径。
2. 外层配置 `"glm-5.4": ["go-free","kimi-k3"]` 时，GLM 仅在父条件满足后进入虚拟段。A 明确模型级限流可试 B。B 成功立即结束，工具回合继续使用 B。仅允许的模型级可恢复错误耗尽时才回外层 Kimi。没有配置 Kimi 不得添加。安全点可按现有规则回 GLM。
3. 保留 session-sticky、夜间硬约束、高峰规则、手动强制、历史兼容、原有工具调用和思考字段。保留用户已同意训练的设置，仍检查实际账号、地区与价格。维持 `subscription_fallback=null` 默认值与 B-02 余额门禁。嵌套、点名、计数均禁止套餐末级。禁止自动改客户端配置或添加第三方运行依赖。
4. 生成请求共享一次重试预算，默认总发送 12 次、重试 120000 ms，不在内外层重置。明确的独立凭证 401 仍只允许同一真实模型再换一把合格 key。计数最多发一次。响应已提交、正文送达不明、客户端取消、工作区明确拒绝均不得重放。

继承 [原计划](./2026-12-19-relay-hub-go-free-routing-plan.md)、[19b 计划](./2026-12-19-relay-hub-go-free-19b-review-fix-plan.md) 与 [19c 计划](./2026-12-20-relay-hub-go-free-19c-fix-plan.md)。本文编号独立，涉及嵌套计数、证据冲突和探针错误的更具体规则以本文为准。以下接口、错误原因和实现方法为拟定修复契约，行号以 634637f 为准。

### 1.2 必修项与测试追踪

| 需求 | 优先级 | 19c 的可观察结果 | 任务 | 附录与正式回归 |
| --- | --- | --- | --- | --- |
| R-01 | P0-01 | GLM 经免费段绑定 B，计数连同 4 条模拟历史送往 main/B。目录 403、清空或受限时仍发送 | T-01 | A-01～10、C-01 |
| R-02 | P0-02 | 无后缀 ID 明确 go.free=true，缺价或用量异常时点名落入主站 | T-02 | A-11～13、C-02 |
| R-03 | P1-01 | 明确 go.free=false 或价格叶子为空对象的 A 仍被探测并选为首选 | T-03 | A-14～15、C-03 |
| R-04 | P1-02 | A 的探针收到工作区 403/429，继续探 B 并给同工作区 B 发送业务请求 | T-04 | A-16～17、C-04 |
| R-05 | P1-03 | 错误范围冲突、未知限流、政策拒绝和端点 404 仍切 B | T-05 | A-19～24、C-05 |
| R-06 | P1-04 | 点名未验证的 A 计数，虽然本地返回 503，后台仍多发工具探针 | T-06 | A-18、C-06 |

定位缩写如下。E = [relay-retry-proxy.mjs](../relay-hub/relay-retry-proxy.mjs)，F = [go-free-pool.mjs](../relay-hub/core/go-free-pool.mjs)，M = [model-router.mjs](../relay-hub/core/model-router.mjs)，U = [provider-router.mjs](../relay-hub/core/provider-router.mjs)，P = [provider-adapter.mjs](../relay-hub/core/provider-adapter.mjs)，S = [.ai-agents/relay-hub/scripts](../.ai-agents/relay-hub/scripts/)。所有新增测试编号加 `19d-` 前缀，保留前代断言。

## 2. 先封住渠道错投

### T-01　同一会话的计数沿用已确认的免费目标

**定位**　M.resolveIntent、evaluate（487～565）、providersOf（125），U.levels（12～27），E.decide、plan、pooledFor、activate、admitted、计数收尾（939、1032、1132、1159、1200、1586、1657），F.nestedFreeStatus、buildFreeSegment、admitAttempt。

**原因**　M 在嵌套绑定分支使用 `!ctx.count`。计数保留了真实模型名 B，却丢失了动态免费路由上下文。U.levels 对动态 ID 查静态 providersOf，未注册模型默认落到 primary。把 B 加到静态注册表会掩盖资格失效问题，也会制造身份冲突。

1. **识别绑定。** 用合法 CLI 会话与原始 requested 查现有 binding。`via=go-free`、`providerId=opencode`、真实 model、parentIntent、可信状态及当前父链引用共同决定能否沿用。已知该绑定来自免费段时，先进入专属校验，失效必须本地拒绝，不能先丢弃来源再把 B 当普通 ID。原本从未绑定免费段的 GLM 计数维持普通路径。
2. **分离计数和生成。** 在 M 的约束评估之后、普通意图生成之前，拟增加明确的嵌套计数结果，包含 requested、parentIntent、actualId、providerId、原 binding 与 count=true。计数不依赖历史是否安全，不触发新一轮父链选择。保留生成时非安全点续接及安全点回 GLM 的原逻辑。禁止只删除 `!ctx.count`，否则仍可能沿用生成分支的统计、副作用和不完整的资格复核。
3. **固定真实 ID。** E 对嵌套计数、直接 V 的已有绑定计数、点名计数复用 F 中拟提取的只读选择函数。传入 `requiredId` 时仅接受该 ID，缺失时禁止回退到 ordered[0]。只有未绑定的直接 V 才可取当前首选，不能为找到支持计数的模型跳到次选。不得展开外层、调用常规 providersOf(B)、转 A/Kimi 或调用自身 HTTP。
4. **逐 key 最终准入。** 取当前真实 ID 在最新快照中仍有效、同渠道、已通过探针且 `caps.count_tokens === true` 的 key，复用原合格粘性优先策略。先查是否允许使用专用渠道，再查当前 workspace、价格、有效期、deny、generation、夜间准入。排队、异步压缩和重新规划后都要复核。已选 key 失效不再临时换模型或发第二次。沿用原 URL、查询参数、用户历史与工具字段，仅按 wire ID 改 model。成功透传 input_tokens。
5. **增加最后一道检查。** E 在普通 U.levels 之前检查决策来源。普通候选若携带来自免费绑定的实际 ID 且没有受验证的 Go 目标，直接本地拒绝并记录脱敏原因。不要修改全局 providersOf 的未知模型默认行为。凡计数都不得写 entered/succeeded/exhausted、更新会话绑定、刷新活跃时间或占用半开恢复令牌。结合 T-06 处理未验证分支。

| 已确认嵌套绑定 B 后的计数条件 | 预期结果 | 允许发送 |
| --- | --- | --- |
| B 合格且有计数能力 | 200，真实请求为 `/v1/messages/count_tokens?beta=true` 对应的 Go 路径 | 仅 Go/B 一次，正文保留全部 4 条历史 |
| B 仍可生成，所有合格 key 均未确认计数能力 | 501 count-tokens | 0 |
| 未获专用渠道授权、工作区拒绝、deny 或身份冲突 | 未授权 401，其余 403 | 0 |
| 工作区或模型冷却 | 429，附剩余秒数，向上取整且至少 1 秒 | 0 |
| 目录撤权、空表、过期、父链已移除或功能关闭 | 503，保留 catalog、disabled 或拟增 binding-unavailable 原因 | 0 |
| 已向 B 发出计数，返回 401/429/5xx 或断连 | 透传已有完整错误，断连未提交时 502，按 T-06 处理权限 | 追加 0 次 |

普通安全点生成已确认回 GLM 后，下一次计数应跟随最新 GLM 绑定。对同会话中直接 V、点名 B 和 GLM 三个 requested 分别保存和读取，不互相覆盖。

### T-02　无后缀模型的身份保护独立于价格证明

**定位**　F.classifyGoRequest（77）、normalizeModel（280～325）、classifyRequest（962）、_processKeyCatalog（1350）、_recomputeEvidence、_collectCurrent、_flushPendingState、_loadState。

- 现状 `flagFree` 同时要求 priceZero、usageFreeNull 和 `go.free===true`，_processKeyCatalog 又只把 freeEvidence 写入历史。拟以独立的 protectedIdentity 表达“不能交给主站”，将可发送资格继续交由严格的 normalizeModel 和最终准入决定。
- 只对通过 ID 语法校验的模型归一大小写，剥一次 `opencode_go/` 或 `opencode-go/`。保留逻辑名保留字校验。身份保护来源包含 `-free`、官方活动 ID、显式布尔 `go.free=true`、pinned_ids、历史 knownFreeIds 和已有冲突保护。价格缺失、收费、用量异常、地区限制、deny、探针失败均不能消除已识别身份。仅有零价、字符串 "true" 或普通目录成员关系不新增免费身份。
- 第一次解析到受保护 ID 后立即加入内存拦截集合，无需等整批目录结束。沿用 v1 状态、4096 个历史 ID 上限和原子写入队列。写失败、损坏或超限时保留保护并拒绝新增调用，告警且不得驱逐旧 ID。后续合法写盘并重新核验前禁止探针和业务放行。热关闭、改价、同端口正常重启后仍拒绝回落主站。
- 已知身份与付费或静态定义冲突只隔离这个 ID。避免用全量 unavailable 构建保护集。明确免费但缺价、用量异常的已知 ID 按 403 和具体原因拒绝。普通 GLM、Kimi、Flash、M4 不能因出现在混合目录而受阻。首次目录返回前，未在历史、配置或命名中留下线索的陌生无后缀 ID 无法从名称判断，需提前保护的 ID 继续通过 pinned_ids 声明。

## 3. 收紧准入、错误处理和计数副作用

### T-03　显式否定与无效价格必须拒绝

**定位**　F.inspectPricing、checkNode、inspectMonthlyUsage、normalizeModel、metaSig、_processKeyCatalog、_liveProbeRec、_probeOne、admitAttempt。依赖 T-02。

1. `go.free===false` 的否定优先于官方活动表、`-free` 后缀及本地 tier。即使输入输出为 0、monthly_usage 为 null 也要拒绝此 key×ID，标记拟增原因 explicit-not-free。若另一个 key 对同 ID 明确免费，按现有相互矛盾的收费证据规则隔离该 ID。显式 false 本身不把普通付费 ID 变成免费身份。字段缺失继续允许已有后缀或官方活动证据，字段存在但类型不合法则标记未核实。
2. 递归校验必须区分金额叶子与容器。所有名为 price 的金额叶子只接受有限数值 0，正值为 paid，负数、null、布尔、字符串、对象和数组为 unverified-price。缓存 read、write 等允许现有合法数值简写或已识别非空结构。显式给出的计价对象或阶梯数组必须有可识别的金额，空对象、空数组、仅含元数据、未知分支、超深结构均拒绝。不能通过空循环默认返回成功。保留已知 threshold 等非金额元数据和输入、输出双零价检查。
3. 自动准入仍要求认证目录显式 `go.monthly_usage === null`，`∞` 单独标为未核验。任一否定证据阻止排名、探测、点名与计数。已发布候选从合法变成冲突时先撤旧资格、取消未发探针和清除旧缓存，再发布视图。过时 GET、在途探针和排队请求均不能恢复资格。恢复时必须新目录通过并重新探测。其余候选如 B 仍可正常服务，不能因 A 拒绝而清空全池。

### T-04　让工具探针服从工作区限制

**定位**　F._runProbeRound（1557）、_probeOne（1645～1781）、recordWorkspaceLimit、recordWorkspaceForbidden、peekWorkspaceLimit、claimWorkspaceLimit、_revokeKey、refreshCatalog、summary。依赖 T-05 的统一分类。

19c 的探针非 200 分支只保存 http 状态并结束响应，随后把 429 记为模型冷却 60 秒，工作区状态未更新。改为以下流程。

1. 从探针响应读取真实 status、两种 scope 头、Retry-After 和有界错误摘要。复用 E 的 transport.readAll、decodeBody 与 P.classifyGoFailure。错误体上限沿用 ERR_MAX=65536 字节，沿用原绝对超时与取消信号。头部已明确工作区 403/429 时立即阻止同范围下一笔发送，不能等错误体完成或因错误体损坏而丢失限制。每次失败只应用一次状态变更，不能重复计时。错误体与凭证不写盘。
2. 工作区 429 在下一候选出队前写入现有 wsLimits，按 provider+account 隔离，未知工作区沿用实例未标识组，global 覆盖所有免费工作区。有效 Retry-After 秒数或 HTTP 日期优先，缺失 60 秒，最小 1 秒，多次取较晚截止。同范围暂停探针、生成和计数。到期仍复用统一单飞恢复，工具探针与业务不得各抢到一次机会，计数不参与恢复。成功只允许当前代持有者清除限制。
3. 工作区 403 同步撤销范围内 key 资格、旧代探针和待探队列，递增代次并重新发布。仅拒绝后新发的认证目录请求成功，再由该 key×ID 新探针通过，才恢复相应组合。拒绝前已发的 GET、探针或成功响应不得清理新限制。目录读取继续按原有节流执行。入口能区分工作区 403 与单 key 目录拒绝。
4. 只在模型级失败时更新该模型健康。明确凭证失效 401 撤销对应 key。政策拒绝、端点错误、送达不明不写成模型级熔断。探针结束仍释放流、定时器和令牌。探针成功不能冒充用户生成成功。保留默认 6 小时刷新、每日 UTC 24 次探针额度、最小间隔 2 秒、探针缓存最长 24 小时。因限制而跳过的未发探针不能额外消耗预算。
5. 同一轮剩余队列在发送前逐一复核。A 属于 ws1 且明确被限，ws1 的 B 业务与探针均为 0。独立 ws2 仍按自身资格和探针预算服务。若限制来自真实业务，当前请求必须停链，不能靠换工作区绕过。看板只展示聚合原因、受限数量与剩余时间。

### T-05　只对有充分模型级证据的失败继续尝试

**定位**　P.classifyGoFailure（118～181）、GO_MODEL_429_RE（111）、GO_MODEL_403_RE、GO_POLICY_RE、GO_EXACT_503_CODES，E 分类、记录与停链分支（1630 起），F 的探针错误分支。复用结构化 kind、scope、wideScope、stopChain、retryModel、revoke、healthSample 和 evidenceSource，不再通过不同分支重复猜测同一错误。

优先处理已提交、取消、截断和不可重放的传输事实。完整响应分别判断“是否允许重新提交”和“是否必须撤权或冷却”。两项可以同时成立，例如响应体损坏时禁止重放，可信工作区限制头仍要生效。以下表格为 19d 处理顺序。

| 优先 | 判断与模拟输入 | 拟定行为 |
| --- | --- | --- |
| 1 | 政策、安全或审核拒绝，例如 429 `model blocked by policy` | terminal-client，保留原状态，禁止换模型，不计模型健康。若另有明确工作区限制头，记录范围限制 |
| 2 | 两种 scope 头或可信错误字段明确 workspace、account、global，或正文明确 workspace access denied、workspace quota exhausted | 更广的拒绝证据优先于 model 头、model_busy 码。403 写工作区拒绝，429 写工作区限流。503 混合配额信息保留 503 并停止，不因含 busy 自动重放，不虚构 403 或永久封禁 |
| 3 | 401 独立凭证失效，或 403 明确仅模型权限、404 明确目标模型退役 | 保留有明确证据的原行为。401 只按原上限，计数禁止替补。模型专属 403/404 仅撤对应资格，逻辑池可继续，点名直接结束 |
| 4 | 404 `endpoint not found`、普通路由不存在、空白或含糊 404 | 原状态停链，不标记模型退役，不触发撤模刷新，不发 B/Kimi |
| 5 | 429 明确模型限流，且无更宽或政策冲突 | 保留明确 model 范围、精确 model_rate_limit 等现有已验证码或明确的模型限流短语。不得只匹配单词 model。`Too many requests. Please retry the model later.` 按未知 429 保守停链并沿用工作区等待规则 |
| 6 | 503 只有完整、独立的 model busy、overloaded 或受认可的模型过载码 | 无政策、范围、送达不明冲突时才允许逻辑池转下一 ID。保留原 15～300 秒退避及测试 U7g/U7h |
| 7 | 500、502、504、模糊 503、无法解释的其它错误 | 复用 delivery-unknown 或 terminal-client，结束当前请求，禁止追加发送。保留 19c 对写后断开、SSE 和非流半截的保护 |

判断使用独立的错误码、类型、消息与两种范围头，不从回显的请求体或 HTML 中提取模型级重试许可。状态不明时禁止自动切换。保留 U7d 的模型地区拒绝与 U7f 的 `model not found` 正例。E 对 stopChain 必须终止整个外层，不得先标记为免费段耗尽再进入 Kimi。给客户端的错误体和头沿用已有有界、脱敏规则。

### T-06　计数只能读取资格，不能安排工具探针

**定位**　F.buildFreeSegment 的 pinned 未核验分支（2118～2121）、enqueuePinnedProbe、_runProbeRound、admitAttempt，E 计数的计划、确认与错误收尾。与 T-01 共用只读路径。

- 在任何排队探测、补位或更新健康之前区分 count。缺少有效探针时计数返回 503 go-free-unverified，不调用 enqueuePinnedProbe。已验证模型缺少计数能力仍为 501。已确认目录撤权、禁用、deny、冷却按 T-01 优先处理。
- 计数不创建、触发或提前执行后台刷新，不变更手动队列、探测预算、最近探针时间、排名、TTL、生成冷却、切换标记、会话绑定和生成统计。已排定的独立周期任务照常运行。真实计数返回明确的凭证或工作区拒绝时仍按 T-04/T-05 收紧权限，普通计数错误不得污染生成健康。
- 保留点名生成遇未验证项时原有受控探测。正式用例冻结周期时钟，先记录队列与预算，在计数完成及异步任务排空后分别比较。禁止只凭 HTTP 503 判通过。

## 4. 验收协议

### 4.1 独立复现命令

Node 24，从 ai-agents 仓库根目录运行。脚本动态加载当前工作树的 S/lib/go-free-19b-kit.mjs、S/lib/relay-test-kit.mjs 与代理代码，使用随机端口、假时钟和临时目录。分别在 634637f 与修复后的工作树执行。基线不含本文时把 $plan 指向本文的绝对路径即可。脚本写入唯一临时文件，退出后删除。LF 文本 SHA-256 在提取命令中强制核对。

```powershell
$plan = './docs/2026-12-20-relay-hub-go-free-19d-fix-plan.md'
$repro = Join-Path ([IO.Path]::GetTempPath()) ("relay19d-" + [guid]::NewGuid() + ".mjs")
node -e "const fs=require('node:fs'),s=fs.readFileSync(process.argv[1],'utf8').replaceAll('\r',''),a=s.split('<!-- BEGIN-19C-REPRO -->').at(-1).split('<!-- END-19C-REPRO -->')[0].split('\n'),b=a.slice(2,-2).join('\n')+'\n';if(require('node:crypto').createHash('sha256').update(b).digest('hex')!=='28e8acc97ebfdab1dd0a1ab6bc67a1124576b30b6501fb342f9621a2bc6bfbfc')throw Error('script hash mismatch');fs.writeFileSync(process.argv[2],b,{flag:'wx'})" $plan $repro
if ($LASTEXITCODE -ne 0) { throw 'extract failed' }
try {
  node --trace-warnings $repro
  $result = $LASTEXITCODE
  Write-Output "review exit=$result"
} finally {
  Remove-Item -LiteralPath $repro
}
```

A 对应 alpha-free，B 对应 bravo-free，V 对应 go-free，GLM 对应 glm-5.4。main 与 go 均为本机假上游。每个嵌套场景先验证 GLM 配额耗尽 → A 模型级 429 → B 成功，再使用同一会话和 LOOP_OPEN 历史。A-01～10 每两行共用一个场景，先计数再生成。A-19～24 均由 GLM 进入 A。下表按脚本输出顺序编号。

| 断言 | 输入 | 19c 实测 | 19d 必须结果 |
| --- | --- | --- | --- |
| A-01 | B 已确认计数能力 | main/B，200 | 仅 go/B 一次，200 |
| A-02 | A-01 后继续生成 | 通过 | 仅 go/B，200 |
| A-03 | B 未声明计数能力 | main/B，200 | 501，0 次 |
| A-04 | A-03 后继续生成 | 通过 | 仅 go/B，200 |
| A-05 | 绑定后目录 403 | main/B，200 | 503，0 次 |
| A-06 | A-05 后继续生成 | 通过 | 本地拒绝，0 次 |
| A-07 | 绑定后目录清空 | main/B，200 | 503，0 次 |
| A-08 | A-07 后继续生成 | 通过 | 本地拒绝，0 次 |
| A-09 | 同工作区 429，等待 90 秒 | main/B，200 | 429，0 次，保留等待值 |
| A-10 | A-09 后继续生成 | 通过 | 本地拒绝，0 次 |
| A-11 | demo-nosuffix 明确免费，缺 cost | main 收正文 | 403，主站与 Go 均 0 次 |
| A-12 | 同 ID 的 monthly_usage 为 {"go":10} | main 收正文 | 403，主站与 Go 均 0 次 |
| A-13 | 同 ID 恢复合法零价及 null 用量 | 通过 | 仅 go/demo-nosuffix，200 |
| A-14 | A 后缀为 -free，go.free=false | 探 A、发 A | 不探 A，仅发 B |
| A-15 | A 的 cost.text.input.cache.read.price 为 {} | 探 A、发 A | 不探 A，仅发 B |
| A-16 | A 探针 workspace 403 | 探 A、探 B、发 B | 仅探 A，业务 0 次，403 |
| A-17 | A 探针 workspace 429 | 探 A、探 B、发 B | 仅探 A，业务 0 次，429 |
| A-18 | A 探针失败后点名 A 计数 | 503 仍新增探针 | 503，新增探针与业务均 0 |
| A-19 | A 返回明确 503 model busy | 通过 | GLM→A→B，200 |
| A-20 | A 返回 503，model_busy 与 workspace quota exhausted 并存 | 再发 B，200 | 503，仅 GLM→A |
| A-21 | A 返回 429，消息含 model 但未说明模型级 | 再发 B，200 | 429，仅 GLM→A |
| A-22 | A 返回 403，模型范围头与工作区拒绝正文冲突 | 再发 B，200 | 403，仅 GLM→A |
| A-23 | A 返回 429，消息为 model blocked by policy | 再发 B，200 | 原错误停链，仅 GLM→A |
| A-24 | A 返回 404 endpoint not found | 再发 B，200 | 404，仅 GLM→A，不撤模型 |

基线预期 7/24、exit=1。候选必须 24/24、exit=0，启动失败、断言不足、exit=2 不计入业务结果。附录为冻结的复现样本，部分用例只检查拒绝和发送次数。正式测试应增加下列精确断言，不能仅靠附录通过判断完成。

### 4.2 固化进仓库的回归

复用 S/lib/go-free-19b-kit.mjs 与 S/lib/relay-test-kit.mjs，按需给假上游增加带响应头的探针、受控阻塞和请求完成信号。下面文件均相对 S。使用假时钟、明确屏障和独立状态目录，输出匿名 key 序号、测试模型、路径、计数差值，禁止输出真实口令、凭证或请求历史。

| 用例 | 测试落点 | 必须验证 |
| --- | --- | --- |
| C-01 | test_model_switch.mjs、test_sessions.mjs、test_release_routing.mjs | 固化 A-01～10。另测无历史计数、父链移除、禁用、重启恢复、夜间截止、排队后撤权、同 ID 两 key 仅一把可计数。断言实际 provider、URL、wire ID、4 条假消息完整且只到许可渠道。会话与生成统计前后相同，安全点生成能回 GLM |
| C-02 | test_go_free.mjs、test_persist.mjs | 固化 A-11～13。增加两种 Go 前缀、大小写、冷启动首次目录、热改价、落盘失败后重试、同端口关闭重启和静态冲突。无资格时主站、Go、探针均 0。混合目录下四个普通模型均仍按原渠道成功 |
| C-03 | test_routing_core.mjs、test_go_free.mjs | 固化 A-14～15。补官方活动 ID 显式 false、字符串 false、空数组、仅元数据、合法缓存简写 0、合法阶梯零价、缺可选字段。新目录变更时挂住旧探针及已排队请求，释放后 A 新增发送 0，恢复须新探针 |
| C-04 | test_go_free.mjs、test_resources.mjs、test_sessions.mjs | 固化 A-16～17。同工作区 2 把 key、独立 ws2 和 global 分别验证。90 秒限制测 0、89999、90000 ms，恢复时挂住第一笔并发 20 次，探针与业务合计在途不超过 1，重复 20 轮。403 前启动的旧 GET 不能解封。验证无探针预算误扣、无计时器或并发槽泄漏 |
| C-05 | test_routing_core.mjs、test_release_routing.mjs | 固化 A-19～24。交叉直调 V、点名 A、GLM 嵌套，补明确模型退役、模型区域拒绝、冲突 scope 头、政策优先、截断响应、HTML 和 504。校验分类、重试标志、健康样本、撤模次数、父链终点和实际发送数。所有停链项 B、Kimi、套餐命中均 0 |
| C-06 | test_go_free.mjs、test_resources.mjs | 固化 A-18。一次点名计数和 20 个并发计数各测，起止比对业务、探针、排队、刷新、预算、冷却、会话与统计。无副作用。再发点名生成，仍能按原受控机制排入探测，全局日限不突破 |

## 5. 交给实施者的提示词

> 在 RockyLOMO/ai-agents 的 main 工作树核对 634637f 之后的变更，按本文 T-01～06 实施 19d。先运行第 4.1 节并保存基线，再将 C-01～06 固化到已有套件。先处理嵌套计数和无后缀身份保护，随后修正免费资格、统一错误分类和工作区限制，完成只读计数收尾。禁止用新增静态模型、关闭校验、放宽断言或屏蔽告警解决失败。确保计数绝不把动态 Go 模型名和用户历史发往主站，点名锁定，只有逻辑节点允许跨免费模型。保留普通路由快路径、夜间约束、工具回合续接和原有重试预算。完成模拟回归、性能比较、构建快照和文档核对，列出每项修改、验证命令、实际结果、未验证项及发布建议。保持 go_free.enabled 默认 false，不用真实账号、不操作线上。

### 5.1 执行批次

| 顺序 | 实施动作及依赖 | 进入下一阶段的条件 |
| --- | --- | --- |
| 0 | 只读核对版本和部署记录，使用独立工作树与假上游冻结复现 | 失败符合第 4 节。若上游已有修复，逐项记录差异，保留回归 |
| 1 | T-01 与 T-02 分别处理路由和身份，可分开准备。F 的选择、资格和发布路径串行合并 | A-01～13 与 C-01、C-02 通过 |
| 2 | T-02 后做 T-03，T-01 后做 T-06。T-05 可以独立准备纯分类测试，先落 T-05 再接 T-04 | A-14～24 与 C-03～06 通过，所有错误的发送目的地符合预期 |
| 3 | 整合 E 与 F 的最终准入、清理和统计，再做全套验证 | 三轮附录合计 60/60，新增用例、全套、性能及模板均达标 |
| 4 | 生成唯一候选快照，同步文档，记录真实资格与发布状态 | 仅完成模拟验证时标为候选，不能标记已启用或线上核验通过 |

### 5.2 回归命令与量化门槛

先从仓库根按 19b、19c 与本文的附录提取命令依次执行，分别要求 19/19、17/17、24/24。随后在具备 Node 24、PowerShell 7、Windows PowerShell 5.1 和兼容 `:modal` 的 Chrome 环境中，从仓库根串行执行下列命令。共享端口与性能敏感测试不并跑。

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

- **正确性**　定向 9 套与全量 16/16 退出 0。原有断言不减少，test_go_free 保留原 143 项、test_routing_core 保留原 582 项含 J9。监控子进程 stderr，MaxListenersExceededWarning 必须为 0。模板 SYNC、guardtest、四种本地镜像均 0 FAIL。任何首次失败记录原始结果、原因及重跑结果，无法核实的用例单列。
- **性能**　沿用 19b 计划第 6.2 节与原 A-31。17g、19d 关闭、19d 开启但未使用按 123、231、312 交错。每场景同机同 Node、1927 字节 JSON、预热 1000、并发 16、每轮 5000 请求 × 3 轮。按中位数比较，后两场相对 17g 的 P95 增量 ≤ max(1 ms, 基线 P95 × 5%)、CPU/请求增幅 ≤ 5%、存活堆增量 ≤ 8 MiB。另测 V 命中、GLM→A、GLM→A429→B 三场的真实路径与时延。六场同步目录和探针调用均 0。保存每轮 P50/P95/P99、RPS、CPU、堆和监听器数量。单连接复用 100 与 1000 次时连接事件监听器增量均 0。
- **快照与交接**　先确认 BUILD 和目标目录未被占用，若 19d 已存在则使用下一个唯一后缀，更新版本断言后再回归。通过后在 S 执行 `node snapshot_build.mjs`，核验入口与 9 个 core 文件逐项字节数和 SHA-256。17g、19a、19b、19c 历史快照不得改写。同步 relay-hub/README.md、.ai-agents/handoff.md 及 .ai-agents/relay-hub/ 下的 测试套件.md、模型能力核验.md、部署与回滚.md，消除 README 中 19c 仍未发布的过期表述。源码提交、mock 结果、真实账号资格、部署时间和线上开关分别记录。
- **启用与回滚**　当前不操作生产。获准上线前核对实时版本、开关、配置、凭据来源和端口状态备份。按原 A-32 先读认证目录与计费证据，仅对一个已获准的免费模型发送一次固定探针，核对用量明细，绝不发送用户代码。资格不明、空池或扣额均保持关闭。正式启用时依次确认普通模型、点名、V、嵌套生成及同会话计数。若出现错投、工作区限制失效、重复执行或异常计费，立即停发受影响请求，在入口拦截受保护 ID 与旧嵌套计数，关闭池并撤新增链引用。不能假定只关开关便能处理旧绑定。按现有部署与回滚流程恢复已核验稳定版本，保留 v1 身份保护文件，核验实际渠道及进程版本再恢复流量。

## 附录　review-go-free-19c.mjs

完整独立复现脚本。第 4.1 节命令可提取并校验，不需要另行下载。

<details>
<summary>展开 24 项断言</summary>

<!-- BEGIN-19C-REPRO -->
```js
// relay-hub 19c, main 634637f. Node 24, 在 ai-agents 仓库根目录执行 node review-go-free-19c.mjs。
// 使用仓库的本地假上游、假时钟和临时副本，无真实账号。exit 0 全绿，1 断言失败，2 夹具失败。
// 断言按“显式免费标记不允许串站、元数据冲突先隔离、工作区拒绝停链、计数只读”进行。
// 错误及目录全部为模拟边界输入，不能用于推断真实平台是否使用这些字段。
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
const loadKit = file => import(pathToFileURL(path.resolve('.ai-agents/relay-hub/scripts/lib', file)).href);
const {createGoFreeFixture, publicFree, catalogItem, GF_A:A, GF_B:B, GF_V:V, GF_GLM:G} = await loadKit('go-free-19b-kit.mjs');
const {sid, LOOP_OPEN, waitUntil} = await loadKit('relay-test-kit.mjs');
let passed = 0, failed = 0;
function check(name,actual,expected) {
  const ok = isDeepStrictEqual(actual,expected);
  if (ok) passed++; else failed++;
  console.log(ok?'PASS':'FAIL',name,JSON.stringify(actual),ok?'':'expected '+JSON.stringify(expected));
}
async function scenario(name,test) {
  const f=await createGoFreeFixture('review19c-'+name);
  try {
    f.setClock('12:00:00',19);
    f.setCatalog([publicFree(A),publicFree(B)]);
    await test(f);
  } finally { await f.close(); }
}
const quota={status:429,body:{error:{message:'[1308] quota exhausted'}}};
const model429={status:429,headers:{'x-ratelimit-scope':'model','retry-after':'10'},body:{error:{message:'model rate limit'}}};
const ws429={status:429,headers:{'x-ratelimit-scope':'workspace','retry-after':'90'},body:{error:{message:'workspace quota exceeded'}}};
const prefix=['main/'+G,'go/'+A];
try {
  for (const mode of ['verified','unverified','catalog403','empty','ws429']) {
    await scenario('nested-'+mode,async f=>{
      f.setCatalog([publicFree(A),publicFree(B,{countTokens:mode!=='unverified'})]);
      await f.boot({waitEligible:2});
      const session=sid();
      f.on(h=>h.model===G?quota:h.model===A?model429:undefined);
      const initial=await f.ask(G,{session});
      if(initial.status!==200 || !isDeepStrictEqual(f.seq(),[...prefix,'go/'+B])) throw Error('nested setup failed '+JSON.stringify(f.seq()));
      f.on(null);
      if (mode==='catalog403'||mode==='empty') {
        if(mode==='catalog403') f.catalogStatus=403; else f.setCatalog([]);
        await f.refresh();
      }
      if(mode==='ws429'){
        f.on(()=>ws429);
        if((await f.ask(B)).status!==429)throw Error('workspace setup failed');
        f.on(null);
      }
      f.resetHits();
      const messages=LOOP_OPEN;
      const cr=await f.ask(G,{session,messages,count:true});
      const countSeq=f.seq();
      if(mode==='verified')check('N-verified',[cr.status,countSeq],[200,['go/'+B]]);
      else if(mode==='unverified')check('N-unverified',[cr.status,countSeq],[501,[]]);
      else check('N-'+mode,[cr.status>=400,countSeq],[true,[]]);
      f.resetHits();
      const gr=await f.ask(G,{session,messages});
      if(mode==='verified'||mode==='unverified')check('control-cont-'+mode,[gr.status,f.seq()],[200,['go/'+B]]);
      else check('control-cont-'+mode,[gr.status>=400,f.seq()],[true,[]]);
    });
  }
  for(const kind of ['missing','usage','ok']) await scenario('identity-'+kind,async f=>{
    const id='demo-nosuffix';
    const item=catalogItem(id,{go:{free:true}});
    if(kind==='missing')delete item.cost;
    if(kind==='usage')item.go.monthly_usage={go:10};
    f.setCatalog([item,publicFree(B)]);
    await f.boot({waitEligible:kind==='ok'?2:1});
    const r=await f.ask(id);
    if(kind==='ok')check('control-nosuffix',[r.status,f.seq()],[200,['go/'+id]]);
    else check('identity-'+kind,[r.status>=400,f.seq()],[true,[]]);
  });
  for(const kind of ['free-false','empty-price']) await scenario(kind,async f=>{
    const item=publicFree(A);
    if(kind==='free-false')item.go.free=false;
    else item.cost.text.input.cache={read:{price:{}}};
    f.setCatalog([item,publicFree(B)]);
    await f.boot({waitEligible:1});
    const r=await f.ask(V);
    check('eligibility-'+kind,[f.probeHits.some(h=>h.model===A),r.status,f.seq()],[false,200,['go/'+B]]);
  });
  for(const code of [403,429]) await scenario('probe'+code,async f=>{
    f.probeBehavior=(p,{res})=>{
      if(p.model!==A)return;
      res.writeHead(code,{'x-error-scope':'workspace','x-ratelimit-scope':'workspace','retry-after':'90','content-type':'application/json'});
      res.end(JSON.stringify({error:{message:code===403?'workspace access denied':'workspace quota exhausted'}}));
      return null;
    };
    await f.boot();
    if(!await waitUntil(async()=>f.probeHits.length>0 && !(await f.health()).routing.goFree.refreshing))throw Error('probe not finished');
    const r=await f.ask(V);
    check('probe-'+code,[f.probeHits.map(h=>h.model),r.status>=400,f.seq()],[[A],true,[]]);
  });
  await scenario('count-probe',async f=>{
    f.probeBehavior=p=>p.model===A?{status:500}:undefined;
    await f.boot({waitEligible:1});
    f.resetHits();
    const r=await f.ask(A,{count:true});
    await delay(300);
    check('count-probe',[r.status>=400,f.probeHits.map(h=>h.model),f.seq()],[true,[],[]]);
  });
  for(const [label,error] of [
    ['busy503',{status:503,body:{error:{message:'model busy'}}}],
    ['mixed503',{status:503,body:{error:{code:'model_busy',message:'workspace quota exhausted'}}}],
    ['unknown429',{status:429,body:{error:{message:'Too many requests. Please retry the model later.'}}}],
    ['mixed403',{status:403,headers:{'x-error-scope':'model'},body:{error:{message:'workspace access denied'}}}],
    ['policy429',{status:429,body:{error:{message:'model blocked by policy'}}}],
    ['endpoint404',{status:404,body:{error:{message:'endpoint not found'}}}]
  ]) await scenario(label,async f=>{
    await f.boot({waitEligible:2});
    f.on(h=>h.model===G?quota:h.model===A?error:undefined);
    const r=await f.ask(G);
    if(label==='busy503')check('control-'+label,[r.status,f.seq()],[200,[...prefix,'go/'+B]]);
    else check(label,[r.status>=400,f.seq()],[true,prefix]);
  });
  console.log({passed,failed});if(failed)process.exitCode=1;
}catch(e){console.error(e);process.exitCode=2}
```
<!-- END-19C-REPRO -->

</details>
