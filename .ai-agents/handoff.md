## 目录（2026-12-18）
项目根是 `D:\projs\ai-agents`。本次工作在独立 worktree **`D:\projs\ai-agents-relay-core`**（分支 `relay-core-routing`）。本轮计划：**`docs\2026-12-17-relay-core-routing-17c-minimal-release-plan.md`**（17c 最小发布收口；历史计划 `docs\2026-12-17-relay-core-routing-release-plan.md` 17b、`docs\2026-12-17-relay-claude-routing-plan.md` 17a）。开发母本 `relay-dashboard\relay-retry-proxy.mjs` + `relay-dashboard\core\*.mjs`（八个模块）。线上（AnZhi-PC）仍是 build **2026-12-16h**（单文件），**没有动、没有发布**。

## 当前状态（2026-12-17c 收口完成，可发布；本地提交并推送分支 `relay-core-routing`，未部署）
- 代码（build `2026-12-17c`；只改 P1-01～P1-05，结构 / 八个 core 模块 / 页面 / 依赖不变）：
  - **P1-01**：删除正常响应透传前提前 `finish()`；`passThrough` 持有并发槽（`active` / `transport.release`）到上游响应 end/error 或客户端 close/abort，幂等 `finish()`；`forwardPlain` 同样不提前释放。
  - **P1-02**：`core/transport.mjs` 的 `send` 增加内部 `admitted` 回调，在最后一次 await（完整请求体 / 异步 gzip / `StreamBody.full` 降级）之后、创建上游 request 之前同步调用；入口用最新快照的 `ProviderRouter.checkAdmission({ providerId, logicalModel }, graceBinding(), Date.now())`。拒绝抛 `TransportError('admission-denied', ..., 503)`，不创建 socket / 请求、不计上游尝试（回滚 `sends` / `sentOnce` / `attempted` / `tr.sentAt`）、释放槽 / 探测 / active；未输出时最多重算一次意图（`reroute`），有预算改发 OpenCode，预算耗尽明确 503。`forwardPlain` 循环顶部 / acquire 后 / 发送前查 `primaryAdmitted()`，跨 23:00 回夜间 503 + `Retry-After`。
  - **P1-03**：`classifyError(...).kind === 'concurrent'` 归一 403 并发为 429 `rate_limit_error`（`x-relay-proxy: concurrent-limit-exhausted`；`retry-after: final_retry_after_s`）；覆盖 giveUp、remembered / 缓存错误、`upstream-aborted` 的 `lastErr`、`forwardPlain`、`passError`；真正 403 鉴权不变。
  - **P1-04**：`core/model-router.mjs` 以 `actualBinding = bindingOf(ctx.requested)` 判断夜间宽限（不再 `bindingOf(day.model)`），同一 requested 窗口前可信绑定才有效；同 Session 其他 requested 不借用宽限；入口 `graceBinding` 用同一绑定语义复核。
  - **P1-05**：`actualBinding` / `fromModel` / `currentModel` 始终是当前 requested 最后一次已确认实际应答；恢复目标存到可选 `binding.restore`（按 requested 隔离；已有绑定迁移保留原 by/want；夜间新建非 Flash 按白天意图记目标 `trusted/confirmed=false`；无变化不记）。删除 `nightMigrated` / 入口发送前 `restoreNight`；仅目标成功确认（CAS）后清除；4xx/5xx / 发送前拒绝 / 工具循环能力不足均保留；SSE 首个 `message_start` 后才提交绑定 / 恢复；`count_tokens` 只读。persist 绑定数组在存在 restore 时追加第九项 `[model, providerId, keyTail, group, since, by, want, trusted(0/1), confirmed(0/1)]`，会话对象不再写顶层 `night`（v 仍 2）；不作旧版迁移专项。
  - `BUILD = '2026-12-17c'`；相关版本断言已同步。
- 测试（`run_all.ps1` **十五个套件全 exit=0**；输出目录 **`T:\TEMP\ai\20261218\relay17c\suites\`**，总览 **`T:\TEMP\ai\20261218\relay17c\full_all.log`**）：chain 31、keys 65、perf 53、recent 125、ajax 44、persist 132、sessions 177 次请求、upstreams、sticky 31、force 63、settings 127、**model_switch 113（+11）**、**release_routing 210（+34）**、**resources 96（+18）**、**routing_core 459（+20）**。
  - C01–C14 对照表见 `.ai-agents/relay-dashboard/测试套件.md` 的 17c 一节：C01/C02 `test_resources.mjs` H；C03/C05/C06/C07/C08/C10/C12/C13集成/C14重启 `test_release_routing.mjs` E；C04/C13 core/C14 core `test_routing_core.mjs`；C09/C11 `test_model_switch.mjs` F；C14 persist `test_persist.mjs` 2o。
  - 旧断言按修复语义更新（覆盖不减少）：`test_resources.mjs` D1 期望 429；`test_persist.mjs` 2o 断言无顶层 `night`；`test_routing_core.mjs` B27/B28、E9–E11 改 `binding.restore` 语义并新增 CAS / 隔离断言；`test_release_routing.mjs` mock 增加 plain 记录 / `partial429` / 401·503，默认段 `'ABCDE'`。
- 部署链：`tplcheck.mjs` **26/26**（日志 `T:\TEMP\ai\20261218\relay17c\tplcheck.log`）；`mirror_local.mjs` 四个变体（off / default / pending / active，带 `persist live`）各 **55 PASS**（verify_page 46 + test_live 8 + 合计行；工作目录 `T:\TEMP\ai\20261218\relay17c\mirror-<变体>\`）。
- 快照：`.ai-agents\relay-dashboard\builds\relay-retry-proxy.2026-12-17c\`（入口 + `core\` 8 个 + `manifest.json` 共 9 个源码文件；入口 277,567 字节，SHA256 前 16 位 **`EBC4A2ED5328B534`**，完整 `EBC4A2ED5328B5347152A918C853DA0C354711304F013370638AFDFE1BD07227`）；`snapshot_build.mjs` 生成，并核对 9 个文件字节数 / SHA256 与 manifest、母本一致；17a / 17b / 16h 快照保留。
- 文档：`relay-dashboard/README.md`（17c 一节）、`.ai-agents/relay-dashboard/测试套件.md`（17c 节 + C01–C14 + 底数）、`.ai-agents/relay-dashboard/部署与回滚.md`（17c 节 + 生产配置核对清单 + 快照）、`.ai-agents/relay-dashboard/模型能力核验.md`（注明表未变、仍无真实探针）、本文件。
- **没做 / 未验证**（计划明确暂缓，不阻塞发布）：真实 Claude Code CLI 端到端、真实模型能力 / 兼容性实测、真实昼夜切换、24 小时压测、旧版状态迁移 / 回滚演练、页面改版 / 截图专项。**Mock 通过不代表真实模型兼容性已验证；未声称已发布。线上配置未读取、未修改。**

## 已锁定约束与原因
- **发布等用户通知 / 授权**：不碰 AnZhi-PC、不改线上配置、不切换线上实例；本轮只提交并推送 `relay-core-routing` 分支（不合并 main、不 force push、不推送别的分支）。提交不加 Claude 署名行。
- **只在 worktree `D:\projs\ai-agents-relay-core` 里干活**，不在 `D:\projs\ai-agents` 里改；别 bare `git stash`。
- **绝不调用生产 Key**（套件全是本地 mock + 假凭据）；**不打印 key / 口令**；凭据只放 `D:\home\.envKeys\`。
- 夜间规则是硬准入：23:00 起（宽限默认到 23:05）不得新增 New API 请求（含重试 / 排队 / 退避 / 换 key / 非 Anthropic / count_tokens / 探测）；已在途的 HTTP / SSE 自然结束。发送前同步复核必须保持到 `request()` 之间无 await。
- 工具循环中跨模型只认验证过的；夜间截止后 `forcedByDeadline` 只越过"等安全点 / 未验证 mid-loop"，硬能力照查；普通跨模型 / 恢复不借用 forced。
- 状态文件当前版 v2 格式：保留可选第九项 restore；不做旧版迁移专项。
- 测试断言数不减少；语义变更用新行为断言并列在测试文档。
- 工具坑：Bash 里 `cd` 会改 harness 工作目录（命令里用完显式回项目根）；从 Git Bash 跑 `pwsh -File test.ps1` 控制台 GBK 会乱码（PS 套件用 PowerShell 工具跑，node 套件用 Bash + `NO_PROXY=127.0.0.1,localhost`）；`run_all.ps1` 期间别开别的重活（无头 Edge / mirror_local）；C03 假时钟跨 23:05 需 `retry_budget_ms` 足够大；测试假时钟文件路径与 `setT` 40ms 收尾延迟见现有套件写法。

## 修改文件（17c，相对 17b 基线 6fdac4c8）
- 产品：`relay-dashboard/core/model-router.mjs`、`core/session-store.mjs`、`core/transport.mjs`、`relay-dashboard/relay-retry-proxy.mjs`。
- 测试：`scripts/test_release_routing.mjs`（210）、`test_routing_core.mjs`（459）、`test_resources.mjs`（96）、`test_model_switch.mjs`（113）、`test_persist.mjs`（132；2o 更新）、`test_settings.mjs` / `test_recent.ps1` / `test_perf.ps1` / `verify_page.mjs`（build 号 17c）。
- 快照：`.ai-agents/relay-dashboard/builds/relay-retry-proxy.2026-12-17c/`（新，10 个文件：9 源码 + manifest）。
- 文档：`relay-dashboard/README.md`、`.ai-agents/relay-dashboard/{测试套件.md,部署与回滚.md,模型能力核验.md}`、`.ai-agents/handoff.md`。
- 一次性日志 / 输出在 `T:\TEMP\ai\20261218\relay17c\`，不入库。

## 17c 有意识的语义变更（相对 17b；要进最终报告 / 发布说明）
1. 正常响应透传不提前释放并发槽；槽位跟响应体生命周期（P1-01）。
2. 发送前最后一次 await 之后同步调用 `admitted` 复核夜间准入；被拒不计上游尝试、可重算一次意图；非 Anthropic 也受夜间硬准入约束（P1-02）。
3. 403 并发在 giveUp / 缓存 / lastErr / forwardPlain / passError 全部归一为 429 `rate_limit_error` + `concurrent-limit-exhausted`；真 403 鉴权仍 403（P1-03）。
4. 夜间宽限按同一 requested 的 `actualBinding`；同 Session 不串借（P1-04）。
5. 恢复目标与来源分离（`binding.restore`）；实际绑定 / fromModel 不因失败恢复提前改写；SSE 首个 `message_start` 才确认绑定 / 恢复；count_tokens 只读；persist 多可选第九项、少顶层 session `night`（P1-05）。
6. build 号 `2026-12-17c`；测试新增 C01–C14；旧断言按新语义更新（见测试套件.md）。

## 下一步 / 阻塞
- 生产发布仍等用户明确授权；由有授权的发布执行者按 `.ai-agents/relay-dashboard/部署与回滚.md` 17c 节核对线上配置（删 `fallbacks.minimax-m4`；`glm-5.4=[kimi-k3]`、`kimi-k3=[glm-5.4]`、`minimax-m3.1-flash=[glm-5.3-flash]`；`claude_session_routing=true`、有效 idleMinutes=10；夜间 enabled=true 23:00–08:59、有效 forceAfterSeconds=300、night_model=deepseek-v4.1-flash、night_providers=[opencode]；检查 routing_rules 未启用旧 `peak-glm-exhausted` / 未改目标优先级；OpenCode 与令牌同步；管理口令与外部脚本 Basic Auth 正常；`fallback_error_pattern` 覆盖实际 GLM 额度码至少含 1308，保留既有 2056/Token Plan/使用上限/公平使用，按实际确认 1310/1313，不用通配所有 429；保存后核对健康检查有效规则且不输出 Key）。
- 上线按新版多文件部署（入口 `.mjs.new` + `core.new\` + `manifest.new.json` 同步 / 核验 → 彩排 → 在途归零 → `POST ?save=1` → Stop / 替换 / Start → 健康检查写 `build=2026-12-17c` → `verify_page.mjs 2026-12-17c` → `test_live.mjs`）；状态文件 v2，旧版迁移 / 回滚专项不做。
- 真实模型能力 / 真实 CLI 端到端待后续授权实测（`模型能力核验.md`）。
