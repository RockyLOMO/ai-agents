## 目录（2026-12-18）
**项目名：reply-hub**（2026-12-18 用户明确）。就是这一个中转入口守卫 / 重试代理 + 看板：仓库目录 `relay-dashboard\`（入口 `relay-retry-proxy.mjs` + `core\*.mjs` 八个模块），脚本和文档在 `.ai-agents\relay-dashboard\`。只统一了叫法 —— 目录 / 文件名 / 管理路径 `/__relay_proxy*` / 响应头 `x-relay-proxy*` / 页面标题 / 线上目录 `D:\relay-dashboard` 都没改（物理重命名要动部署路径和全部脚本，需要用户另外安排）。

本次工作在独立 worktree **`D:\projs\ai-agents-relay-core`**（分支 `relay-core-routing`）。本轮计划：**`docs\2026-12-18-relay-core-routing-17e-p1-fix-release-plan.md`**（17e：修 17d Review 的四项 P1 + 回探误判，以此为准；计划文档第 4 / 5 / 7 / 8 / 9 节已按实施结果更新）；历史：17d 上线阻断项最小修复、17c 最小发布收口、17b 收口、17a 拆分。线上（AnZhi-PC）交接记录是 build **2026-12-16h**（单文件），本轮**没有重新核验、没有动、没有发布**。

## 当前状态（2026-12-17e：四项 P1 + 回探误判已修，达到发布门槛 = 可上线；本地提交并推送分支 `relay-core-routing`，未部署）
- **提交**：`本文件随这一次提交入库（提交号以 `git log -1 relay-core-routing` 为准）；推送后用 `git ls-remote` 核对远端 HEAD = 本地 HEAD`（分支 `relay-core-routing`，基准 17d `6510390`；推送后 `git ls-remote` 核对远端 HEAD = 本地 HEAD）。不合并 main、不 force push。
- **代码**（build `2026-12-17e`；改了入口 `relay-dashboard\relay-retry-proxy.mjs` 和两个 core 模块 `transport.mjs`、`model-router.mjs`，其余六个 core 模块与 17d 快照 SHA256 相同；配置项、页面、部署模板、状态文件格式不变）：
  - **T-01 统一路由硬约束**：`core/model-router.mjs` 新增导出 `nightConstraint(rules, overrides, fallback)` —— 夜间的时间窗 / 允许的 provider / 宽限 / 强制截止只从编译后的 `night-limit` / `night-switch` 规则读；入口 `compile` 用它的返回值当 `SNAP.night`，`ModelRouter.nightActive` 和 `ProviderRouter.checkAdmission` 拿到的是同一份。`routing_rules` 对这两条规则只认 `enabled` / `match.timeWindows`（恰好一个、两条一致）/ `action` / `switch`（`forceAfterSeconds` / `graceSeconds`、`mode`）/ 不能改 `phase`，别的写法整份拒绝。配置文件 / 命令行里显式写了 `night_providers` 却有现在没有的 provider → `compile` 抛错（启动失败、热加载保留上一份）；没显式写又没有 `opencode` provider 的老配置照旧不生效、日志提示一次。
  - **T-02 请求资源生命周期**：`Transport.budget()` 加 `closed`（`release` 之后 `add` 直接返回 false、不记账、不计数）；`StreamBody.discard()`；入口 `clientReq.trace.live = live`，`replyJson` / `passError` 开头 `dropUpload`。
  - **T-02b（计划外，新回归暴露）提前应答 + `Connection: close`**：入口 `lingerClose(clientRes)` —— 请求体声明了而且还没收完、这条连接是回完即关的 → `clientRes.shouldKeepAlive = true`。原因和实测见 `测试套件.md` 17e 一节的「E04a 排查」。
  - **T-03 key 池热加载一致性**（入口 `handle`）：`home`（选 key / 登记回探时的池）、`resync()`（按稳定 keyId 到此刻的池里重新找）、`gone()`；拿到并发槽之后、发送之后、`readAll` 之后都 `resync`；key 已不在池里 / 排队期间被熔断 → `finish()` + `shunned.add` + `continue`；key 专属的冷却 / 限额写入加 `!gone()`；选 key 时过滤 `shunned`。`passThrough` 用 `x.live()` 在确认那一刻重新定位。
  - **T-04 统一最终发送准入**：`Transport.send` 的 `check()`（每个 await 之后、创建 request 之前）：先看 `signal.aborted`，再调 `admitted()`（返回原因字符串）。`handle` 的 `admitted` 依次返回 `client` / `night` / `key` / `attempts` / `budget`；`forwardPlain` 的返回 `night` / `attempts` / `budget`。被拒时 `sends--`、回滚 `sentOnce` / `attempted` / `tr.sentAt`；`key` → 本地重选（`shunned`，不占次数），`night` → `reroute()`（每请求最多一次），其余 → `budgetOut()`。streamReject / gzipReject 两处 `lastErr = null`（代理自己的上传方式被拒不算上游的结论，重发不了时 503 + Retry-After）。
  - **T-05 统一有效应答确认**（入口 `passThrough` 的 `confirm()`，幂等）：非流式（含 `count_tokens`、非 Anthropic 请求）等 `res` 的 `end` 且 `res.complete` 且客户端没断开；流式等完整、合法的 `message_start`（`validStart`）。在同一个点做：`pool.probeSuccess`（**客户端自带凭证的回探也做**：`key` 为空、下标 `NO_KEY`）、`pool.clearQuota`、会话绑定 / 恢复目标。日志的「回探成功 / 回探未成功」按 `confirmed` 写。
- **测试**（全部本地 mock / 假时钟 / 假 key）：
  - **先复现、后修复**：17d 快照 + 最终版测试脚本（`T:\TEMP\ai\20261218\relay17e\base\`，脚本 `run_baseline2.sh`，日志 `logs2\`）：单测、G 段 8 块（E01、E02、E05a、E05b、E06、E07、E08、E08b）、J 段 4 块（E03、E04a、E04b、E04c）共 13 项**全部 exit=1**，各自挂在预期的那条断言上（E04c 是新行为的护栏，不要求基线通过）；修复后同一份脚本全过。没有放宽断言、没有增大限制、没有删测试。
  - 新增断言：`test_release_routing.mjs` G 段 49 项（E01、E02、E05a、E05b、E06、E07、E08–E10、E08b–E10b）、`test_resources.mjs` J 段 7 项 + F5 拆成 F5 / F5a / F5b、`test_routing_core.mjs` +12（B4d–B4n、I4c）。
  - **全量回归跑了两轮**：第一轮（`suites\`、`full_all.log`，940 秒）15 套里 14 套 exit=0，`test_chain.ps1` 29 / 2 FAIL（D7 / D8）—— **实施中引入的回归**：第一版 `confirm()` 把 `probeSuccess` 包在 `if (x.pooled)` 里，客户端自带凭证的回探成功后整级冷却没解除（定向的四个套件和 E08–E10 的请求都走池子，没测到）。修复产品代码、另加 E08b–E10b（并拿那一版错误代码验证过它会挂在 E10b）之后，对最终候选**重新完整跑了一轮**：**15 套全部 exit=0**（940 秒；`suites-final\`、`full_final.log`）：chain 31、keys 65、perf 53、recent 125、ajax 44、persist 132、sessions 177 次请求、upstreams、sticky 31、force 63、settings 127、model_switch 113、**release_routing 300**（+49）、**resources 125**（+9）、**routing_core 471**（+12）；0 条 FAIL、0 条 PowerShell 报错。产品代码在第一轮之后改了两处（`confirm()` 对所有请求做回探成功、去掉没人读的 `x.pooled` 字段），测试脚本加了 E08b–E10b。
  - F5 新量法（没有提高阈值）：强制 GC 后存活堆 / ArrayBuffer 9.0 / 0.3 → 9.1 / 0.3 → 9.6–9.7 / 0.3 → 9.6–9.7 / 0.3 MiB；不 GC 的 RSS ≈70 → ≈342 → 655–695 → 314–355 MiB（F5a / F5b 通过）。
  - 只换版本号的断言：`test_recent.ps1`（7 处）、`test_perf.ps1`（2 处）、`verify_page.mjs`、`test_settings.mjs`、`test_routing_core.mjs`（J2b）、`test_release_routing.mjs`（M01 / M34e / C14）。
- **部署链**：`tplcheck.mjs` **26/26**（`T:\TEMP\ai\20261218\relay17e\tplcheck.log`；`SYNC script=C0AAF539DF5DEFA5 ok=True build=2026-12-17e`）；`mirror_local.mjs` 只跑 active + persist + live 一个变体（页面 / 模板 / 配置结构没改）：**55 PASS / 0 FAIL、ALL PASS**（verify_page 46 + test_live 8 + 合计行；`mirror-active\`、`mirror-active.log`）。
- **快照**：`.ai-agents\relay-dashboard\builds\relay-retry-proxy.2026-12-17e\`（入口 + `core\` 8 个 + `manifest.json` 共 9 个源码文件；入口 297,638 字节，SHA256 前 16 位 **`C0AAF539DF5DEFA5`**，完整 `C0AAF539DF5DEFA554148C6FCD68C5E5DC90786C8C85E1597C0D6347B052D641`）；`snapshot_build.mjs` 生成，并核对 9 个文件的字节数 / SHA256 与 manifest、母本一致；17a / 17b / 17c / 17d / 16h 快照原样保留。
- **文档**：`relay-dashboard/README.md`（17e 一节）、`.ai-agents/relay-dashboard/测试套件.md`（17e 节 + E01–E10 对照 + E04a 排查 + F5 + 底数）、`.ai-agents/relay-dashboard/部署与回滚.md`（17e 节：行为变化、配置核对清单新增两条、上线 / 回滚步骤）、计划文档（状态 / 偏差 / 追踪表 / 风险）、本文件。
- **延期（记录，不影响上线）**：O-01 `forwardPlain` 最终 429 的标记统一及其历史错误选择；O-02 `tr.sentAt` 回滚与性能指标精度；O-03 新渠道 / 同模型跨 provider 能力校验 / 分时计费；O-04 真实模型兼容矩阵、真实跨昼夜、24h 压测、旧版迁移 / 回滚演练、UI；`strict` 策略差异只记录。
- **没做 / 未验证**：Linux 上的内存表现（本机没有 Linux 环境，只保证新量法与分配器无关）；真实 Claude Code CLI 端到端、真实模型能力 / 兼容性、真实昼夜切换；线上版本 / 配置 / 进程没有读取也没有核验。**Mock 通过不代表真实模型兼容性已验证；没有部署、没有声称已上线。**

## 已锁定约束与原因
- **发布等用户明确的本次上线授权**：不碰 AnZhi-PC、不读取 / 修改线上配置、不切换线上实例；本轮只提交并推送 `relay-core-routing`（不合并 main、不 force push、不推别的分支）。提交不加 Claude 署名行。
- **只在 worktree `D:\projs\ai-agents-relay-core` 里干活**，不在 `D:\projs\ai-agents` 里改；别 bare `git stash`。
- **绝不调用生产 Key**（套件全是本地 mock + 假凭据）；**不打印 key / 口令**；凭据只放 `D:\home\.envKeys\`。
- 不得调整的既有决策：夜间 1000 > 高峰 900 > 手动 800 > 已有绑定 700 > 原请求 0；工作日 09:00–12:00 / 14:00–18:00 高峰 Flash 新会话分流 GLM、已有会话空闲满 10 分钟且安全点才迁；GLM-5.4 ↔ Kimi K3（单请求去重）、M3.1 Flash → GLM-5.3 Flash、M4 无跨模型兜底；夜间 23:00–次日 09:00、合格实际绑定宽限最多 300 秒、23:05:00 起绝不新发 New API（在途不打断）。by / want、restore、按 requested 隔离、CAS、count_tokens 只读、能力硬检查、版本化持久化、Basic Auth / 脱敏都保留。
- 夜间规则是硬准入：发送前同步复核必须保持到 `request()` 之间无 await。
- 测试断言数不减少；语义变更用新行为断言并列在测试文档；新回归先在上一版快照上跑出 FAIL。
- 工具坑：Bash 里 `cd` 会改 harness 工作目录（用绝对路径，或用完显式回项目根）；Bash 命令（包括 `node -e "…"` 的双引号串）里别带反引号（2026-12-18 又踩一次：串里的反引号被 shell 当成命令替换执行）；node 套件用 Bash + `NO_PROXY=127.0.0.1,localhost`，PS 套件用 PowerShell 工具；`run_all.ps1` 期间别开 Edge / `mirror_local`；给 Edit 传 `old_string` 前先 Read 那几行照抄（凭记忆写注释文字会对不上）；给 Edit 传 `new_string` 时只放代码；`ERR[400][1]`（数字键不能点访问）；往 CRLF 文件里插多行用脚本按原 EOL 写；`test_release_routing.mjs` 的段如果重写，先写到临时文件再用脚本按锚点拼接；`node http.request` 的 `headers` 里不能出现值为 `undefined` 的键（会抛 `ERR_HTTP_INVALID_HEADER_VALUE`）；默认全局 agent（Node 19 起 keepAlive）和 `agent: false`（`Connection: close`）在"上传没结束就收到应答"的场合行为不同，探针要两种都跑。

## 修改文件（17e，相对 17d 基线 `6510390`）
- 产品：`relay-dashboard/relay-retry-proxy.mjs`（`compile` 的夜间约束与 `night_providers` 校验、`dropUpload` / `lingerClose`、`passThrough` 重写确认点、`forwardPlain` 的 `admitted`、`handle` 的 `home` / `resync` / `gone` / `shunned` / 统一 `admitted` / `admission-denied` 分流、文件头 17e 段、`BUILD`）、`relay-dashboard/core/transport.mjs`（`budget` 的 `closed`、`send` 的 `check`、`StreamBody.discard`）、`relay-dashboard/core/model-router.mjs`（新增导出 `nightConstraint`）。
- 测试：`scripts/test_release_routing.mjs`（300：G 段 E01 / E02 / E05a / E05b / E06 / E07 / E08–E10 / E08b–E10b；mock 增加 `provider|模型|key`、`provider|early`、`hold.fail`）、`scripts/test_resources.mjs`（125：J 段 E03 / E04a / E04b / E04c、F5 / F5a / F5b）、`scripts/test_routing_core.mjs`（471）、`scripts/lib/relay-test-kit.mjs`（`gcHook`）、`scripts/lib/gc-hook.cjs`（新，只在测试里用）、`test_recent.ps1` / `test_perf.ps1` / `verify_page.mjs` / `test_settings.mjs`（build 号 17e）。
- 快照：`.ai-agents/relay-dashboard/builds/relay-retry-proxy.2026-12-17e/`（新，10 个文件：9 源码 + manifest）。
- 文档：`docs/2026-12-18-relay-core-routing-17e-p1-fix-release-plan.md`（新）、`relay-dashboard/README.md`、`.ai-agents/relay-dashboard/{测试套件.md,部署与回滚.md}`、`.ai-agents/handoff.md`。
- 一次性日志 / 脚本在 `T:\TEMP\ai\20261218\relay17e\`，不入库。

## 17e 有意识的语义变更（相对 17d）
1. 夜间硬约束只有一份：`routing_rules` 对夜间两条规则只认 `enabled` / `match.timeWindows` / `action` / `switch`（不能改 `phase`、`priority` 等）；显式写了 `night_providers` 却有现在没有的 provider → 配置被拒（启动失败 / 热加载保留上一份）。
2. 请求结束时关闭它的 Buffer 记账单；代理提前应答后剩下的请求体只排空、不保留（`buffered` 回到 0）。
3. 排队 / 退避 / 压缩期间被删 / 停用 / 熔断的 key 不再发，本地重新选（不占真实尝试次数）；结果只记到当前池里的同一把 key。
4. 发送前的统一准入多查了客户端取消、key 是否仍有效、真实尝试次数、重试时间预算；压缩期间过了总预算的不再发（503 + Retry-After）。
5. 代理自己的上传方式被上游拒绝（分块 400 / 411 / 415、gzip 400 / 415）而重发不了时回 503 + Retry-After（17d 把那个 400 / 411 原样交回）。
6. 回探成功 / 清限额证据 / 确认绑定都在「有效应答」那一点做：非流式（含 `count_tokens`）要 2xx 且 HTTP 完整结束，流式要完整合法的 `message_start`；回探拿到 500 / 半截 SSE 不算成功。
7. 请求体没收完就应答、而连接是 `Connection: close` 的 → 应答改成 keep-alive（不再被连接复位弄丢）。
8. build 号 `2026-12-17e`。

## 下一步 / 阻塞
- **可上线**：等用户明确的本次上线授权。有授权的发布执行者按 `.ai-agents/relay-dashboard/部署与回滚.md` 17e 一节执行（核对线上实际 BUILD → 备份 → 配置核对清单（17e 新增：`night_providers` 建议显式写 `["opencode"]`；`routing_rules` 里夜间两条规则的覆盖只能是允许的键，否则新版本起不来）→ 彩排 → 入口和 core 一起换（这次 `transport.mjs`、`model-router.mjs` 变了）→ 健康检查 `build=2026-12-17e` → `verify_page.mjs 2026-12-17e` / `test_live.mjs`）。
- 达到门槛即停止：不制定 17f，不做 O-01～O-04。
- Linux 上的 F5 表现、真实模型能力 / 真实 CLI 端到端仍待后续授权实测（`模型能力核验.md`）。
