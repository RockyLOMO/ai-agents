## 目录（2026-12-18 晚）
**项目名：relay-hub**（2026-12-18 改名，原 `reply-hub` / `relay-dashboard`）。就是这一个中转入口守卫 / 重试代理 + 看板：仓库目录已从 `relay-dashboard\` 改为 `relay-hub\`（入口 `relay-retry-proxy.mjs` + `core\*.mjs` 八个模块），脚本和文档目录改为 `.ai-agents\relay-hub\`。入口文件名、管理路径 `/__relay_proxy*`、响应头 `x-relay-proxy*` 与线上运行目录 `D:\relay-dashboard` 保持不变，页面标题与页头改为「`relay-hub 中转看板`」。

工作目录就是 `D:\projs\ai-agents`（`main`）。做 17a～17f 时用的独立 worktree `D:\projs\ai-agents-relay-core` 已经删掉（分支 `relay-core-routing` 本地和远端都还在，内容已经全部在 `main` 里）。最近一轮计划：**`docs\2026-12-18-relay-core-routing-17f-review-fix-release-plan.md`**（第 10 节是上线记录）；17e / 17d / 17c / 17b / 17a 的计划也在 `docs\` 里。

## 当前状态（2026-12-18：**线上 = 17f**；**`main` 已就绪候选 = build 2026-12-17g**）
- **线上（仍为 17f，未动）**：AnZhi-PC 的 `D:\relay-dashboard`，入口 SHA256 前 16 位 `ABD2A09637A133AC` + `core\` 八个模块 + `manifest.json`；2026-12-18 21:12:30 → 21:12:38 从 16h 切过来，入口中断约 7 秒。备份和手动回滚脚本在 `D:\relay-dashboard\backup-20261218-pre17f\`。
- **候选版本 `2026-12-17g`（`main` 本机验证全过，未发布）**：
  - 改动内容：① `relay-dashboard/` → `relay-hub/` 改名与看板标题/页头「`relay-hub 中转看板`」；② 前端美化、便捷按钮（立即刷新 / 二次确认清熔断 / 立即存盘 + Toast）、调用/会话筛选条 + 关键词搜索 + 点击摘要复制 + 设置网格卡片化与 JSON 格式化、手机窄屏（`<= 720px`）兼容；③ `core/key-pool.mjs` + 入口/设置支持 New API 组显式权重 `0` = 暂停分配（不路由、不探测、`0%` 占比），留空/`null` 仍按 `1` 算；④ 4 项修复：`probeKeys` POST 补回 `content-type: application/json`、`Install-RelayProxyTask.ps1` curl 临时 `-K` 文件、`deploy-switch.tpl.ps1` 修复 `SYNC` 行 `core=8`、`verify_page.mjs` / `mirror_local.mjs` / `test_live.mjs` / `guardtest.mjs` 更新 `minimax-m4` 兜底链 `[]` 与 `d` 组权重 `0` 断言。
  - 快照：`.ai-agents\relay-hub\builds\relay-retry-proxy.2026-12-17g\`（入口 `307,566` 字节，SHA256 前 16 位 `3E6084656B14F664`）。
  - 本机验证：`run_all.ps1` 15 套件全 exit=0（`routing_core` 483、`settings` 129、`recent` 125、`ajax` 44、`persist` 132、`sticky` 31、`release_routing` 319、`resources` 138、`sessions` 177、`model_switch` 113、`force` 63、`keys` 65、`perf` 53、`chain` 31、`upstreams`）、`tplcheck.mjs` 26/26（`SYNC ... core=8`）、`mirror_local.mjs`（off + persist + live 55/55 及 default / pending / active 各 46/46）、`guardtest.mjs`（情形 0/2/3/4 及修复后的情形 1 均 PASS）。
- **发布工具（`.ai-agents\relay-hub\scripts\deploy\`）**：`gen_switch.mjs`、`guardtest.mjs`、`start_detached.ps1`；17f 一次性脚本在 `builds\deploy-2026-12-17f\`。

## 部署 `17g` 时要注意的事项
1. **重要：`keys.json` 中 `d` 组权重 `0` 必须等 `17g` 切完上线后再改** —— `D:\home\.envKeys\relay-retry\keys.json` 故意保持现状（`d` 仍在 `disabled_groups` 里），因为 AnZhi-PC 当前跑 `17f`（把 `0` 当 `1`）且 Syncthing 会同步。等 AnZhi-PC 切到 `17g` 后，再把 `d` 从 `disabled_groups` 移回 `keys` 并设置 `"group_weights": { ..., "d": 0 }`（之后可在页面「设置」直接调整）。
2. 发布 `17g` 时同步更新 AnZhi-PC 上的 `D:\relay-dashboard\Install-RelayProxyTask.ps1` 和 `README.md` 副本，切换后核对 `-Action Query`、线上 `verify_page.mjs 2026-12-17g` 与 `test_live.mjs`。
3. **待用户定 / 历史保留项**：`claude_session_idle_minutes` 线上是 15（清单写 10）；`minimax-m4` 当前无兜底；看板口令建议更换；独立 Linux F5 实测未做；O-01～O-04 延期。

## 已锁定约束与原因
- 发布（暂存、彩排、切换）等用户说，时机由用户定；入口 `cloud.f-li.cn:6015` 全组共用，重启会打断在途请求。
- 不打印 key / 口令；凭据只在 `D:\home\.envKeys\`。
- 不得调整的既有决策：夜间 1000 > 高峰 900 > 手动 800 > 已有绑定 700 > 原请求 0；工作日 09:00–12:00 / 14:00–18:00 高峰 Flash 新会话分流 GLM、已有会话空闲满安全点才迁；GLM-5.4 ↔ Kimi K3（单请求去重）、M3.1 Flash → GLM-5.3 Flash、M4 无跨模型兜底；夜间 23:00–次日 09:00、合格实际绑定宽限最多 300 秒、23:05:00 起绝不新发 New API（在途不打断）。O-01～O-04 延期；没有下一轮 Review。
- 测试断言数不减少；新回归先在上一版快照上跑出 FAIL；改了 `verify_page.mjs` / `test_live.mjs` / 两个部署模板先对 `mirror_local.mjs` / `tplcheck.mjs` 跑。

全文索引在 [.ai-agents/README.md](README.md)。
