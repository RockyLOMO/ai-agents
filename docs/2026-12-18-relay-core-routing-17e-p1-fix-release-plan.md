# reply-hub 2026-12-17e 最小发布收口实施计划

> 基准：分支 `relay-core-routing`，提交 `6510390c4d653348ce297e5959d09b4f739925fb`（build 2026-12-17d）。只修 17d Review 的四项 P1 和回探误判，补 E01–E10，重构 F5 的量法，出 17e 快照。
> 执行方式：本计划由同一个 Agent 直接实施；每个缺陷先把回归测试写出来、在 17d 基线上跑出 FAIL，再改代码跑到 PASS。

## 1. 文档信息

| 项 | 内容 |
| --- | --- |
| 状态 | 已实施并验证（2026-12-18；任务状态见第 8 节，结果见第 7 节）；可上线、未部署，等用户明确的上线授权 |
| 基准 | 已确认：`git rev-parse HEAD` = `origin/relay-core-routing` = `6510390`，工作区干净 |
| 范围 | 入口 `relay-dashboard/relay-retry-proxy.mjs`、`core/transport.mjs`、`core/model-router.mjs`；测试 `test_release_routing.mjs`（新增 G 段）、`test_resources.mjs`（F5）、`test_routing_core.mjs`（单测）、测试夹具 `lib/`；文档 README / 测试套件 / 部署与回滚 / handoff |
| 不做 | 新渠道、额度调度、UI、鉴权、持久化格式、请求体磁盘缓存、后台轮询、第三方依赖、新模块；O-01～O-04 继续延期；`strict` 策略差异只记录；不做 17f 及以后的计划 |
| 环境 | 已确认：本机 Windows 10 LTSC、Node v24.22.2、i7-4790（8 线程）；没有 WSL / Docker / 第二台可用的测试机，线上机器不碰 → 全部回归在本机跑，Linux 上的表现只能靠「与分配器无关的量法」保证（见 T-07） |

## 2. 需求

| ID | 优先级 | 内容 |
| --- | --- | --- |
| R-01 | MUST | 路由硬约束只有一个来源：夜间时间窗、允许的 provider、宽限、强制截止统一编译，ModelRouter 与 `ProviderRouter.checkAdmission()` 用同一份；排队 / 退避 / 换 key / gzip 之后、创建 request 之前用最新硬约束；截止后 New API 新增请求 = 0；在途 SSE 不打断；非法配置热加载保留上一份有效配置，夜间规则不会静默失效 |
| R-02 | MUST | 请求资源生命周期统一：预算关闭后不再记账；提前应答后剩余请求体只排空不保留；所有路径最终 Buffer / 并发槽 / 队列 / active 归零；释放幂等；只有真正占到槽的才 release |
| R-03 | MUST | KeyPool 热加载一致性：按稳定 `keyId` 认 key；排队期间被删 / 停用 / 熔断的 key 不再发送；每次实际发送前查最新池；热加载前发出的请求，结果记到当前池里同一把 key；保留 session-sticky；本地重选 key 不占真实尝试次数 |
| R-04 | MUST | 统一最终发送准入（复用 `Transport.send()` 的 `admitted`）：所有异步准备之后、创建 request 之前同步检查客户端取消、最新硬约束、key 是否仍有效、真实尝试次数、重试时间预算；保留首发原有的上传 / 排队超时语义和成功 SSE 的时长不限；本地拒绝不消耗真实尝试次数，不允许无限重新选路 |
| R-05 | MUST | 统一有效应答确认：非流式 2xx 且完整结束；流式完整合法的 `message_start`。没有有效应答不得解除熔断（回探）、确认会话绑定、清恢复目标；SSE 透传与 CAS 不变。修复「HTTP 500 被记成回探成功」 |
| R-06 | MUST | 新增回归 E01–E10，先在 17d 基线复现（FAIL），修复后通过；不放宽断言、不增大限制、不删测试 |
| R-07 | MUST | F5：把真实泄漏、临时对象、GC、分配器保留内存分开量；不直接提高 RSS 阈值掩盖 |
| R-08 | MUST | 一次完整回归 + 模板 / 镜像 / 部署完整性检查 + 17e 快照与 manifest 校验 + 文档 + 提交并推送 `relay-core-routing`、核对远端 HEAD。不合并 main、不 force push、不调用生产 Key、不部署 |

## 3. 现状与差距（已确认，行号 = 17d 基线）

| 事实 | 位置 | 差距 |
| --- | --- | --- |
| 夜间硬约束 `SNAP.night` 从旧字段（`night_opencode_*` / `night_providers` / `night_model`）算；规则另由 `builtinRules` 生成后再被 `routing_rules` 按 id 覆盖 | 入口 `compile` 307–343；`core/model-router.mjs` `builtinRules` 262–280、`compileRules` 282–340 | `routing_rules` 改了 night-limit / night-switch 的时间窗、provider、phase 或加了别的匹配条件后，规则评估按新值、发送前准入（`checkAdmission`，`core/provider-router.mjs` 27–34）仍按旧字段 → 两边不一致 |
| `night_providers` 里写了不存在的 provider 名时被 `filter(hasProvider)` 悄悄滤掉 → `nightProviders` 为空 → 夜间规则整体不生效 | 入口 `compile` 317、332 | 名单写错 = 静默解除夜间限制（E02） |
| `budget.add()` 在 `release()` 之后仍然记账 | `core/transport.mjs` 63–67 | gzip 等待期间客户端断开：`clientRes` 的 close 已经 `release`，gzip 回来后 `tr.budget.add(压缩副本)` 把 `transport.buffered` 加上去且再没人放（E03）；提前应答后 StreamBody 继续给剩余请求体记账（E04） |
| 提前应答时不通知还在收请求体的 StreamBody | 入口 `replyJson` 572、`passError` 586；`core/transport.mjs` `StreamBody` 253–266 | 剩余请求体继续存进 `cs`、继续记账 |
| 发送前的 `admitted` 只查夜间 | 入口 `handle` 1009；`forwardPlain` 677 | 不查客户端取消 / key 是否仍有效 / 尝试次数 / 总预算；gzip 期间过了总预算照发（E07） |
| 排队拿到槽之后只用「发请求那一刻的池实例」判 key 可用；所有结果都记到这个旧实例、旧下标 | 入口 `handle` 966、983、1013、1061–1118；`passThrough` 613 | 期间热加载过 key 池：已删除的 key 照发（E05）；晚到的 401 / 限额错误记到已替换的旧池，当前池里同一把 key 没被熔断（E05b / E06） |
| `passThrough` 第一行 `if (x.probing) probeSuccess(...)`，不看状态码和应答是否完整 | 入口 613 | 回探拿到 500 或不完整的 SSE 也算成功（E08 / E09）；`clearQuota`（1013）只看 2xx 响应头 |
| F5 断言 `rss2 <= rss0 + 512 MiB`，量的是不 GC 的 RSS | `test_resources.mjs` 389–394 | 实测（17d 代码，本机）：三轮共 ≈4.6 GiB 请求体后强制 GC 的存活堆 9.0 → 10.2 MiB、ArrayBuffer 0.3 MiB 不变（无真实泄漏）；不 GC 的 RSS 228–682 MiB 随 GC 时机波动，100×6 MiB 那一波之后 614–673 MiB 已超过该上限。断言结果取决于 GC 时机和分配器是否及时还内存 |

历史计划 review：17d 计划的 T-01～T-03、D01–D06 已在 `6510390` 完成；O-01～O-04 按用户要求继续延期，本计划不动。

## 4. 设计

### 4.1 统一最终准入（R-04，T-04）

`Transport.send(ep, o, tr)` 的 `o.admitted` 契约改为：同步调用，返回 `''`（或 `false` 以外的假值）= 可以发；返回非空字符串 = 拒绝原因。`Transport.send` 在**每个 `await` 之后、`ep.transport.request()` / `body.send()` 之前**依次做：

1. `signal.aborted` → 抛 `CLIENT_ABORTED`（`client-aborted`）。
2. `admitted()` 返回原因 → 抛 `TransportError('admission-denied', …, { status: 503, reason })`。
3. 之后才允许 `budget.add(压缩副本)`。

入口 `handle` 的 `admitted`（拟定，按顺序返回第一个不满足的原因）：

| reason | 条件 | handle 的处理（都不占真实尝试次数：`sends--`、回滚 `sentOnce` / `attempted` / `tr.sentAt`） |
| --- | --- | --- |
| `client` | `clientRes.destroyed` 或 `clientReq.uploadFailed` | 直接返回 |
| `night` | `!providerRouter.checkAdmission(...).ok`（读最新 SNAP） | 现有流程：最多重算一次意图（`reroute`），否则夜间 503 |
| `key` | 池子出 key 的请求：这把 key 已不在当前池里（`indexOf(key.id) < 0`），或者（不是回探）当前池里它已不可用 | 本地重选：`shunned.add(key.id)`（本请求内不再选它）、`haveKey = false`、`continue` |
| `attempts` | `sends > snap.retry.maxAttempts`（此时 `sends` 已含这一次） | `budgetOut()` |
| `budget` | `round > 0 && Date.now() - t0 > snap.retry.budgetMs`（首发不受总预算限制，同 17d） | `budgetOut()` |

`forwardPlain` 的 `admitted` 同样返回原因：`night` → `nightBlock()`；`attempts` / `budget` → 跳出循环（有 `lastErr` 原样交回，否则 429 `local retries exhausted`）。

重新选路的界：`reroute` 每请求最多 1 次（不变）；因 `key` 被拒的每一把 key 进 `shunned`、选 key 时过滤 → 每把 key 每请求最多因此重选一次；`attempts` / `budget` 直接收尾。

### 4.2 请求资源生命周期（R-02，T-02）

- `transport.budget()`：加 `closed` 标志；`release()` 置 `closed = true`；之后 `add()` 直接返回 `false`、不记账、不计 `rejected.budget`。
- `StreamBody.discard()`（新增方法）：代理已经提前应答时调用 —— `over = true`、丢掉 `cs` / `buf`、摘水龙头、放行被暂停的上传、`drainRest`（剩下的有多少丢多少；`upload_idle_timeout_ms` 内没有新数据就断开连接）。
- 入口：server 回调里 `clientReq.trace.live = live`；`replyJson()` 和 `passError()` 开头调用 `clientRes.req?.trace?.live?.discard()`（代理自己生成 / 交回的应答都走这两个函数）。
- 并发槽：保持 17d 的 `slot` 所有权语义；新增的 `continue` 路径一律先 `finish()`。
- **实施中补上（计划外，T-02b）—— 提前应答 + `Connection: close`**：新的回归 E04a 在完整套件里偶发 `ECONNRESET`。实测（同一个代理实例连发 300 次「上传 8 MiB 的途中回 401」）：keep-alive 连接新旧代码都是 300 / 300 完整；`Connection: close` 连接 17e 候选 290 / 300、17d 基线 159 / 300。根因是 Node 对 `Connection: close` 的连接应答一写完就关，客户端还在往里写时带着没读走的数据关连接 = 对端复位，应答被弄丢（17d 就有；`transport.mjs` 里 `drainRest` 注释 ② 同一类现象）。改法是入口的 `lingerClose`：请求体声明了而且还没收完、`clientRes.shouldKeepAlive` 为 false → 置 true（应答改成 keep-alive，不急着关）；剩下的上传由 `drainRest` 排空，客户端发完自己关，卡住不发的 `upload_idle_timeout_ms` 后断开。改完同一个探针 300 / 300。回归 E04a 多断言 `x.err` 为空（没有放宽），另加 E04c（裸 TCP 连接只发开头 256 KiB：应答完整到达且是 keep-alive、≈1.2 秒后代理断开、记一次 `drainStall`）。线上经 frpc（Go ReverseProxy）进来的连接本来就是 keep-alive，不受这条影响。

### 4.3 KeyPool 一致性（R-03，T-03，只改入口）

- 一次发送里把 `pool` 改成 `let`，新增 `home`（选 key 时的池，回探的 `probeDone` 记在它身上）和 `resync()`：`pool = poolOf(providerId)`，返回这把 key 在当前池里的下标（没有 `key` 且不走池子 = `NO_KEY`）。
- `resync()` 的调用点：拿到并发槽之后、`transport.send` 返回之后、`readAll` 返回之后。
- 拿到槽之后：key 已不在池里，或（不是回探）已不可用 → `finish()`、`shunned.add`、`continue`（替代原来只看旧实例的 983 行）。
- 结果记录：key 已被删除（`gone`）时不往池里写下标为 -1 的冷却 / 限额条目；模型层面的记录（`rememberError` 等）照常。不走池子的请求保持 `NO_KEY` 语义不变。
- 选 key 时过滤 `shunned`；`passThrough` 通过 `x.live()` 在确认应答那一刻重新定位当前池。

### 4.4 统一有效应答确认（R-05，T-05）

`passThrough` 里只有一个确认点（实施里叫 `confirm()`，幂等）：

| 应答类型 | 什么时候算有效 |
| --- | --- |
| 不是 `/v1/messages`（如 count_tokens、非 Anthropic 请求） | **实施时按任务 T-05 的「非流式 2xx 且完整结束」统一处理：HTTP 完整结束**（计划初稿写的是「2xx 响应头，同 17d」；这类应答没有绑定回调，只关系到「清这把 key 的限额证据」） |
| `/v1/messages` 非流式 | HTTP 完整结束（`res.complete`，此前没有 abort / error / 客户端先断开） |
| `/v1/messages` 流式 | 完整（空行结束）、`data` 合法、`type = message_start`、`message` 是对象的事件 |

`confirm()` 做三件事：回探成功（`probeSuccess`，记到当前池里同一把 key；**客户端自带凭证的回探也要做** —— 整级冷却是在这里解除的，`key` 为空、下标 `NO_KEY`）、清除该 key × 模型的限额证据（`clearQuota`，原来只看 2xx 响应头）、确认会话绑定 / 恢复目标（17d 的 `bind`）。日志里的「回探成功」只在真的确认之后才写。

**实施中出过一次回归、已修并补了回归**：第一版 `confirm()` 把 `probeSuccess` 包在 `if (x.pooled)` 里，客户端自带凭证的回探成功后整级冷却没解除 —— 第一轮全量回归里 `test_chain.ps1` 的 D7 / D8 抓到（定向的四个套件和 E08–E10 的请求都走池子，没测到）。修正后另加 E08b–E10b（自带凭证的回探：500 / 没空行但正常 end 的流不算成功，完整 JSON 200 算成功并在下一条请求上体现），并拿「只对走池子的请求做」的那一版代码验证过它会挂（E10b）。

### 4.5 统一路由硬约束（R-01，T-01）

- `core/model-router.mjs` 新增导出 `nightConstraint(rules, overrides, fallback)`：夜间硬约束只从**编译后的 `night-limit` 规则**读；返回 `{ on, window, providers, model, graceMs, forceAfterSeconds, hm }`。
- 夜间规则只接受这些覆盖，其余写法整份拒绝（热加载保留上一份有效配置）：

| 覆盖位置 | 允许 | 拒绝时的错误 |
| --- | --- | --- |
| 顶层键 | `id`、`enabled`、`match`、`action`、`switch` | `routing_rules：夜间规则的 <键> 不能改…` |
| `match` | 只有 `timeWindows`，且恰好 1 个 | `…只能按时间窗匹配` / `…只能有一个时间窗` |
| `action` | night-limit：`providerIds`、`type = restrictProviders`；night-switch：`model`、`whenUnavailable`、`type = preferModel` | `…` |
| `switch` | `forceAfterSeconds` / 旧写法 `graceSeconds`、`mode = force` | 由现有 `compileRules` 的校验拒绝 |
| `phase` | 不能改 | `…的 phase 不能改` |
| 两条都启用时 | `night-limit` 与 `night-switch` 的时间窗相同 | `…时间窗要写成一样` |

- `night_providers` 在配置文件 / 命令行里**显式写了**、且其中有现在没有的 provider 名、且 `night_opencode_enabled` 不为 false → `compile` 抛错（新加的 provider 要重启之后才认）。没有显式写（默认 `["opencode"]`）而当前没有这个 provider = 16h 以来的老行为（夜间规则不生效），另加一条只提示一次的日志。
- 入口 `compile` 用 `nightConstraint(...)` 的返回值作为 `SNAP.night`；`ModelRouter.nightActive`、`ProviderRouter.checkAdmission` / `windowEnd`、`nightInfo`、`nightLabel` 不改逻辑，自动拿到同一份。

## 5. 任务分解

| ID | 名称 | 依赖 | 修改位置 | 状态 |
| --- | --- | --- | --- | --- |
| T-00 | 回归先行：写 G 段（E01、E02、E05–E10）、J 段（E03、E04、E07）、单测，在 17d 基线上跑出 FAIL | — | 只改测试和夹具 | 已完成（12 项在 17d 基线上全部 exit=1，见 6.5） |
| T-01 | 统一路由硬约束 | T-00 | `core/model-router.mjs`（新增 `nightConstraint`）、入口 `compile` | 已完成 |
| T-02 | 请求资源生命周期 | T-00 | `core/transport.mjs`（`budget`、`StreamBody.discard`）、入口 server 回调 / `replyJson` / `passError` | 已完成 |
| T-02b | 提前应答 + `Connection: close`（计划外，见 4.2） | T-00、T-02 | 入口 `lingerClose`、`test_resources.mjs` J 段 E04c | 已完成 |
| T-03 | KeyPool 热加载一致性 | T-00 | 入口 `handle`、`passThrough` 调用点 | 已完成 |
| T-04 | 统一最终发送准入 | T-02、T-03 | `core/transport.mjs`（`send`）、入口 `handle` / `forwardPlain` | 已完成 |
| T-05 | 统一有效应答确认 | T-03 | 入口 `passThrough`、`handle` | 已完成（第一轮全量抓到一次回归，已修并补 E08b–E10b，见 4.4） |
| T-06 | BUILD 改 `2026-12-17e`，所有套件里的版本断言同步 | T-01～T-05 | 入口 215 行；脚本里的 `2026-12-17d` | 已完成 |
| T-07 | F5 改量法 + 夹具 `lib/gc-hook.cjs` | — | `scripts/lib/`、`test_resources.mjs` F5 | 已完成 |
| T-08 | 定向回归 → 一次全量 → 模板 / 镜像 → 快照 → 文档 → 提交推送 | T-01～T-07 | 见第 7 节 | 已完成（提交并推送 `relay-core-routing`；提交号以 `git log` 为准） |

实施后和第 6 节初稿不一样的地方（以这里为准）：
- E04a 用的是「模型有专用上游、客户端凭证不在名单里 → 401」而不是夜间的 503：`test_resources.mjs` 没有假时钟夹具，走的是同一个提前应答路径（`replyJson`）；这条连接是 `Connection: close`，多断言了 `x.err` 为空。另加 E04c（T-02b）。
- E07 放在 `test_release_routing.mjs` 的 G 段（需要假时钟），不在 J 段。
- E08–E10 之后另有一块 E08b–E10b（`RELAY_G_CASES=E08b`）：客户端自带凭证的回探，见 4.4。
- F5 拆成 `F5` / `F5a` / `F5b` 三条断言；「数字进日志」是一行 `console.log`，不是断言。

T-01 / T-02 / T-03 / T-07 互不改同一个函数，可以连续实施；T-04、T-05 依赖 T-02、T-03 的辅助函数（`resync`、`discard`），放在它们之后。同一个文件只由一个 Agent 串行修改。

## 6. 回归测试（先在 17d 基线上 FAIL，修复后 PASS）

### 6.1 `test_release_routing.mjs` 新增 G 段（`RELAY_MATRIX_ONLY=G` 单独跑）

夹具改动（已确认现有夹具：`acts` 按「provider|模型」取回法、`held` 压着不应答、`reconfig` / `reconfigBad` 热加载、`setT` / `bump` 假时钟）：

- `acts` 支持 `provider|模型|key`（按 key 覆盖，优先于按模型）和 `provider|early`（请求头一到就回 400、不等请求体）。
- `hold` 条目增加 `fail(status, body)`（放行时回错误）。
- 新辅助：`plainGet()`（非 Anthropic 的 GET /v1/models）、`bigBody(mib, model)`（半可压缩的 48 MiB / 8 MiB 请求体）。

| 编号 | 场景与步骤 | 断言（修复后） | 17d 基线 |
| --- | --- | --- | --- |
| E01 | `routing_rules` 把两条夜间规则的时间窗都覆盖成 22:30–07:00（旧字段仍是 23:00–08:59）；22:29:50 会话 s1 绑 GLM@new-api；22:34:50 A（`sse-hold`）占住唯一并发槽；22:34:55 B（s1，工具循环中）排队；拨到 22:35:10 放行 A | A 的流自然走完 200（不打断）；B：New API 新增 0，`x-relay-proxy-upstream = opencode`、200；22:40 的 GET /v1/models 回 503、New API 新增 0；健康检查 `night.from/to = 22:30/06:59`、`active = true` | FAIL：准入按旧字段（23:00 才开始）→ B 和 GET 都发到了 New API；`night.from/to` 是旧值 |
| E02 | 23:10 热加载 `night_providers: ["opencode-typo"]`；之后发 GLM 请求；再用同样的配置冷启动一次 | `reconfigBad`：状态 `invalid`、错误含 `night_providers`、reloads 不变；之后的请求照常走 opencode（New API 新增 0）；冷启动失败（不会带着「夜间规则失效」起来） | FAIL：配置被接受，`night.enabled = false`，请求发到 New API |
| E05a | 池里 3 把 key 同组；R1 占槽（hold）；R2 排队（按轮询它拿的是第 2 把）；把第 2 把挪进 `disabled_groups`、等热加载；放行 R1 | R2 发到上游用的不是第 2 把；R2 200、`attempts = 1`；结束后 inFlight / queued / buffered = 0 | FAIL：R2 用已删除的 key 发出 |
| E05b | 2 把 key；R1 占槽；原样重写 key 池文件（换实例）；之后 R3 到达并排队（它选到 R1 正在用的第 1 把）；给第 1 把设 401；R1 以 401 放行 | R1 的 401 记到**当前**池（健康检查里那把 key `cooling`）；R3 拿到槽后不用第 1 把；R1、R3 都 200 | FAIL：冷却记在旧池，R3 用刚被判无效的 key 发了一次 |
| E06 | 会话 s 先成功一次（session-sticky 盯住第 1 把）；s 的第二条请求占槽；把 key 池文件反序重写、等热加载；以 429 额度错误放行 | 页面数据里尾号 1111 的那把 key `usable = false`（当前池已熔断）；s 的第三条请求换到别的 key、上游新增的请求里没有 1111 | FAIL：当前池没记，第三条请求仍用 1111 |
| E07 | 会话已绑定；主站对第一条分块上传回 411；重发时请求体是 48 MiB 半可压缩内容（gzip ≈ 1.7 s）；假上游记下 411 那一次之后 150 ms 把假时钟拨过 `retry_budget_ms` | 零新增上游请求；503 `api_error` + Retry-After；资源归零 | FAIL：gzip 结束后照发，上游多收 1 次、客户端 200 |
| E08 | 3 把 key 都因 429 额度错误熔断；过 30 秒回探，假上游回 500 | 回探之后 3 把 key 仍是 `cooling`；下一条请求 429、上游新增 0 | FAIL：`probeSuccess` 解除了一把自己的熔断，下一条请求直接打到上游 |
| E09 | 同 E08 的准备，回探分别拿到 4 种「不算有效 message_start」的流式开头（只有 event 行 / data 非法 JSON / 没空行就断 / 没空行但正常 end） | 每一种之后 3 把 key 仍是 `cooling`；下一条请求 429、上游新增 0 | FAIL：同 E08 |
| E10 | 同 E08 的准备，回探分别拿到：完整 JSON 200、完整 SSE、有效 message_start 之后断流 | 三种都算成功：那把 key `active`，下一条请求直接用它（200，上游 +1） | PASS（回归护栏） |

### 6.2 资源类回归放在 `test_resources.mjs` 新增 J 段（E03、E04）

| 编号 | 场景与步骤 | 断言（修复后） | 17d 基线 |
| --- | --- | --- | --- |
| E03 | `upstream_stream: false`；48 MiB 半可压缩请求体（gzip 后约 54%）；等健康检查 `buffered >= 请求体字节数`（代理已收完、正在异步 gzip）再等 120 ms，客户端断开 | 上游没有收到这个请求；inFlight = 0、queued = 0、`buffered = 0` | FAIL：gzip 回来后给压缩副本记账，`buffered` 停在压缩后的大小 |
| E04a | （实施时）这个模型有专用上游、客户端凭证不在名单里：上传 8 MiB 请求体的途中代理只收到开头 256 字节就回 401（初稿写的是夜间的 503 —— 同一个提前应答路径，这套夹具没有假时钟）；这条连接是 `Connection: close`；客户端把剩下的发完 | 401 `authentication_error` 完整送到（`x.err` 为空）、上游新增 0；`buffered = 0` | FAIL：401 之后剩余请求体继续记账，等 8 秒也不归零 |
| E04b | 白天；上游在请求头一到就回 400（不等请求体）；代理把它原样交回，此时上传还在进行 | 400 交回（`x.err` 为空）、上游新增 1；上传发完后 `buffered = 0` | FAIL：同 E04a |
| E04c | （T-02b）裸 TCP 连接（`Connection: close`）声明 4 MiB、只发开头 256 KiB 就停，不关连接 | 401 的分块应答完整到达、应答是 `Connection: keep-alive`；`upload_idle_timeout_ms`（1.2 秒）内不再上传 → 代理断开这条连接，记一次 `drainStall`；上游新增 0；资源归零 | 基线：应答一写完就关连接（应答之后 < 0 ms）—— 这是新行为，不要求基线通过 |

### 6.3 F5（R-07，T-07）

夹具 `scripts/lib/gc-hook.cjs`（只在测试里用 `--require` 加载）：`GET /__relay_proxy_gc` 强制 GC 两遍后回 `process.memoryUsage()`。产品代码不带这个端点。

F1–F4 不变。F5 改成下面几条，都在同一轮负载上量（实施后的名字：`F5` 回环 200 + 计数归零、`F5a`、`F5b`；数字进日志是一行 `console.log`）：

| 断言 | 条件 | 依据（本机实测，17d 代码） |
| --- | --- | --- |
| `F5a` 存活内存不涨（真实泄漏） | 每个检查点（第一波后、三波后、回环后）强制 GC 后：`arrayBuffers <= 起点 + 32 MiB` 且 `heapUsed <= 起点 + 32 MiB` | 实测：ArrayBuffer 0.3 MiB 不变，heapUsed 9.0 → 10.2 MiB；32 MiB = 6 个 5 MiB 请求体，任何留下请求体的泄漏都过不了。17e 代码多次运行：9.0 / 0.3 → 9.1 / 0.3 → 9.6–9.7 / 0.3 → 9.6–9.7 / 0.3（MiB） |
| `F5b` 同样的负载不因为跑过更多流量而需要更多内存 | 回环之后不 GC 的 RSS `<= max(第一波之后不 GC 的 RSS, 起点 RSS) + 512 MiB` | 回环和第一波是同一个负载（50×5 MiB），中间隔了约 1.5 GiB；实测回环后 298–355 MiB，上限 = 343 + 512 |
| 数字进日志 | 四个检查点的不 GC RSS 和 GC 后的 heapUsed / arrayBuffers 打一行 `F5 内存（MiB）…` | 给 Linux 上核对用 |

原断言 `rss2 <= rss0 + 512 MiB` 替换为上面几条：它量到的是 GC 时机和分配器（实测不 GC 的 RSS 在 100×6 MiB 那一波之后 614–673 MiB，已高于该上限），替换后泄漏由 `F5a` 的存活内存精确判定、RSS 只用来排除「随流量线性增长」。**没有提高任何阈值。**

### 6.4 单测（`test_routing_core.mjs`）

`nightConstraint`：默认值（窗口 / provider / 模型 / 宽限 / `hm`）、覆盖时间窗后跟着变、`enabled: false`、两条窗口不一致拒绝、两个窗口拒绝、`match.weekday` 拒绝、`priority` 拒绝、action `type` 拒绝、`providerIds` 拒绝、改 phase 拒绝（B4d–B4n）。`Transport.budget`：`release` 之后 `add` 返回 false 且不计 `rejected.budget`（I4c）。

### 6.5 基线复现记录（17d 快照 + 最终版测试脚本，2026-12-18）

把 17d 快照和**最终版**测试脚本复制到 `T:\TEMP\ai\20261218\relay17e\base\`（夹具的母本目录解析到快照副本；脚本 `base\run_baseline2.sh`，日志 `base\logs2\`），逐个跑：

| 用例 | 17d 基线上挂在哪 |
| --- | --- |
| 单测 | `MR.nightConstraint is not a function` |
| E01 | E01d：排队的请求被发到了 New API（`new-api`；截止按旧字段要 23:00 才开始） |
| E02 | 配置被接受（`state: ok`、`reloads: 1`） |
| E05a | R2 用已经停用的 `#2(*2222)` 发了出去 |
| E05b | 401 之后上游又收到了 `main-1111` |
| E06 | 当前池里 1111 仍 `usable: true / 可用` |
| E07 | gzip 结束后照发：客户端 200、主站多收 1 次 |
| E08 | 回探 500 解除了 1111 的熔断：下一条 200、上游 +1 |
| E08b | 自带凭证的回探 500 之后，下一条请求又打了 GLM |
| E03 | 等 8 秒也不归零（`settled = false`） |
| E04a / E04b | `settled = false` |
| E04c | 新行为，基线不要求通过（应答一写完就关连接） |

共 13 项（单测 + G 段 8 块 + J 段 4 块）全部 exit=1；同一份脚本在修复后的代码上全过。

## 7. 验证与交付（T-08）

1. 定向：`RELAY_MATRIX_ONLY=G`、`test_resources.mjs`、`test_routing_core.mjs`、`test_model_switch.mjs`。
2. 全量一次：`run_all.ps1` 15 套件。本机没有第二台机器：PowerShell 套件按原顺序独占跑（共用端口、按真实时钟计时），其余 node 套件端口随机、分两路并行；`test_recent` 的 W9 之类按真实时钟的断言不和大负载套件同时跑。
3. `tplcheck.mjs`、`mirror_local.mjs`（页面 / 模板没改：active + persist + live）。
4. `snapshot_build.mjs` 出 `relay-retry-proxy.2026-12-17e`，核对入口 + 8 个 core 的字节数 / SHA256；提交后再按远端 HEAD 的内容核对一遍。
5. 文档：README、`.ai-agents/relay-dashboard/测试套件.md`、`部署与回滚.md`、`.ai-agents/handoff.md`。
6. 只提交本轮文件；`git push origin relay-core-routing`；`git ls-remote` 核对。

**实施结果**：
- 全量回归实际跑了两轮，原因如下。第一轮（候选冻结后，`T:\TEMP\ai\20261218\relay17e\suites\`、`full_all.log`，940 秒）：15 套里 14 套 exit=0，`test_chain.ps1` 29 / 2 FAIL（D7 / D8）—— 是实施中引入的回归（见 4.4：回探成功后的整级解除只对走池子的请求做了），不是测试脚本的问题。修复产品代码并补上 E08b–E10b 之后，**对最终候选重新完整跑了一轮**（第二轮，`suites-final\`、`full_final.log`）：**15 套全部 exit=0**（940 秒；chain 31、keys 65、perf 53、recent 125、ajax 44、persist 132、sessions 177 次请求、upstreams、sticky 31、force 63、settings 127、model_switch 113、release_routing 300、resources 125、routing_core 471；0 条 FAIL、0 条 PowerShell 报错）。
- 没有分两路并行、也没有多机：本机只有这一台；四个 PowerShell 套件必须独占串行，`test_recent` 的 W9 按真实时钟量输出速率，其余套件和它同时跑会抢 CPU，所以 15 套按原顺序串行跑（一轮约 16 分钟）。
- `tplcheck.mjs` 26/26（`SYNC script=C0AAF539DF5DEFA5 ok=True build=2026-12-17e`）；`mirror_local.mjs`（active + persist + live）55 PASS / 0 FAIL。快照 `.ai-agents/relay-dashboard/builds/relay-retry-proxy.2026-12-17e/`：入口 297,638 字节，SHA256 `C0AAF539DF5DEFA554148C6FCD68C5E5DC90786C8C85E1597C0D6347B052D641`；8 个 core 里 `transport.mjs`、`model-router.mjs` 与 17d 不同，其余 6 个相同；9 个文件的字节数 / SHA256 与 manifest、母本一致。

## 8. 追踪表

| 需求 | 任务 | 验收 | 状态 |
| --- | --- | --- | --- |
| R-01 | T-01 | E01、E02、单测 `nightConstraint` | 已完成（基线 FAIL → 修复后 PASS） |
| R-02 | T-02、T-02b | E03、E04a、E04b、E04c、D01–D06（17d，回归） | 已完成（同上；E04c 是新行为的护栏） |
| R-03 | T-03 | E05a、E05b、E06 | 已完成（基线 FAIL → 修复后 PASS） |
| R-04 | T-04 | E07、E05（`attempts = 1`）、D05 / D06（17d，回归） | 已完成（基线 FAIL → 修复后 PASS） |
| R-05 | T-05 | E08–E10、E08b–E10b、D03 / D04（17d，回归）、test_chain D6–D9 | 已完成（基线 FAIL → 修复后 PASS；实施中的回归由第一轮全量抓到并修复） |
| R-06 | T-00 | 6.1–6.5 | 已完成（没有放宽断言、没有增大限制、没有删测试） |
| R-07 | T-07 | F5 / F5a / F5b | 已完成（Linux 上未验证，见第 9 节） |
| R-08 | T-06、T-08 | 第 7 节 | 已完成（提交并推送 `relay-core-routing`；可上线、未部署） |

## 9. 风险与说明

- 已知语义变化（相对 17d）：夜间规则的覆盖范围收紧为第 4.5 节；显式写错的 `night_providers` 使配置被拒；`clearQuota` 从「2xx 响应头」改到「有效应答」（`count_tokens` 的 2xx 也要等 HTTP 完整结束）；回探只有有效应答才算成功；代理自己的上传方式被上游拒绝而重发不了时回 503 + Retry-After（17d 把那个 400 / 411 原样交回）；提前应答 + `Connection: close` 的连接改成 keep-alive 应答（T-02b）。
- 待验证（本机做不了）：Linux / Node 24 上 F5 的实际表现。本机没有 Linux 环境，只能保证新量法与分配器是否及时还内存无关；报告中如实标注。
- 时间窗口类断言（E03、E07）依赖 gzip 时长：48 MiB 半可压缩请求体本机实测 ≈1.7 s，等待 120–150 ms；机器更快导致窗口错过时测试会失败而不是空过。
- 真实模型能力 / 兼容性、真实 Claude Code CLI 端到端、真实跨昼夜、24h 压测、旧版迁移 / 回滚演练都没有做（O-01～O-04 继续延期）；线上版本 / 配置 / 进程没有读取也没有核验。Mock 通过不代表真实模型兼容性已验证。
- `strict` 策略和 `compatible` / `aggressive` 的差异只记录、不改（既有测试里三种模式各有覆盖，这次没有动）。
