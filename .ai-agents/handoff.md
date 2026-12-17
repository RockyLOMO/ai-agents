## 目录（2026-12-17）
项目根是 `D:\projs\ai-agents`。本次工作在独立 worktree **`D:\projs\ai-agents-relay-core`**（分支 `relay-core-routing`）。计划：`docs\2026-12-17-relay-claude-routing-plan.md`（v3，17a）和 **`docs\2026-12-17-relay-core-routing-release-plan.md`（17b 收口，以此为准）**。开发母本 `relay-dashboard\relay-retry-proxy.mjs` + `relay-dashboard\core\*.mjs`（八个模块）。线上（AnZhi-PC）仍是 build **2026-12-16h**（单文件），**没有动、没有发布**。

## 当前状态（2026-12-17b 收口完成，本地提交在分支上，待推送 / 未部署）
- 代码（build `2026-12-17b`，在 17a 结构上只收路由合同，八个 core 模块不变）：
  - 规则优先级：**夜间 1000 > 高峰分流 900 > 手动指定 800 > 已有绑定 700 > 原始模型 0**；高峰规则只在会话确实满足条件时（新会话 / 已有绑定空闲满 `switch.idleMinutes` 且在安全点 / 刚从兜底模型回来）压过手动指定，其余时候手动照常。
  - `switch` 统一成 `{ mode, idleMinutes, forceAfterSeconds }`（`core/model-router.mjs` 的 `evaluateSwitchPolicy`）：`claude_session_idle_minutes` → `weekday-peak.switch.idleMinutes`；`night_switch_grace_seconds` / `switch.graceSeconds` → 夜间两条规则的 `switch.forceAfterSeconds`（两条共用、不一致拒绝保存；夜间不接受 null；`forceAfterSeconds` 只能写在带时间窗的 `force` 规则上）。截止从时间窗这一轮起点算，不随请求重置。
  - `peak-glm-exhausted` 停用：高峰分流到 GLM 的会话额度耗尽不再退回 Flash，走配置的普通兜底链（如 `glm-5.4 → kimi-k3`）；`fallback_error_pattern` 要覆盖 GLM 额度报文（如 `1308`）。
  - `fallbacks` 允许双向（`glm-5.4 ↔ kimi-k3`）：每条列表非空、不自指、归一后不重复；不递归拼接，一次请求每个模型最多走一遍。`config-store` 去掉了 DFS 环检测。
  - 403 并发限流：有下一层候选时给下一层留 ≥1 次尝试 + 10 秒（`NEXT_RESERVE_MS`）；退避耗尽或再等就吃掉预留 → 直接换下一层；没有下一层照旧等完序列回 429。
  - 夜间：过截止后 `forcedByDeadline` 让 `validateSwitch` / `crossCheck` 只越过"等安全点 / 未验证 mid-loop"两道门槛，硬能力照查；排队 / 退避 / 换 key 跨过截止的请求发送前复核准入，不通过就用当前时刻重算一次意图（每请求最多一次，`reroute`）；在途 SSE 不打断；截止后新请求 / 重试 / count_tokens / 探测零 New API。
  - 兜底层过不了激活条件 / 硬校验时整层跳过（不再被当成回探打一遍，修掉 17a 的漏洞）；`classifyError` 的 `peakGlm` 开关入口不再传（RE 里保留给分类测试）。
  - 入口页面：`BUILD = '2026-12-17b'`；「会话」tab 强制模型表头说明改成新优先级；其余页面 / 接口不变。
- 测试（`run_all.ps1` **十五个套件全 exit=0**；输出 `T:\TEMP\ai\20261217\relay-core-b\suites-r5\`）：chain 31、keys 65、perf 53、recent 125、ajax 44、persist 132、sessions 177 次请求、upstreams、sticky 31、force **63**、settings **127**、model_switch **102**、**release_routing 176（新，M01–M34 矩阵）**、resources 78、routing_core **439**。（`test_model_switch.mjs` 开头在第一次 boot 前先 `clock.set('22:55:00', 17)`：否则在真实时间 23:00–08:59 跑全量时，首次启动还没有 `now` 文件、代理会读真实时间当成夜间，A0 探测断言随机挂 —— 23:09 那次全量跑踩到并已修。）
- 部署链：`tplcheck.mjs` **26/26**；`mirror_local.mjs` 四个变体（off / default / pending / active，各带 `persist live`）各 **55 PASS**（verify_page 46 + test_live 8 + 合计行）ALL PASS。
- 快照：`.ai-agents\relay-dashboard\builds\relay-retry-proxy.2026-12-17b\`（入口 + `core\` 8 个 + `manifest.json` 共 9 个文件；入口 271,998 字节，SHA256 前 16 位 `0FC6BDF1B38B5CC4`）；`snapshot_build.mjs` 生成并复核；17a 快照与 16h 单文件快照原样保留。
- 文档：`relay-dashboard/README.md`（新增 2026-12-17b 一节：优先级表 / switch / 高峰 / 双向链 / 并发预算 / 夜间截止 / 推荐配置 / 发布前核对）、`.ai-agents/relay-dashboard/测试套件.md`（17b 节 + 底数）、`.ai-agents/relay-dashboard/部署与回滚.md`（17b 节 + 配置核对清单 + 快照）、`.ai-agents/relay-dashboard/模型能力核验.md`（注明 17b 表未变、`forced` 只越过 mid-loop 门槛）、`.ai-agents/relay-dashboard/memory/relay-retry-key-pool-doc.md`、本文件。
- **没做**（计划 §1.2 明确暂缓，不阻塞发布）：真实 Claude Code CLI 端到端（R18）、真实模型能力实测、跨模型兼容矩阵、24 小时压测、旧版兼容 / 回滚演练专项、页面改版 / 截图。Mock 通过 **不代表**真实模型兼容性已验证。

## 已锁定约束与原因
- **发布等用户通知**：不碰 AnZhi-PC、不改线上配置、不切换线上实例；本轮用户明确要求把本分支提交并**推送**（不推送别的分支）。本地提交不加 Claude 署名行（`attribution.commit` 已空）。
- **只在 worktree 里干活**，不在 `D:\projs\ai-agents` 里改；别 bare `git stash`。
- **绝不调用生产 Key**（套件全是本地 mock + 假凭据）；**不打印 key / 口令**（聊天只用「序号(末 4 位)」）；凭据只放 `D:\home\.envKeys\`。
- 夜间规则是硬准入：截止（23:00 + 宽限 300s，可配 0–600）之后 New API 请求数必须为 0（含重试 / count_tokens / 探测 / 排队后），不逃回主站。
- 工具循环中跨模型只认验证过的（`history_compat_group` 相同，或 aggressive + `midloop_verified`）：夜间截止后例外（`forcedByDeadline`），普通兜底 / 分流照旧回 400 或等安全点。**发布前要让用户知道这一条和 17a 相同。**
- 测试断言数不减少；语义变更列在下面。
- 工具坑：Bash 里 `cd` 会改 harness 工作目录；从 Git Bash 跑 `pwsh -File test.ps1` 控制台 GBK 会乱码（PS 套件用 PowerShell 工具跑，node 套件用 Bash + `NO_PROXY=127.0.0.1,localhost`）；复杂补丁写脚本文件再跑；`Edit` 对含长空白对齐 + 中文注释放的行可能匹配不上，按行号 patch 脚本 + 锚点断言更稳（注意 `splice` 下标 0 基）；`test_release_routing.mjs` 里 M07 的假时钟拨动要等代理日志写出"休眠 500ms"之后再拨（否则抢在决策前面）；别在别的会话跑重活（无头 Edge / e2e）时跑 `test_recent` 的 W9。

## 修改文件（17b，相对 17a 基线）
- 产品：`relay-dashboard/core/model-router.mjs`（优先级、`evaluateSwitchPolicy`、switch 校验、`forcedByDeadline`、fallback kinds、双向链）、`core/config-store.mjs`（`fallbacks` 每条列表校验）、`core/provider-router.mjs`（注释）、`core/key-pool.mjs` / `core/provider-adapter.mjs`（注释）、`relay-dashboard/relay-retry-proxy.mjs`（`compile` 夜间单一截止 / `routingInfo.switch` / handle 的 `plan` / `reroute` / `activate` / concurrent 预算 / `forced` 贯通 / `BUILD` 与文件头 17b 段 / 页面表头说明）。
- 测试：`scripts/test_release_routing.mjs`（新，176 项 = M01–M34）、`test_routing_core.mjs`（439）、`test_model_switch.mjs`（102）、`test_force.mjs`（63）、`test_settings.mjs`（127）、`test_sessions.mjs`（177 次请求）、`test_recent.ps1` / `test_perf.ps1` / `verify_page.mjs`（build 号）、`run_all.ps1`（加新套件，十五个）。
- 快照：`.ai-agents/relay-dashboard/builds/relay-retry-proxy.2026-12-17b/`（新）。
- 文档：`relay-dashboard/README.md`、`.ai-agents/relay-dashboard/{测试套件.md,部署与回滚.md,模型能力核验.md,memory/relay-retry-key-pool-doc.md}`、`.ai-agents/handoff.md`。
- 一次性脚本 / 日志在 `T:\TEMP\ai\20261217\relay-core-b\`，不入库。

## 17b 有意识的语义变更（相对 17a；要进最终报告 / 发布说明）
1. 规则优先级：夜间 1000 > 高峰分流 900 > 手动指定 800 > 已有绑定 700 > 原始模型 0（17a：手动 900 > 绑定 800 > 高峰 700）。手动指定只在会话满足高峰分流条件（新会话无 assistant 回合 / 已有绑定空闲满 `idleMinutes` 且在安全点 / 刚从兜底模型回来）时被高峰压过，其余时候（含出高峰）照常；强制记录不丢。**这是按计划 §3.1/§10.4 对用户"高峰次优先级"的解释。**
2. `switch` 规范化：`{ mode, idleMinutes, forceAfterSeconds }`；旧 `claude_session_idle_minutes` / `night_switch_grace_seconds` / `switch.graceSeconds` 编译进来；夜间两条规则同一截止（冲突拒绝）；`forceAfterSeconds` 只能写在带时间窗的 `force` 规则上（0–600 或 null；夜间不接受 null）；deadline 从窗口本轮起点算。
3. 高峰 GLM 额度耗尽不再退回 Flash（`peak-glm-exhausted` 停用），走普通兜底链；GLM 的额度错误是否可兜底只看 `fallback_error_pattern`（默认不含 `1308` → 生产配置要核对）。
4. 双向兜底链允许；每条列表非空、不自指、归一后不重复；不递归；一次请求每个模型最多走一遍。
5. 403 并发限流：给下一层留 ≥1 次尝试 + 10s（`NEXT_RESERVE_MS`），预算不够提前换层；无下一层照旧退避完回 429。
6. 夜间截止后强制尝试 OpenCode（`forced` 只越过等安全点 / 未验证 mid-loop，硬能力照查）；排队 / 退避跨截止的请求发送前重算一次意图（`reroute`）；在途 SSE 不打断。
7. 兜底层过不了激活条件 / 硬校验时整层跳过（不再被当回探打一遍）。
8. 页面「会话」tab 强制模型表头说明改成新优先级；`x-relay-proxy` / build 号 = `2026-12-17b`。

## 下一步 / 阻塞
- 分支提交并推送 `relay-core-routing`（用户本轮要求的交付）；**生产发布仍等用户通知 / 授权**（见 `.ai-agents/relay-dashboard/部署与回滚.md` 17b 节的发布前配置核对清单：删 `fallbacks.minimax-m4`、`glm-5.4 ↔ kimi-k3`、`minimax-m3.1-flash → glm-5.3-flash`、`claude_session_routing: true`、夜间项、`fallback_error_pattern` 覆盖 `1308`、OpenCode 上游与令牌已同步）。
- 拿得到授权时：按 `模型能力核验.md` 做最小实测，把结果写进 `model_capabilities`；用独立测试入口跑一次真实 Claude Code CLI（R18）。
- 后续可做（非阻塞，未立项）：手动指定 vs 高峰在"空闲满 10 分钟后又活动"的边界上可能按空闲反复切换（按计划优先级解释的自然结果，若体验不好再设计规则）；`provider-adapter.mjs` 的 `peakGlm` 参数已无入口调用方，可日后清理；代码里 17a 及以前的历史说明段未回改，以 17b 段为准。
