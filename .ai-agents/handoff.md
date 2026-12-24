## 目录（2026-12-18 晚）
**项目名：relay-hub**（2026-12-18 改名，原 `reply-hub` / `relay-dashboard`）。就是这一个中转入口守卫 / 重试代理 + 看板：仓库目录已从 `relay-dashboard\` 改为 `relay-hub\`（入口 `relay-retry-proxy.mjs` + `core\*.mjs`，19a 起 9 个模块），脚本和文档目录改为 `.ai-agents\relay-hub\`。入口文件名、管理路径 `/__relay_proxy*`、响应头 `x-relay-proxy*` 与线上运行目录 `D:\relay-dashboard` 保持不变，页面标题与页头改为「`relay-hub 中转看板`」。

工作目录就是 `D:\projs\ai-agents`（`main`）。做 17a～17f 时用的独立 worktree `D:\projs\ai-agents-relay-core` 已经删掉（分支 `relay-core-routing` 本地和远端都还在，内容已经全部在 `main` 里）。最近一轮计划：**`docs\2026-12-19-relay-hub-go-free-19b-review-fix-plan.md`**（19a 原实施计划 `docs\2026-12-19-relay-hub-go-free-routing-plan.md`；17e / 17d / 17c / 17b / 17a 的计划也在 `docs\` 里）。

## 24b 压缩等待与 TTFB + 调用 tab「真实速率」列（2026-12-24 11:40:19 起线上 = `2026-12-24b`）

- **线上当前代码 = `2026-12-24b`**（入口 SHA-256 前 16 位 `EC96AB7F361EE65B`，pid `2032`，2026-12-24T03:40:19.404Z 启动，`SWITCH_END ok`、`GUARD ok: 2026-12-24b is up`、`test_live` 8/8、日志 `ERRORS: 0` / `BAD_BOOST_LOG: 0`；首批线上 `kimi-k3.2-flash` 2.6MB 请求 TTFB `3.4s / 3.7s / 5.4s / 5.6s`，`glm-5.4` 672KB TTFB `3.4s`）。回滚备份：`D:\relay-dashboard\backup-20261224-pre24a\`（退 `24a`）、`backup-20261224-pre23c\`（退 `23c`）、`backup-20261224-pre23b\`（退 `23b`）、`backup-20261223-pre23a\`（退 `23a`）、`backup-20261223-pre22e\`（退 `22e`）。
- **改了什么**：① `core/transport.mjs`：`_popBoostWaiter` 跳过公平队头并优先选最小 `bodyBytes`（饱和态 `>512 KiB` 单人大请求不踢去超发）、双态封顶与节流（饿态 full boost `0.8/1.5/2.5s`、饱和态封顶 1 探针 `2/4/6s`）、修 `releaseOnLimit` `boosted && otherInFlight<limit` 误入超发节流 bug、`spikePauseMs=500`、只读 `wouldQueue()`；② `relay-retry-proxy.mjs`：403 并发 Branch A/B 惰性 `nextCandidate()`、排队前非阻塞预热 `preLive.full()+gzipFor()`、调用 tab 新增「真实速率」列（`输出 token ÷ 总耗时 r.ms`，不改落盘结构，历史记录即刻生效）。
- **验证**：`24a` 基线 FAIL 证明通过（`hasWouldQueue: false`、`boostedUnderLimit: boostPaced=true`、`boostPickedFirst: head`、`hasRealSpeedCol: false`）；改动范围 8 套全过（`routing_core` 687、`force` 96、`settings` 140、`resources` 331、`release_routing` 494、`sticky` 37、`chain` 31 串行、`recent` 125 串行含 `W9` 真实速率）。`verify_page.mjs` 为 **43/46**（2 项既有 `#7`/`#9` 401 失效 key，另 1 项 `上游与并发` 为既有问题触发：见下「待用户定」）。未跑：`ajax` / `go_free` / `keys` / `model_switch` / `perf` / `persist` / `sessions` / `upstreams` 及 `run_all.ps1` / `tplcheck` / `guardtest` / `mirror_local`。明细见 [部署与回滚.md](relay-hub/部署与回滚.md) 和 [测试套件.md](relay-hub/测试套件.md)。
- **待用户定（线上既有问题，本次未改代码）**：会话 `0f5cb89f44d8` 在 `11:26:51` 由 `kimi-k3.2-flash` 兜底至 `glm-5.4`，`11:40:20–22` 到安全点试图自动切回 `glm-5.4 → kimi-k3.2-flash@new-api` 时出现 4 条 `400 跨模型被拒：unknown` —— 因内置 `CAPABILITIES` 只有旧 `kimi-k3`、缺少 `kimi-k3.2-flash` 的 `context_window` / `max_output_tokens`，且 `deny()` 返回 400 前未填 `tr.upstream`（连带导致 `verify_page` 第 3 条 FAIL 与页面「上游」为空 /「key」显示「专用」）；另 `relay-retry-proxy.mjs:2926` 延续兜底绑定仍显示 `（会话分流）`。可按用户意愿在下一小版本一并补齐与修正。

## 24a 压榨动态并发（基准 + 可配超发槽位）+ 移除 23b 改留 23c 稳态（已由 24b 取代）

- **线上当前代码 = `2026-12-24a`**（入口 SHA-256 前 16 位 `C8775CE46B4C676F`，pid `940`，2026-12-24T02:59:16Z 启动，`SWITCH_END ok`、`GUARD ok`、`test_live` 8/8、`verify_page` 复测稳定 44/46 只剩 #7/#9 两把 401 失效 key 老问题，日志尾 30 行 `ERRORS: 0`）。回滚备份：`D:\relay-dashboard\backup-20261224-pre23c\`（退 `23c`）、`backup-20261224-pre23b\`（退 `23b`）、`backup-20261223-pre23a\`（退 `23a`）、`backup-20261223-pre22e\`（退 `22e`）。
- **改了什么**：`23c` 线上把 `kimi-k3.2-flash` 的真并行 2 路占比从 `73.4%` 压到 `3.0%`。`24a` 新增热加载项 `adaptive_concurrency_boost`（`0–16`，默认 `2`）：① `adaptive`（压榨，默认）拆分探测基准 `limit` 与放行上限 `limit+boost`（`8s/30s/120s`），超发撞 403 不降基准仅短节流 `1.5s→3s→5s`（500ms 合并），超发真并发 2xx 立即拉升基准，稳态基准 10s 毛刺保护，0 排队自动回弹，低剩余重试（≤2 次）只走基准槽；② `smooth` 改为 **`23c` 稳态公平排队**（移除 `23b`）；③ `legacy`（`22e`）不变。看板 `L1` 即时渲染 `动态并发（压榨） kimi-k3.2-flash 放行 4（基准 2+超发 2）`。
- **验证**：改动范围 7 套全过（`routing_core` 682、`force` 95、`settings` 140、`resources` 331、`release_routing` 494、`sticky` 37、`chain` 31 串行），`23c` 基线 FAIL 证明通过。未跑：`ajax` / `go_free` / `keys` / `model_switch` / `perf` / `persist` / `recent` / `sessions` / `upstreams` 及 `run_all.ps1` / `tplcheck` / `guardtest` / `mirror_local`。明细见 [部署与回滚.md](relay-hub/部署与回滚.md) 和 [测试套件.md](relay-hub/测试套件.md)。

## 23c 公平动态并发 + 短 Retry-After + 设置页三种限流策略切换（已由 24a 取代）

- **线上当前代码 = `2026-12-23c`**（入口 SHA-256 前 16 位 `38D5C21596A0A817`，pid `2924`，2026-12-23T16:07:10Z 启动，`SWITCH_END ok`、`GUARD ok`、`test_live` 8/8、`verify_page` 44/46 只剩 #7/#9 两把 401 失效 key 老问题，日志尾 24 行 `ERRORS: 0`）。回滚备份：`D:\relay-dashboard\backup-20261224-pre23b\`（退 `23b`）、`backup-20261223-pre23a\`（退 `23a`）、`backup-20261223-pre22e\`（退 `22e`）。
- **解决了什么**：23b 线上 `23:32–23:38` 复盘确认 4 处问题 —— ① `adaptive-timeout` 返回 `Retry-After: 120` 导致 Claude CLI 停机；② 长流（158s / 135s）独占 `limit=1` 无 `probeTimer` 卡死；③ `canQuickSwitch` 提前释放 `modelSlot` 且 `round > 0` 误落 `budgetOut()` 回 15s；④ 缺会话公平与超时重试保位。23c 全部修复，并在 **「设置 → New API → New API 并发限流」** 保留 3 种热切换策略：`adaptive`（公平动态并发，默认）/ `smooth`（稳态少错 23b）/ `legacy`（传统换 key 退避 22e），配合 `adaptive_queue_timeout_s`（默认 90s）。
- **验证**：改动范围 7 套全过（`routing_core` 672、`force` 94、`settings` 140 含 1366/390/320px UI、`resources` 331、`release_routing` 494、`sticky` 37、`chain` 31 串行）。未跑：`ajax` / `go_free` / `keys` / `model_switch` / `perf` / `persist` / `recent` / `sessions` / `upstreams` 及 `run_all.ps1` / `tplcheck` / `guardtest` / `mirror_local`。明细见 [部署与回滚.md](relay-hub/部署与回滚.md) 和 [测试套件.md](relay-hub/测试套件.md)。

## 23b / 23a 动态并发控制历史记录（已由 23c 取代）

- **线上当前代码 = `2026-12-23b`**（入口 SHA-256 前 16 位 `8173B186E411C6FA`，pid `9284`，2026-12-23 22:19:30 启动，`QUIET waitedPolls=50 inFlight=0`、`SWITCH_END ok`、`GUARD ok`、`test_live` 8/8、`verify_page` 44/46 只剩 #7/#9 两把 401 失效 key 老问题）。回滚备份：`D:\relay-dashboard\backup-20261223-pre23a\`（退 `23a`）、`backup-20261223-pre22e\`（退 `22e`）。
- **改了什么**：
  - `23a`（`415617CB674C65B4`）：`AdaptiveConcurrency`（AIMD + EAF 排队、共享 `pauseUntil` 退避、20s 起小步上探、300s 无限流或探至 32 自动解除）+ `KeyPool.pickAlternate()`（不改 `sticky hold`、不刷「不可用了」）+ 单请求最多 1 次跨组快切与 3s `rgBusyUntil` + 修复 403-concurrent 在 `sends === maxAttempts` 时白睡退避再报 429 + `POST ?reset=1` 清空动态并发 + 健康检查和看板透出 `adaptiveConcurrency`。
  - `23b`（`8173B186E411C6FA`）：修 `23a` 线上复查抓到的两个 AIMD 上探时序细节 —— `_canProbeUp` 改为 `Math.max(lastLimitAt, lastChangeAt)`（防确认 `1→2` 后 1.1s 连探 `2→3`），`releaseOnLimit` 传入 `probedUp: modelProbedUp`（防普通请求先结束清 `probingUp` 后漏翻倍探测间隔）。
- **线上配套配置热改（备份 `.bak-20261223-conc`）**：`retry_waits_ms` → `[1000,2000,3000,6000,12000,20000]`，`retry_jitter` → `0.15`；其余保留项不变。
- **验证与效果**：本机改动范围 `test_routing_core` 656、`test_force` 91 全过（`23a` 另有 `resources` 331、`release_routing` 494、`chain` 31、`sticky` 37 全过；`22e` 基线证实 `15a/b/d/e` FAIL）。线上对比 `22e`（13 分钟 `200=109 / gaveUp=125 / 403sw=1897`），`23a`（`14:13:56–14:19:20Z`）`200=43 / gaveUp=0 / 403sw=12 / stickyUnavail=0`，`23b`（`14:19:30–14:20:19Z`）`200=5 / gaveUp=0 / 403sw=0 / stickyUnavail=0`（合计 **`48/48` = 100% HTTP 200**，0 `uncaught`）。其余 10 套及 `run_all.ps1` / `tplcheck` / `guardtest` / `mirror_local` 未跑。明细见 [部署与回滚.md](relay-hub/部署与回滚.md) 和 [测试套件.md](relay-hub/测试套件.md)。

## 23a 动态并发控制历史记录（已由 23b 取代）

- **线上当前代码 = `2026-12-23a`**（入口 SHA-256 前 16 位 `415617CB674C65B4`，pid `3732`，2026-12-23 22:13:56 启动，`SWITCH_END ok`、`GUARD ok`、`test_live` 8/8、`verify_page` 44/46 只剩 #7/#9 两把 401 失效 key 老问题）。回滚备份：`D:\relay-dashboard\backup-20261223-pre22e\`。
- **解决了什么**：实测 new-api 上 `kimi-k3.2-flash` 的 6 个中转分组当时共享上游并发上限 2（`22e` 13 分钟窗口 `200=109` vs `gaveUp=125`）。`23a` 新增 `AdaptiveConcurrency`（AIMD + EAF 排队、共享 `pauseUntil` 退避、20s 起小步上探、300s 无限流或探至 32 自动解除）、`KeyPool.pickAlternate()`（不改 `sticky hold`、不刷「不可用了」）、单请求最多 1 次跨组快切 + 3s `rgBusyUntil`、修复 403-concurrent 在 `sends === maxAttempts` 时白睡退避再报 429、`POST ?reset=1` 清空动态并发、健康检查和看板上游卡透出 `adaptiveConcurrency`。
- **线上配套配置热改（备份 `.bak-20261223-conc`）**：`retry_waits_ms` → `[1000,2000,3000,6000,12000,20000]`，`retry_jitter` → `0.15`；保留 `fallbacks` 两条、`session_max: 100`、`session_ttl_minutes: 4320`、`go_free`、`key_pick: sticky`、`key_hold_seconds: 120`。
- **验证**：本机改动范围 6 套全过（`routing_core` 654、`force` 91、`resources` 331、`release_routing` 494、`chain` 31、`sticky` 37；`22e` 基线证实 `15a/b/d/e` FAIL）；线上首分钟（`14:13:56.6–14:14:57.2Z`）`200=7, gaveUp/429=0, sticky-unavail=0, 403-switch=4`，动态并发实测平滑收敛 `不限→3→2→1` 并自动上探 `1→2` / `2→3→2→1`（`probeIntervalS` 翻倍至 `40s`，`peakConfirmed=2`）。其余 10 套及 `run_all.ps1` / `tplcheck` / `guardtest` / `mirror_local` 未跑。明细见 [部署与回滚.md](relay-hub/部署与回滚.md) 和 [测试套件.md](relay-hub/测试套件.md) 23a 一节。

## 22e / 22d / 22c / 22b 晚间发布（历史记录，已由 23a 取代）

- **线上当前代码 = `2026-12-22e`**（入口 SHA-256 前 16 位 `5F6A1BE718340D0A`，pid 10748，2026-12-22 19:02:15 启动，`SWITCH_END ok`、`GUARD ok`、`test_live` 8/8、`verify_page` 复测稳定 44/46 只剩 #7/#9 两项）。今天傍晚依次上线：
  - `22e`（19:02，`5F6A1BE718340D0A`）：纯展示 —— 调用 tab 和会话 tab 的模型名右边加思考级别小标签 `<span class="ef">`（客户端 `output_config.effort` 或会话强制的值；会话强制带 `on` 高亮；没有 effort 不显示；两个 tab 都仍是 13 列，不加列）。`noteRecent` 取一次 `bodyEffort`（`lastIndexOf` 后只看 512 字节）+ `forceEffortOf`，落盘白名单 `recentOf` / `sessionStatsOf` 放行四档值。本机最小测试 `test_routing_core` 638、`test_sessions` 180 全过（其它套件未跑；`test_force` / `test_settings` / `test_upstreams` / `test_perf.ps1` / `test_recent.ps1` 仅版本字面量改 `22e`）。线上 `live_22e_tags.mjs` 5/5 PASS（两个 tab 都渲染出 `max` 标签、都 `th=13`）。发布当场 Verify 额外出现过 OpenCode 额度 `stale` 2 项（后自行恢复 `stale:false`；直连上游 200、额度代码跨版本未改，失败无日志未回溯到具体错误码）和 1 项 `?ajax=1` 首屏竞态（复测 3 次均过）。回滚脚本 `D:\relay-dashboard\backup-20261222-pre22d\rollback-to-2026-12-22d.ps1`。本地已单独提交（未推送，哈希见 `git log -1`）。
  - `22b`（18:03，`70B0DF710C03F60C`）：用量金额 2 位小数、`DEFAULTS.session_max` 10000 → 100（本地提交 `dae51c9` 还包括切换模板 1 分钟上限 + `verify_page` 分流没开时不查「强制 N」，该提交当时未推送）。
  - `22c`（18:38，`DC71B7C5BF7313D1`）：会话强制思考级别（`force.effort`、`POST ?force=1` 收 `effort`、会话页 `select.fe` 下拉框、改写 `output_config.effort` 且 `thinking` 非 adaptive 改 adaptive、绕过第一块流式快路径、跨模型 `thinkingOff` 只在强制思考时放行、三处 force 白名单带 effort）+ 429 并发限流自动重试（`RE.concLimit` → `concurrent`，本请求内 `concSkip` 换 key + 退避，不熔断、不记额度、不切模型，预算耗尽回上游 429 + `Retry-After`）。本地改动范围 7 套全过；线上强制思考实测全过（low 17~56 思考字符 vs max 330~536，`disabled` 也被改写成功）。
  - `22d`（18:49，`1922E834A996F538`）：补 22c 上线后抓到的漏网路径 —— 上游对 kimi 并发限流有时回 **HTTP 403**（正文 `concurrent request limit`），老 403 分支只按 75 秒 WAITS 退避且在 sticky 下只打 `#1`/`#10`，最后代理回 429（18:40:06 那条 84.6s 报错就是它）。22d 在 403 并发分支加「本请求内先跨非空 `relayGroup` 立即换 key 重试（`concSkip` 短时避开刚限流的 key），没有跨组可换时原样走老 403 退避/让层/concurrent-limit-exhausted」。本地 `test_force` 86、`test_routing_core` 635、`test_resources` 331、`test_release_routing` 494、`test_chain` 31 全过。线上上线后约 75 秒窗口内（18:49:05–18:50:20） `POST /v1/messages` 状态分布 `200:11, 400:1`（400 是我们自己的对照测试），429/403 = 0，11 次跨组重试日志。回滚脚本：`D:\relay-dashboard\backup-20261222-pre22c\rollback-to-2026-12-22c.ps1`（退到 22c）、`backup-20261222-pre22b\rollback-to-2026-12-22b.ps1`（退到 22b）。
- **线上配置仍须保留**：`fallbacks` 只有 `kimi-k3.2-flash → glm-5.4`、`minimax-m3.1-flash → glm-5.3-flash` 两条；`session_max: 100`、`session_ttl_minutes: 4320` 写在配置文件里（22b 起代码默认也是 100，别删配置项）。用户在晚间自行在「设置」里调了组权重和 `key_hold_seconds`（18:49 时权重 a4/b4/c4/e4/d0、时长 120s、`key_pick=sticky` —— 这些值会变，以线上 `?settings=1` 为准）。
- **待用户定**：① `main` 推送（22c / 22d 本地提交后，连同之前的 `dae51c9` 一起 —— 推送等用户明说；工作区里 `agents/skills/gj-vision/*` 有用户自己的未提交改动，别带进提交）；② #7（c 组）、#9（e 组）两把 key 在 new-api 一直 **401 Invalid token**，导致 c / e 两组长期熔断停摆、且 `verify_page.mjs` 每次有 2 项（这两把 key 的 `relayGroup/models`）FAIL（44/46）。换发这两把 key 或把权重归 0 由用户定；③ 用户本机 `~/.claude/settings.json` 的 `env` 里有 `CLAUDE_CODE_EFFORT_LEVEL=max` 和 `CLAUDE_CODE_SUBAGENT_EFFORT=max`（Claude Code 默认发 `max` 思考的来源；我们没改它），要不要改由用户自己定。

## 22b 明细（已于 18:03 上线，上面为当前状态）

- **线上已热生效的配置**（AnZhi `D:\relay-dashboard\relay-proxy.config.json`，备份分别是 `.bak-20261222-fb` / `.bak-20261222-s100`，都不重启、`config.state = "ok"`）：
  1. `fallbacks` 只剩两条（用户定）：`kimi-k3.2-flash → ["glm-5.4"]`、`minimax-m3.1-flash → ["glm-5.3-flash"]`；原 `glm-5.4 ↔ kimi-k3` 去掉（`kimi-k3` 已从 new-api 模型列表消失）。`verify_page.mjs` 的 `forceModels` 断言同步改了，线上 `verify_page` 46 / 46。
  2. `session_max: 100`、`session_ttl_minutes: 4320`（3 天）写进配置 → 当前 `sessions.max = 100, ttlMinutes = 4320, count = 100`。**这两条配置不要删**（22a 默认还是 10000）。
- **线上池子情况（17:02 实测，用户知情决策用）**：c 组 #7、e 组 #9 两把 key 在 new-api 上回 `401 Invalid token`（代理已把所有模型暂停约 26 分钟）；a 组 #1、d 组 #10 的 `glm-*` 撞 `1308` 5 小时上限（到 **19:16:04**），但 **`kimi-k3.2-flash` 是独立额度桶，在 #1 / #10 上是 200 正常走的**（线上请求目前全走 a/d 两把 key 的 `kimi-k3.2-flash`）。
- **22b 候选代码（母本 + 快照已出，`BUILD = 2026-12-22b`，入口 `70B0DF710C03F60C`，未部署）**：用量 tab `usd` 改成 2 位小数（OpenCode 金额不再带长小数，New API $0.01 不变）；`DEFAULTS.session_max` 10000 → 100。只跑了改动覆盖的 3 套（`test_routing_core` 626、`test_sessions` 177、`test_upstreams` PASS），全过；本地提交、未推送。
- **下一步 / 等用户定**：① 是否部署 `22b` 并推送 `main`（部署走完整流程，用新 1 分钟上限模板）；② 用户还在问「强制模型能否加强制思考级别（如 glm-5.4 low / max）」—— 评估结论已发用户（上游实测支持 `output_config.effort`，用户自己 `settings.json` 里 `CLAUDE_CODE_EFFORT_LEVEL=max` 全局压成了 max，网关强制覆盖正合适；实现清单与边界已给出），等用户说做不做；③ #7 / #9 两把 401 失效 key 和暂停的 b 组怎么处理，等用户定。

## 22a 「最小时长」到点换 key

2026-12-22 用户报：New API 分组的选 key 策略选「最小时长」，一个对话过了时长还一直用同一把 key（线上 `key_hold_seconds = 180`，一把 key 连用好几个小时）。根因是 17a 起 `KeyPool.choose()` 不看 `KEY_PICK`、会话绑定一律优先，而 Claude Code 的请求成功一次就有绑定。用户选的修法 A：`sticky` 下不认会话绑定，`session-sticky` 不变 —— 只改了 `core\key-pool.mjs` 的 `choose()`（入口只动版本号）。回归是 `test_routing_core` D4e / D4f 和 `test_sticky` 第 8 节，都先在 19f 上跑出 FAIL。

**状态（2026-12-22 12:11，已上线）**：12:10:45 切到 `2026-12-22a`（`SWITCH_END ok`，守卫通过；`test_live` 8 / 8，`verify_page` 45 / 46，剩下那条和 22a 无关），线上只读核对过：同一个对话在组之间走、a 组到点换 key（#1 → #2 → #3）。发布记录、白等 8 分钟的原因和那条验收 FAIL 的说明见 [部署与回滚.md](relay-hub/部署与回滚.md) 22a 一节。

- **要注意的**：「最小时长」按组算，不按对话 —— 每条请求先按组权重挑组（线上 a 2 / c 4 / e 4 / d 2，b 暂停），同一个对话在时长内也会在组之间来回；每组内部那把 key 至少用满时长才换。想要「一个对话至少用满 N 秒再换到下一个组」得另加第三种策略，用户还没定要不要。
- **部署工具跟着改了**：AnZhi 的 SSH 自 2026-12-21 起走 FRP STCP，`deploy_anzhi.ps1` 默认改成 `AnZhi@127.0.0.1:2203`（`-SshTarget` / `-SshPort` 可改），`scripts\known_hosts_anzhi` 加了 `[127.0.0.1]:2203` 和 `[f-li.cn]:5913` 两行（同一把主机公钥）；`cloud.f-li.cn:6014` 已停。
- **用户 2026-12-22 下午定的，都做完了**：① 推送 `main`（本节的提交一并推）；② 切换模板的白等问题改了（用户傍晚又把上限从 8 分钟改为 **1 分钟**）—— 只等已经在途的请求做完；等待中又有新请求进来，第一条出现 5 秒后就照切；一直只有旧请求在途最多等 1 分钟照切（回归 `tplcheck.mjs` 32 / 32、`guardtest.mjs` 49 / 49，明细见 [测试套件.md](relay-hub/测试套件.md)）；③ `verify_page.mjs`「强制 N」那条断言改成设置里「按时段分流」没开时不查（改后线上 46 / 46）；④ 「按对话的最小时长」不加；⑤ 上午冲突留下的备份（`refs/backup/stash-20261222-github-desktop`、`T:\TEMP\ai\20261222\relay-hub-conflict\`）和未跟踪的 `test_go_free.mjs.tmp.1560.8a364377ad41` 已删；⑥ 先 pull（合并 `4284593`，带进规则母本的 Codex 分工拆分和新的 `sync.bat`）再跑 `agents\sync.bat`（8 个客户端的规则文件和 skills 目录都已同步，`~\.agents\skills` 里 10 个只差换行符的旧副本归档在 `T:\TEMP\ai\20261222\agents-sync\`）。

## 19f 会话、代理和计费上线

2026-12-20 已推送 5c3e69f 和 72d35d6，AnZhi 6016 运行 19f，入口 SHA256 前缀 689FF5E348C1F40E。备份 backup-20261220-pre19e 和 backup-20261220-pre19f。回退 19d 必须恢复 pre19e 配置，旧版不接受 proxy_models。19f 补齐普通 Go 订阅请求缺少的会话头，M4 从强制模型、能力表、默认探测和候选诊断移除，保留历史用量和普通透传。

用户授权仅 beam-contributor 走本机 HTTP CONNECT 127.0.0.1:1080，已移出 deny。带训练标记，通过编码分类，公网 200。与 subq-savant-1.4-free 和 iceman-contributor-free 同入编码池，聊天池再加智谱 glm-4-flash。目录 60 分钟同步，手动复核无变化 10 → 10 次。无套餐兜底。入口、core、分类脚本和测试见 relay-hub/README.md。

19e 定向 13 套含后续单项重测，19f 核心 624、免费池 265、双上游、镜像 55、6026 彩排和公网 54 项通过。公网实测 New API 每次 $0.01，Go 用 list_cost，免费 $0。旧版未记录的价格不补估。小凡本机仍受 Apollo 旧值覆盖，用户自行发布 app.voiceAI.llmProviders 后再核对 6410/system/status。

## 19d 免费路由与小凡

按 [19d 计划](../docs/2026-12-20-relay-hub-go-free-19d-fix-plan.md) 修复计数、价格、身份保护、工作区和失败分类。用户另授权推送、部署、开启免费池。编码与聊天两个入口、增量分类、智谱末位和看板设置见 [README](../relay-hub/README.md)。小凡只调用 go-free-chat，Apollo 单项由用户发布。详细结果见[测试](relay-hub/测试套件.md)和[部署](relay-hub/部署与回滚.md)。

已推送 `f40cfa1`，AnZhi 15:12:42 上线 19d。已开启免费池和 60 分钟增量分类。排除 beam-contributor 后两池 ready。线上 CLI 工具回合、聊天 SSE、脚本无变更零探针及完整公网验收已过。预发和生产发现普通 minimax-m4 不在 New API 授权清单，未改其规则。小凡代码提交在独立仓库，Apollo 发布由用户操作。

## 历史状态（2026-12-20 12:34，19c 已上线）
- **线上 & 开发母本（`2026-12-19c`）**：按 `docs\2026-12-20-relay-hub-go-free-19c-fix-plan.md` 完成 R-01～R-08 / T-01～T-08 及热路径分配精简；本地提交 `69bb658`（未 `git push`）。2026-12-20 12:33–12:34 通过 `deploy_anzhi.ps1` 部署至 AnZhi-PC `D:\relay-dashboard`（备份 `D:\relay-dashboard\backup-20261220-pre17g\`，`rollback-to-2026-12-17g.ps1`；6026 彩排通过；`SWITCH_END ok`、`GUARD ok: 2026-12-19c is up`、`entryHash16=5E32C1DEBE5ED165`、`coreCount=9`、`persistErr=""`、`keyCount=10`、`go_free.enabled` 默认 `false`）。线上 `test_live.mjs` **8/8 PASS**；`verify_page.mjs` 仅 `minimax-m4` 在 `forceModels` 中暂缺（`m4Chain=?`，重启后上游未广告该模型）。
  - **快照**：`.ai-agents\relay-hub\builds\relay-retry-proxy.2026-12-19c\`（10 个源码文件 + `manifest.json`；入口 `363,388` 字节，SHA-256 前 16 位 `5E32C1DEBE5ED165`；历史 `17g` / `19a` / `19b` 快照未改）。
  - **本机验证**（`YOUFAN-PC`，Node `v24.22.0` / `pwsh 7.6.7` / Chrome `159`，本地假上游）：`19c` 附录复现 **5/17 → 17/17 PASS**（`socket=1 connect=0 secureConnect=0`），`19b` 附录复现 **19/19 PASS**，均 0 警告；`full-16.log` 16/16 一次全过，热路径精简冻结后 `full-16-final.log` 14/16 一次过、`test_ajax`（`J2c` 跨 10 分钟桶）与 `test_model_switch`（偶发 502）串行重跑通过（`test_go_free` **143**、`test_routing_core` **582** 含 J9、`test_release_routing` **389**、`test_resources` **159**、`test_model_switch` **131**、`test_ajax` **49** 等），**0 `MaxListenersExceededWarning`**；`tplcheck.mjs` **26/26**（`SYNC script=5E32C1DEBE5ED165 ok=True build=2026-12-19c core=9`）；`guardtest.mjs` **40/40**；`mirror_local.mjs` 四变体各 `exit=0`；A-31 六场交错压测三轮中位数全部通过（`2-19c-off` P95 `+0.69ms` / CPU `+0.95%` / 堆 `+0.70MiB`；`3-19c-on-unused` P95 `-0.17ms` / CPU `+0.92%` / 堆 `+0.87MiB`；`sync=0/0`、`sockMax=(c=0,s=0)`；场景 4/5/6 **9/9 PASS**）。
  - **状态区分**：① 本地模拟验证与 AnZhi-PC 线上部署均完成；② 本地提交 `69bb658`，未 `git push`；③ **A-32 真实 OpenCode Go 账号核验未执行**（保持 `go_free.enabled = false`）。
- **历史（2026-12-19b，未发布、已被 19c 替代）**：按 `docs\2026-12-19-relay-hub-go-free-19b-review-fix-plan.md` 完成 R-01～R-10 / T-01～T-10。改动：`relay-hub\relay-retry-proxy.mjs`、`core\go-free-pool.mjs`（重写）、`core\model-router.mjs`、`core\transport.mjs`；新增 `.ai-agents\relay-hub\scripts\lib\go-free-19b-kit.mjs`，并更新 9 个回归套件与版本断言（`test_go_free` 110、`routing_core` 550、`model_switch` 131、`release_routing` 367、`resources` 154、`persist` 144、`sessions` 177、`settings` 133、`ajax` 49）。`go_free.enabled` 默认仍 `false`。
  - **快照**：`.ai-agents\relay-hub\builds\relay-retry-proxy.2026-12-19b\`（10 个源码文件 + `manifest.json`；入口 `359,369` 字节，SHA256 前 16 位 `D7670ABDBC66D420`；历史 `17g` / `19a` 快照 `git diff` 为空）。
  - **本机验证**（`YOUFAN-PC`，2026-12-20 00:45–01:35 +08:00，Node v24.22.0 / pwsh 7.6.7 / Chrome 159；日志 `T:\TEMP\ai\20261220\relay-19b\`）：附录复现 **19/19 PASS**；定向 9 套与全量 16 套 `run_all.ps1` **exit=0 / 0 FAIL**（`full.log`）；`tplcheck.mjs` 26/26（`SYNC script=D7670ABDBC66D420 ok=True build=2026-12-19b core=9`）；`guardtest.mjs` **40/40**；`mirror_local.mjs` 四变体各 **55 PASS / 0 FAIL**（`pending` 首轮因无头浏览器关闭未决 await 少计 1 项、重跑 55/55）；A-31 六场复验通过（三轮中位数：`2-19b-off` P95 `+0.32ms` / CPU `+0.5%` / heap `+6.19MiB`；`3-19b-on-unused` P95 `+0.22ms` / CPU `-1.6%` / heap `+6.38MiB`；六场 sync `0/0`；场景 4/5/6 发送序列硬条件通过，场景 6 每轮 5000 GLM→4 次 A429→5000 B，14988 次冷却命中跳过 A）。
  - **未提交 / 待用户定**：工作树改动及新快照尚未 `git commit`（未 push）；**未执行** A-32 真实 OpenCode Go 账号核验（需授权）、AnZhi-PC 发布与回滚演练（线上仍 `17g`）。
- **历史（2026-12-19a，未发布、已被 19b 替代）**：原计划 `2026-12-19-relay-hub-go-free-routing-plan.md` 的 19a 实现与快照 `.ai-agents\relay-hub\builds\relay-retry-proxy.2026-12-19a\` 保留（入口 `342,169` 字节，SHA256 前 16 位 `698608CF2BEB75F0`）；19b 修复其认证目录混合分类 / 能力误拒 / 撤权后仍发 / 重放 / 冷却半开 / 模型到期 / 账单路径 / 关闭保护 / 最早恢复时间 / 401 换 key 上限等问题，详见 `测试套件.md`、`部署与回滚.md` 19b 节。
- **历史（2026-12-19a 原实现记录，未发布；已由 19b 替代）**：按 `docs\2026-12-19-relay-hub-go-free-routing-plan.md` 完成 OpenCode Go 免费模型自动发现、40/25/15/20 评分、受控工具调用 SSE 探针、直调 `go-free` / 点名锁定 / 嵌套 `go-free` 兜底节点（`SessionStore` 第 10 项 `{ via, parentIntent }`）、B-02 套餐末级门禁、管理接口（`POST ?go_free_refresh=1`、`GET ?routing=1&detail=1`）与看板可折叠「Go 免费模型」面板。新增 `relay-hub\core\go-free-pool.mjs`（core 模块 8 → **9 个**，10 个源码文件）。
  - **快照**：`.ai-agents\relay-hub\builds\relay-retry-proxy.2026-12-19a\`（入口 `342,169` 字节，SHA256 前 16 位 `698608CF2BEB75F0`，10 个源码文件 + `manifest.json`）；`2026-12-17g` 快照原样未动。
  - **本机验证**：`17g` 基线 A-01 行为级 FAIL 复现；`run_all.ps1` **16 套件全部 exit=0**（`test_go_free` 75、`test_routing_core` 489、`test_settings` 129 等）；`tplcheck.mjs` exit=0（`core=9`，需临时清 `$env:PSModulePath`）；`guardtest.mjs` **40/40**；`mirror_local.mjs` 四变体各 **55/55**；A-31 交错压测通过（热路径优化后 `2-19a-off` CPU `+1.9%` / P95 `+0.53ms`、`3-19a-on-unused` CPU `+4.0%` / P95 `+0.92ms`、`sync=0/0`）；`test_settings.mjs` L424 改优先 Chrome（避开本机 Edge 92 缺少 `:modal`）。
  - **待执行 / 待用户授权**：① **A-32 真实 OpenCode Go 账号核验**（未调用 `D:\home\.envKeys\` 真实凭据，需明确授权）；② **AnZhi-PC 线上部署**（未执行；回滚目标为 `2026-12-17g`）。
- **线上（AnZhi-PC `D:\relay-dashboard`）**：运行 **`2026-12-17g`**（入口 `307,566` 字节，SHA256 前 16 位 `3E6084656B14F664`）+ `core\` 八个模块 + `manifest.json`；2026-12-18 23:12 从 `17f` 无缝切过来（`SWITCH_END ok`，停顿约 6 秒，`Install-RelayProxyTask.ps1 -Action Query` 正常返回 200 JSON）。`17f` 备份与手动回滚脚本在 `D:\relay-dashboard\backup-20261218-pre17g\rollback-to-17f.ps1`（仓库留档在 `builds\deploy-2026-12-17g\`）。
- **主要改动（17g）**：① `relay-dashboard/` → `relay-hub/` 改名与看板标题/页头「`relay-hub 中转看板`」；② 前端美化、便捷按钮（立即刷新 / 二次确认清熔断 / 立即存盘 + Toast）、调用/会话筛选条 + 关键词搜索 + 点击摘要复制 + 设置网格卡片化与 JSON 格式化、手机窄屏（`<= 720px`）兼容；③ `core/key-pool.mjs` + 入口/设置支持 New API 组显式权重 `0` = 暂停分配（不路由、不探测、`0%` 占比），留空/`null` 仍按 `1` 算 —— 切换成功后已在 `D:\home\.envKeys\relay-retry\keys.json` 放开 `d` 组（总 key 10 个，`a:b:c:e:d = 2:4:4:4:0`）；④ 4 项修复：`probeKeys` POST 补回 `content-type: application/json`、`Install-RelayProxyTask.ps1` curl 临时 `-K` 文件、`deploy-switch.tpl.ps1` 修复 `SYNC` 行 `core=8`、`verify_page.mjs` 等脚本更新。
- **快照与验证**：`.ai-agents\relay-hub\builds\relay-retry-proxy.2026-12-17g\`；`run_all.ps1` 15 套件全 exit=0（`routing_core` 483、`settings` 129 等）、`tplcheck.mjs` 26/26、`mirror_local.mjs` 四变体全过、`guardtest.mjs` 全过；**上线后公网入口验收**：`verify_page.mjs 2026-12-17g` **46/46 ALL PASS**、`test_live.mjs` **8/8 PASS**。
- **发布工具（`.ai-agents\relay-hub\scripts\deploy\`）**：新增一键发布脚本 **`deploy_anzhi.ps1`**（暂存 → 备份 → 6026 彩排 → `gen_switch.mjs` 切换 + 守卫 → 同步辅助文件 → 可选 `-OpenGroupDZero` → 在线验收；支持 `17a+` 多文件前置校验与回滚）；沿用 `gen_switch.mjs`、`guardtest.mjs`、`start_detached.ps1`。

## 部署后待注意 / 历史保留项
1. `probeKeys` 的夜间门禁：`17g` 于 23:12 夜间时段重启，按硬约束未在夜间向 New API 发 key 探测（`night.active = true`），明日 `09:00` 夜间窗口结束后自动补探所有 10 把 key 的 `relayGroup` / `models`。
2. **待用户定 / 历史保留项**：`claude_session_idle_minutes` 线上是 15（清单写 10）；`minimax-m4` 当前无兜底；看板口令建议更换；独立 Linux F5 实测未做；O-01～O-04 延期。

## 已锁定约束与原因
- 发布（暂存、彩排、切换）等用户说，时机由用户定；入口 `cloud.f-li.cn:6015` 全组共用，重启会打断在途请求。
- 不打印 key / 口令；凭据只在 `D:\home\.envKeys\`。
- 不得调整的既有决策：夜间 1000 > 高峰 900 > 手动 800 > 已有绑定 700 > 原请求 0；工作日 09:00–12:00 / 14:00–18:00 高峰 Flash 新会话分流 GLM、已有会话空闲满安全点才迁；GLM-5.4 ↔ Kimi K3（单请求去重）、M3.1 Flash → GLM-5.3 Flash、M4 无跨模型兜底；夜间 23:00–次日 09:00、合格实际绑定宽限最多 300 秒、23:05:00 起绝不新发 New API（在途不打断）。O-01～O-04 延期；没有下一轮 Review。
- **测试范围**（2026-12-22 用户定，和全局规则同一句话）：默认只改、只跑覆盖这次改动的套件；全量 `run_all.ps1` 和 `tplcheck.mjs` / `guardtest.mjs` / `mirror_local.mjs` 这类整项目的大检查先问用户，同意了才跑 —— 用户要求上线不等于同意。断言数不减少；新回归先在上一版快照上跑出 FAIL。上面各节里的「全量 16 套全过」是当时的记录，不是以后的门槛。

全文索引在 [.ai-agents/README.md](README.md)。
