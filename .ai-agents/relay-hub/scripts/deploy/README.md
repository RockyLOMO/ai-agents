# 发布工具（2026-12-18，发布 2026-12-17f 时写的）

都在 AnZhi-PC 上跑或为它准备，凭据只在运行时从 `D:\home\.envKeys\relay-retry\` 读，这里没有任何 key / 口令。流程总览见 [部署与回滚.md](../部署与回滚.md)。

**SSH 路线（2026-12-22 更新）**：`deploy_anzhi.ps1` 默认连 `AnZhi@127.0.0.1:2203` —— AnZhi-PC 的 SSH 自 2026-12-21 起走 FRP STCP（见 `D:\home\.envKeys\ssh\readme.md`），这是本机 frpc 的入口；要改走海外中调用 `-SshTarget AnZhi@f-li.cn -SshPort 5913`（同一个 sshd、同一把主机密钥，线路会抖）。原来的 `cloud.f-li.cn:6014` 已停（Connection refused）。`known_hosts_anzhi` 里这几种地址各有一行，都是同一把主机公钥（2026-12-22 用 `ssh-keyscan` 对 2203 / 5913 核对过一致）。

| 文件 | 干什么 | 什么时候用 |
|---|---|---|
| `deploy_anzhi.ps1` | 一键部署脚本（`-Action Deploy\|Status\|Stage\|Rehearsal\|Switch\|PostSync\|Verify`，支持 `-OpenGroupDZero`）：封装 SSH `-EncodedCommand` / `scp` / 备份旧版（含多文件 `core/` 与 `manifest.json`） / `start_detached.ps1` 彩排与切换 / 同步 `Install-RelayProxyTask.ps1` 与 `README.md` / 在线验收 | 每次发版到 AnZhi-PC |
| `gen_switch.mjs` + `switch-pre.tpl.ps1` + `switch-guard.tpl.ps1` | 生成某一次发布**实际执行**的切换脚本：`deploy-switch.tpl.ps1` 原文（填好 `__SH__`）+ 插在 Stop 之前的预检 + 接在 `DONE` 之后的守卫。已兼容从单文件（`16h`）或多文件（`17a+`）升级 | 每次切换 |
| `guardtest.mjs` | 在本机沙箱里把生成的切换脚本真跑一遍（Stop / 换文件 / Start，PowerShell 5.1 `-File`，和线上同一种跑法），六种情形：预检中止、正常切换、新 build 起不来 → 自动回滚、起来的不是预期 build → 自动回滚、用手动回滚脚本回到旧 build、切换前等在途归零的两条路（只剩在途的请求 → 等它做完；等待中又有新请求进来 → 第一条出现 5 秒后照切） | 改了模板 / 预检 / 守卫之后，以及每次切换之前 |
| `start_detached.ps1` | 在 AnZhi-PC 上把一个脚本放进独立的隐藏 PowerShell 跑，stdout / stderr 落成文件，不依赖 SSH 会话的管道；可以顺手等它结束 | 彩排、切换、迁移预检，凡是长的或会改东西的远端脚本 |
| `../builds/deploy-2026-12-17f/` | 这一次发布用过的一次性脚本：配置最小合并（`c1c_patch.ps1`）、状态迁移预检（`c5_mig.ps1`）、手动回滚（`rollback-to-16h.ps1`）、切换参数（`switch_params.json`） | 留档；下次发布照着改 |

## 切换脚本比模板多出来的两段

模板 `deploy-switch.tpl.ps1` 自己**没有回滚**：`Start` 之后只打一行 `LIVE_AFTER`。发起切换的会话（本机 Claude Code）自己就走这个代理，新 build 起不来的话它连下一句命令都发不出去，所以回滚必须在同一份脚本里：

1. **预检（pre-block，Stop 之前）**：`SAVE_BEFORE_STOP` 之后立刻把旧 build 的状态文件留一份副本（新 build 会按自己的格式重写它）；再核对线上还是交接过来的那个 build、入口哈希对得上、备份都在、没有上次留下的 `.old` / `core\`。任何一项不对 → `SWITCH_END aborted`，什么都不停。
2. **守卫（guard，`DONE` 之后）**：最多等 10 次（每次 2 秒）健康检查的 build 变成新版本；再核对健康检查是 JSON、`inFlight` / `queued` 不为负、管理页 200、线上入口哈希 = 暂存哈希、`core\` 里 8 个文件、暂存文件没剩下。都对着 → `SWITCH_END ok`；有一项不对就在同一份脚本里回滚：Stop → 失败的文件留作 `*.failed` → 旧入口 / core 回位 → 原配置和状态副本回位 → Start → 等 build 回到旧版本 → `SWITCH_END rolledback`（回滚也没起来是 `SWITCH_END rollback-failed`）。

```bash
# 1) 本机沙箱先跑一遍（Bash 工具，带 NO_PROXY）
NO_PROXY=127.0.0.1,localhost node guardtest.mjs <仓库>/.ai-agents/relay-hub/scripts <仓库>/relay-hub <旧 build 单文件快照> T:/TEMP/ai/<日期>/guardtest
# 2) 生成这一版的切换脚本
node gen_switch.mjs <仓库>/.ai-agents/relay-dashboard/scripts <输出目录>/switch.ps1 <参数 JSON>    # { sh, bk, wantBuild, oldBuild, oldHash }，例见 builds/deploy-2026-12-17f/switch_params.json
# 3) scp switch.ps1 和 start_detached.ps1 到 AnZhi-PC，核对哈希，然后：
ssh … AnZhi@cloud.f-li.cn "powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File <远端目录>\\start_detached.ps1 -Script switch.ps1 -Log switch -WaitSeconds 600"
# 4) 取回 switch.out 看 SWITCH_END 是哪一种
```

`gen_switch.mjs` 给 `d` / `kd` / `port` 参数时会把线上目录、口令目录、6016 换成别处（`guardtest.mjs` 就是这么用的），并且输出里不能再出现线上的路径或端口。

## 这次踩到的坑（都写进了脚本）

- **PowerShell 里逗号比 `+` 先算**：`@('a', 'b' + $tag)` 不是一对，是三个元素；`return @($true, [string]$x + ' core=' + 8)` 回来是四个（模板 `SYNC` 那行因此没有 `core=8`，只是显示问题）。一对一对的值要各写一句，或先算好再放进数组。`guardtest.mjs` 第一次跑回滚那一路就抓到了这个。
- **经 stdin 喂的脚本（`-Command -`）里 `throw` / 终止性错误只结束当前这一行**，下一行照跑：2026-12-18 配置补丁的校验因此没能拦住写入（写进去一份无效 JSON，两分钟后从备份恢复，线上进程一直用旧快照）。带"不对就不做"逻辑的脚本一律 `-File`，校验放在写之前的同一条语句里，或者用 `exit`。
- **整份彩排模板经 stdin 跑到第 102 行之后卡死**（远端 PowerShell 在等输入，一个字节都没回来，TCP 连接还是 Established；原因没查明）。同一份脚本用 `start_detached.ps1` 以 `-File` 跑 30 秒完事。长脚本都走它。
- 沙箱试跑里，代理刚重启过的时候测试程序自己连接池里的 keep-alive 连接已经死了，POST 在它上面会 `ECONNRESET`（GET 会自己换连接重试）：等 300 ms 再试一次就好，不是被测对象的问题。
- **切换前等「在途归零」的规则**（2026-12-22 改）：只在「已经在途的请求正在做完」的时候等。每 500 ms 看一次健康检查里全部上游加起来的在途数，归零就往下走；等的过程中，页面 JSON 的最近记录里只要出现一条**在等待开始之后才开始**的请求（记录的 `at - ms` 晚于等待开始的时刻），说明客户端还在不停地发、等不到空闲 —— 第一条这样的记录出现 5 秒后就不再等，照切（`QUIET` 那行写 `clients still sending`，被打断的请求客户端会重试）。一直只有旧请求在做的话**最多等 1 分钟**（按墙上的钟算：截止时刻 = 开始时刻 + 60 秒，不是按轮询次数 —— 2026-12-22 傍晚用户把原来的 8 分钟 / 1000 次轮询上限改成 1 分钟），到顶照切（`QUIET` 那行写 `still busy after 1 min`）。`LIVE_BEFORE` / `QUIET` 两行的 `inFlight=` 现在是全部上游加起来那一个，括号里是每个上游自己的数 —— 以前取的是 JSON 里第一个，也就是第一个上游的。
- **起因（2026-12-22 发 22a 时）**：切换前白等了 8 分钟 —— OpenCode 上一直有一个会话在跑，在途数一直是 1–2，等到上限还是带着在途切的。当时把原因说错了（以为模板匹配到了别的字段、全局在途是 0）：那两行里的 `inFlight=0` 只是 New API 那个上游的数。新规则下这种情况等第一条新请求出现后 5 秒就切。上限后来按用户要求从 8 分钟改成 **1 分钟**。回归：`tplcheck.mjs` 的 `Q1` / `Q1b` / `Q1c` / `Q2` / `Q2b` / `Q3`（`Q3` 专测 1 分钟上限），`guardtest.mjs` 的情形 5。实现时踩过的两个坑（都已在测试里盖住）：PS 5.1 里 `[DateTime]::UtcNow` 没有 `ToUnixTimeMilliseconds()`（那是 `[DateTimeOffset]` 的方法），第一版写了它使 `$q0` 为空、旧请求全被误判成新请求而 5 秒就切，改成 `[DateTimeOffset]::UtcNow` 并对非数字兜底；测试假上游原来把 `hold-<毫秒>` 卡在 60000 ms，测 1 分钟上限的那条 90 秒请求实际只拖了 60 秒，已把假上游上限放宽到 150000 ms。
