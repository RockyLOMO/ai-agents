## 目录（2026-12-18 晚）
**项目名：reply-hub**（2026-12-18 用户明确）。就是这一个中转入口守卫 / 重试代理 + 看板：仓库目录 `relay-dashboard\`（入口 `relay-retry-proxy.mjs` + `core\*.mjs` 八个模块），脚本和文档在 `.ai-agents\relay-dashboard\`。只统一了叫法 —— 目录 / 文件名 / 管理路径 `/__relay_proxy*` / 响应头 `x-relay-proxy*` / 页面标题 / 线上目录 `D:\relay-dashboard` 都没改。

工作目录就是 `D:\projs\ai-agents`（`main`）。做 17a～17f 时用的独立 worktree `D:\projs\ai-agents-relay-core` 已经删掉（分支 `relay-core-routing` 本地和远端都还在，内容已经全部在 `main` 里）。最近一轮计划：**`docs\2026-12-18-relay-core-routing-17f-review-fix-release-plan.md`**（第 10 节是上线记录）；17e / 17d / 17c / 17b / 17a 的计划也在 `docs\` 里。

## 当前状态（2026-12-18 21:12：**线上 = build 2026-12-17f**；17a～17f 已合并进 `main` 并发布）
- **线上**：AnZhi-PC 的 `D:\relay-dashboard`，入口 SHA256 前 16 位 `ABD2A09637A133AC` + `core\` 八个模块 + `manifest.json`；2026-12-18 21:12:30 → 21:12:38 从 16h 切过来，入口中断约 7 秒。配置做了最小合并（兜底链去掉 minimax-m4、加 glm-5.4 → kimi-k3，`fallback_error_pattern` 加 `1308`）。备份和手动回滚脚本在 `D:\relay-dashboard\backup-20261218-pre17f\`。发布记录全文在 `.ai-agents\relay-dashboard\部署与回滚.md` 的 17f 一节。
- **git**：`main` 上的合并提交是 `e0c9596`，后面是发布记录 / 发布工具的提交；**`main` 没有推送**（用户只说了合并和部署）。
- **发布工具**（新，`.ai-agents\relay-dashboard\scripts\deploy\`）：`gen_switch.mjs`（模板 + 预检 + 自动回滚的切换脚本）、`guardtest.mjs`（本机沙箱五种情形 40 项）、`start_detached.ps1`（远端脚本独立跑、输出落文件）；这次用过的一次性脚本在 `builds\deploy-2026-12-17f\`。

## 下一步（都要用户点头，没有自己开工）
1. **17g 候选（上线后发现的回归）**：`probeKeys` 的小 POST 少了 `content-type: application/json`（17a 拆分时丢的，16h 有）→ 中转回 400、拿不到 key 的中转分组。修法一行 + 回归（假上游对没有 content-type 的 POST 照实回 400）；之后全量回归、存快照、合并、再切一次。
2. 可以一起顺手：`Install-RelayProxyTask.ps1` 的 health 行（AnZhi 的 curl 8.0.1 对 `-K -` 不生效 → 改成临时文件或别的传法）；`verify_page.mjs` 里 minimax-m4 兜底链的旧断言；`deploy-switch.tpl.ps1` 的 `SYNC` 行补回 `core=N`（逗号优先级）。
3. **待用户定**：`claude_session_idle_minutes` 线上是 15（清单写 10，没动）；minimax-m4 现在没有兜底（上游的 503 原样交回），要不要加回去；看板口令建议更换（2026-12-18 排查时口令被打进了那次会话的输出，没有写进任何文件）。
4. 独立 Linux F5 实测：没做（用户决定以后用只改文档的提交补）。
5. 2026-12-18 23:00 是 17f 第一次真实进入夜间规则（23:00 起改发 OpenCode，23:05:00 起不再新发 New API）：之后看一眼日志和健康检查的 `night` / `fallbackOpen`。

## 已锁定约束与原因
- 发布（暂存、彩排、切换）等用户说，时机由用户定；入口 `cloud.f-li.cn:6015` 全组共用，重启会打断在途请求。
- 不打印 key / 口令；凭据只在 `D:\home\.envKeys\`。
- 不得调整的既有决策：夜间 1000 > 高峰 900 > 手动 800 > 已有绑定 700 > 原请求 0；工作日 09:00–12:00 / 14:00–18:00 高峰 Flash 新会话分流 GLM、已有会话空闲满安全点才迁；GLM-5.4 ↔ Kimi K3（单请求去重）、M3.1 Flash → GLM-5.3 Flash、M4 无跨模型兜底；夜间 23:00–次日 09:00、合格实际绑定宽限最多 300 秒、23:05:00 起绝不新发 New API（在途不打断）。O-01～O-04 延期；没有下一轮 Review。
- 测试断言数不减少；新回归先在上一版快照上跑出 FAIL；改了 `verify_page.mjs` / `test_live.mjs` / 两个部署模板先对 `mirror_local.mjs` / `tplcheck.mjs` 跑。
- 工具与坑（17f 这一轮新踩的，细节在 `scripts\deploy\README.md`）：Bash 里 `cd` 会改 harness 的工作目录（用子 shell）；stdin 喂的 PowerShell 脚本里 `throw` 只结束当前一行；整份彩排模板经 stdin 会卡在 SSH 管道上（用 `start_detached.ps1`）；PowerShell 里逗号比 `+` 先算；改线上配置的补丁先在本机用合成副本跑「正常 / 重跑 / 形状不对」三种情形；按行号改写之前把下标算清楚；PowerShell 双引号串里 `$(…).Length` 的括号要括到最外面（否则打出来的是值本身）。
