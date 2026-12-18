# reply-hub 2026-12-17f Review 修复收口实施计划（含验收记录）

> 基准：分支 `relay-core-routing`，提交 `7130fd2c3200d1860ef1ccecaddc83e7f6cc990d`（build 2026-12-17e）。只处理本轮 Review 的两个已复现问题，补 H01–H06 和单测 D14，出 17f 快照。
> 执行方式：本计划由同一个 Agent 直接实施；每个问题先把回归测试写出来、在 17e 基线上跑出 FAIL，再改代码跑到 PASS。

## 1. 文档信息

| 项 | 内容 |
| --- | --- |
| 状态 | 已实施并验证（2026-12-18；任务状态见第 8 节，结果见第 7 节）；2026-12-18 21:12 已上线（`relay-core-routing` 合并进 `main` 后发布，见第 10 节和 `.ai-agents\relay-dashboard\部署与回滚.md` 的 17f 一节）。**独立 Linux F5 实测没有做**（本机没有 Linux 环境，也没有拿到现成的实测结果），见第 9 节 |
| 基准 | 已确认：`git rev-parse HEAD` = `origin/relay-core-routing` = `7130fd2`，工作区干净；`main` = `origin/main` = `ea5f0b4`，没有动 |
| 范围 | 产品：入口 `relay-dashboard/relay-retry-proxy.mjs`、`relay-dashboard/core/key-pool.mjs`（其余七个 core 模块与 17e 快照 SHA256 相同）。测试：`test_release_routing.mjs`（新增 H 段）、`test_resources.mjs`（新增 K 段）、`test_routing_core.mjs`（单测 D14）、各脚本里的版本号断言。文档：本文、README、测试套件、部署与回滚、handoff |
| 不做 | 新功能、重构、路由规则 / 业务策略的改动；O-01～O-04 继续延期；不合并 main、不部署、不开启下一轮全项目 Review |
| 环境 | 本机 Windows 10 LTSC、Node v24.22.2、i7-4790；没有 WSL / Docker / Linux 机器，线上机器不碰 → 全部回归在本机跑 |

## 2. 需求

| ID | 优先级 | 内容 |
| --- | --- | --- |
| R-01 | MUST | `passThrough` 提前透传上游错误时复用现有 `dropUpload` / `lingerClose`：剩余请求体不再缓存、不触发额外 Buffer 拒绝、不截断已经开始的错误应答 |
| R-02 | MUST | KeyPool 的正常选 key、key 轮换、half-open 回探统一遵守当前请求的 `shunned` 约束；保留其他请求正常回探恢复的能力 |
| R-03 | MUST | 两个问题都先补可复现的 Mock 回归测试、在 17e 基线上跑出 FAIL，再做最小代码修复；验证真实上游命中次数、错误响应完整性、并发槽与 Buffer 归零 |
| R-04 | MUST | 执行受影响的路由、资源、核心模块回归；更新发布快照及 manifest；文档；提交并推送 `relay-core-routing`、核对远端 HEAD |
| R-05 | MUST | 把独立 Linux F5 实测结果补入验收文档 |
| R-06 | MUST | 不扩大重构范围、不加新功能、不重新设计路由规则、不改已确认的业务策略；O-01～O-04 继续延期；通过后冻结代码、提交推送、等上线授权；不合并 main、不部署、不自动开启下一轮全项目 Review |

## 3. 现状与差距（已确认，行号 = 17e 基线）

| 事实 | 位置 | 差距 |
| --- | --- | --- |
| 代理提前应答时通知还没收完的请求体「剩下的只排空、不保留」这件事，只在 `replyJson` 和 `passError` 里做了 | 入口 `replyJson` 611、`passError` 626 | 上游的错误经 `passThrough` 原样交回的那些状态（不在 `needBody` 里的 400 / 401 / 404 / 500 / 502…）没有做：此时 `StreamBody` 还在把剩下的请求体一块块存进 `cs` 并给预算记账（R-01） |
| `passThrough` 直接 `writeHead` + `pipe` | 入口 674–675 | 这条连接是 `Connection: close`、而请求体还没收完时，Node 应答一写完就关连接，客户端还在写 → 复位，应答可能丢（17e 的 `lingerClose` 只接在了 `replyJson` / `passError` 上） |
| `shunned`（本请求不再选的 key）只在算 `avail` 那一处过滤 | 入口 1007 | half-open 回探（`tryProbe` → `earliestKey`，1015）和额度错误后的 key 轮换（1183）不看它：同一个请求刚说过「不再用它发送」，转头又拿它回探 / 重发（R-02） |
| `KeyPool.candidates` / `earliestKey` / `tryProbe` 没有「排除」参数 | `core/key-pool.mjs` 106–112、174–185 | 约束只能由调用方在结果上过滤，回探和轮换这两处没法在「挑哪把」的时候带上 |

**17e 基线实测**（只读探针 `T:\TEMP\ai\20261218\relay17f\probe\probeA.mjs`，全部本地 mock）：

| 场景 | 17e 上的表现 |
| --- | --- |
| 上传 8 MiB 的途中上游回 500、应答分两段（第二段压着）；客户端先发 256 KiB、拿到应答头以后把剩下的发完 | 应答头 `Connection: close`（客户端要求的就是回完即关）；**剩下的请求体整份留下并记账**：记账从 262,144 涨到 8,388,697 字节（= 整个请求体）；应答本身完整、上游只收到 1 个请求 |
| 同上，但预算 16 MiB 里已有另一条在途请求压着 12 MiB | **Buffer 拒绝 1 次**（`rejected.budget = 1`）、日志多一条「过载（budget）」；**已经开始交回的 500 被掐断**：客户端只拿到 60,061 字节里的 30,030 + `ECONNRESET` |
| 上游一上来就把整个错误应答发完、客户端一次把 8 MiB 全写出去（E04b 的发法），`Connection: close` 连发 30 次 | 30 / 30 完整（这个次序下应答先于上传结束，没丢），但应答头是 `Connection: close`；记账峰值 1.18 MB |

## 4. 设计

### 4.1 `passThrough` 里的上游错误（R-01，T-01）

`writeHead` 之前加一行：状态码不是 2xx 就 `dropUpload(clientRes); lingerClose(clientRes);` —— 和 `passError` 同样两步、同一个位置语义。

- 为什么是「不是 2xx」：2xx 到这里的时候请求体已经全部交给上游了（`StreamBody.send` 对 2xx 等发完才交出应答），`discard` 是空操作；上游 ≥ 300 时 `StreamBody.send` 本来就按「提前的错误」处理（不再往上发），这个请求也不会再重发，剩下的请求体没有用处。
- `dropUpload` → `StreamBody.discard`：`over = true`、丢掉 `cs`、摘水龙头、`drainRest`（有多少丢多少，`upload_idle_timeout_ms` 内没有新数据才断开）。之后 `'data'` 一进来就返回，**不缓存、不 `budget.add`** —— 既不会把预算挤爆，也不会走到 `fail()` → `onFail` → `onRequestError` → `replyJson` 把已经开始交回的应答 `destroy` 掉。
- `lingerClose`：请求体声明了而且还没收完、这条连接是回完即关的 → `clientRes.shouldKeepAlive = true`。
- 请求体已经收完的（`transport.readRequest`、`whole()`、`forwardPlain`）两步都是空操作，行为不变。

### 4.2 `shunned` 约束（R-02，T-02）

`core/key-pool.mjs` 三个方法多一个可选参数 `skip`（这个请求不再选的 key 的稳定 ID 集合，不给 = 不排除）：

| 方法 | 改动 |
| --- | --- |
| `candidates(model, pooled, now, lv, skip)` | 候选里不带 `skip` 里的 key。客户端自带凭证的虚拟 key `NO_KEY` 不受影响 |
| `earliestKey(model, skip)` | 跳过 `skip` 里的 key 再挑冷却最早到期的；全都被跳过 → `null` |
| `tryProbe(model, pooled, now, lv, skip)` | 用 `earliestKey(model, skip)`；挑不出来 → 返回 `null`，**而且不写 `probing` / `probeAt`** —— 这不算一次回探，名额留给别的请求 |

入口 `handle` 三处把 `shunned` 带进去：选 key 的 `candidates`（原来在结果上 `.filter`，现在交给 KeyPool）、half-open 的 `tryProbe`、额度错误后的 key 轮换（`rest` 里过滤掉 `null`）。没有别的改动：回探节奏、「同一模型同一时刻只放一个」、冷却怎么记、路由规则都没动。

「保留其他请求的回探恢复能力」落在这两点上：`shunned` 只属于当前请求（不往池子里写任何状态）；当前请求挑不出能回探的 key 时 `tryProbe` 什么都不留，下一条没有放弃过 key 的请求同一时刻就能回探。

## 5. 任务分解

| ID | 名称 | 依赖 | 修改位置 | 状态 |
| --- | --- | --- | --- | --- |
| T-00 | 回归先行：K 段（H01–H03）、H 段（H04–H06）、单测 D14，在 17e 基线上跑出 FAIL | — | 只改测试和夹具 | 已完成（7 块全部 exit=1，见第 6 节） |
| T-01 | `passThrough` 的 `dropUpload` / `lingerClose` | T-00 | 入口 `passThrough`、`dropUpload` 的注释、文件头 17f 段 | 已完成 |
| T-02 | `shunned` 统一：KeyPool 的 `skip` + 入口三处 | T-00 | `core/key-pool.mjs`、入口 `handle` | 已完成 |
| T-03 | BUILD 改 `2026-12-17f`，版本号断言同步 | T-01、T-02 | 入口 `BUILD`；7 个脚本 19 处 | 已完成 |
| T-04 | 定向回归 → 一次全量 → 模板 / 镜像 → 快照 / manifest | T-03 | 见第 7 节 | 已完成 |
| T-05 | 文档 → 提交并推送 `relay-core-routing` | T-04 | 本文档、README、测试套件、部署与回滚、handoff | 已完成（提交号以 `git log` 为准） |
| T-06 | 独立 Linux F5 实测结果补入验收文档 | — | 本文档第 9 节、`测试套件.md` | **没做**：没有可用的 Linux 环境，也没有拿到现成的结果（见第 9 节）。用户 2026-12-18 决定先按没做提交，结果以后用一次只改文档的提交补上 |

## 6. 回归测试（先在 17e 基线上 FAIL，修复后 PASS）

### 6.1 `test_resources.mjs` 新增 K 段（`RELAY_K_CASES=H01,H02,H03` 可只跑这几块）

夹具改动：假上游多一种回法 `early`（请求头一到就回 `mode.status` + `mode.body`，不等请求体；`mode.split` > 0 = 先发这么多字节、其余的等测试放行）。

| 编号 | 场景与步骤 | 断言（修复后） | 17e 基线实测 |
| --- | --- | --- | --- |
| H01 | 预算 16 MiB；A 的 12 MiB 请求体压在上游不应答（占 12 MiB）。B 边收边发 8 MiB：先发 256 KiB，上游请求头一到就回 500（60 KB 的错误体，分两段），代理开始原样交回；B 把剩下的 7.75 MiB 发完；放行上游的后半段和 A | B：500、应答体一字节不少、客户端没有连接错误；A 200；上游只收到这 2 个请求；`rejected.budget = 0`；这条用例里没有「过载」日志；并发槽 / 队列 / Buffer 归零 | H01d 挂：应答体不完整（只到前半段）+ `ECONNRESET`；`rejected.budget = 1`；日志多一条「过载（budget）」 |
| H02 | 默认预算；`Connection: close` 的连接；其余同 H01（没有 A） | 应答开始后客户端把剩下的发完：记账不超过应答开始前已经发出的 256 KiB（修复后实测 262,144 = 应答开始时的数）；应答头是 `Connection: keep-alive`；500 原样完整交回、`x.err` 为空、上游 1 次、Buffer 拒绝 0 次；没有「过载」日志；归零 | H02c 挂：记账停在 8,388,698 字节（应答开始时 262,144）；另一轮挂在应答头是 `close` |
| H03 | 客户端一次把 8 MiB 全写出去（E04b 的发法），上游一上来就把整个 502 应答发完；`Connection: close`（每次新连接）和 keep-alive（同一条连接）各 6 次 | 12 次都原样、完整拿到 502（60 KB），没有连接错误；两种连接的应答头都是 `keep-alive`；上游 12 次、Buffer 拒绝 0、没有「过载」日志；归零 | H03b 挂：`Connection: close` 那六次的应答头是 `close`（12 次完整这一条基线也过） |

### 6.2 `test_release_routing.mjs` 新增 H 段（`RELAY_MATRIX_ONLY=H`；`RELAY_H_CASES=H04,H05,H06`）

夹具改动：G 段里的 `DAY` / `res0` / `keysOf` 挪到外面（H 段也用），G 段内容不变。断言的都是**真正发到上游的请求**（次数、用的是哪把 key、是谁发的）。

| 编号 | 场景与步骤 | 断言（修复后） | 17e 基线实测 |
| --- | --- | --- | --- |
| H04 | 池里只有 `main-1111`，`max_concurrent: 1`。Z（请求 Kimi、兜底到 GLM）用 1111 发 GLM、压着；R 到达、也选了 1111、排队。Z 的 GLM 回 503 → 1111 × glm 熔断 5 分钟，Z 503 交回、不回探 | R 拿到槽：不再用 1111 —— 不拿它发、也不拿它回探；没有别的 key → 不回探，把最近一次的上游报错（Z 的 503）带回；Z 之后上游没有新请求。紧接着的 Y（没放弃过 key）**同一时刻**就能回探：上游给 200 → 回探成功，1111 `active`、Y 200；归零 | H04d 挂：R 自己拿刚放弃的 1111 回探了一次（上游多 1 个请求），拿到 429 |
| H05 | 三把 key（文件顺序 2222 / 3333 / 1111）：2222、3333 先各被 401 熔断 60 分钟。Z 用 1111 发 GLM、压着；R 选了 1111、排队。Z 的 GLM 报额度错误 → 1111 × glm 熔断，Z 429 交回、不回探 | R 拿到槽：不再用 1111；整层都在熔断、到了回探间隔 → 用**没被它放弃的 key 里冷却最早到期的那把**（2222）回探，额度错误 → 429 交回。Z 之后上游只收到 1 个请求、用的是 2222；归零 | H05e 挂：R 拿 1111 回探（上游那一个请求用的是 1111） |
| H06 | 两把 key，`max_concurrent: 1`。R1（1111）压着；key 池原样重写（换实例）；R 到达、又选到 1111、排队。R1 的 1111 报额度错误 → R 先拿到槽、换 2222 发出（压着）。此时清空熔断：1111 又可用。R 的 2222 也报额度错误 → 要换 key | R 不选它已经放弃过的 1111（哪怕此刻又可用）；没有别的可换 → 429 交回，上游没有再收到 R 用 1111 发的请求。这之后上游只多收到 R1 的重发（它没放弃过 1111），R1 200；归零 | H06f 挂：R 轮换回 1111 并 200（上游多 2 个 1111 的请求，其中 1 个是 R 的） |

### 6.3 单测（`test_routing_core.mjs`，471 → 477）

D14–D14f（KeyPool 的 `skip`）：`candidates` 不带被放弃的 key、`NO_KEY` 不受影响；拿这些候选轮换 9 次只落在没被放弃的两把上，会话绑定的正好是被放弃的那把时在剩下的里面分；`earliestKey(…, skip)` 跳过它挑冷却最早到期的、全被跳过 → `null`；`tryProbe(…, skip)` 回探用的是没被放弃的那把；全被放弃 → 不回探，且 `probing` / `probeAt` 都没动；紧接着的另一个请求同一时刻照常回探。基线挂在 D14（`candidates` 的第 5 个参数被忽略）。

### 6.4 基线复现记录（17e 快照 + 最终版测试脚本，2026-12-18）

把 17e 快照和**最终版**测试脚本复制到 `T:\TEMP\ai\20261218\relay17f\base\`（夹具的母本目录解析到快照副本），逐个跑（日志 `…\relay17f\baseline\`）：K 段 H01 / H02 / H03、H 段 H04 / H05 / H06、单测 D14 **共 7 块，全部 exit=1**，各自挂在预期的那条断言上（见上面三张表的最后一列）；同一份脚本在修复后的代码上全过。没有放宽断言、没有增大限制、没有删测试。

## 7. 验证与交付（T-04）

1. 定向：`test_routing_core.mjs`、`test_release_routing.mjs`、`test_resources.mjs` 全文件各跑一遍。
2. 全量一次：`run_all.ps1` 15 套（四个 PowerShell 套件和 `test_recent` 的真实时钟断言要求机器安静，按原顺序串行）。
3. `tplcheck.mjs`、`mirror_local.mjs`（页面 / 模板没改：active + persist + live）。
4. `snapshot_build.mjs` 出 `relay-retry-proxy.2026-12-17f`，核对入口 + 8 个 core 的字节数 / SHA256。
5. 文档；只提交本轮文件；`git push origin relay-core-routing`；`git ls-remote` 核对。

**实施结果**：

- 定向：routing_core **477**（+6）、release_routing **319**（+19）、resources **138**（+13），全 exit=0。
- 全量回归一轮：见下方「全量结果」。
- 快照 `.ai-agents/relay-dashboard/builds/relay-retry-proxy.2026-12-17f/`：入口 299,780 字节，SHA256 `ABD2A09637A133ACEBE50DBD1D8EB966A5457AE302FC420BC093394626FC8AA6`；8 个 core 里 `key-pool.mjs`（25,257 字节）与 17e 不同，其余 7 个相同。

- 全量结果（最终候选，`run_all.ps1` 15 套串行，960 秒，日志目录 `T:\TEMP\ai\20261218\relay17f\suites\`、总览 `full_final.log`）：**15 套全部 exit=0** —— chain 31、keys 65、perf 53、recent 125、ajax 44、persist 132、sessions 177 次请求、upstreams、sticky 31、force 63、settings 127、model_switch 113、release_routing **319**（+19）、resources **138**（+13）、routing_core **477**（+6）；0 条 FAIL、0 条 PowerShell 报错。只跑了一轮：这一轮没有抓到回归（17e 那次是定向套件没测到的自带凭证回探，这次改动的两条路径各自都有定向回归，全量里的 `test_chain` D6–D9、`test_keys` 的回探 / 轮换各条也都过了）。
- `tplcheck.mjs` **26/26**（`T:\TEMP\ai\20261218\relay17f\tplcheck.log`；`SYNC script=ABD2A09637A133AC ok=True build=2026-12-17f`）；`mirror_local.mjs` 只跑 active + persist + live 一个变体（页面 / 模板 / 配置结构没改）：**55 PASS / 0 FAIL、ALL PASS**（verify_page 46 + test_live 8 + 合计行；`mirror-active\`、`mirror-active.log`）。
- 快照由 `snapshot_build.mjs` 生成并核对：9 个源码文件的字节数 / SHA256 与 `manifest.json`、母本一致。


## 8. 追踪表

| 需求 | 任务 | 验收 | 状态 |
| --- | --- | --- | --- |
| R-01 | T-01 | H01、H02、H03、E04a–E04c（17e，回归） | 已完成（基线 FAIL → 修复后 PASS） |
| R-02 | T-02 | H04、H05、H06、单测 D14–D14f、E05a / E05b / E06（17e，回归） | 已完成（基线 FAIL → 修复后 PASS） |
| R-03 | T-00 | 6.1–6.4 | 已完成（没有放宽断言、没有增大限制、没有删测试） |
| R-04 | T-03、T-04、T-05 | 第 7 节 | 已完成 |
| R-05 | T-06 | 第 9 节 | **没做**（没有可用的 Linux 环境，也没有拿到现成的实测结果）；用户 2026-12-18 决定先按没做提交，结果以后用一次只改文档的提交补上 |
| R-06 | — | 全程 | 冻结前已遵守：没有新功能 / 重构 / 路由规则 / 业务策略改动；O-01～O-04 没动；没有自行合并 main、没有部署、没有开启下一轮 Review。冻结后用户 2026-12-18 授权「合并到 main 并部署」，见第 10 节 |

## 9. 风险与说明

- **已知语义变化（相对 17e）**：① 上游的错误经 `passThrough` 原样交回、而请求体还没收完时，剩下的请求体只排空、不缓存、不记账；这条连接是 `Connection: close` 的，应答改成 keep-alive（17e 只对 `replyJson` / `passError` 这样做）；② 一个请求不再选的 key，回探和额度错误后的 key 轮换也不选；池里的 key 都被这个请求放弃过时它不回探（把最近一次 / 最后一次上游报错带回，带 Retry-After），回探由下一条请求做；③ 这类请求在「最近记录」里的请求大小是应答开始前已经收到的字节数（不再等上传收完，和 17e 的 `passError` 一样）；④ build 号 `2026-12-17f`。
- **独立 Linux F5 实测：没有做**（用户 2026-12-18 决定先按没做提交，结果以后用一次只改文档的提交补上）。本机没有 WSL / Docker / Linux 机器（`wsl.exe` 只剩安装入口，`docker` 不存在），仓库和本机临时目录里也没有本轮 Review 留下的 Linux 实测结果；线上机器（AnZhi-PC）不碰。F5 的量法（17e：强制 GC 后的存活堆 / ArrayBuffer、不 GC 的 RSS、四个检查点的数字进日志）没有改。**要在 Linux 上补这一项**：Node 24，检出本分支，在 `.ai-agents/relay-dashboard/scripts` 下执行 `node test_resources.mjs`（整份约 1–3 分钟，F 段会打出一行 `F5 内存（MiB）…`），把这一行和最后一条 `PASS <n> checks` 原样记进本节和 `测试套件.md`。本机 Windows 上的同一行跑了两遍（修复后）：定向那一轮 `不 GC 的 RSS —— 起点 65.1、第一波之后 337.9、三波大请求之后 695.2、回环之后 326.3；强制 GC 之后还活着的 堆 / ArrayBuffer —— 起点 9.0 / 0.3，第一波之后 9.1 / 0.3，三波之后 9.6 / 0.3，回环之后 9.7 / 0.3`；最终全量那一轮 `… 起点 65.6、第一波之后 337.8、三波大请求之后 683.0、回环之后 329.0；… 起点 9.0 / 0.3，第一波之后 9.1 / 0.3，三波之后 9.7 / 0.3，回环之后 9.7 / 0.3`（MiB；F5 / F5a / F5b 都过，和 17e 的 9.0–9.7 / 0.3 同一水平）。`node test_resources.mjs` 在 Linux 上能不能直接跑是按脚本结构判断的（路径都走 `path.join`，不依赖 Windows 专有的东西），**没有实测**。
- 时间窗口类断言：H01 / H02 依赖「应答头到达后客户端才发剩下的请求体」，由测试自己控制节奏，没有时间窗。
- 真实模型能力 / 兼容性、真实 Claude Code CLI 端到端、真实跨昼夜、24h 压测、旧版迁移 / 回滚演练都没有做（O-01～O-04 继续延期）；线上版本 / 配置 / 进程没有读取也没有核验。Mock 通过不代表真实模型兼容性已验证。
- 顺手更正：README 的 17e 一节里快照的字节数 / 哈希原来写的是 297,432 / `C4F0FBA8B7CCBA5A`，和入库的 17e 快照对不上（快照 `manifest.json`：297,638 / `C0AAF539DF5DEFA5…`；那一组数是哪一次候选的没有核实），已按 `manifest.json` 改正。

## 10. 上线记录（2026-12-18）

- 用户授权（「合并到 main 并部署」）之后：`relay-core-routing` 以合并提交 `e0c9596` 进 `main`，从 main 的检出发布；2026-12-18 **21:12:30 → 21:12:38** 切到 build `2026-12-17f`，入口中断约 7 秒，旧状态读回、守卫核对通过。
- 线上配置按清单做了最小合并（兜底链去掉 `minimax-m4`、加 `glm-5.4 → kimi-k3`，`fallback_error_pattern` 加 `1308`）；`claude_session_idle_minutes` 线上原来是 15（清单写 10），没有动，等用户定。
- 切换后 `test_live.mjs` 8 / 8，`verify_page.mjs` 42 / 46；细节、备份位置、回滚办法和下面这些遗留问题都记在 `.ai-agents\relay-dashboard\部署与回滚.md` 的 17f 一节。
- **上线才看见的**（都不在这次计划的范围里，代码没动）：① 17a 起 key 的中转分组探测丢了 `content-type`，分组只能从真实 503 报文里学（页面少一项显示、同组熔断慢一拍）；② AnZhi 的 curl 对 `-K -` 不生效，`Install-RelayProxyTask.ps1` 的 health 行不准；③ minimax-m4 没有兜底之后上游的 503 原样交回。
