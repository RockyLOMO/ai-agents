## 目录（2026-12-17）
项目根是 `D:\projs\ai-agents`。原来放在仓库根上的 AGENTS / skills / sync.bat 在 `agents\`。开发母本是 `relay-dashboard\relay-retry-proxy.mjs`（build `2026-12-16h`，SHA256 前 16 位 `3098FC571539B415`）。资料、套件、历史版本在 `.ai-agents\relay-dashboard\`。明文 key 汇总在 `relay-dashboard\private\`（不进 git）。

AnZhi-PC 运行目录已从同步目录 `D:\home\.app\relay-retry-proxy` 换成 `D:\relay-dashboard`（与 `D:\rx-mimic`、`D:\xiaowang` 同级）。计划任务仍叫 `relay-retry-proxy`，工作目录是新路径。key 池仍是 `D:\home\.envKeys\relay-retry\keys.json`。以后发布用 scp 把母本放到 `.mjs.new`，不要再靠 Syncthing 传脚本。

## 当前目标
线上（AnZhi-PC）现在是 build **2026-12-16h = 看板改名 + 设置对话框 + 夜间规则 + 刷新默认 10 秒 + 会话备注**（含 16g）。2026-12-16 23:44 上线（用户说「接力 部署下」；快照 `builds\relay-retry-proxy.2026-12-16h.mjs`，SHA256 前 16 位 `3098FC571539B415`，305,722 字节；母本 `~/.claude/scripts/relay-retry-proxy.mjs` = 快照，冻结未动）。之前 16f 19:59 上线、16e 17:42、16d 15:57；开发母本与线上现在一致。

发布时在夜间规则时段内（23:00–08:59），**切换完线上立刻就是夜间生效状态**：`LIVE_AFTER … night="night":{"enabled":true,"from":"23:00","to":"08:59","active":true,"model":"deepseek-v4.1-flash","upstream":"opencode"} refreshS=10`，`loadedBuild=2026-12-16f`，`recent={"max":30,"count":30}`，`forced=2`；线上配置（`relay-proxy.config.json`）和 `keys.json` 没改；同步目录 `.app\relay-retry-proxy\relay-retry-proxy.mjs` 已同步为 16h、`.mjs.new` 已消失。切换输出：`LIVE_BEFORE 16f inFlight=0` → `QUIET waitedPolls=20` → `SAVE_BEFORE_STOP http=200`（30694 字节、saves=8）→ `MOVED live hash=3098FC571539B415` → `LIVE_AFTER 16h`（约 6 秒）。

上线后验证（全 PASS）：`verify_page.mjs 2026-12-16h` 46 项 ALL PASS（夜间生效中，key 清单两条按放宽断言过）、`test_live.mjs` 8 项 PASS、四个 tab 截图核对（`T:\TEMP\ai\20261216\relay-deploy\deploy\live-16h-*.png`）；`live_force.mjs` 只读查看：7 个 forceModels（原文写法）、11 个会话、2 个强制中的会话（强制记录的写法/模型保留）。日志里切换后 Claude Code 流量正常 200；目前已见流量都是 Flash / 强制 Flash 走 OpenCode，夜间改发 `[夜间规则]` 的真实请求路径尚未在线上自然流量中出现（彩排已用真 OpenCode 验过：`NIGHT glm status=200 upstream=opencode model=deepseek-v4.1-flash key=#1(*C2d8)`）。

## 已锁定约束与原因
- **发布等用户通知**（用户 2026-12-16 原话「生产部署环境发布等我通知，本地测试环境可以随意」）：以后改完仍只做到本机（母本 + 套件 + builds 快照 + 文档），发布到 AnZhi-PC（暂存 `.mjs.new`、彩排、切换）等用户说；本地测试环境随意用。入口 `cloud.f-li.cn:6015` 全组共用，重启会打断在途请求。
- **不改线上配置**：16h 上线不需要改它；「设置」保存进配置文件的 `recent_refresh_s` / `night_opencode_*` 是上线后用户在页面上改的；回滚到 16f 时这些键老版本不读，留着无害。
- **夜间规则默认开着、优先于会话分流和强制模型**（用户原话「默认开启， 时间为 23:00 - 8:59 意思就是 这个时间段 不允许 调用 new-api」）：时段内发 New API 的请求改发 OpenCode 的 `deepseek-v4.1-flash`；不在 `keys ∪ allow` 的凭证、非 Anthropic 格式请求一律 503；OpenCode 报错原样交回、不兜底；时段内 `probeKeys()` 不发请求。想先别开：用户在页面「设置」里关（或往线上配置写 `night_opencode_enabled: false`）。
- **真实 OpenCode Go 要会话提示**（2026-12-16h 发布夜发现）：既没有 `x-opencode-session` 也没有 `x-claude-code-session-id` 的请求真实 OpenCode 回 400 `MissingSessionID`（"Request is missing x-opencode-session and cannot be routed efficiently"）。真实 Claude Code 客户端都带 `x-claude-code-session-id`（实测带它 200、只带 `x-opencode-session` 200、只带 UA 或裸请求 400）；线上 16f 的 Flash 流量本来就带。只有裸 curl / 不带会话头的客户端在夜间改发 OpenCode 时会吃 400（如果要支持非 Claude Code 客户端，可考虑转发 OpenCode 时补一个合成的 `x-opencode-session`，**没做，需要用户确认**）。彩排模板那条 NIGHT 测试请求已补 `-H "x-claude-code-session-id: 00000000-0000-4000-8000-00000000a17e"`。
- **彩排副本在夜间规则生效的时段里不关这条规则**（按线上配置算此刻生不生效：生效 → 副本原样保留、零 New API 请求、只跳过那几段真请求 `NIGHT_SKIP`；不生效 → 副本关掉规则让标准检查走 New API）。时钟用 AnZhi-PC 本地时间（= 北京时间）。
- **母本冻结以后要再改**：改 → `scripts\run_all.ps1` 全套（十一个套件约 13 分钟，PowerShell 工具里跑）+ `scripts\tplcheck.mjs`（Bash 工具里跑，带 `NO_PROXY=127.0.0.1,localhost`）+ `scripts\mirror_local.mjs` → 重新存快照 → 记新哈希；`stage_16h.mjs` 里写死了 `3098FC571539B415`，哈希变了要同步改。部署模板 `deploy-rehearsal.tpl.ps1` 改了不影响 build 哈希（tplcheck 26 项仍全过）。
- **会话分流规则不变**：UTC+8 周一至周五 09–12、14–18，新会话（还没有 assistant 回合）走 GLM；Flash 空闲满 `claude_session_idle_minutes`（10）才切；GLM 全池限额回 Flash。**强制模型口径**：强制优先于规则，`count_tokens` 跟着走，强制会话不被上限淘汰，强制跟着落盘，模型名按上游原文写、读回只核对「像个模型名」。**计费 tokens 是 token 数不是费用**；**落盘只在启动时读文件**；停计划任务是强杀，发布前存盘靠切换脚本 `?save=1`（线上 `persist_interval_s=1800`）。
- **工具与坑**：PowerShell 套件从 PowerShell 工具里跑；`tplcheck.mjs` 只能从 Bash 工具跑（带 `NO_PROXY=127.0.0.1,localhost`）——PowerShell 工具是 pwsh 7，起的 powershell.exe 5.1 继承 `PSModulePath`，`Get-FileHash` 找不到造成假 FAIL。ssh 连 AnZhi-PC 用 Bash 工具（私钥 `D:/home/.envKeys/ssh/AnZhi-PC/id_ed25519`，端口 6014，`known_hosts_anzhi`）；远程多行 PS 用 `-EncodedCommand`（UTF-16LE base64）；跑全量套件时别同时开无头 Edge / 本地镜像 / tplcheck；改 `installed-tools.json` 严禁裸 `"` / `\`，改完 `ConvertFrom-Json` 校验；**不打印 key / 口令**（聊天只用「序号(末 4 位)」）；拿真实客户端本地验证用独立 `CLAUDE_CONFIG_DIR`；改了 `verify_page.mjs` / `test_live.mjs` 断言先对 `mirror_local.mjs` 跑。

## 修改文件（本次接力 2026-12-16 23:38–23:50）
- `D:\projs\ai-agents\.ai-agents\relay-dashboard\scripts\deploy-rehearsal.tpl.ps1`：NIGHT 段那条真 OpenCode 测试请求补 `-H "x-claude-code-session-id: 00000000-0000-4000-8000-00000000a17e"` + 一行注释；备份 `T:\TEMP\ai\20261216\relay-deploy\deploy-rehearsal.tpl.ps1.bak-before-sessionhdr`。
- 发布产物与日志（一次性）：`T:\TEMP\ai\20261216\relay-deploy\deploy\`：`rehearsal_16h.out` / `rehearsal_16h_2.out`（补头后重跑，全对）、`switch_16h.out`、`verify_16h.out`、`test_live_16h.out`、`live-16h-{usage,recent,sessions,groups}.png`；`tplcheck_16h_after_sessionhdr.out`（26 PASS）；`docs_release_16h.cjs`。
- 文档更新成「16h 2026-12-16 23:44 已上线」：`D:\projs\ai-agents\.ai-agents\relay-dashboard\部署与回滚.md`（16h 标题/首段/发布段补实测 + 发布夜实测一条 + 16f 节标已被 16h 接替 + 16g 节标随 16h 已发布）、`测试套件.md`（发布夜补丁一条）、`新key与key池.md`、`D:\relay-dashboard\README.md`、`D:\projs\ai-agents\relay-dashboard\private\relay-retry-key-pool.md`（含明文 key，用脚本定点改；入口行版本改 16h、变更记录/时间线改已上线）、`C:\Users\Xsy\.agents\installed-tools.json`（备注改已上线，`ConvertFrom-Json` 通过，tools=92）。
- `D:\home\.ai-agents\handoff.md`（本文件）、记忆 `relay-retry-key-pool-doc.md`（线上版本改 16h 已上线）。

## 下一步
1. **观察夜里夜间规则的实际效果**：如果是裸 curl / 非 Claude Code 客户端（不带 `x-claude-code-session-id`）在 23:00–08:59 被改发 OpenCode 吃到 400 `MissingSessionID`，先判断是否要改代码（补 `x-opencode-session`）——要改按「母本冻结以后要再改」走全套并等用户通知再发布。用户在页面上改开关：齿轮「设置」→ 夜间规则（热加载，改完立刻生效）；用户若想恢复默认/关掉也可让改配置文件（`night_opencode_enabled: false`）。
2. 以后再有改动：`run_all.ps1` + `tplcheck.mjs` + `mirror_local.mjs` → 存快照/记哈希 → 更新文档 → 等用户通知按「部署与回滚.md」的「换 build 的安全步骤」发布（阶段脚本 `stage_16h.mjs` 的哈希要按新版本改）。
3. 可留意（没让做）：设置里改 `model_upstreams` 只提示要重启、没有重启按钮；组成员（加 key / 换组 / 停用）不在对话框里；`test_ajax.mjs` 的 J17a 在 16e 第一次跑时「调用」tab 少显示一行，之后没再出现（再出现看它自带的逐行诊断）。

## 阻塞
无。客户端未接 PostCompact，无法确认真实压缩事件和每个客户端的窗口上限（原有）。
