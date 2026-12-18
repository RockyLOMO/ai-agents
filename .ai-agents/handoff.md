## 目录（2026-12-18）
**项目名：reply-hub**（2026-12-18 用户明确）。就是这一个中转入口守卫 / 重试代理 + 看板：仓库目录 `relay-dashboard\`（入口 `relay-retry-proxy.mjs` + `core\*.mjs` 八个模块），脚本和文档在 `.ai-agents\relay-dashboard\`。只统一了叫法 —— 目录 / 文件名 / 管理路径 `/__relay_proxy*` / 响应头 `x-relay-proxy*` / 页面标题 / 线上目录 `D:\relay-dashboard` 都没改（物理重命名要动部署路径和全部脚本，需要用户另外安排）。

本次工作在独立 worktree **`D:\projs\ai-agents-relay-core`**（分支 `relay-core-routing`）。本轮计划：**`docs\2026-12-18-relay-core-routing-17d-fast-release-plan.md`**（17d 上线阻断项最小修复，以此为准）；历史：17c 最小发布收口、17b 收口、17a 拆分。线上（AnZhi-PC）交接记录是 build **2026-12-16h**（单文件），本轮**没有重新核验、没有动、没有发布**。

## 当前状态（2026-12-17d：三个发布阻断项已修，达到发布门槛 = 可上线；本地提交并推送分支 `relay-core-routing`，未部署）
- 代码（build `2026-12-17d`；**只改入口 `relay-dashboard\relay-retry-proxy.mjs` 三处，八个 core 模块没改** —— 17c / 17d 快照里 core 的 SHA256 逐个相同；配置项、页面、部署模板、状态文件格式不变）：
  - **T-01 / R-01 并发槽所有权**（`forwardPlain`）：每次尝试 `slot=false`，只在 `await transport.acquire()` 正常返回后置 `slot=true`；`finish` 幂等，只有 `slot=true` 才 `transport.release(dest)`。排队满 / 排队超时 / 排队时客户端断开没有槽位 → 不 release，不再扣掉别人的在途计数、不再把排队中的请求提前放进上游。透传期间仍由 `passThrough` 持槽到响应结束（17c P1-01）。
  - **T-02 / R-02 有效应答才确认绑定**（`passThrough`）：删除"非流式收到 2xx 响应头就 bind"；非流式在 `res` 的 `end` 里确认（要求 `res.complete`、客户端没先断开，在释放槽之前）；`aborted` / `error` / 客户端先断开都作废待确认的绑定。流式：`validStart(ev, data)` —— event 名（有的话）必须是 `message_start`，`data` 能解析成 JSON、`type === 'message_start'`、`message` 是非 null 的非数组对象；在 `push.end()` 之前先置 `events=false`，所以 error / end 时补 flush 出来的半截事件不能确认。有效 `message_start` 仍然立刻确认（不等 `message_stop`），之后断流不回滚、不重放。`store.confirm(..., binding.gen, ..., nightRestore)`、clearRestore 条件、CAS、按 requested 隔离都没动；`count_tokens` / 非 Anthropic 请求没有 bind 回调，行为不变。
  - **T-03 / R-03 真实尝试次数**（`handle`）：外层循环改用 `round`（只用来区分"第一次发送之前"），次数判断一律用 `sends`（真正发出去的上游请求数；`admission-denied` / 本地 `budget` 拒绝照旧回滚）；删除 `attempt--` 特例；并发限流"给下一层留 ≥ 1 次尝试 + 10 秒"改成 `maxAttempts - sends >= 2`（剩余 ≥ 2 才再退避一次，只剩 1 次直接让给下一层）；重试日志序号用 `sends`；循环顶部和**每次发送之前**（最后一个 await 之后）都查 `round > 0 && Date.now() - t0 > retry_budget_ms`，超了走 `budgetOut()`（夜间 503 / 并发 429 / 最后一次真实错误 / 结构化 503 + Retry-After，零新增上游请求）。`reroute` 每请求最多一次、`t0` 不重置、transport 最后的同步 `admitted` 不变。`forwardPlain` 自己的 `attempt` 计数没动（O-01 / P2-01 延期）。
- 测试（**十五个套件最终全 exit=0**）：
  - 第一轮全量 `run_all.ps1`（日志 `T:\TEMP\ai\20261218\relay17d\suites\`，总览 `full_all.log`）：chain 31、keys 65、perf 53、**recent 121 / 4 FAIL**、ajax 44、persist 132、sessions 177 次请求、upstreams、sticky 31、force 63、settings 127、model_switch 113、**release_routing 251**、**resources 116**、routing_core 459 —— 14 个套件 exit=0。
  - `test_recent.ps1` 的 4 项 FAIL（T5 / A6 / A7 / A8）是测试脚本自己写死的旧版本号（4 处 `2026-12-17c` 在正则 / 双引号串里，换版本号时漏了），不是产品代码；改成 17d 后**只重跑这一套**：125 / 0、exit=0（`rerun_test_recent.log`、`suites-recent\`）。产品代码两轮之间没变，没有再跑第二轮全量（计划 §4.3）。
  - 定向阶段（候选冻结前）：`run_all.ps1 -Only test_resources.mjs,test_release_routing.mjs,test_model_switch.mjs,test_routing_core.mjs` 全 exit=0（`T:\TEMP\ai\20261218\relay17d\dev\targeted\`）。
  - **D01–D06**（逐项断言见 `测试套件.md` 的 17d 一节）：D01 / D02 在 `test_resources.mjs` I 段（+20 项），D03–D06 在 `test_release_routing.mjs` F 段（+41 项；`RELAY_MATRIX_ONLY=F` 可单独跑）。新断言都拿 17c 的快照代码跑过：D01、D02a、D02b、D03、D04、D05、D06(a) 在 17c 上各自会挂（D01 在 17c 上 B 被提前放进上游：上游 2 个、queued=0；D05 在 17c 上回 503「重试预算用完」）；D06(b) 在 17c 上也过，它是这次改动的回归护栏。
  - 顺手更正 C03 的注释（断言没变）：那条请求的会话空闲早满 10 分钟、又要跨模型，决定要先看完整历史 → 代理是先等完整请求体（**没占并发槽**），请求体发完已过截止 → 候选阶段复核准入不通过再重算；原来注释写成"已经 acquire、停在 await whole()"，那句 `waitUntil` 也没断言、白等 3 秒。真正"占到槽、等请求体 + gzip 之后、创建 request 前被 admitted 拒绝"的路径由 D06(b) 覆盖。
  - 只换版本号的断言：`test_recent.ps1`、`test_perf.ps1`、`verify_page.mjs`、`test_settings.mjs`、`test_routing_core.mjs`（J2b）、`test_release_routing.mjs`（M01 / M34e / C14）。
- 部署链：`tplcheck.mjs` **26/26**（`T:\TEMP\ai\20261218\relay17d\tplcheck.log`；模板里的 `SYNC script=22A15BBFA0662BC1 ok=True build=2026-12-17d`）；`mirror_local.mjs` 只跑 active + persist + live 一个变体（页面 / 模板 / 配置结构没改）：**55 PASS / 0 FAIL、ALL PASS**（verify_page 46 + test_live 8 + 合计行；`T:\TEMP\ai\20261218\relay17d\mirror-active\`、`mirror-active.log`）。
- 快照：`.ai-agents\relay-dashboard\builds\relay-retry-proxy.2026-12-17d\`（入口 + `core\` 8 个 + `manifest.json` 共 9 个源码文件；入口 283,402 字节，SHA256 前 16 位 **`22A15BBFA0662BC1`**，完整 `22A15BBFA0662BC1B32C631EAA685E4B3C9C5AB7365F237C6979674C92EC00BF`）；`snapshot_build.mjs` 生成，并核对 9 个文件的字节数 / SHA256 与 manifest、母本一致；17a / 17b / 17c / 16h 快照原样保留。
- 文档：`relay-dashboard/README.md`（标题改成 reply-hub + 项目名说明 + 17d 一节）、`.ai-agents/README.md`（项目名 + 主题名）、`.ai-agents/relay-dashboard/测试套件.md`（17d 节 + D01–D06 + 底数）、`.ai-agents/relay-dashboard/部署与回滚.md`（17d 节 + 配置核对清单 + 上线 / 回滚步骤 + 快照）、本文件。
- **延期（记录，不影响上线）**：O-01 `forwardPlain` 最终 429 的标记统一及其历史错误选择（P2-01）；O-02 `tr.sentAt` 回滚与性能指标精度（P2-02）；O-03 Command Code / DeepSeek 官方新渠道、同模型跨 provider 能力校验、分时计费与额度调度、模型硬能力 / Thinking 协议重构；O-04 真实模型兼容矩阵、真实跨昼夜、24h 压测、旧版迁移 / 回滚专项演练、UI、无关清理、第二轮泛化 Review。
- **没做 / 未验证**：真实 Claude Code CLI 端到端、真实模型能力 / 兼容性、真实昼夜切换；线上版本 / 配置 / 进程没有读取也没有核验。**Mock 通过不代表真实模型兼容性已验证；没有部署、没有声称已上线。**

## 已锁定约束与原因
- **发布等用户明确的本次上线授权**：不碰 AnZhi-PC、不读取 / 修改线上配置、不切换线上实例；本轮只提交并推送 `relay-core-routing`（不合并 main、不 force push、不推别的分支）。提交不加 Claude 署名行。
- **只在 worktree `D:\projs\ai-agents-relay-core` 里干活**，不在 `D:\projs\ai-agents` 里改；别 bare `git stash`。
- **绝不调用生产 Key**（套件全是本地 mock + 假凭据）；**不打印 key / 口令**；凭据只放 `D:\home\.envKeys\`。
- 不得调整的既有决策：夜间 1000 > 高峰 900 > 手动 800 > 已有绑定 700 > 原请求 0；工作日 09:00–12:00 / 14:00–18:00 高峰 Flash 新会话分流 GLM、已有会话空闲满 10 分钟且安全点才迁；GLM-5.4 ↔ Kimi K3（单请求去重）、M3.1 Flash → GLM-5.3 Flash、M4 无跨模型兜底；夜间 23:00–次日 09:00、合格实际绑定宽限最多 300 秒、23:05:00 起绝不新发 New API（在途不打断）。by / want、restore、按 requested 隔离、CAS、count_tokens 只读、能力硬检查、版本化持久化、Basic Auth / 脱敏都保留。
- 夜间规则是硬准入：发送前同步复核必须保持到 `request()` 之间无 await。
- 测试断言数不减少；语义变更用新行为断言并列在测试文档。
- 工具坑：Bash 里 `cd` 会改 harness 工作目录（用完显式回项目根，或用绝对路径）；Bash 命令里别带反引号（rg 模式里的 ``` 会让 shell 报 EOF，用 Grep 工具）；node 套件用 Bash + `NO_PROXY=127.0.0.1,localhost`，PS 套件用 PowerShell 工具；`run_all.ps1` 期间别开 Edge / `mirror_local`；给 Edit 传 `new_string` 时只放代码（2026-12-18 有一次把思考文字一起插进了测试文件，靠 `node --check` + Grep 才查出来）；往 CRLF 文件里插多行用脚本按原 EOL 写；`test_release_routing.mjs` 的 F 段如果重写，先写到临时文件再用脚本按锚点拼接。

## 修改文件（17d，相对 17c 基线 `14d00d6` / 计划 `918238a`）
- 产品：`relay-dashboard/relay-retry-proxy.mjs`（`forwardPlain` 的 slot、`passThrough` 的绑定确认时机 + `validStart`、`handle` 的 `budgetOut` / `round` / `sends` 计数、文件头 17c / 17d 段、`BUILD`）。
- 测试：`scripts/test_release_routing.mjs`（251：F 段 D03–D06、mock 增加 `trunc-hold` / `SSE_ODD` / `sse` / `411stream` / 会话头记录、`crossDeadline` 辅助、C03 注释更正、默认段 `'ABCDEF'`）、`scripts/test_resources.mjs`（116：I 段 D01 / D02、mock 的 `live` 计数）、`test_recent.ps1` / `test_perf.ps1` / `verify_page.mjs` / `test_settings.mjs` / `test_routing_core.mjs`（build 号 17d）。
- 快照：`.ai-agents/relay-dashboard/builds/relay-retry-proxy.2026-12-17d/`（新，10 个文件：9 源码 + manifest）。
- 文档：`relay-dashboard/README.md`、`.ai-agents/README.md`、`.ai-agents/relay-dashboard/{测试套件.md,部署与回滚.md}`、`.ai-agents/handoff.md`。
- 一次性日志 / 脚本在 `T:\TEMP\ai\20261218\relay17d\`，不入库。

## 17d 有意识的语义变更（相对 17c）
1. 非 Anthropic 请求：只有真的占到并发槽才 release（计数不会变负，排队的不提前发）。
2. 会话绑定 / 恢复目标：非流式 2xx 要等 HTTP 完整结束才确认（原来是响应头一到就确认）；流式要完整（空行结束）+ data 合法 + `type=message_start` + `message` 是对象的事件（原来 `event: message_start` 一到就确认，补 flush 的半截事件也算）。断流 / 出错 / 客户端先断开 → 绑定、gen、恢复目标保持原样，不重放。
3. 重试次数只数真正发出去的上游请求；本地排队 / 跳过 / 换 key / 准入拒绝不占次数；重算 / 重试之后每次发送前再查总预算；并发限流给下一层留的次数按剩余真实次数算。
4. build 号 `2026-12-17d`。

## 下一步 / 阻塞
- **可上线**：等用户明确的本次上线授权。有授权的发布执行者按 `.ai-agents/relay-dashboard/部署与回滚.md` 17d 节执行（核对线上实际 BUILD → 备份脚本 / 配置 / 状态 → 核对配置清单：删 `fallbacks.minimax-m4`、`glm-5.4=[kimi-k3]`、`kimi-k3=[glm-5.4]`、`minimax-m3.1-flash=[glm-5.3-flash]`、`claude_session_routing=true`、有效 idleMinutes=10、夜间 enabled=true 23:00–08:59、有效 forceAfterSeconds=300、`night_model=deepseek-v4.1-flash`、`night_providers=[opencode]`、`routing_rules` 没启用旧 `peak-glm-exhausted` / 没改目标和优先级、OpenCode 与令牌同步、管理口令与外部脚本 Basic Auth 正常、`fallback_error_pattern` 至少含 `1308` 并保留既有规则、不通配所有 429 → 暂存 `.mjs.new` + `core.new\` + `manifest.new.json`（`__SH__` = `22A15BBFA0662BC1`）→ 彩排 → 在途归零 → `POST ?save=1` → Stop / 替换 / Start → 健康检查 `build=2026-12-17d`、并发无负数 → `verify_page.mjs 2026-12-17d`、`test_live.mjs`）。失败按文档用切换前备份回滚；回滚到 16h 要恢复原配置和 v1 状态备份。
- 达到门槛即停止：不制定 17e，不做 O-01～O-04。
- 真实模型能力 / 真实 CLI 端到端仍待后续授权实测（`模型能力核验.md`）。
