# relay-hub · OpenCode Go 免费路由 19a 复查与 19b 修复计划

2026-12-19 · v1.0 · main · 待实施 · 建议候选版本 2026-12-19b

**发布判断**　暂缓启用 19a 免费池。认证目录同时列出套餐与免费模型时，普通 GLM、Kimi、Flash、M4 均可在入口被拒绝。这样连 GLM 的第一次请求都发不出去。另有工具请求被误拒、目录撤权后仍可发送两项阻断问题。先修三项 P0，再收齐七项 P1，完整回归后决定启用。

本次提交仅交付计划和文内复现脚本。依据 [19a 源码基线](https://github.com/RockyLOMO/ai-agents/commit/3642bd54f4d9eaae2be1e1c6f61655a286fe17ee) 与 [原实施计划](./2026-12-19-relay-hub-go-free-routing-plan.md)。本文 R、T、A、C 编号均为本次复查局部编号。提到原计划时显式标注。行号限于该基线，以函数名定位后续变更。

## 1. 修复后的使用约定

| 请求 | 首次选择 | 失败后的边界 |
| --- | --- | --- |
| `go-free` | 安全切换点从合格免费模型按已有 40/25/15/20 评分降序选择。工具循环保留合法绑定 | 只因可恢复的模型级错误按序尝试不同真实 ID。默认 `subscription_fallback=null`，不隐式转套餐或 new-api |
| `subq-savant-1.4-free` 或识别出的无后缀免费 ID | 锁定真实 ID 及 OpenCode Go 渠道 | 不换模型、不借主站。仅明确的独立凭证 401 可再选一把同模型已核验 key |
| `glm-5.4`，外层配置 `["go-free","kimi-k3"]` | 按原规则先走 GLM。只有父规则满足才展开免费池 | GLM 配额耗尽 → 免费 A 模型级 429 → 免费 B 成功即停。B 也耗尽才可按原外层条件进 Kimi。父链没写 Kimi 就不追加 |
| 其他普通请求 | 原路由、夜间截止、高峰规则、会话粘性及合法手动切换继续生效 | 混合目录不能改变普通模型分类。透传客户端不得借虚拟节点取得专用授权 |

保留用户已同意训练的选择，模拟用 `allow_training=true`。仍检查账号、地区、价格和当前开关。保留原计划 B-01 真实资格核验与 B-02 余额保护。免费功能关闭、价格冲突、权限拒绝、不可重放、预算用尽均不能触发付费末级。无需改客户端默认模型、写 opencode.json、加定时任务或另建配置开关。

## 2. 已验证的基线与修复清单

19a 入口 342169 字节，SHA-256 前 16 位 `698608CF2BEB75F0`。已核对入口和 9 个 core 模块与快照。提交者报告 Windows 16 套件通过。复查环境使用 Node v24.24.0、本地假 key、假时钟和假上游，附录脚本 **19 项断言，3 通过、16 失败，退出码 1**。失败合并为下列 10 个问题。目录字段为裁剪夹具，不能证明账号已获准或实际免费。真实环境与生产版本均待发布前核实。

缩写仅用于定位。E = [relay-retry-proxy.mjs](../relay-hub/relay-retry-proxy.mjs)，C = [relay-hub/core](../relay-hub/core/)，F = [go-free-pool.mjs](../relay-hub/core/go-free-pool.mjs)，S = [.ai-agents/relay-hub/scripts](../.ai-agents/relay-hub/scripts/)。下表各行均为本期必修。A 对应附录运行顺序，C 对应第 5 节新增测试。

| 需求 | 优先级 | 19a 复现事实 | 修复任务 | 验收 |
| --- | --- | --- | --- | --- |
| R-01 | P0-01 | 混合目录让四个普通模型全部 403，真实上游命中 0 次 | T-01 | A-01～04、C-01 |
| R-02 | P0-02 | 普通文本能通，工具和图片请求均 400，未发出 | T-02 | A-05～08、C-02 |
| R-03 | P0-03 | 目录 403 后状态已 blocked，虚拟与点名请求仍各发一次并返回 200 | T-03 | A-09～10、C-03 |
| R-04 | P1-01 | 上游收完整正文后断开，单次逻辑请求实际发出 3 次 | T-04 | A-12、C-04 |
| R-05 | P1-02 | 并发槽为 1，首请求 429 后排队的同 ID 仍发送 | T-05 | A-13、C-05 |
| R-06 | P1-03 | A 在 12:05 到期，12:06 点名仍有效的 B 却得到 503 | T-06 | A-11、C-06 |
| R-07 | P1-04 | Kimi 最终成功，recent 仍记免费、路径止于 B，池成功 1、耗尽 0 | T-07 | A-14～15、C-07 |
| R-08 | P1-05 | 同端口关闭后重启，已知无后缀免费 ID 被转到主站 200 | T-08 | A-16～17、C-08 |
| R-09 | P1-06 | A、B 分别限流 5、90 秒，首次响应提示 90 秒，立即再请求却提示 5 秒 | T-09 | A-18、C-09 |
| R-10 | P1-07 | 3 把已核验 key 都返回 401，实际发送 3 次 | T-10 | A-19、C-10 |

## 3. 先修目录、能力和授权

### T-01　拆开目录诊断、免费身份与发送资格

**位置**　F.classifyGoRequest、normalizeModel、_catalogIdsSet、refreshCatalog（74、182、587、935 附近），E 构造 GoFreePool、入口分类和请求体处理（526、864、1396 附近）。

1. 现有 `unavailable` 也进入身份集合，且 `staticCollision` 早于价格检查。将目录全量诊断与受保护免费 ID 索引分开。先纯解析身份、价格与免费证据，再判断静态冲突和服务资格。普通付费项、仅因静态注册被排除的行、缺价的普通行均不得凭目录成员关系进入免费索引或写入历史。
2. 分类顺序固定为精确逻辑名 → 已保护真实 ID → 已注册 Go 前缀 → 普通路由。受保护集合含 `knownFreeIds`、`pinned_ids`、`-free` 后缀及本代有独立免费证据的 ID。仅受保护身份与静态定义真正重名时隔离该 ID，返回 403 `go-free-collision`。跨 key 免费与收费证据相矛盾时同样隔离。历史免费改价继续保护，拒绝发送。`∞`、零价但无证据、人工点名本身均不授予发送资格。
3. 继续以不可变快照和配置数组引用缓存索引。普通未命中路径不建 Set、不扫描全表、不做同步 I/O。保留原请求名用于审计，已注册 `opencode_go/deepseek-v4.1-flash` 的转发正文按真实 wire ID 重写，即使当前目录没列出它。未知 Go 前缀目标 404，带前缀的逻辑名 400。校验压缩及非压缩正文。

### T-02　让目录能力、探针和请求校验使用同一份证据

**位置**　F.normalizeModel（194、224、227、251）、_publishMaps、_probeOne、buildFreeSegment、checkFinalAdmission，C/model-router.mjs 的 validateSwitch（218 附近）。复用原受控 `report_sum` SSE 校验和能力结构。

| 输入字段或证据 | 拟定归一规则 | 禁止推导 |
| --- | --- | --- |
| `capabilities.tools.supported`、原 `tool_call/tool_use` 布尔值或 supported | 三态合并，任一显式 false 拒绝。未知时同 key、同 ID、同签名的有效工具探针可补基础工具能力 | 不能由一把 key 的成功放行其他 key，不能覆盖 false |
| `modalities.input` | 小写精确匹配 image 及 image/png、image/jpeg、image/webp，保留已有显式视觉声明。显式禁用优先，已列格式按实际请求校验 | text、application/pdf、空列表、未知格式不构成图片证据 |
| `capabilities.tool_choice`、`api.responses.capabilities.tools.choice` | 保留端点来源。auto、none 仅表达对应模式，端点不同按已验证的协议映射收窄。缺省 tools 可走已确认的基础能力 | 不扩展成 any、指定 tool、并行工具、MCP、count_tokens 或 midloop_verified |

将归一后的能力、选择模式、MIME、限制和端点纳入 `metaSig`。签名变化先撤旧探针，再走原两阶段发布。按 key×ID 筛选本请求兼容集合，池、点名、会话恢复与发送前复核共用。保留完整历史校验，不删工具或图片降级。全不兼容时 400 `go-free-incompatible`，不得影响模型健康。

### T-03　认证拒绝立即撤权，恢复须重新核验

**位置**　F._activeKeys、_computeState、refreshCatalog（890、917、999）、_publishMaps、_probeOne、clearKeyEligibility、nestedFreeStatus、checkFinalAdmission。E 排队后及发送前复核。

1. 区分可刷新目录的 key 与可服务的 key。目录 401/403 到达即按 key 标记 `keyBlocked`，递增该 key 的资格代次，清旧记录、探针缓存及待探测任务，立即从可服务视图移除。禁止等全批刷新结束。全失败保旧快照的分支也必须执行这一撤销。只撤该 key 的免费资格，保留普通路由原鉴权逻辑。
2. 每次发布及异步回写比较配置 epoch、key 身份与资格代次。旧 GET、旧探针、旧会话绑定、排队中的旧目标均不能恢复资格。已经发送的请求不得重放，等待队列中的请求复核失败须释放资源。明确工作区级拒绝停止对应范围，不轮换凭证绕过。
3. 只有超时、网络或临时 5xx 才可沿用仍有效的旧记录，截止按 T-06。合法认证 200 空表或删除 ID 立即移除。拒绝后的合法目录只恢复探测资格，新探针通过后才进可服务集合。不得永久把受阻 key 排除在正常目录刷新之外。
4. 单 key 全拒绝时 health=blocked、eligibleCount=0、无 leader。虚拟和受影响点名统一返回 503 `go-free-catalog`，业务请求、计数、工具探针命中均为 0。区分空池与明确整组拒绝，后者进入嵌套段也须停止，不能借外层继续尝试。多 key 仅保留独立获准、有效且兼容的组合。
## 4. 修复发送、冷却、过期和记录

### T-04　把重放判断提前到真实发送边界

**位置**　E 的 admitted、transport.send 后记账、catch 中 NET_RETRYABLE（1417、1429、1663），C/transport.mjs 的 send（173 附近）。依赖 T-03 的最终准入。

- 当前 send 到收到响应头才 resolve，写后断开遗漏 `attemptedFreeIds`。拟给免费分支增加一次性的发送回调，最终准入通过且创建真实请求时、写正文之前登记实际 ID、key、sends 和 hadRealSend。准入预检可多次调用，不能在预检中直接记账。创建前因取消、压缩超额或准入失败只回收预留，不产生发送记录。
- 对每次尝试区分未创建、已创建且有确证未接通、可能已送达、已收到响应、已向下游提交。仅有确证未接通且尚未提交时允许逻辑池转下一个不同 ID。不能单凭错误码、`bytesWritten` 或未收到响应头判定。明确模型级 HTTP 错误继续按原计划第 5.3 节分类。点名不跨 ID。
- 写后断开、超时或送达状态不明，尚能响应时本地 502，已提交时关闭流。调用方取消、上传失败、SSE 开始或非流半截均不得进入通用网络重试、外层 Kimi 或套餐。一次请求共享 `t0`、总发送数、取消信号、内存账及访问记录。默认 `max_attempts=12`、`retry_budget_ms=120000`，保留首次发送语义。普通链重试维持现状。

### T-05　排队和异步压缩后再查冷却，半开只给一个请求

**位置**　E 的 claimCooling、排队、finish、admitted、错误分支（1362、1372、1421、1465～1474），F.claimCooling、releaseHalfOpen、recordSample、checkFinalAdmission。依赖 T-04。

- 预选和排队前只读。最后一次异步操作后，紧邻创建上游请求，在同一同步段复核账号、夜间、能力、价格、资格、预算及冷却，并取得半开所有权。用工作区和真实 ID 区分冷却，未知工作区沿用实例内同渠道同 ID 共享。凭证资格仍逐 key 校验。
- 冷却未到或已有半开持有者时不发送，点名回 429 并附等待秒数，逻辑池可选下一合格 ID。到期只发一个试请求，令牌绑定请求与冷却代次。相同持有者重复复核不自拒绝。失败先写新截止时间再唤醒队列，成功按已有有效响应边界清除冷却。旧请求迟到不能清掉新冷却。
- 资源清理与健康结果分开处理。成功、拒绝、异常、取消、流中断均幂等释放自己的令牌、并发槽、缓冲和计时器。取消不伪造成功。count_tokens、查看候选和健康页只读，不抢半开名额。

### T-06　每把 key 的每个模型独立到期

**位置**　F.refreshCatalog 中 earliestExpiry（867、966、992）、_publishMaps、_computeState、buildFreeSegment、nestedFreeStatus、summary、checkFinalAdmission。与 T-03 共用一个时间判定。

- `catalogUntil = 该 key 最近一次有效目录时间 + (refresh_minutes + 15) × 60000 ms`，默认 360+15 分钟。`usableUntil = min(catalogUntil, 模型 expiresAt 或 +∞, 成功探针时间 + 24h)`。缺成功探针不得准入。失败刷新不续期，显式撤权和删除立即生效。以 `now >= usableUntil` 判失效。
- 最早截止时间仅驱动重新计算，不能当作整池失效时间。每次读取按当前时刻筛选，定时器迟到也不能发过期项。只移除过期组合，重算候选、可用 key、leader 和 eligibleCount，不得让过期 A 连累 B，或让另一把 key 的新目录延长旧资格。并列排序沿用 compareRanked。

### T-07　分别结算免费段和整条请求

**位置**　E.activate、giveUp、选中目标、确认绑定与请求收尾（1143、1217、1341、1443、1459、1781），C/telemetry.mjs 的 noteAttempt，F.recordTrace。依赖 T-04、T-05。

1. 免费段进入时保存父意图、父失败条件及路径位置。离开时只结算一次。真实免费响应达到确认边界记 succeeded，尝试后全因可恢复错误用尽记 exhausted，跳过、权限阻断、预算耗尽、取消各记原有对应原因，不能推算成成功。点名不增加逻辑池成功数。
2. 实际发出时追加真实目标，离开池后继续追加外层目标。每次改选重置旧 billing 和实际渠道。最终 billing 取最终目标的可证实分类，未知沿用未知值。保留 requested、parentIntent、viaNode 与中间失败原因，不能把“曾进入免费池”当作免费账单。recent、tele、路径和会话绑定必须指向同一次请求。
3. 验收例中路径按顺序含 `glm-5.4 → go-free → bravo-free → kimi-k3`，最终 actual 为 kimi-k3，billing 非 free，池计数增量 succeeded=0、exhausted=1，整条请求成功 1 次。若 B 成功则不发 Kimi，池增量 1、0。工具回合只续接仍获准的实际绑定，安全点再评估 GLM，三个 requested 的状态隔离。

### T-08　关闭功能和进程重启仍保护曾识别的免费 ID

**位置**　F._loadState、_persistState、start、onConfigChange、refreshCatalog（534、563、629、653、949），E 入口分类。依赖 T-01。

- 状态根目录沿用 E 的 goStateBase，优先取 PERSIST.file 所在目录，否则取 cfgPath 所在目录。相同根目录和端口始终读取已有 `go-free-<port>/go-free-state.v1.json`，先校验完整 v1 再一次性载入。关闭时仅保留身份保护，禁止发现、探针、恢复可发快照及无谓写盘。缺文件且功能关闭时不新建。关闭后逻辑名和受保护 ID 均回 503，普通请求照常，外层可按配置跳过关闭的节点。
- 切换状态根目录时先迁移并验证原文件。保留版本、`knownFreeIds`、`probeDayUtc`、`probeUsed`、4096 个历史 ID 上限和 UTC 日预算。新 ID 先进入待保护集合，串行原子落盘成功后才能发布。写失败必须继续拦截、下轮重试持久化，不能因内存中已有 ID 就跳过写盘放行。热关闭或切换 key 时旧回调不得恢复候选。
- 已有文件损坏或不可读时明确告警，禁止静默覆盖与新增放行。建议仅在损坏期间拒绝无法判明身份的未知模型，避免无后缀 ID 透传。已明确注册的普通模型保持可用。恢复已验证备份后重启复核。首次安装无历史与历史文件被删除无法自动区分，运维须保留状态备份。不得落盘 key、正文或完整目录。

### T-09　全模型 429 返回最早可恢复时间

**位置**　E.giveUp（1231 附近）、免费错误分支，C/provider-adapter.mjs 的 classifyGoFailure、F.buildFreeSegment（1540 附近）。依赖 T-05、T-06。

按工作区和实际 ID 记录绝对截止毫秒。单项按现有规则解析 Retry-After 秒数或 HTTP 日期，缺失回退 60 秒，至少 1 秒，同项多个有效重置约束取较晚者。同一个请求中新进入冷却和原已冷却的合格项共同参与计算。仅当全部可用候选均为模型级限流时，取各可恢复项的最早截止时间，返回 429 和 `max(1, ceil((minDeadline - now) / 1000))`，不沿用最后一个错误头。点名保留自身等待值。账号级或不明限流按原策略终止，混合失败、预算提前耗尽不能伪造全池 429。嵌套有合法外层后继时先交还外层，最终成功不携带旧 429 头。

### T-10　同一真实 ID 整条请求最多一次 401 换 key

**位置**　E.goFreeKeyRetried、attemptedFreeIds、admitted 及 401 分支（1422、1434、1475～1488），F.clearKeyEligibility、checkFinalAdmission，复用 C/key-pool.mjs 的 candidates。依赖 T-03、T-04。

将“已经使用换 key 机会”和“本次允许重复同 ID”分开。首次明确凭证失效时撤销旧 key，排除 shunned，以当前同 ID、同渠道、已核验且兼容的其他 key 生成一次许可，绑定请求、ID 与目标 key。只允许该组合越过去重，创建请求时消费。不得把整个 attemptedFreeIds 置空或在收到响应后删除已使用标记。总预算、取消和资格复核照常生效。替补失效不得改选第三把。第二次 401 立即终止并返回 401，不转 B、Kimi 或套餐。无替补只发一次，count_tokens 永远至多一次。

## 5. 可执行验收

### 5.1 先冻结复现，再改代码

从仓库根运行，使用 Node 24 与 PowerShell 7。先在基线的独立工作树运行一次，修复后在候选工作树原样再跑。在仅含 19a 的工作树运行时，将 $plan 设为本文件的绝对路径。以下命令将文末脚本写到唯一临时文件，用完删除。要求基线出现表中指定差异，模块缺失、启动失败、未等到就绪均视为环境问题。附录直接读取工作树实现，不能只切换版本字符串。

```powershell
$plan = './docs/2026-12-19-relay-hub-go-free-19b-review-fix-plan.md'
$repro = Join-Path ([IO.Path]::GetTempPath()) ("review-" + [guid]::NewGuid() + ".mjs")
node -e "const f=require('node:fs'),s=f.readFileSync(process.argv[1],'utf8').replaceAll('\r',''),a=s.split('<!-- BEGIN-19A-REPRO -->').at(-1).split('<!-- END-19A-REPRO -->')[0].split('\n');f.writeFileSync(process.argv[2],a.slice(2,-2).join('\n')+'\n',{flag:'wx'})" $plan $repro
if ($LASTEXITCODE -ne 0) { throw 'extract failed' }
try {
  node $repro
  $result = $LASTEXITCODE
  Write-Output "review exit=$result"
} finally {
  Remove-Item -LiteralPath $repro
}
```

假时钟为 2026-12-19 12:00:00 +08:00。A = alpha-free，B = bravo-free，Q = subq-savant-1.4-free，V = go-free。混合目录另含 beam-contributor、iceman-contributor-free 及下表四个普通模型。main 表示假主站，go 表示假 OpenCode Go。命中序列只统计业务 POST，目录、探针单独计数。

| 断言 | 输入或事件 | 修复后结果 |
| --- | --- | --- |
| A-01 | 普通 glm-5.4 | 200，仅 main/glm-5.4 |
| A-02 | 普通 kimi-k3 | 200，仅 main/kimi-k3 |
| A-03 | 静态 Go 的 deepseek-v4.1-flash | 200，仅 go/deepseek-v4.1-flash |
| A-04 | 普通 minimax-m4 | 200，仅 main/minimax-m4 |
| A-05 | V 纯文本，对照 | 200，仅 go/Q |
| A-06 | V 带 add 工具 | 200，仅 go/Q |
| A-07 | Q 带 add 工具 | 200，仅 go/Q |
| A-08 | Q 发送图片 | 200，仅 go/Q |
| A-09 | 成功刷新后目录变 403，再请求 V | 本地拒绝，业务 0 次 |
| A-10 | 同上，点名 Q | 本地拒绝，业务 0 次 |
| A-11 | A 在 12:05 到期，12:06 点名 B | 200，仅 go/B |
| A-12 | V 的上游收完正文即断开 | 只有 go/A 一次，无其他请求 |
| A-13 | 并发槽 1，两个点名 A，首次延迟后限流 90 秒 | 两个请求合计只有 go/A 一次 |
| A-14 | GLM 配额错误，B 模型级 429，外层有 Kimi，对照 | 200，依次 main/GLM、go/B、main/Kimi |
| A-15 | 读取上例 recent 与 tele | billing 非 free，路径含 Kimi，免费段成功 0、耗尽 1 |
| A-16 | 显式免费、零价且无后缀的 synthetic-nonsuffix，对照 | 200，仅 go/synthetic-nonsuffix |
| A-17 | 同端口禁用并重启，再点名该 ID | 503，所有业务上游 0 次 |
| A-18 | V 依次遇到 A 限流 5 秒、B 限流 90 秒 | 首次即 429，Retry-After 为 5 |
| A-19 | 点名 A，3 把已探测 key 都返回 401 | 401，仅 go/A 两次 |

### 5.2 固化为仓库回归

将 A-01～19 的断言并入 S/test_go_free.mjs，复用 S/lib/relay-test-kit.mjs。保留原编号，新增用例统一加 `19b-` 前缀。补齐下表，涉及竞争条件时使用可手动放行的假上游和时钟，不能只靠 sleep。附录是 19a 复现样本，正式测试应额外断言状态码、原因、实际 key 的匿名编号及无副作用。

| 编号 | 前置与触发 | 必须断言 | 补充测试文件，均在 S |
| --- | --- | --- | --- |
| C-01 | 混合目录移除 Flash，依次发送带前缀 Flash、未知前缀目标、带前缀 V，再制造静态真实免费冲突、跨 key 改价 | Flash 发一次且正文无前缀，后两种 404、400。冲突只拒绝对应 ID，普通四模型仍通，历史无付费污染 | test_routing_core.mjs、test_release_routing.mjs |
| C-02 | 同模型两 key 能力不同，显式 false、未知加有效探针、元数据变化、仅 text、PNG、未声明的强制工具选择 | 只投给兼容 key。显式 false 不探不发，签名变化旧证失效，全部不兼容 400。未验证计数 501，工具循环限制保持 | test_routing_core.mjs、test_model_switch.mjs |
| C-03 | 双 key 分别模拟目录 401、403 和另一 key 正常，阻塞旧探针与排队请求，撤权后放行。全拒绝后再以有效目录恢复 | 受阻 key 后续 0 次，另一合格 key 可用。全拒绝 503，旧操作不能复活，重新探测成功才恢复。空表、临时 5xx、热删 key 分开测 | test_resources.mjs、test_sessions.mjs |
| C-04 | 分别注入连接前失败、上传后超时、写后断连、SSE 开始后断连、客户端取消，在直调、点名、嵌套复跑 | 仅确证未接通时逻辑池可选 B。送达不明无下游提交时 502，其他不可重放场景追加发送 0。活动槽、缓冲和定时器回基线 | test_resources.mjs、test_release_routing.mjs |
| C-05 | 首个 A 限流，第二个卡在队列或压缩。到期同时发 20 个点名 A，挂住首个半开，等待其余请求完成准入判定 | 过期前新增命中 0。半开在途峰值恰为 1。再分别释放为成功、429、取消，验证恢复或重新冷却、令牌无泄漏 | test_go_free.mjs、test_resources.mjs |
| C-06 | A 与 B 及不同 key 错峰过期，测试截止前 1 ms、等于截止、后 1 ms，分别推进目录与探针时钟 | 到点即剔除，B 仍可直调及续接，V 选 B。leader、eligibleCount、嵌套与最终准入一致，全部过期后 0 命中 | test_routing_core.mjs、test_sessions.mjs |
| C-07 | 混合目录下 GLM 成功、GLM 400、GLM 配额耗尽后 A429→B 成功、A/B 耗尽后有或无 Kimi、父条件不匹配 | 只出现允许的有序路径，池每段最多结算一次。无后继不造 Kimi。确认后检查绑定和下一安全点回 GLM。每次限制为同一总预算 | test_model_switch.mjs、test_sessions.mjs、test_ajax.mjs |
| C-08 | 关闭热重载、同端口重启、不同端口首次启动、损坏 v1、原子写失败再成功、UTC 跨日 | 关闭不探测不写盘，保护身份不丢失。不同端口不互读，失败不发布，重试落盘后才准入。确认普通已注册模型可用且探针日预算正确 | test_persist.mjs、test_settings.mjs |
| C-09 | 交换返回次序，叠加历史冷却、HTTP 日期和缺失头。另测账号级 429、混合错误及预算用尽 | 顺序无关，5 秒后按新时钟重算，缺省 60 秒，最小 1 秒。账号级停止，预算不足不冒充全池限流 | test_routing_core.mjs、test_go_free.mjs |
| C-10 | 1、2、3 把 key，替补成功或再次 401，替补排队时撤权，分别以点名、V、嵌套、count 发起 | 普通免费请求同 ID 最多两次且 key 不同，替补成功即停，不合格不发送。计数或 max_attempts=1 时最多一次 | test_go_free.mjs、test_release_routing.mjs |

**纠正现有弱断言**　S/test_go_free.mjs 的原 A-12c（523～528 附近）仅检查命中数 ≥1。C-05 应使并发槽足以让 20 个请求都到达检查点，挂住半开响应，记录放行前真实命中数与峰值，二者都等于 1。成功恢复后新请求可以正常发送。队列与半开两种场景各连续跑 20 轮，0 越权发送、0 重放、0 资源泄漏。

## 6. 实施批次与交付门槛

| 顺序 | 操作与并行边界 | 退出条件 |
| --- | --- | --- |
| 0 固定基线 | 记录源提交、版本、Node 与环境。先加失败测试，保留原 19a 和 17g 快照 | 附录复现 3 通过、16 失败，逐项与第 2 节吻合 |
| 1 恢复准入 | T-01 → T-02 → T-03。T-06 共用时间判断，T-08 共用身份索引。测试夹具可并行写，F 的发布路径由同一变更整合 | A-01～11、16～17 及 C-01～03、06、08 全绿 |
| 2 收敛发送行为 | T-04 → T-05 → T-09，T-04 后接 T-10，最后 T-07。E 同一发送循环串行合并 | A-01～19 和 C-01～10 全绿，附录退出 0。保留上游序列、匿名 key、路径与计数差值 |
| 3 发布候选 | 定向、全量、性能、模板和镜像串行运行。更新文档与新快照 | 无跳过、无新增失败，只有经核验的候选可进下一步 |
| 4 独立验证 | 原计划 A-32 经授权后单独执行，先核对当前实际部署版本 | 模拟结论、真实账号证据、部署状态分别记录 |

### 6.1 回归命令与快照

从仓库根执行。共享端口的测试不得并行。电源、CPU 背景负载、浏览器版本保持一致。使用支持 `:modal` 的 Chrome。Windows PowerShell 5.1 与 pwsh 7 模块路径冲突时，只在两个模板验证进程期间临时清除继承值并还原。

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

- 全量 16/16 套件退出 0，保留原断言，至少覆盖 19a 的 test_go_free 75 项和 test_routing_core 489 项。J9 必须在具备 PowerShell 的环境跑完。模板 SYNC、入口及 9 个 core 文件一致，guardtest 至少 40 项，四种镜像每种至少 55 项，失败均为 0。`persist live` 此处指本机假上游镜像。
- 实施时先确认新 BUILD 未占用。若 19b 已存在则顺延唯一后缀并同步测试期望。仅在新 BUILD、目标目录不存在且全部门槛通过后，在 S 执行 `node snapshot_build.mjs`。核验清单的 10 个文件、字节数与 SHA-256，确认历史快照 diff 为空。该脚本可能重写同名目录，禁止用旧 BUILD 试跑。
- 同步 relay-hub/README.md、.ai-agents/relay-hub/ 下的 测试套件.md、模型能力核验.md、部署与回滚.md 及 .ai-agents/handoff.md。记录每条用例、失败重试、主机、时间、命令、日志与未验证事项。禁止提交模拟状态、临时脚本、请求内容或凭证。

### 6.2 原计划 A-31 性能复验

同机、同一 Node 版本、同一假上游。按 19a 报告复用 1927 字节 JSON、每场景预热 1000 次、并发 16、每轮 5000 请求、共 3 轮。前三场按 123、231、312 轮换。保存逐轮 P50、P95、P99、RPS、CPU 微秒/请求、存活堆 MiB、同步目录/探针次数，按各指标三轮中位数比较。不能直接沿用上次通过结论。

| 场景 | 动作 | 判据 |
| --- | --- | --- |
| 1 | 17g 普通请求 | 当次基线 |
| 2 | 新版 off | 对 1 的 P95 增量 ≤ max(1 ms, 基线 P95 × 5%)，CPU/请求增幅 ≤ 5%，存活堆增量 ≤ 8 MiB |
| 3 | 新版 on，混合目录已发布，普通模型不使用免费池 | 同 2，必须校验 200 和真实目标，杜绝快速 403 假达标 |
| 4 | 直接 V 命中首选 | 一次业务发送 |
| 5 | GLM 配额失败后免费首选成功 | GLM、A 各一次 |
| 6 | GLM 配额失败后 A 模型级 429，再到 B 成功 | 每次测量前隔离冷却与会话状态，核对 GLM→A→B 的实际次数，单列冷却命中样本 |

六场请求热路径同步目录/探针均为 0/0。场景 4～6 的延迟只作对比，发送序列是硬条件。上次 19a 开启但未使用时 P95 增量已达 0.92 ms、CPU/请求增幅 4.0%，应优先检查整表扫描、每请求构造集合以及误入免费分支。

## 7. 启用与回滚

1. 保持生产配置不动。实施完成后按原计划 A-32，在获准环境只读认证目录，确认模型、区域、训练设置、账号资格及免费证据。只向一个已获准的免费候选发一次固定工具探针，核对协议和用量明细，不带用户代码。未确认、受限、发生扣额时保持隔离。无可用项如实记录空池，仅一个候选不能宣称真实多级切换已验证。
2. 获准发布时，先备份当前已验证版本、配置和端口状态。先关闭免费功能验证普通 GLM、Kimi、Flash，再验证点名和直调 V，最后启用显式 GLM 后备链。逐步核对 recent、health、实际渠道、业务发送数和脱敏用量。保留用户原有训练选择，不自动开启套餐末级。
3. 普通模型被误拒、点名换模型、撤权仍发送、重复发送、错误计费或异常扣额任一出现即停止扩量。关闭免费池并移除新增链引用，先验证所有受保护 ID 均未透传，再按现有部署与回滚流程恢复已核实稳定版本。旧版可能不识别 V 与无后缀 ID，回退前先在客户端停用相关请求并在入口拦截，保留身份状态，切勿删除 v1 文件以绕过保护。复查历史绑定、普通路由与进程版本后再恢复流量。
4. 本文无部署动作。交付完成时分别填写修复提交、构建清单、回归结果、性能原始记录、真实核验结论和回滚演练结果。任一未执行项保持明确标记。

## 附录　19a 复现脚本

以下内容可用第 5.1 节命令提取。LF 版本 SHA-256 为 `3070fe458669aafb098fed0bb5612b3dd64688baef14733116a36a536484e0a3`。固定测试数据仅供模拟，执行位置为仓库根目录。

<details>
<summary>展开 review-go-free.mjs（19 项断言）</summary>

<!-- BEGIN-19A-REPRO -->
```js
// 19a 路由复查。Node 24。从 ai-agents 仓库根目录运行 node review-go-free.mjs
// 只使用本地假上游和独立临时副本。失败返回 1，便于在修复后重复执行。
// 公开字段形状参考 https://opencode.ai/inference/go/v1/models (2026-12-19)。
// 下列数值为裁剪后的测试夹具，价格和额度不作为真实账户证据。
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
const kit = await import(pathToFileURL(path.resolve('.ai-agents/relay-hub/scripts/lib/relay-test-kit.mjs')).href);
const { serve,readBody,sandbox,waitUntil,startProxy,adminConfig,ADMIN_AUTH,call,sid,health,freePort,fakeClock,FRESH,IMAGE }=kit;
const A='alpha-free',B='bravo-free',G='glm-5.4',K='kimi-k3',F='deepseek-v4.1-flash',M='minimax-m4',Q='subq-savant-1.4-free',V='go-free';
const row=(id,price=0)=>({id,type:'chat',limit:{context:4194304,output:131072},
  cost:{text:{input:{price,cache:{read:0}},output:{price}}},
  go:{monthly_usage:price?{go:10}:null,training:id!==Q,zdr:false},
  capabilities:{tool_call:true,reasoning:{supported:true},structured_output:true}});
function publicShape(id){
  const m=row(id);
  delete m.capabilities.tool_call;
  m.capabilities.tools={supported:true};
  m.modalities={input:id===Q?['text','image/png','image/jpeg','image/webp','application/pdf']:['text'],output:['text']};
  m.api={responses:{capabilities:{tools:{choice:['auto','none']}}}};
  return m;
}
const probe=kit.sse(
 ['message_start',{type:'message_start',message:{id:'m',role:'assistant',usage:{input_tokens:1,output_tokens:1}}}],
 ['content_block_start',{type:'content_block_start',index:0,content_block:{type:'tool_use',name:'report_sum',id:'t',input:{}}}],
 ['content_block_delta',{type:'content_block_delta',index:0,delta:{type:'input_json_delta',partial_json:'{"value":5}'}}],
 ['content_block_stop',{type:'content_block_stop',index:0}],
 ['message_delta',{type:'message_delta',delta:{stop_reason:'tool_use'},usage:{output_tokens:5}}],
 ['message_stop',{type:'message_stop'}]);
let status=200,catalog=[],hits=[],behavior=null,passed=0,failed=0,probed=[];
const check=(name,actual,expected)=>{
  const ok=isDeepStrictEqual(actual,expected);
  if(ok) passed++; else failed++;
  console.log(ok?'PASS':'FAIL',name, JSON.stringify(actual),ok?'':'expected '+JSON.stringify(expected));
};
const upstream=await serve(async(req,res)=>{
  if(kit.isProbe(req))return kit.answerProbe(res);
  const send=(code,data,h={})=>{res.writeHead(code,{'content-type':'application/json',...h});res.end(JSON.stringify(data))};
  if(req.url==='/inference/go/v1/models')return send(status,{object:'list',data:catalog});
  if(req.method==='GET')return send(200,{});
  const {json:j}=await readBody(req);
  const id=j.model;
  if(j.tools?.some(t=>t.name==='report_sum')){
    probed.push(id);
    res.writeHead(200,{'content-type':'text/event-stream'});return res.end(probe);
  }
  hits.push((req.url.startsWith('/inference/go/')?'go/':'main/')+id);
  if(behavior&&await behavior(id,req,res,send))return;
  send(200,{id:'test',model:id,type:'message',role:'assistant',content:[{type:'text',text:'ok'}],usage:{input_tokens:10,output_tokens:1}});
});
const sb=sandbox('review-19a',{patch:(src,rel)=>src.replaceAll('https://opencode.ai',upstream.url)
  .replace('probeSpacingMs = PROBE_SPACING_MS','probeSpacingMs = 0')});
const port=await freePort(),url='http://127.0.0.1:'+port,clock=fakeClock(sb.write);
let proc=null;
const settings={enabled:true,allow_training:true,probe_top:4,probe_daily_limit:100,tiers:{[A]:91,[B]:71,[Q]:99}};
async function boot(rows,n,enabled=true,keyCount=1){
  if(proc)await proc.stop();
  clock.set('12:00:00',19);
  catalog=rows;hits=[];probed=[];status=200;behavior=null;
  const key_pool_file=sb.write('main.json',{keys:[{key:'mock-main-1111',group:'a'}],allow:['client']});
  const goKeys=sb.write('go.json',{keys:Array.from({length:keyCount},(_,i)=>({key:'fake-open-key-000'+i,group:'a',account:'ws1'}))});
  sb.write('relay-proxy.config.json',{host:'127.0.0.1',port,upstream:upstream.url,key_pool_file,
    night_opencode_enabled:false,claude_session_routing:false,retry_waits_ms:[10,20],
    model_upstreams:{opencode:{models:[F],base_url:upstream.url+'/inference/go/anthropic',key_pool_file:goKeys,max_concurrent:1}},
    fallback_error_pattern:'1308|2056',fallbacks:{[G]:[V,K],[K]:[G]},go_free:{...settings,enabled},...adminConfig()});
  proc=await startProxy(sb.script,url,{args:clock.args});
  if(enabled&&!await waitUntil(async()=>{const h=(await health(url)).routing.goFree;return h.eligibleCount>=n&&!h.refreshing},{timeoutMs:12000}))
    throw Error('目录未就绪 '+JSON.stringify((await health(url)).routing.goFree));
}
const ask=(model,extra={})=>call(url,{model,max_tokens:128,messages:FRESH,...extra},{session:sid()});
const run=async(model,extra={})=>{hits=[];let r=await ask(model,extra);return [r.status,hits.slice()]};
const manage=(q,post=false)=>fetch(url+'/__relay_proxy_recent?'+q,{method:post?'POST':'GET',
  headers:{authorization:ADMIN_AUTH,'content-type':'application/json'},body:post?'{}':undefined}).then(r=>r.json());
async function refresh(){
  const gen=(await health(url)).routing.goFree.generation;
  await manage('go_free_refresh=1',true);
  if(!await waitUntil(async()=>{let h=(await health(url)).routing.goFree;return h.generation>gen&&!h.refreshing}))throw Error('刷新超时');
}
const limit=(send,seconds)=>{send(429,{error:{message:'model rate limit'}},{'x-ratelimit-scope':'model','retry-after':String(seconds)});return true};
try{
  await boot([...[G,K,F,M].map(x=>row(x,1)),...[Q,'beam-contributor','iceman-contributor-free'].map(publicShape)],3);
  for(const id of [G,K,F,M])check('普通路由 '+id,await run(id),[200,[(id===F?'go/':'main/')+id]]);
  check('对照，普通文本',await run(V),[200,['go/'+Q]]);
  const tools=[{name:'add',description:'math',input_schema:{type:'object',properties:{}}}];
  for(const id of [V,Q])check('工具 '+id,await run(id,{tools}),[200,['go/'+Q]]);
  check('目录 MIME 图片',await run(Q,{messages:[{role:'user',content:[IMAGE]}]}),[200,['go/'+Q]]);
  status=403;await refresh();
  for(const id of [V,Q]){let [code,seq]=await run(id);check('目录拒绝后禁止继续使用 '+id,[code>=400,seq],[true,[]])}
  await boot([{...row(A),expires_at:'2026-12-19T04:05:00Z'},row(B)],2);
  clock.set('12:06:00',19);
  check('A 到期，B 仍可用',await run(B),[200,['go/'+B]]);
  await boot([row(A),row(B)],2);
  behavior=(id,req)=>{req.socket.destroy();return true};
  check('收完正文后断开，不重放',(await run(V))[1],['go/'+A]);
  await boot([row(A),row(B)],2);
  behavior=async(id,req,res,send)=>{await sleep(300);return limit(send,90)};
  hits=[];const first=ask(A);
  await waitUntil(()=>hits.length===1);
  const second=ask(A);
  await Promise.all([first,second]);
  check('排队期间进入冷却',hits,['go/'+A]);
  await boot([row(B)],1);
  behavior=(id,req,res,send)=>{
    if(id===G){send(429,{error:{message:'[1308] quota exhausted'}});return true}
    if(id===B)return limit(send,90);
  };
  check('嵌套池耗尽后回到 Kimi',await run(G),[200,['main/'+G,'go/'+B,'main/'+K]]);
  const log=await manage('json=1'),r=log.recent[0];
  check('Kimi 成功不能记为免费成功',[r.billing==='free',r.routePath?.includes(K),log.tele.goFree.succeeded,log.tele.goFree.exhausted],[false,true,0,1]);
  const noSuffix='synthetic-nonsuffix';
  await boot([{...row(noSuffix),go:{monthly_usage:null,training:false,free:true}}],1);
  check('无后缀免费 ID',await run(noSuffix),[200,['go/'+noSuffix]]);
  await boot([],0,false);
  check('关闭后重启仍要保护曾识别的免费 ID',await run(noSuffix),[503,[]]);
  await boot([row(A),row(B)],2);
  behavior=(id,req,res,send)=>limit(send,id===A?5:90);
  const rate=await ask(V);
  check('所有候选限流取最早恢复时间',[rate.status,rate.headers.get('retry-after')],[429,'5']);
  await boot([row(A)],1,true,3);
  await refresh();
  if(probed.length<3)throw Error('三把模拟 key 未全部探测');
  behavior=(id,req,res,send)=>{send(401,{error:{message:'invalid api key'}});return true};
  check('三把 key 均 401 时最多两次发送',await run(A),[401,['go/'+A,'go/'+A]]);
  console.log({passed,failed});if(failed)process.exitCode=1;
}finally{if(proc)await proc.stop();await upstream.close();sb.rm()}

```
<!-- END-19A-REPRO -->

</details>
