## 目录（2026-12-17）
项目根是 `D:\projs\ai-agents`。本次工作在独立 worktree **`D:\projs\ai-agents-relay-core`**（分支 `relay-core-routing`，基于 main `a33e6c0`）：计划 `docs\2026-12-17-relay-claude-routing-plan.md`（v3）。开发母本 `relay-dashboard\relay-retry-proxy.mjs` + `relay-dashboard\core\*.mjs`（八个模块）。线上（AnZhi-PC）仍是 build **2026-12-16h**（单文件，SHA256 前 16 位 `3098FC571539B415`），**没有动、没有发布**。

## 当前状态（2026-12-17 实施完成，本地提交在分支上，未推送、未部署）
- 代码：入口 Composition Root + 八个 core 模块、统一规则表 / 夜间硬约束 + 宽限 / 跨模型能力校验 / session-sticky / 统一 Basic Auth + 写操作只认 POST / 资源预算 / Telemetry v2（build `2026-12-17a`，状态文件 v2、v1 与旧页面 JSON 种子可读）。
- 测试：`run_all.ps1` 全量 **14 个套件 exit=0**（chain 31、keys 65、perf 53、recent 125、ajax 44、persist 132、sessions 177 次请求、upstreams、sticky 31、force 61、settings 126、model_switch 98、resources 78、routing_core 388；日志 `%TEMP%\ai\20261217\relay-core\full_all.log`）。
- 部署链：`deploy-rehearsal.tpl.ps1` / `deploy-switch.tpl.ps1` 多文件暂存 + `manifest.new.json` 核对 + 管理 curl 带 `-u` + `POST ?save=1`；`tplcheck.mjs` **26/26**；`mirror_local.mjs` 四个变体各 **46 项 ALL PASS**（off / default / pending / active + persist），`live` 变体加 `test_live.mjs` **8 项**（合计 55 PASS）；`verify_page.mjs` / `test_live.mjs` / `preview_setup.ps1` / `preview_gen.mjs` / `preview_shot.ps1` / `Install-RelayProxyTask.ps1` 已跟上统一口令与 17a 字段。
- 快照：`.ai-agents\relay-dashboard\builds\relay-retry-proxy.2026-12-17a\`（入口 + `core\` 8 个 + `manifest.json`；入口 SHA256 前 16 位 `E8167CD789650756`），`scripts\snapshot_build.mjs` 生成并复核；16h 单文件快照原样保留可回滚。
- 文档：`relay-dashboard/README.md`（新增 2026-12-17a 一节）、`.ai-agents/relay-dashboard/模型能力核验.md`（新）、`.ai-agents/relay-dashboard/测试套件.md`、`.ai-agents/relay-dashboard/部署与回滚.md`、`.ai-agents/README.md`、本文件。
- **没做**：生产发布（等用户通知，见约束）；真实 Claude Code CLI 端到端（R18，需要授权的最小额度和独立测试入口）；能力实测（`history_compat_group` / `midloop_verified` / `count_tokens` / `mcp_tool_use_history` 全是未知，已写进 `模型能力核验.md`）；`preview_*` 只做了 PowerShell 解析检查，没有重新灌样例流量截图。

## 已锁定约束与原因
- **发布等用户通知**（「生产部署环境发布等我通知，本地测试环境可以随意」）：不碰 AnZhi-PC、不改线上配置、不推送；本地提交不加 Claude 署名行。
- **只在 worktree 里干活**，不在 `D:\projs\ai-agents` 里改；别 bare `git stash`。
- **绝不调用生产 Key**（套件全是本地 mock + 假凭据）；**不打印 key / 口令**（聊天只用「序号(末 4 位)」）；凭据只放 `D:\home\.envKeys\`。
- 夜间规则是硬准入：截止（23:00 + 宽限 300s）之后 New API 请求数必须为 0（含重试 / count_tokens / 探测 / 排队后），不逃回主站；`emergencyForward` 已删除（路由异常回 502）。
- 工具循环中跨模型只认验证过的（`history_compat_group` 相同，或 aggressive + `midloop_verified`）：没验证的回 400 / 等到安全点，不静默删历史——**发布前必须让用户知道：和 16h 相比，中途工具循环里的跨模型兜底默认会被拒（安全点上照旧）**。
- 测试断言：断言数不减少；语义变更列在下面。
- 工具坑：Bash 里 `cd` 会改掉 harness 的工作目录；从 Git Bash 跑 `pwsh -File test.ps1` 控制台 GBK 会乱码（PS 套件用 PowerShell 工具跑，node 套件用 Bash + `NO_PROXY=127.0.0.1,localhost`）；复杂补丁写成文件用 Write 工具再跑；`powershell.exe -Command -` 喂多行块时收尾 `}` 后必须空一行，否则整份脚本静默无输出（2026-12-17 模板 `CheckStage` 踩过）。

## 修改文件（本分支上，全部与计划相关）
- 提交 `65849f7`（Phase 0）：`.gitattributes`（`*.mjs text eol=lf`）、`scripts/lib/relay-build.mjs` + `.ps1`、各套件改用共用的复制方法。
- 未提交（都算在本次 17a 里）：
  - 产品：`relay-dashboard/relay-retry-proxy.mjs`（重写）、`relay-dashboard/core/{model-router,provider-router,key-pool,session-store,provider-adapter,transport,config-store,telemetry}.mjs`（新）、`relay-dashboard/Install-RelayProxyTask.ps1`。
  - 测试：`scripts/lib/relay-test-kit.mjs`（新）、`test_routing_core.mjs` / `test_model_switch.mjs` / `test_resources.mjs`（新）、`run_all.ps1` 和原有各套件（迁移到共用夹具 / 统一口令 / 新语义，断言数已更新）。
  - 部署 / 镜像：`deploy-rehearsal.tpl.ps1`、`deploy-switch.tpl.ps1`、`tplcheck.mjs`、`mirror_local.mjs`、`verify_page.mjs`、`test_live.mjs`、`preview_setup.ps1`、`preview_gen.mjs`、`preview_shot.ps1`、`snapshot_build.mjs`（新）、`lib/relay-build.mjs`（加 `manifestDoc` 和 `manifestdoc` CLI）。
  - 快照：`.ai-agents/relay-dashboard/builds/relay-retry-proxy.2026-12-17a/`（新，9 个文件 + `manifest.json`）。
  - 文档：`relay-dashboard/README.md`、`.ai-agents/relay-dashboard/{模型能力核验.md（新）,测试套件.md,部署与回滚.md}`、`.ai-agents/README.md`、`.ai-agents/handoff.md`。
- 一次性脚本 / 日志在 `T:\TEMP\ai\20261217\relay-core\`，不入库。

## 实施中修掉的产品缺陷（重写引入或新测试查出的）
- 夜间宽限准入形状（`graceBinding()` 返回 `{provider, model, since, trusted}` 而不是原始 binding 的 `providerId`）。
- 重试跨过宽限截止：`giveUp` 在全部候选夜间不可准入时回标准 503（带 `Retry-After` 到时段结束），不把 deadline 前的上游错误重放。
- `config-store.validateConfig` 漏透传 `routing_rules` / `model_capabilities`（自定义规则配了不生效）；兜底链环检测先查当前路径再查全局。
- `model-router.windowEnd` 非跨零点窗口在 `to` 之后返回当天过去的 `from`（改为次日 `from`）。
- `KeyPool.indexOf`（`map.get(id, -1)` 返回 undefined）+ `usable` 对未知下标判不可用。
- 更早（迁移阶段）：夜间 provider 为空时编译抛错、`bodyFor` 沿用客户端原 model、`ModelRegistry.target` 乱套原文、`knownSources` 没记、整级 503 回探节奏键、`tryProbe` 回探失败被可用性复核拦掉、退避序列独立下标、全熔断时不强试最后一级并回最近错误 + Retry-After。

## 有意识的语义变更（要进最终报告）
1. 管理端点（health / recent / json / ajax / settings / force / note / save / reset）一律要 Basic Auth，没有"本机直连免口令"；没配口令 = 403 关闭、不转发；不认识的 `/__relay_proxy*` = 404。
2. `?save=1` / `?reset=1` 只认 POST（GET 回 405，`Allow: POST`）；热加载（配置或 key 池）不再顺带清熔断（只清受变更影响的模型；`POST ?reset=1` 全清）。
3. `key_pick` 默认 `session-sticky`（`random` 停用、写了提示一次并按 session-sticky 处理；`sticky` 保留）；组内没有权重时按确定性轮询，不再随机；会话粘 key、熔断后换 key 并记住。
4. 所有候选都在熔断时不再"强制试最后一级"：回最近一次上游报错 + Retry-After（最早恢复的 key）。
5. 会话上限改用 `session_max`（默认 10000）/ `session_ttl_minutes`（4320），不再跟 `recent_page_count` 走；被强制的会话不被上限淘汰。
6. 空闲 10 分钟不再是跨模型的理由：只在安全点（真实遍历 messages：工具循环结束、最后一条是用户的新输入）才切；工具循环中要验证过才切，否则拒绝 / 等安全点（未验证时回明确 400）。
7. 最近记录多两个字段 `outcome` / `attempts`；状态文件 v2（Float64 token 环、会话绑定与元数据、`tele` metrics）；设置对话框多"跨模型策略"、`night.graceSeconds`；设置接口 / JSON / 健康检查多了 `policy` / `routing` / `sessions` / `resources` / `limits` / `retry` / `tele` / `config`。
8. 夜间规则按统一规则编译（`night-limit` constraint + `night-switch` intent）；`night.enabled` 在没有叫 `opencode` 的模型上游时为 `false`（规则不生效）；`nightInfo.model` 仍显示配置的模型名（如没有 opencode 上游时 `upstream:""`、`model:"deepseek-v4.1-flash"`）。夜间目标不可用 / 重试跨截止回标准 503；在途 SSE 正常结束。
9. 资源：`max_request_bytes` 64 MiB（超了 413 并且连接保持、不再用 `Connection: close` 丢响应）、`max_buffered_bytes` 512 MiB 预算、`max_queued` 128 / `queue_timeout_ms` 120000 / `upload_idle_timeout_ms` 120000（503+Retry-After / 408）、错误缓冲 64 KiB、`readAll` 先 settle 再 destroy、未完整结束的 SSE 记 `outcome:'incomplete'`；取消强制或关闭开关后会话绑定保留（不自动回滚到旧绑定）；未知能力强制切换回 400；夜间 / 强制不触发额外探测。
10. 新配置项默认值只在 `config-store.mjs` 的 `DEFAULTS` 一份（`night_switch_grace_seconds` 300、`night_model` deepseek-v4.1-flash、`night_providers` ["opencode"]、`model_switch_policy` aggressive、`session_max` 10000、`session_ttl_minutes` 4320、资源 / 重试 6 项）。旧配置原样可用。

## 下一步 / 阻塞
- **等用户通知才发布**（见上）；发布前让用户确认：管理端点全部要口令后本机 curl / 其他脚本要不要一起改；工具循环跨模型默认拒绝；回滚到 16h 需先挪走 v2 状态文件（见 部署与回滚.md 17a 一节）。
- 拿得到授权时：按 `模型能力核验.md` 做最小实测，把结果写进 `model_capabilities`；用独立测试入口跑一次真实 Claude Code CLI（R18），脱敏记录。
- 无其他阻塞。
