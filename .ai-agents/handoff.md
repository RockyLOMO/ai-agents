## 目录（2026-12-18）
**项目名：reply-hub**（2026-12-18 用户明确）。就是这一个中转入口守卫 / 重试代理 + 看板：仓库目录 `relay-dashboard\`（入口 `relay-retry-proxy.mjs` + `core\*.mjs` 八个模块），脚本和文档在 `.ai-agents\relay-dashboard\`。只统一了叫法 —— 目录 / 文件名 / 管理路径 `/__relay_proxy*` / 响应头 `x-relay-proxy*` / 页面标题 / 线上目录 `D:\relay-dashboard` 都没改（物理重命名要动部署路径和全部脚本，需要用户另外安排）。

本次工作在独立 worktree **`D:\projs\ai-agents-relay-core`**（分支 `relay-core-routing`）。本轮计划：**`docs\2026-12-18-relay-core-routing-17f-review-fix-release-plan.md`**（17f：17e Review 的两个已复现问题，以此为准；第 7 / 8 / 9 节是验收记录）；上一轮：`docs\2026-12-18-relay-core-routing-17e-p1-fix-release-plan.md`（17e）；更早：17d 上线阻断项最小修复、17c 最小发布收口、17b 收口、17a 拆分。线上（AnZhi-PC）交接记录是 build **2026-12-16h**（单文件），17e / 17f 都**没有重新核验、没有动、没有发布**。

## 当前状态（2026-12-17f：17e Review 的两个已复现问题已修，达到发布门槛 = 可上线；本地提交并推送分支 `relay-core-routing`，未部署；**独立 Linux F5 实测没做**）
- **提交**：`本文件随这一次提交入库（提交号以 git log -1 relay-core-routing 为准）；推送后用 git ls-remote 核对远端 HEAD = 本地 HEAD`（基准 17e `7130fd2`）。不合并 main、不 force push。
- **代码**（build `2026-12-17f`；改了入口 `relay-dashboard\relay-retry-proxy.mjs` 和**一个** core 模块 `core\key-pool.mjs`，其余七个与 17e 快照 SHA256 相同；配置项、页面、部署模板、状态文件格式不变）：
  - **上游的错误原样交回、而请求体还没收完**（入口 `passThrough`）：状态码不是 2xx 就 `dropUpload(clientRes); lingerClose(clientRes);`，和 `replyJson` / `passError` 同样两步。17e 漏了这条路（`!needBody` 的那些状态直接 `writeHead` + `pipe`）：8 MiB 的请求在错误应答开始以后，剩下的请求体还整份留着并记账；预算被别的在途请求占着时多一次 Buffer 拒绝，并把已经开始交回的错误应答 `destroy` 掉（客户端只拿到前半段 + `ECONNRESET`）；`Connection: close` 的应答头还是 close。
  - **这个请求不再选的 key（`shunned`）统一生效**：`KeyPool.candidates(model, pooled, now, lv, skip)` / `earliestKey(model, skip)` / `tryProbe(model, pooled, now, lv, skip)` 多一个 `skip`（稳定 ID 的 Set）；入口 `handle` 三处带上 `shunned` —— 选 key（原来在结果上 `.filter`）、half-open 回探、额度错误后的 key 轮换（`rest` 里过滤 `null`）。全被跳过时 `tryProbe` 回 `null` 且**不写 `probing` / `probeAt`**：不算一次回探，名额留给别的请求。17e 只在正常选 key 那一处过滤，同一个请求刚说过「不再用它发送」，转头又拿它回探 / 重发。
- **测试**（全部本地 mock / 假时钟 / 假 key）：
  - **先复现、后修复**：17e 快照 + 最终版测试脚本（`T:\TEMP\ai\20261218\relay17f\base\`，日志 `…\relay17f\baseline\`）：K 段 H01 / H02 / H03（`test_resources.mjs`）、H 段 H04 / H05 / H06（`test_release_routing.mjs`）、单测 D14 **共 7 块，全部 exit=1**，各自挂在预期的那条断言上；修复后同一份脚本全过。没有放宽断言、没有增大限制、没有删测试。改代码之前另用只读探针量过 17e 的表现（`…\relay17f\probe\probeA.mjs`，数在计划文档第 3 节）。
  - 新增断言：`test_resources.mjs` K 段 13 项（H01–H03：预算被占时不掐断已经开始的错误应答、Buffer 拒绝 0；只排空不记账；两种连接上应答完整、`Connection: close` 改 keep-alive）、`test_release_routing.mjs` H 段 19 项（H04–H06：单 key 时本请求不拿放弃过的 key 回探且不占名额、别的请求同一时刻能回探恢复；多 key 时用没被放弃的 key 回探；清空熔断之后轮换也不选它）、`test_routing_core.mjs` +6（D14–D14f）。上游命中次数都是按真实发到假上游的请求断言的。
  - **全量回归一轮**（`suites\`、`full_final.log`，960 秒）：**15 套全部 exit=0**：chain 31、keys 65、perf 53、recent 125、ajax 44、persist 132、sessions 177 次请求、upstreams、sticky 31、force 63、settings 127、model_switch 113、**release_routing 319**（+19）、**resources 138**（+13）、**routing_core 477**（+6）；0 条 FAIL、0 条 PowerShell 报错。
  - F5 量法和阈值没改；Windows 上存活堆 / ArrayBuffer 9.0 / 0.3 → 9.1 / 0.3 → 9.7 / 0.3 → 9.7 / 0.3 MiB，不 GC 的 RSS ≈66 → ≈338 → ≈683 → ≈329 MiB。
  - 只换版本号的断言：`test_recent.ps1`（7 处）、`test_perf.ps1`（2 处）、`verify_page.mjs`、`test_settings.mjs`、`test_routing_core.mjs`（J2b）、`test_release_routing.mjs`（M01 / M34e / C14），共 19 处。
- **部署链**：`tplcheck.mjs` **26/26**（`T:\TEMP\ai\20261218\relay17f\tplcheck.log`；`SYNC script=ABD2A09637A133AC ok=True build=2026-12-17f`）；`mirror_local.mjs` 只跑 active + persist + live 一个变体：**55 PASS / 0 FAIL、ALL PASS**（verify_page 46 + test_live 8 + 合计行；`mirror-active\`、`mirror-active.log`）。
- **快照**：`.ai-agents\relay-dashboard\builds\relay-retry-proxy.2026-12-17f\`（入口 + `core\` 8 个 + `manifest.json` 共 9 个源码文件；入口 299,780 字节，SHA256 前 16 位 **`ABD2A09637A133AC`**，完整 `ABD2A09637A133ACEBE50DBD1D8EB966A5457AE302FC420BC093394626FC8AA6`）；`snapshot_build.mjs` 生成，并核对 9 个文件的字节数 / SHA256 与 manifest、母本一致；17a–17e / 16h 快照原样保留。
- **文档**：`docs/2026-12-18-relay-core-routing-17f-review-fix-release-plan.md`（新）、`relay-dashboard/README.md`（17f 一节；17e 一节里快照的字节数 / 哈希更正为 297,638 / `C0AAF539DF5DEFA5`，原来写的和入库快照对不上）、`.ai-agents/relay-dashboard/测试套件.md`（17f 节 + 底数）、`.ai-agents/relay-dashboard/部署与回滚.md`（17f 节：行为变化、配置核对清单没有新增、上线 / 回滚步骤）、本文件。
- **延期（记录，不影响上线）**：O-01 `forwardPlain` 最终 429 的标记统一及其历史错误选择；O-02 `tr.sentAt` 回滚与性能指标精度；O-03 新渠道 / 同模型跨 provider 能力校验 / 分时计费；O-04 真实模型兼容矩阵、真实跨昼夜、24h 压测、旧版迁移 / 回滚演练、UI；`strict` 策略差异只记录。
- **没做 / 未验证**：**独立 Linux F5 实测**（用户本轮要求把结果补进验收文档 —— 本机没有 Linux 环境，也没有拿到现成的结果；计划文档第 9 节写了怎么补）；真实 Claude Code CLI 端到端、真实模型能力 / 兼容性、真实昼夜切换；线上版本 / 配置 / 进程没有读取也没有核验。**Mock 通过不代表真实模型兼容性已验证；没有部署、没有声称已上线。**

## 17e（上一轮，随 17f 一起上线；细节见 17e 计划文档和 README 的 17e 一节）
改了入口 + `core\transport.mjs`、`core\model-router.mjs`（其余六个 core 模块与 17d 相同）：
- **T-01 统一路由硬约束**：`core/model-router.mjs` 的 `nightConstraint(rules, overrides, fallback)` —— 夜间的时间窗 / 允许的 provider / 宽限 / 强制截止只从编译后的 `night-limit` / `night-switch` 规则读；`routing_rules` 对这两条规则只认 `enabled` / `match.timeWindows`（恰好一个、两条一致）/ `action` / `switch` / 不能改 `phase`，别的写法整份拒绝；显式写了 `night_providers` 却有现在没有的 provider → `compile` 抛错。
- **T-02 / T-02b 请求资源生命周期**：`Transport.budget()` 加 `closed`；`StreamBody.discard()`；入口 `clientReq.trace.live = live`，`replyJson` / `passError` 开头 `dropUpload`；`lingerClose`（请求体没收完就要应答的 `Connection: close` 连接 → 应答改成 keep-alive）。
- **T-03 key 池热加载一致性**（入口 `handle`）：`home`、`resync()`、`gone()`；拿到并发槽之后、发送之后、`readAll` 之后都 `resync`；key 已不在池里 / 排队期间被熔断 → `finish()` + `shunned.add` + `continue`；key 专属的冷却 / 限额写入加 `!gone()`。
- **T-04 统一最终发送准入**：`Transport.send` 的 `check()`；`handle` 的 `admitted` 依次返回 `client` / `night` / `key` / `attempts` / `budget`；`forwardPlain` 的返回 `night` / `attempts` / `budget`。被拒时 `sends--`、回滚 `sentOnce` / `attempted` / `tr.sentAt`。
- **T-05 统一有效应答确认**（入口 `passThrough` 的 `confirm()`，幂等）：非流式等 `res` 的 `end` 且 `res.complete` 且客户端没断开；流式等完整、合法的 `message_start`。回探成功（自带凭证的也做）、清限额证据、会话绑定 / 恢复目标都在同一个点。
- 回归：E01–E10（+ E08b–E10b）、E03 / E04a–E04c、单测 +12；17e 最终候选全量 15 套 exit=0（940 秒）。

## 已锁定约束与原因
- **发布等用户明确的本次上线授权**：不碰 AnZhi-PC、不读取 / 修改线上配置、不切换线上实例；只提交并推送 `relay-core-routing`（不合并 main、不 force push、不推别的分支）。提交不加 Claude 署名行。
- **只在 worktree `D:\projs\ai-agents-relay-core` 里干活**，不在 `D:\projs\ai-agents` 里改；别 bare `git stash`。
- **绝不调用生产 Key**（套件全是本地 mock + 假凭据）；**不打印 key / 口令**；凭据只放 `D:\home\.envKeys\`。
- 不得调整的既有决策：夜间 1000 > 高峰 900 > 手动 800 > 已有绑定 700 > 原请求 0；工作日 09:00–12:00 / 14:00–18:00 高峰 Flash 新会话分流 GLM、已有会话空闲满 10 分钟且安全点才迁；GLM-5.4 ↔ Kimi K3（单请求去重）、M3.1 Flash → GLM-5.3 Flash、M4 无跨模型兜底；夜间 23:00–次日 09:00、合格实际绑定宽限最多 300 秒、23:05:00 起绝不新发 New API（在途不打断）。by / want、restore、按 requested 隔离、CAS、count_tokens 只读、能力硬检查、版本化持久化、Basic Auth / 脱敏都保留。回探节奏、「同一模型同一时刻只放一个」、冷却怎么记也没动。
- 夜间规则是硬准入：发送前同步复核必须保持到 `request()` 之间无 await。
- 测试断言数不减少；语义变更用新行为断言并列在测试文档；新回归先在上一版快照上跑出 FAIL。
- 工具坑：Bash 里 `cd` 会改 harness 工作目录（用绝对路径，或用完显式回项目根）；Bash 命令（包括 `node -e "…"` 的双引号串）里别带反引号；node 套件用 Bash + `NO_PROXY=127.0.0.1,localhost`，PS 套件用 PowerShell 工具；`run_all.ps1` 期间别开 Edge / `mirror_local`；给 Edit 传 `old_string` 前先 Read 那几行照抄；`ERR[400][1]`（数字键不能点访问）；往 CRLF 文件里插多行用脚本按原 EOL 写；`test_release_routing.mjs` 的段如果重写，先写到临时文件再用脚本按锚点拼接；`node http.request` 的 `headers` 里不能出现值为 `undefined` 的键；默认全局 agent（Node 19 起 keepAlive）和 `agent: false`（`Connection: close`）在"上传没结束就收到应答"的场合行为不同，探针要两种都跑。17f 新踩的：fastsh 的 `rg` 会吃掉模式里的 `\(`（复杂正则用 Grep 工具）；`grep -c $'\r$'` 在 Git Bash 里数的是全部行（判断行尾用 `git ls-files --eol`）；同一份代理日志被整套件共用，数「过载」这类行要按用例开始时的文件长度切；触发熔断的请求如果自己接着去回探，会占掉 half-open 的名额，想让"排在后面的那条请求"回探就得让它因额度错误直接收尾（429、没有别的 key 可换），不能用 503 / 401（那两种会继续换 key）。

## 修改文件（17f，相对 17e 基线 `7130fd2`）
- 产品：`relay-dashboard/relay-retry-proxy.mjs`（`passThrough` 里的 `dropUpload` / `lingerClose`、选 key / 回探 / 轮换三处带 `shunned`、`dropUpload` 和 `shunned` 的注释、文件头 17f 段、`BUILD`）、`relay-dashboard/core/key-pool.mjs`（`candidates` / `earliestKey` / `tryProbe` 的 `skip`）。
- 测试：`scripts/test_resources.mjs`（138：K 段 H01–H03、假上游的 `early` 回法）、`scripts/test_release_routing.mjs`（319：H 段 H04–H06；`DAY` / `res0` / `keysOf` 挪到 G 段外面；`RELAY_MATRIX_ONLY` 默认含 H）、`scripts/test_routing_core.mjs`（477：D14–D14f）、`test_recent.ps1` / `test_perf.ps1` / `verify_page.mjs` / `test_settings.mjs`（build 号 17f）。
- 快照：`.ai-agents/relay-dashboard/builds/relay-retry-proxy.2026-12-17f/`（新，10 个文件：9 源码 + manifest）。
- 文档：`docs/2026-12-18-relay-core-routing-17f-review-fix-release-plan.md`（新）、`relay-dashboard/README.md`、`.ai-agents/relay-dashboard/{测试套件.md,部署与回滚.md}`、`.ai-agents/handoff.md`。
- 一次性日志 / 脚本在 `T:\TEMP\ai\20261218\relay17f\`，不入库。

## 17f 有意识的语义变更（相对 17e）
1. 上游的错误经 `passThrough` 原样交回、而请求体还没收完：剩下的只排空、不缓存、不记账（不多出 Buffer 拒绝、不掐断已经开始交回的应答）；`Connection: close` 的连接应答改成 keep-alive。
2. 一个请求不再选的 key：half-open 回探、额度错误后的 key 轮换也不选；池里的 key 都被这个请求放弃过时它不回探、也不占回探的名额，把最近一次 / 最后一次上游报错带回（带 `Retry-After`），回探由下一条请求做。
3. 这类请求在「最近记录」里的请求大小是应答开始前已经收到的字节数（同 17e 的 `passError`）。
4. build 号 `2026-12-17f`。

## 下一步 / 阻塞
- **可上线**：等用户明确的本次上线授权。有授权的发布执行者按 `.ai-agents/relay-dashboard/部署与回滚.md` 17f 一节执行（核对线上实际 BUILD → 备份 → 配置核对清单（17f 没有新增；17e 的两条和 17a–17d 的各条都要核对）→ 彩排 → 入口和 core 一起换（这次 `key-pool.mjs` 变了）→ 健康检查 `build=2026-12-17f` → `verify_page.mjs 2026-12-17f` / `test_live.mjs`）。
- **独立 Linux F5 实测：没做；用户 2026-12-18 决定先按没做提交，以后再补**（不用再问怎么处理）。拿到 Linux 上的结果（Node 24、检出本分支，在 `.ai-agents\relay-dashboard\scripts` 下 `node test_resources.mjs`，打出的 `F5 内存（MiB）…` 那一行 + 最后的 `PASS <n> checks` 行）之后，用一次只改文档的提交补进计划文档第 9 节和 `测试套件.md` 的 17f 一节；在那之前这两处如实写的是「没做」。
- 达到门槛即停止：不制定下一轮计划，不做 O-01～O-04，不自动开启下一轮全项目 Review。
- 真实模型能力 / 真实 CLI 端到端仍待后续授权实测（`模型能力核验.md`）。
