# .ai-agents 索引

给后续 agent 复用的资料：排障方法、验证脚本、决策背景、交接说明。动手前先看这张表，再按关键词搜项目；同一主题更新原文件，不另起一篇。
一次性的草稿、探测脚本、原始日志放 `%TEMP%\ai\YYYYMMDD\任务名\`，不进这里。本目录里的脚本和文档**不含任何 key / 口令**（凭据只在 `D:\home\.envKeys\`）。

**项目名：relay-hub**（2026-12-18 明确，原 `relay-dashboard` 改名）—— 就是下面这个中转入口守卫 / 重试代理 + 看板。仓库目录 `relay-hub\`、脚本和文档在 `.ai-agents\relay-hub\`、入口文件是 `relay-retry-proxy.mjs`（AnZhi-PC 线上目录暂仍为 `D:\relay-dashboard`）。

| 主题 | 什么时候看 | 资料 |
|---|---|---|
| relay-hub 交接 | 接续代理部署、看板与测试工作 | [handoff.md](handoff.md) |
| agents 交接 | 更新全局规则、技能与分发脚本 | [agents/handoff.md](agents/handoff.md) |
| relay-hub：部署与回滚 | 要改代理脚本或配置、换 build 上线、回滚、SSH 到 AnZhi-PC、线上出问题时先看什么 | [relay-hub/部署与回滚.md](relay-hub/部署与回滚.md) |
| relay-hub：测试 | 改了脚本之后要跑哪些套件、怎么跑、各套件测什么、应该多少项通过 | [relay-hub/测试套件.md](relay-hub/测试套件.md) |
| relay-hub：看板延迟与中转损耗 | 页头「浏览器延迟」RTT、`?ping=1`、首字节三段（`pre/rty/uph`）与上行网速口径、为什么服务端测不到 Claude CLI 纯 RTT、入口拓扑与 RTT 实测（主用 `rh.1gh.net`、备用隧道 `:666`、旧 `cloud.f-li.cn:6015` SNI 不可用） | 仓库 [relay-hub/README.md](../relay-hub/README.md)「入口与线路 RTT 实测」与 `2027-01-02a` 节 + [测试套件.md](relay-hub/测试套件.md) 顶部 + 跨仓库 `D:\projs\docs\ARCHITECTURE.md` |
| relay-hub：新 key 与 key 池 | 用户给了新 key / 新分组 / 新备注，要验证、入池、改 `keys.json` | [relay-hub/新key与key池.md](relay-hub/新key与key池.md) |
| relay-hub：模型能力核验 | 跨模型切换被拒 / 要放开某模型在某 provider 上的能力（上下文、视觉、工具、工具循环中切换）、做最小实测后改 `model_capabilities` | [relay-hub/模型能力核验.md](relay-hub/模型能力核验.md) |
| relay-hub：对话接口 `/api/llm/**` | 会话/消息存储、上下文预算、压缩召回、`chat.*` 配置、看板 `/__dashboard` 路径或跨项目接入对话 | 仓库 [relay-hub/README.md](../relay-hub/README.md)「对话接口 `/api/llm/**` 完整说明」；跨项目目录 `D:\projs\docs\ARCHITECTURE.md` |
| relay-hub：发布工具 | 要换 build 上线：生成带预检和自动回滚的切换脚本、本机沙箱试跑、远端脚本独立跑法、这次踩的坑 | [relay-hub/scripts/deploy/README.md](relay-hub/scripts/deploy/README.md) |

脚本在 [relay-hub/scripts/](relay-hub/scripts/)，历史版本（回滚用）在 [relay-hub/builds/](relay-hub/builds/)。开发母本在 `D:\projs\ai-agents\relay-hub\relay-retry-proxy.mjs`（连同同目录 `core\*.mjs` 共 19 个 core 模块，整份一起复制）。看板路径自 `2026-12-29a` 起为 `/__dashboard`（原 `/__relay_proxy_recent` 停用本地回 404），另有对话接口 `/api/llm/**`。AnZhi-PC 运行目录暂仍是 `D:\relay-dashboard`（与 `D:\rx-mimic` 同级，不走 Syncthing）。

已有的项目文档（不重复写，只链接）：

- `D:\projs\ai-agents\relay-hub\README.md`：代理的用法、配置、查询页面、性能实测。线上那份是发布时拷过去的副本。
- `D:\projs\ai-agents\relay-hub\private\relay-retry-key-pool.md`：key 池汇总、每个 key 的情况、演进时间线（**含明文 key**，只在本机；不要贴到聊天 / 日志，不要外发）。
- `D:\home\.app\AGENTS.md`：`.app` 目录的约定（同步、忽略规则、跨设备重放）。代理运行目录已经不在这里。
