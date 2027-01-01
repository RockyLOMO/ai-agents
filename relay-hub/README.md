# relay-hub（原 `relay-dashboard`，入口版）

> **项目名：relay-hub**（2026-12-18 改名，原 `reply-hub` / `relay-dashboard`）。就是这一个中转入口守卫 / 重试代理 + 看板 + 对话服务。仓库目录已改为 `relay-hub\`、脚本和文档目录改为 `.ai-agents\relay-hub\`、页面标题和页头改为「`relay-hub 中转看板`」；入口文件名仍为 `relay-retry-proxy.mjs`、AnZhi-PC 线上运行目录暂仍为 `D:\relay-dashboard`、健康检查 `/__relay_proxy_health` 与响应头 `x-relay-proxy*` 不变，以保持客户端与 frp 无缝兼容；看板页面路径自 `2026-12-29a` 起改为 `/__dashboard`（原 `/__relay_proxy_recent` 退役、本地回 404）。

开发母本在本仓库 `relay-hub\`（build `2026-12-17a` 起为多文件，`2026-12-19a` 扩展为 `relay-retry-proxy.mjs` 入口 + `core\*.mjs` 模块，`2026-12-29a` 新增 10 个 `core\chat-*.mjs` 后共 19 个 `core` 模块，复制时整份一起；开发母本当前构建 `2027-01-02a`，线上版本和开关以健康接口 `/__relay_proxy_health` 的 `build` 字段为准）。AnZhi-PC 只从 `D:\relay-dashboard` 跑（与 `D:\rx-mimic` 同级，不在 Syncthing 里）。key 池仍是 `D:\home\.envKeys\relay-retry\keys.json`。

# relay-retry-proxy（入口版）

Claude 多上游代理。公网主要访问入口是 `https://rh.1gh.net`（旧公网入口 `cloud.f-li.cn:6015` **已下线，不再使用**，详见下节），客户端不需要任何本地设置。查询页面叫「relay-hub 中转看板」，地址 `https://rh.1gh.net/__dashboard`（build `2026-12-17g` 起叫 relay-hub / 曾叫 relay-dashboard）。

当前入口拓扑（2027-01-02 核实）：

```
主入口（推荐）：客户端 → https://rh.1gh.net（DNS → f-li.cn VPS 202.91.34.9，frps type="https" vhost rh-fli）
             → frp 隧道 → AnZhi-PC 的 frpc → AnZhi nginx 127.0.0.1:8443（server_name rh.1gh.net，在这里解 TLS）
             → 本代理 http://127.0.0.1:6016（纯 HTTP keep-alive）
备用隧道（本机/内网）：客户端 → http://<本机IP 或 127.0.0.1>:666（本机 frpc 的 STCP visitor http.rh.visitor，vps247 配置，明文 HTTP）
             → udp2raw（FakeTCP，127.0.0.1:24770 → 182.255.85.247:24771）→ vps247 frps（KCP）
             → AnZhi 的 frpc STCP http.rh → 本代理 http://127.0.0.1:6016（不过 nginx，纯 HTTP）
AnZhi 本机排障：客户端 → http://127.0.0.1:6016（回环直连本代理，纯 HTTP，仍需 Basic Auth）
本代理 → 默认上游 https://new-api.gaojihealth.cn
       → DeepSeek V4.1 Flash https://opencode.ai/inference/go/anthropic
```

## 入口与线路 RTT 实测（2027-01-02 实测更新）

- **公网主入口用 `https://rh.1gh.net`**：当前本机（Youfan-PC）Claude Code 的 `ANTHROPIC_BASE_URL` 已是这个地址。
- **`http://127.0.0.1:666`（或本机局域网 IP 的 `:666`）是另一条备用隧道入口**：走的是 **frp STCP（`http.rh`）+ KCP 传输，外层再套 `udp2raw` FakeTCP 伪装**（配置文件 `D:\home\.envKeys\frp\vps247\Youfan-PC\frpc.toml` 与 `...\vps247\AnZhi-PC\frpc.toml` 的 `http.rh` / `http.rh.visitor`，直接转到 AnZhi `127.0.0.1:6016`）。它的特点是**不需要域名、证书和 SNI，纯 HTTP 明文接入**，所以能绕过域名/SNI 阻断；代价是**链路长、重传层叠，RTT 高且抖动大**。
- **旧公网入口 `cloud.f-li.cn:6015` 已下线（退役），不再使用**：用户于 2027-01-02 明确确认 `cloud.f-li.cn:6015` 已下掉，**`rh.1gh.net` 是主要访问入口**。现状链路上 `proxies/anzhi-base.toml` 里即便还残留 `new_api_https`（`type=tcp`、`remotePort=6015` → `localPort=8443`）的转发，AnZhi nginx `8443` 也只配了 `server_name rh.1gh.net` 的证书，`default_server` 开 `ssl_reject_handshake on`，用 `cloud.f-li.cn` SNI 连接只会得到 TLS alert 112（`tlsv1 unrecognized name`）。本仓库文档、线上检查脚本和默认配置里的地址均已于 2027-01-02 统一改为 `https://rh.1gh.net`；不要再把 `6015` 配给任何客户端或新增引用，也不要为「恢复 6015」去改 nginx/frp。
- **RTT 实测数字**（客户端 = Youfan-PC；`rh.1gh.net` 与 `127.0.0.1:666` 用各自一条 keep-alive 连接交错各测 40 次 `GET /__relay_proxy_health`（带 Basic Auth、200 JSON）消除时段偏差）：

| 入口 | 协议 / 加密 | 复用连接 RTT 均值 | P50 中位 | P95 | 范围（min ~ max） | 标准差 | 新建连接首请求 |
|---|---|---|---|---|---|---|---|
| `https://rh.1gh.net` | HTTPS（TLS 在 AnZhi nginx 终止） | **340.5 ms** | **338.8 ms** | **349.2 ms** | 332.7 ~ 398.9 ms | **9.9 ms** | ≈700 ~ 760 ms（含 TCP+TLS 握手） |
| `http://127.0.0.1:666` | 纯 HTTP（隧道内 frp TLS + udp2raw/KCP） | **681.8 ms** | **605.7 ms** | **1777.7 ms**（P90 = 1209 ms） | 414.6 ~ 1912.6 ms | **365 ms** | ≈607 ~ 1387 ms |
| AnZhi 本机 `http://127.0.0.1:6016` | 纯 HTTP 回环 | **≈2.8 ms**（15 次稳态 2.6 ~ 3.2 ms） | ≈2.8 ms | ≈3.2 ms | — | — | 首次含 JIT 约 100 ms |

- **怎么读 `666` 的 RTT**：本机到 `127.0.0.1:666` 的 TCP connect 只要 **~1 ms**，所以 ~600 ms 的大头全在远端隧道和转发，不是本机开销。40 个样本呈明显聚簇：约一半落在 **~415~465 ms** 一档，一部分在 **~605~670 ms** 一档（两档差 ~180~200 ms），另有 `862 / 1009 / 1129 / 1209 / 1421 / 1778 / 1913 ms` 的长尾毛刺——这是 **udp2raw FakeTCP 与 KCP 两层可靠重传叠加（TCP-over-TCP 类重传放大）**叠加 frp STCP 的典型表现。
- **选型建议**：
  - **Claude CLI 主力（`ANTHROPIC_BASE_URL`）用 `https://rh.1gh.net`**：平均 RTT 比 `666` **低约 341 ms（快一倍）**，而且极其稳定（P95 349 ms vs `666` 的 1778 ms）。走 `666` 当主力等于每轮请求白付约 270~340 ms 额外的网络往返期望，还常撞 1~1.9 秒毛刺。
  - **随时复测 RTT（零依赖工具 `tools/rtt-probe.mjs`）**：
  - 默认一键测 `https://rh.1gh.net` 和 `http://127.0.0.1:666`（交错打 `/__relay_proxy_health`，自动读看板口令、不打印口令，输出复用 RTT / TCP connect / 新建连接 RTT / 实际复用 socket 数以及可直接贴文档的 Markdown 表格）：`node tools/rtt-probe.mjs`。
  - 常用参数：`--urls https://rh.1gh.net,http://127.0.0.1:666`（自定义线路列表）、`--path /__relay_proxy_health`（默认健康检查，可换 `--path "/__dashboard?ping=1"`——需已上线 `2027-01-02a`）、`--count 40`（每线复用取样次数）、`--warmup 1`、`--interval 25`（ms）、`--cold 5`（新建连接样本数，0 = 不测）、`--timeout 10000`、`--pass-file <口令文件>`、`--no-auth`、`--insecure`（仅自签证书排障）、`--json`（纯 JSON 输出供脚本消费）。多线路默认交错正逆序交替测试以减少时段偏差；输出里 `sockets` 是实际用到的 TCP 连接条数（1 = keep-alive 完全复用成功）。
  - 该工具交付前实测（`node tools/rtt-probe.mjs --count 40 --cold 5`，2027-01-02）：`https://rh.1gh.net` 回 `200×41`、`build=2027-01-01a`、`sockets=1`，复用 RTT **均值 328.4 ms / P50 328.4 ms / P95 333.9 ms**（sd 3.9 ms，min 321.2 ~ max 342.1 ms，TCP connect 150.3 ms，新建连接均值 790.7 ms）；`http://127.0.0.1:666` 回 `200×41`、`sockets=1`，复用 RTT **均值 648.9 ms / P50 625.3 ms / P95 1540.3 ms**（sd 343.7 ms，min 418.7 ~ max 2306.6 ms，TCP connect 1.2 ms，新建连接均值 903.8 ms）——与上面首轮 40 次结论一致（主入口约 330 ms 级极稳，备用 `:666` 约 650 ms 级且抖动大）。
- **随时复测 RTT（零依赖工具 `tools/rtt-probe.mjs`）**：
  - 默认一键测 `https://rh.1gh.net` 和 `http://127.0.0.1:666`（交错打 `/__relay_proxy_health`，自动读看板口令、不打印口令，输出复用 RTT / TCP connect / 新建连接 RTT / 实际复用 socket 数以及可直接贴文档的 Markdown 表格）：`node tools/rtt-probe.mjs`。
  - 常用参数：`--urls https://rh.1gh.net,http://127.0.0.1:666`（自定义线路列表）、`--path /__relay_proxy_health`（默认健康检查，可换 `--path "/__dashboard?ping=1"`——需已上线 `2027-01-02a`）、`--count 40`（每线复用取样次数）、`--warmup 1`、`--interval 25`（ms）、`--cold 5`（新建连接样本数，0 = 不测）、`--timeout 10000`、`--pass-file <口令文件>`、`--no-auth`、`--insecure`（仅自签证书排障）、`--json`（纯 JSON 输出供脚本消费）。多线路默认交错正逆序交替测试以减少时段偏差；输出里 `sockets` 是实际用到的 TCP 连接条数（1 = keep-alive 完全复用成功）。
  - 该工具交付前实测（`node tools/rtt-probe.mjs --count 40 --cold 5`，2027-01-02）：`https://rh.1gh.net` 回 `200×41`、`build=2027-01-01a`、`sockets=1`，复用 RTT **均值 328.4 ms / P50 328.4 ms / P95 333.9 ms**（sd 3.9 ms，min 321.2 ~ max 342.1 ms，TCP connect 150.3 ms，新建连接均值 790.7 ms）；`http://127.0.0.1:666` 回 `200×41`、`sockets=1`，复用 RTT **均值 648.9 ms / P50 625.3 ms / P95 1540.3 ms**（sd 343.7 ms，min 418.7 ~ max 2306.6 ms，TCP connect 1.2 ms，新建连接均值 903.8 ms）——与上面首轮 40 次结论一致（主入口约 330 ms 级极稳，备用 `:666` 约 650 ms 级且抖动大）。
- **`666` 适合当备用兜底**：当域名入口 / 证书 / SNI 被网络策略干扰时，把客户端 `BASE_URL` 临时切到 `http://<本机或内网可达机器>:666`（明文 HTTP，走隧道内 frp TLS）仍能通到同一个 relay-hub（实测线上 `build=2027-01-01a`、pid 9324 与主入口完全一致）。注意它是 HTTP 明文接入（隧道里 frp TLS 加密），公网/不可信机器暴露 `0.0.0.0:666` 时只在受信内网开放；客户端若设了 HTTP 代理，确保 `NO_PROXY` 包含访问 `666` 的主机地址。

## 2027-01-02a 看板「浏览器延迟」平均 RTT + 首字节三段分解与客户端上行网速

- **背景**：想知道① 打开看板的浏览器到 relay-hub 服务端平均延迟多少（每次刷新算一下，不需要实时）；② 转发一个请求（如 Claude CLI）网速多少、relay-hub 中转相比直连多花了多少时间。答案分「服务端能精确算的」和「服务端测不到的」两半：
  - **服务端能精确算**：每次请求在代理侧的耗时构成、动态并发排队、重试 / 换 key / 兜底段耗时、客户端 → relay-hub 的请求体上传吞吐、relay → 上游应答首字节耗时、上游 TCP RTT（原有 `upstreamHealth.rttMs`）。代理代码本身的纯路由 / 转发开销历来实测只有十几毫秒级（见下「性能：代理有没有拖慢请求」）。
  - **服务端测不到纯客户端网络 RTT**：① HTTP 应用层看不到客户端对响应包的 TCP ACK（`res.write` 回调只代表进了本机内核缓冲）；② 公网入口经 frp（`type=https` vhost）→ AnZhi nginx（解 TLS）→ `127.0.0.1:6016`，TCP 连接在远端 frps 与 nginx 终止，relay-hub 本机 `req.socket` 只是 nginx 的本机 keep-alive 连接，既非客户端 RTT，也没有与客户端时钟同步的发包时间戳可相减。**但浏览器到服务端的 RTT 与「Claude CLI 走同一入口时的网络往返」几乎同路径**（同客户端机器、同一入口域名、同一隧道），所以页头「浏览器延迟」可直接当 Claude CLI 到入口网络 RTT 的参考。

- **① 页头「浏览器延迟」pill（`meta-rtt` / `#rttv`）**：
  - 位置：页头「版本」右侧。文案 `浏览器延迟 XX ms`；手机端（`≤720px`）保留显示（覆盖 `.meta-pill` 默认隐藏）。
  - 时机：首屏加载后测一轮；之后每次 `load()` 数据刷新完成后测一轮（自动定时刷新、点右上「刷新」、切 tab 刷新、从后台切回前台触发 `load()` 都会顺带测）。**不做秒级实时轮询**，页面在后台（`document.hidden`）时不测。
  - 算法：串行发 `1` 次热身（复用/建立浏览器到本 origin 的 keep-alive 连接，不计入均值，避免把 TCP+TLS 握手算进 RTT）+ `3` 次正式 `fetch(location.origin + location.pathname + '?ping=1&_=…', { cache: 'no-store' })`，用 `performance.now()` 计完整 HTTP 往返，**对成功的样本求算术平均**（失败的样本丢弃，不拿 0 拉低均值），四舍五入显示整数 `ms`，悬停 `title` 显示本次 3 个样本、测量时刻与说明。`rttAvg` 缓存在页面 JS 变量里，`show()` 每次替换 `head.innerHTML` 后立即调用 `renderRtt()` 回填，不会闪回 `…`。
  - **`GET /__dashboard?ping=1` 契约**：走原有 `serveAdmin` 的 Basic Auth（同看板口令，无"本机免口令"）。`serveDashboard` 最前（`?save=1`/`?reset=1` 405 检查之后、`recentData()` 之前）直接回 `200` + `content-type: application/json; charset=utf-8` + `cache-control: no-store` + `x-relay-proxy: <BUILD>`，正文固定 11 字节 `{"ok":true}`。**不算 `recentData()`、不算 `forceModelList()`、不读写盘、不碰上游、不记调用日志**。错误口令 `401`；`POST ?ping=1` 回 `404`（不在写动作白名单，不转发上游）；`GET ?save=1&ping=1` 仍回 `405`。

- **② 首字节三段精确分解（`pre` / `rty` / `uph` / `cw`）**：
  - 打点：`core/transport.mjs` 在 `Transport.send`（整份 buffer 发送）与 `StreamBody.send`（边收边发）两处 `req` 创建成功（`state.created = true`）时，在 `tr`（`clientReq.trace`）上记 `tr.firstUpAt`（首次）与 `tr.lastUpAt`（末次）——晚于异步 `gzipFor` 与 `admitted()` 准入，早于真正 `req.write`。
  - 排队：`handle` 在累计 `concWaitMs`（`adaptive.acquire` 的 `waitedMs`）处同步写 `tr.concWaitMs`。
  - 汇总：`noteRecent` 算出 `ttfb = max(0, tr.headAt - tr.t0)`（有 `headAt` 时）后：
    - `pre = min(ttfb, max(0, (tr.firstUpAt || tr.lastUpAt) - tr.t0))`（**发前**：请求到达到首次真实发出上游，含客户端上传、路由决策、并发排队、gzip 压缩准备）；
    - `uph = min(ttfb - pre, max(0, tr.headAt - tr.lastUpAt))`（**上游应答**：末次发出上游到上游开始应答，含 relay→上游网络、上传给上游和**模型 prefill**）；
    - `rty = ttfb - pre - uph`（**重试/换key**：首次发出到末次发出之间的重试、退避、换 key 耗时——用剩余量补齐保证 `pre + rty + uph === ttfb` **恒成立**，不受流式重叠与时钟抖动影响）。
    - `cw = max(0, round(tr.concWaitMs || 0))`（动态并发排队累计 ms，是 `pre`/`rty` 里的一段子集，单独展示不相加进 `ttfb`）。未收到上游响应头（`ttfb=0`，本地拒绝或连接失败）时 `pre/rty/uph` 记 `0`。
  - 落盘：`core/telemetry.mjs` `recentOf` 白名单条件保留 `pre` / `rty` / `uph` / `cw`（非负整数取整；旧状态文件没有这些字段时不补，保持旧记录形状与 `test_persist 4e2` 契约不变），新记录重启后原样读回。

- **③ 「调用」tab 展示（不加列、表格仍 14 列）**：
  - **表上方 `.chain-sum` 汇总条**（纯函数 `chainSumHtml(d.recent)`）：统计 `ttfb > 0` 且有 `uph` 的记录算均值「首字节均值 = 发前 ＋ 重试/换key ＋ 上游应答」与「中转排队+重试均值」（`avg(cw + rty)`）；另对 `kb > 0 && read >= 10` 的记录按**总字节 ÷ 总上传时长**加权算「客户端上行 Mbps」。`title` 写明口径与重叠关系；空列表时显示占位说明。
  - **「首字节」单元格 `title`（`ttfbTipOf(r)`）**：单次三段分解（秒级 2 位小数、毫秒级 `ms`）、`客户端上传 Xms（约 Y Mbps）`、`并发排队 Zms`，并明确提示「上游应答含网络往返与模型 prefill（直连也要花，不是纯中转损耗）；中转多出的第一程网络往返可参考页头『浏览器延迟』」。格子里的文字仍是 `X.Xs`，列数、行结构不变。上行网速共用纯函数 `mbpsOf(bytes, ms)`（`bps = bytes×8 ÷ (ms/1000)`，再 `÷ 1e6` 得 Mbps），单行 `upMbpsOf(r)` 与汇总加权吞吐都调它；`read < 10ms` 不折算以免除以 1ms 虚高。

- **怎么用它回答「中转相比直连多了多少时间」（读法与边界）**：
  1. **排队 + 重试造成的多等（服务端 100% 精确，直连池内没有）**：看 `.chain-sum` 的「中转排队+重试均值」和单条的 `并发排队 cw` / `重试/换key rty`。如果某次「多了 3 秒」来自并发满载排队 2.5s 或 403/429 重试退避，`cw`/`rty` 会直接指出来。
  2. **别误把「首字节」或「上游应答」当损耗**：大上下文（如几 MB 请求体）模型 prefill 本身要 2~3 秒，直连上游同样要付这段（`uph` 里大部分是它）。把 `ttfb` 大直接归因于代理会误判。
  3. **多绕一跳的网络往返差**：`≈ 页头「浏览器延迟」RTT + relay→上游 RTT − 客户端直连上游 RTT`（再叠加上传吞吐差）。2027-01-02 实测参考：本机（Youfan-PC）经 `https://rh.1gh.net`（`f-li.cn` frps https vhost → 隧道 → AnZhi nginx 8443 → relay-hub）到 relay-hub 的热连接 401 往返 **约 327 ms**；AnZhi 上 relay-hub 到主上游 TCP RTT（`upstreamHealth.rttMs`）**new-api 约 30 ms**、opencode 约 196 ms、zhipu 约 66 ms；relay-hub 到 new-api 复用连接的无效 key 401 往返约 **33 ms**（冷连接约 1040 ms）。若客户端本来就在离上游近的网络、直连上游 RTT 只有几十 ms，则**光「客户端 → 隧道/frps → AnZhi」这一圈就给每次首字节多叠了约 250~330 ms 网络延迟**（不含上传带宽差）。
  4. **第一程上传网速（客户端 → relay-hub 带宽差）**：看「客户端上行 Mbps」和单条 `客户端上传 Xms`。客户端→relay-hub 这一程传的是**未压缩原 body**（relay-hub 的 gzip 只压缩 relay→上游那一程）：如果某客户端到隧道入口只有 6~8 Mbps，5 MB 原 body 光上传就要 5~7 秒——这是大 body 场景「中转比直连慢几秒」最现实的原因之一，且从客户端侧能直接看出来。
  5. **想要更精确的「直连基线对照」（可选下一步，未包含在本版）**：在 Claude CLI 所在机器跑一个小探针脚本，用 keep-alive 热连接分别向「上游直连地址」和「relay-hub 入口」发**无效 key 的最小 POST**（上游/网关回 401，不跑模型、不花 token），对比两边纯网络往返 RTT；或再发固定大小（如 500 KB / 2 MB）的 401 探测对比第一程上传吞吐，两者之差就是这条链路的真实「直连 vs 中转」网络损耗。看板浏览器本身因为跨域（CORS）无法直接请求上游 API 测直连，所以直连基线必须由客户端侧脚本（或本地带时间戳的测量代理）提供。

- **测试与发布**：新增独立聚焦套件 `.ai-agents/relay-hub/scripts/test_latency_dash.mjs`（`LD01–LD12`，已收录 `run_all.ps1`；`test_latency_dash.mjs` 用冻结假时钟精确拨出 `pre=120, rty=0, uph=250, ttfb=370`、覆盖 `StreamBody` 边收边发打点、`.chain-sum` 与悬停文案与 14 列不变、无头 Edge 首屏/手动刷新/SPA 切 tab 保留/1366/390/320 无溢出/零异常），加上 `test_persist.mjs`（`2p2`、`2u2` 分段字段落盘读回）与 `test_routing_core.mjs`（`F3z1–F3z4` `recentOf` 归一）。`test_settings.mjs` 未改（HEAD 原版自身有写死 `BUILD='2026-12-25c'` 导致 `start()` 超时及后续 7m/9a 既有漂移失败，红绿对照已在 HEAD 复现，明细见 `.ai-agents/relay-hub/测试套件.md` 顶部 `2027-01-02a`）。`core` 模块数与依赖 DAG 未变。快照 `builds/relay-retry-proxy.2027-01-02a/`（入口 SHA-256 前 16 `CD0A8693876AB20A`）。随本次 push 经 `.github/workflows/deploy-relay-hub.yml` 发布上线（上线实测记录见 `.ai-agents/handoff.md` 与 `.ai-agents/relay-hub/测试套件.md`）。


## 2027-01-01a 上游 `/v1/messages` 413 → 400 `prompt is too long` 触发客户端自动压缩（已上线 AnZhi）

- **背景与根因（2027-01-01 线上实测定位）**：公司中转 `https://new-api.gaojihealth.cn` 前面的 **Istio/Envoy 网关限制 HTTP 线上请求体 ≤ 10 MiB（10,485,760 字节）**，超了在到达 new-api 鉴权之前直接回 **HTTP 413**（`Server: istio-envoy`），响应体是纯文本 `Payload Too Large`。relay-hub 默认对 ≥2 KB JSON 开 gzip（`upstream_gzip_level=6`），所以看板「请求大小」列 **gzip 后（→ 后面的数）超过 10240 KB** 就会触发；实测成功的最大 gz 为 10239 KB，最小失败的 gz 为 10247 KB。该限制与 key / 分组无关（所有池 key 和组都命中），因此换 key、换同入口的兜底模型、原体重试全都无效。Claude Code 原生收到 413 只显示 `Request too large (max 32MB)...` 并结束本轮，**不会自动压缩**。
- **为什么不是 `type: request_too_large` 或 `prompt is too long` 随便写（Claude Code 2.1.251 黑盒实测）**：
  - HTTP 413（无论 `error.type` / `message` 是什么）→ CC 只按 413 提示手动 compact，不自动压缩；
  - `type: 'request_too_large'` 或 message 带 `request_too_large:` 前缀 → 不触发压缩（400 只把**同一请求体原样重试 1 次**，超 10 MiB 的体重试还是 413）；
  - **唯一稳定触发 Reactive Compact 的格式**：HTTP **400** + `error.type = 'invalid_request_error'` + `error.message` 精确为 `prompt is too long: <N> tokens > <M> maximum`（匹配 CC 的 `^prompt is too long: \d+ tokens > \d+ maximum$`）。CC 收到后自动调摘要压缩、再用压缩后的会话重发；若压缩后仍超限，CC **只压一次**即收口报错（`Prompt is too long · compacted as far as it can go, but the request is still over the … context limit`），不会死循环。
- **契约（`handle` 内非免费池分支，2027-01-01a 起）**：
  - **触发范围**：仅 `POST /v1/messages`（`isMsg`）且**上游返回的 HTTP 413**（普通非免费池链路 `!isGoUnit && !isFlash`，池 key 或客户端自带 key 均包含）。普通非流式/流式 413 都读有界错误体（≤64 KiB `ERR_MAX`）后改写。
  - **不改写的（保持原契约）**：relay-hub 自己因 `max_request_bytes`（默认 64 MiB）回的本地 **413**（仍 `request_too_large`）；`/v1/messages/count_tokens` 与非 Anthropic 路径的 413（仍原样透传）；go-free 免费池分支自身的 413 处理（走原有 `classifyGoFailure`）；普通上游 400 等其他错误照旧透传。
  - **返回给客户端的应答**：HTTP `400`、`content-type: application/json; charset=utf-8`，正文 `{"type":"error","error":{"type":"invalid_request_error","message":"prompt is too long: <M+1> tokens > <M> maximum"}}`（`M` = 本次目标模型 `caps.context_window` 已知正整数，否则回退 `200000`），额外响应头 `x-relay-proxy-upstream-status: 413`、`x-relay-proxy-rewrite: 413-to-prompt-too-long`（以及常规的 `x-relay-proxy: <BUILD>`）。
  - **资源与上传边界**：上游只收到这 **1 次**请求，不换 key、不跨模型兜底、不冷却 key、不记额度限制、不确认会话绑定。端点并发槽在读完错误体时已放，`modelSlot` 在转换分支 `finish()` 幂等放掉；客户端若还没传完请求体，走 `replyJson` 的 `dropUpload` + `lingerClose`（剩余上传只排空不记账，`Connection: close` 改成 `keep-alive` 防 RST 丢应答）。
  - **看板与日志**：最近记录里该条 `status = 400`（代理实际回给客户端的状态），`reason` = `上游413→转超限自动压缩`，点开报错弹窗能看到 `上游回 HTTP 413（Payload Too Large）…已改写为 400…` 的完整说明与当时请求体 / gzip 大小；紧接着客户端自动压缩后重发的新记录会是 `正常`（200）。代理日志输出 `413→400触发压缩 … → prompt is too long: …`。
  - **对 `/api/llm/**` 回环调用的连带收益**：chat 回环（`chat-upstream.mjs` `isContextLimit`）认 message 里的 `prompt is too long` → 归 `CONTEXT_LIMIT`，`ChatService` 自动按 ×0.8 缩小上下文预算在同一模型重试一次（原本 413 直接失败）。
- **能力目录（纯函数）**：`core/provider-adapter.mjs` 的 `promptTooLongFor413(caps = null)` → `{ status: 400, body }`。零依赖纯函数，不读全局配置；`caps.context_window` 非正数 / 非数字 / `'unknown'` 回退 `200000`。扩展或调整阈值口径只改这一处，入口 `handle` 只负责触发条件与资源回收。
- **测试**：`test_routing_core.mjs` `G8g` + `G13a–G13d`（纯函数与 `classifyError` 边界）、`test_resources.mjs` `L1–L4`（端到端转换、gzip 错误体、模型窗口取值、客户端未传完上传的早 413、非 `/v1/messages` 与普通 400 不转换、槽位/Buffer 归零）；另用真实 Claude Code 2.1.251 经 relay-hub `2027-01-01a` 做了两轮全链路实测（恢复成功 + 持续 413 防死循环）。明细见 `.ai-agents/relay-hub/测试套件.md` 顶部。



- **起因**：原来链路是 `xiaowang → xiaofan-home-hub → relay-hub`，chat 会话存储、上下文预算、滚动摘要压缩（V1）和关键词历史召回（V2）都在 Java hub 里。现改为把这套 chat 能力整体迁到 `relay-hub`（Node 24 原生 ESM、`node:sqlite`、零第三方依赖），`xiaowang` 和 `xiaofan-home-hub` 都直接调 `relay-hub`。
- **调用链变化**：
  - `xiaowang`（`game-server/src/phone/chat.ts` `RelayChatClient` + `chatRelay.ts` `readChatRelayConfig`）：直连 `relay-hub` `/api/llm/**`，带长期 Bearer 凭证，不再调 hub 的 `/api/auth/login`。天气仍走 hub `/api/weather`（`phone/hub.ts` 不变）。
  - `xiaofan-home-hub`（`LlmChatController` → `RelayLlmChatService`）：保留 hub 登录 token 鉴权（`CamAuthInterceptor`）和对外 HTTP/SSE 契约，内部转发到 `relay-hub`。hub 本地旧 `LlmChatService` **注释保留**（只注释 `@Service` 与构造器 `@Autowired`、控制器调用点，类体、实体、上下文/召回类与纯单测全部保留未删）。
- **看板改名**：看板路由由 `/__relay_proxy_recent` 改为 `/__dashboard`（`serveDashboard`），旧路径本地 404 不转发上游；切换模板 `deploy-switch.tpl.ps1` 的停前静默（QUIET）、落盘保存（SAVE）和本机看板检查（LOCAL_PAGE）均先认新地址、自动回退旧地址，保证从旧版平滑切换。
- **模型调用不另起路由**：chat 内部模型调用（`createModelCaller`）以回环 HTTP 打本进程 `http://127.0.0.1:<PORT>/v1/messages`（`x-api-key` 取 `primary.pool.allow[0]`，没有则取池里第一把 key），完整复用现有 key 池、分组、免费池 `go-free-chat`、兜底链、并发与遥测，不复制 provider 路由逻辑。
- **测试与发布状态**：新增 `test_chat.mjs`（130 断言，`run_all.ps1` 已收录，`-Only test_chat.mjs` 可单跑）；HEAD 基线 `PASS=2 FAIL=44`、新构建 `PASS=130 FAIL=0`。全量 `run_all.ps1`、`tplcheck.mjs`、`guardtest.mjs`、`mirror_local.mjs` 按锁定规则未跑（需用户批准）。**relay-hub 本身已于 2026-12-29 经 CI（run `52510051821`）部署到 AnZhi 并实测上线（线上 `build=2026-12-29a`，公网 `/api/llm/chat` 两轮对话与看板 `/__dashboard` 验证通过）**；下游 xiaofan-home-hub 与 xiaowang 尚未切流，上线顺序见本节末尾。

### 对话接口 `/api/llm/**` 完整说明（能力目录）

- **用途 / 关键词**：LLM 多轮对话、SSE 流式聊天、`/api/llm/chat`、会话列表与历史查询、删除会话、上下文 token 预算、滚动摘要压缩（compaction V1）、关键词倒排索引历史召回（recall V2）。
- **真实调用方与测试**：
  - `xiaowang` `game-server`：`src/phone/chat.ts` `RelayChatClient`（手机居民聊天，只转发 `meta`/`delta`/`done`/`error` 给游戏客户端，忽略 `context`/`thinking`；遇 `会话不存在` 自动丢弃 `phone_chats` 旧映射重发一次）；测试 `game-server/tests/phone/chatTts.test.ts`。
  - `xiaofan-home-hub`：`controller/LlmChatController.java` → `service/llm/RelayLlmChatService.java`（对 Android / 桌面端暴露原 hub 契约，hub 登录 token 鉴权）；测试 `RelayLlmChatServiceTest`、`LlmChatApiTest`、`LlmChatSseServerTest`，本地注释保留的旧引擎单测（`LlmChatServiceTest`、`LlmContextManagerTest`、`LlmContextCompactorTest` 等）全部保留。
  - relay-hub 自测：`.ai-agents/relay-hub/scripts/test_chat.mjs`（A1–A4 纯函数、B1–B3 存储/轮次/压缩召回集成、C1–C8 真实进程 HTTP/SSE/看板路径端到端），`test_persist.mjs` 与 `test_routing_core.mjs` J 段覆盖构建清单与依赖 DAG。

#### 源码位置与符号

全部位于 `relay-hub/` 下，入口装配在 `relay-retry-proxy.mjs`（`syncChatRuntime`、`chatHttp`、`loopbackChatKey`、`compile()` 的 `chat` 键、`serveAdmin`/`serveDashboard`）。10 个 `core/chat-*.mjs` 各司其职：

| 模块（`relay-hub/core/`） | 关键导出符号 | 职责与边界 |
| --- | --- | --- |
| `chat-config.mjs` | `validateChatConfig`、`validateChatContext`、`CHAT_CONTEXT_DEFAULTS`、`CHAT_DEFAULTS`、`effectiveProviderKey`、`modelLabel`、`SUMMARY_FORMAT_VERSION`、`INDEX_VERSION` | `chat` 配置默认值与范围校验（纯函数），字段名/默认值与 Java `LlmChatContextConfig` 一致；校验报错只含键名、范围和标识 |
| `chat-tokens.mjs` | `estimateText`、`estimateMessages`、`estimateRequest`、`computeBudget`、`budgetForCompaction`、`scaleBudget`、`unavailabilityReason`、`UsageCalibration` | token 估算（ASCII/非 ASCII 分档）、输入预算 B = `min(inputTokenBudget, 窗口 − 输出预留 − 安全余量)`、usage 实测校准系数 |
| `chat-summary.mjs` | `SUMMARY_FIELDS`、`parseSummary`、`summaryFromFields`、`summaryToJson`、`summaryCodePoints`、`summaryTokens`、`fitSummary`、`stripFences` | 摘要 8 字段严格 JSON 校验（拒重复键/未知字段/尾随内容/空条目，缺字段按空数组记 `missingOut`）与按条裁剪 |
| `chat-store.mjs` | `ChatStore`、`ChatConflictError`、`emptySnapshot`、`hasSummary`、`pairRows` | `node:sqlite` 持久化（5 张表：会话、消息、上下文快照、召回索引、召回词表；WAL），乐观锁版本+游标提交，删除会话同事务清 5 表 |
| `chat-recall.mjs` | `RecallService`、`tokenize`、`queryTerms`、`indexTerms`、`withoutTemplate`、`scoreGroups` | 关键词/CJK bigram 倒排索引与打分召回；只索引游标之前已完成轮次，后台 `setImmediate` 分批补索引不卡事件循环 |
| `chat-compactor.mjs` | `Compactor`、`COMPACT_SYSTEM_PROMPT`、`MIN_SAVING`、`MAX_BATCH_TURNS`、`compactionInput` | 滚动摘要压缩执行器：批内二分（≤100 轮）、`compactRetries` 重试、节省 <10% 判低收益停止、`fitSummary` 裁剪、并发许可控制、可取消 |
| `chat-context.mjs` | `ContextManager`、`ContextPrepareError`、`makeContextStatus`、`DATA_RULES`、`DATA_ACK` | 单次请求上下文组装：历史截断/摘要快照/召回注入（`historyData` JSON + 数据规则提示）、触发压缩与 `CONTEXT_LIMIT` 降预算重试准备 |
| `chat-upstream.mjs` | `createModelCaller`、`AnthropicSseParser`、`LlmCallError`、`buildAnthropicRequestBody`、`isContextLimit`、`classifyHttpError` | 回环 Anthropic `/v1/messages` 流式调用与 SSE 解析（`node:http`），`disableThinking=true` 时显式发 `thinking:{type:'disabled'}`，区分上下文超限与可见输出 |
| `chat-service.mjs` | `ChatService`、`ChatInputError`、`pickAttempts`、`chatTitle`、`errorMessageOf` | 轮次编排：chatId 租约（防同会话并发）、`chat.models` 按权重选首选 + 失败切换（仅限无任何可见输出前）、取消不落库、先落库后释放租约再发 `done` |
| `chat-http.mjs` | `createChatHttpHandler` | `/api/llm/**` HTTP/SSE 协议层：Bearer 鉴权、事件帧序列化、流前 JSON 失败、404/405/401 本地应答不转发上游 |

#### HTTP / SSE 契约（与旧 hub 字节兼容）

鉴权：`/api/llm/**` 只认 `Authorization: Bearer <token>`（或 `x-api-key`），token 必须在 key 池文件 `keys.json` 的 `keys` 或 `allow` 里（与代理客户端凭证同一口径 `clientKeyAllowed`）。**不认看板 Basic Auth**。无凭证或凭证不对 → HTTP `401` JSON `{code:2,msg,data:null}`（带 `WWW-Authenticate: Bearer`）。

| 接口 | 成功响应 | 失败响应 |
| --- | --- | --- |
| `POST /api/llm/chat` | `Content-Type: text/event-stream;charset=UTF-8`、`X-Accel-Buffering: no`；帧格式 `event:<name>\ndata:<json>\n\n`，顺序 `meta` → `context`（0..n）→ `thinking`（0..n）→ `delta`（0..n）→ `done` \| `error` | 流开始前（参数空/超长、`providerIndex` 越界、会话不存在、同会话正在回复）回 HTTP `200` `application/json` `{"code":2,"msg":"…","data":null}`；流开始后失败发 `event:error`。请求体非 JSON/空回 200 `code:2 请求体不能为空`，>256 KiB 回 413 |
| `GET /api/llm/chats` | `{code:1,msg:null,data:[{chatId,title,messageCount,createdAt,updatedAt}]}`（最多 200 条，`updated_at` 倒序，ISO 时间） | 未授权 401 |
| `GET /api/llm/chats/{id}` | `{code:1,msg:null,data:[{role,content,model,createdAt}]}`（原始消息含摘要前原文，按时间正序） | 会话不存在 → HTTP 200 `{code:2,msg:"会话不存在: <id>",data:null}` |
| `DELETE /api/llm/chats/{id}` | `{code:1,msg:null,data:null}`（连同摘要与召回索引删除） | 正在回复 → HTTP 200 `code:2` `msg="CHAT_BUSY: ..."`；不存在 → `会话不存在: <id>` |

- `chat` 请求体字段：`chatId`（空 = 新建 UUID 会话；非空必须已存在）、`text`（必填非空，默认上限 `maxInputChars=4000` 字符）、`thinking`（可选布尔，默认 `null` 由模型 `disableThinking` 决定）、`providerIndex`（可选整数，指定 `chat.models` 下标只试该模型不做失败切换）；扩展可选字段 `model`（覆盖本次模型名）、`system`（追加系统提示）。
- `done` data：`{chatId, reply, model, thinking, truncated, messageCount, finishReason}`；`model` 形如 `provider/model`（默认 `relay/go-free-chat`）；`finishReason` ∈ `STOP` / `LENGTH` / `LOCAL_LIMIT`（达到 `maxReplyChars` 本地截断并已取消上游）/ `UNKNOWN`。
- `context` data（9 键，只有数字和状态，绝不含原文或摘要文本）：`{chatId, phase, estimatedInputTokens, inputBudgetTokens, usagePercent, compactCount, recalledTurns, reasonCode, estimate}`；`phase` ∈ `preparing` / `compacting` / `compacted` / `recalling` / `ready` / `degraded`。首次请求可能收到 `reasonCode=CONTEXT_LIMIT_RETRY` 的 `preparing`（上游报上下文超限时同模型缩预算 0.8 强制压缩重试一次）。
- 未匹配路径/方法：未知 `/api/llm/*` → 本地 404 `code:2`；方法不对 → 本地 405 `code:2`（带 `Allow`）；全部**不转发上游**。

#### `chat` 配置（支持热加载）

位置：`relay-proxy.config.json` 顶层 `"chat": { ... }`（或设置热键 `chat`，`config-store.mjs` `HOT_KEYS` 已含 `chat`，改配置文件自动重载生效，非法值拒绝并保留旧配置）。改 `chat.dbFile` 或首次启用会重建 `ChatStore`；其余 `chat.*` 通过 `settingsProvider` 每次请求实时读取，无需重建连接。

顶层字段（`CHAT_DEFAULTS`）：

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `enabled` | `true` | `/api/llm/**` 总开关；`false` 时接口报 `聊天服务未启用` |
| `dbFile` | `<运行目录>/data/relay-chat.sqlite`（线上即 `D:\relay-dashboard\data\relay-chat.sqlite`，不在 Temp） | SQLite 文件路径；**不自动迁移旧 hub 的 H2 聊天记录** |
| `systemPrompt` | `""` | 全局默认系统提示（模型自带 `systemPrompt` 时优先模型自己的） |
| `maxInputChars` / `maxReplyChars` | `4000` / `4000` | 单条输入字数上限 / 单次回答字数上限（超出截断并取消上游） |
| `maxHistoryMessages` / `maxHistoryChars` | `20` / `12000` | 仅 `context.enabled=false` 时按条数/字数截断历史用 |
| `models` | `[{provider:'relay', model:'go-free-chat', weight:1, maxTokens:4096, contextWindowTokens:131072, timeoutMillis:120000, firstTokenTimeoutMillis:30000, disableThinking:false, compactAllowed:false, systemPrompt:'', providerKey:''}]` | 候选模型数组；元素也可直接写字符串简写（默认走 `relay` 模型名）。`provider` 决定 `done.model` 前缀与上游格式（走回环均为 Anthropic `/v1/messages` 格式）；`contextWindowTokens:0` 表示未知窗口按 `unknownContextWindowTokens` 保守估 |
| `context` | 见 `CHAT_CONTEXT_DEFAULTS` | V1 压缩与 V2 召回参数（与 Java `llmChatContext.*` 同名同默认值） |

`chat.context` 关键默认值与范围（`validateChatContext` 强校验）：
- `enabled:true`、`recallEnabled:true`、`inputTokenBudget:16384`（512–262144）、`triggerPercent:80`（55–95）、`targetPercent:50`（20–70，且至少比 `triggerPercent` 小 10）。
- `summaryMaxTokens:2048`（128–8192 且 ≤ `inputTokenBudget` 的 1/4）、`summaryMaxChars:12000`（512–48000）、`keepRecentTurns:4`（1–20）。
- `outputReserveTokens:8192`、`safetyMarginTokens:512`、`unknownContextWindowTokens:8192`（窗口不够扣预留时判 `CONTEXT_WINDOW_TOO_SMALL` 降级截断）。
- `compactTimeoutMillis:30000`（1000–60000）、`compactRetries:1`（0–1）、`maxCompactBatches:3`（1–5）、`compactMaxConcurrent:2`（1–8，并发满直接降级不排队）、`compactProviderKey:''`（非空时必须且只能匹配一个 `models[i].providerKey` 且该模型 `compactAllowed:true`）。
- 召回：`recallMaxTokens:2048`、`recallMaxTurns:4`（1–8）、`recallMaxQueryTerms:12`、`recallCandidateLimit:80`、`recallTimeoutMillis:250`、`indexBatchTurns:50`、`indexMaxTermsPerTurn:256`、`indexMaxQueryChars:1024`。
- `requestTimeoutMillis:240000`（30000–270000，全链路超时）。

#### 行为约束、边界与扩展点

- **租约与取消**：同一 `chatId` 同时只允许一个进行中的轮次（或删除）。客户端中途断开 SSE → 立即关闭回环上游流、释放租约、停止回调且**本轮半截消息不入库**。正常完成顺序固定为：`commitTurn` 落库 → 释放租约 → 发 `done`，因此客户端收到 `done` 后立刻拉 `messages` 一定看得到本轮。
- **失败切换边界**：只在**还没有任何可见输出**（thinking 或 delta 都算可见输出，因为 chat `switchAfterThinking=false`）前换下一个候选模型；一旦吐过字再失败只发 `error`，绝不换模型重说一遍。收到上游上下文超限且未见可见输出时，先在当前模型缩预算 80% 强压重试一次，再考虑切换。
- **摘要一致性**：摘要游标 = 已提交批次的最后一条 assistant 消息 ID，提交用 `version + cursor` 乐观锁（冲突抛 `ChatConflictError` → 重新读已提交快照，不覆盖并发写入）。存储里摘要 JSON 损坏时按无摘要处理（游标归零重来），不让会话卡死。
- **召回边界**：`withoutTemplate` 只在公共前后缀剥掉后差异 ≥2 个 UTF-16 码元时剥离模板（`wrapForHub` 这类每条重复人设包装不会干扰检索）；客套短句（`isSmallTalk`）无历史意图不召回；只索引 `assistantId <= compactedThroughMessageId` 的完整轮次；过宽常见词不计分；召回失败/超时静默降级不影响主对话。
- **扩展点**：改候选模型/专用压缩模型 → 改 `chat.models` / `chat.context.compactProviderKey`（热加载）；换存储位置 → `chat.dbFile`；改摘要字段或提示词 → 同步改 `chat-summary.mjs`（`SUMMARY_FIELDS` 与校验）和 `chat-compactor.mjs`（`COMPACT_SYSTEM_PROMPT`），并同步 `SUMMARY_FORMAT_VERSION` 与测试 A3/B3；新增 HTTP 路由 → `chat-http.mjs` 与入口 `/api/llm` 前缀分支。新增 `core/*.mjs` 模块要同步 `test_routing_core.mjs` 的 `CORE` 列表与 `J3c` 静态依赖边表（构建清单由 `lib/relay-build.mjs` 自动取全部 `core/*.mjs`）。

#### 上线顺序与兼容性提醒（执行前需用户批准）

1. **凭证与配置**：往 `D:\home\.envKeys\relay-retry\keys.json` 的 `allow`（或复用 `keys`）加一把供程序调用的 token；在 `D:\home\.envKeys\services.json` 增加 `"relay-hub": { "defaults": { "baseUrl": "https://rh.1gh.net" }, "projects": { "xiaowang": { "token": "<同一 token>" } } }`（或在 AnZhi `D:\xiaowang\production.env` 设 `CHAT_RELAY_BASE_URL` / `CHAT_RELAY_TOKEN`）。可选在 AnZhi `D:\relay-dashboard\relay-proxy.config.json` 写 `chat` 节（不写也有默认值）。xiaofan-hub 侧默认 `llmChatRelay.apiKey` 为空时会取第一个可用 `llmProviders.apiKey`——该 key 若是 new-api 的 key 而非 relay-hub `keys ∪ allow` 里的凭证，必须在 Apollo `app.voiceAI.llmChatRelay.apiKey` 或 `env.bat` 的 `LLM_CHAT_RELAY_API_KEY` 显式配 relay-hub 认可的 token。
2. **先上 relay-hub 并验证**：发布 relay-hub（`deploy_anzhi.ps1` 或 CI），确认 `/__relay_proxy_health` 的 `build=2026-12-29a` 且 `chat.enabled=true`，并用上面 token 实测一次 `POST /api/llm/chat` SSE 与 `/__dashboard?json=1` Basic Auth。注意看板旧书签/外部脚本要改成 `/__dashboard`（旧路径已 404）。
3. **再上 xiaofan-home-hub**：发新 hub jar 并重启（`deploy\xiaofan-home-deploy.bat hub`）。**旧 H2 聊天历史不迁移**：旧 `chatId` 在 relay-hub 回 `会话不存在`，客户端重新建会话即可。
4. **最后上 xiaowang**：push 触发部署（确保 `services.json` 的 `relay-hub` 节已同步到 AnZhi `D:\home\.envKeys\services.json`）。`xiaowang` 对旧 `chatId` 有 `missing-chat` 自动重发兜底，用户无感开新会话；回滚顺序相反（先回 xiaowang 配置或代码，再回 hub）。

## 2026-12-25c 统一 5 档思考级别 + OpenCode 目录驱动按模型限制与就近映射

- **起因**：`cloudcli` 选 `ultracode` 会展开为 Claude CLI `--effort xhigh`（请求体 `output_config.effort: "xhigh"`），而 `relay-hub` 原先仅识别 `low / medium / high / max` 四档，导致看板思考标签空白且无法强制选择 `xhigh`。
- **改了什么（保持 9 个 core 模块与 DAG、`ROUTING_KEYS` 27 项不变）**：
  - `core/model-router.mjs`：`FORCE_EFFORTS` 扩至 5 档 `['low', 'medium', 'high', 'xhigh', 'max']`；新增纯函数 `normalizeEfforts()` 与 `mapEffort()`（就近映射、等距向上取整：`xhigh → max`、`medium → high`）；能力字段与 `capOverrides()` 支持校验并归一 `model_capabilities.*.efforts`。
  - `core/provider-adapter.mjs` / `core/telemetry.mjs`：`bodyEffort()` 与 `recentOf()` 扩至 5 档（含 `xhigh`）。
  - `core/go-free-pool.mjs`：新增并导出 `extractCatalogEfforts()`，从 OpenCode `/inference/go/v1/models` 提取全部 chat/text 模型（含付费、受限、免费）的 `capabilities.reasoning.effort`（不影响 `metaSig` / 免费证据 / 探针缓存）；新增 `effortsFor(model)`（`go-free` 跟随当前首选 leader）。
  - `relay-retry-proxy.mjs`：`BUILD = '2026-12-25c'`；`effortsForModel()` 按优先级 `model_capabilities.efforts` > OpenCode 目录（`go_free` 开启复用 `GoFreePool`，关闭时由看板懒加载 `refreshGoEfforts()` 缓存 1h）> 5 档兜底；`forceModels[]` 带 `efforts`；`POST ?force=1` 按模型限制合法思考级别；未强制请求保持客户端原样透传（含 `xhigh` 识别与双 tab 展示），强制请求发送前按实际目标模型调用 `mapEffort()` 就近映射（`x-relay-proxy-effort` 与 `recent[].effort` 记实际发送值）；「会话」tab `<table class="ts" data-efmap="...">` 支持切换 `.fm` 强制模型时前端立即同步 `.fe` 选项并就近映射（带 toast 提示）。
- **版本 / 快照**：`BUILD = '2026-12-25c'`，入口 SHA-256 前 16 位 `500D2BEC68A778DF`，快照 `builds\relay-retry-proxy.2026-12-25c\`（本地已验证，待确认后发布至 AnZhi-PC）。

## 2026-12-25b 强制模型立即切换 + 强制/高优会话并发保护与排队提权

- **改了什么（保持 9 个 core 模块与 DAG、`ROUTING_KEYS` 27 项不变）**：
  - `core/session-store.mjs`：`force` 持久化仅在 `immediate === true` 时写入（默认省略）。
  - `core/transport.mjs`：`AdaptiveConcurrency` 传递 `priorityOf(sid, scopeKey)`，优先级范围扩展至 `[-2, 2]`（`优先+强制=2 > 优先=1 == 普通+强制=1 > 普通=0 > 低优=-1`）。
  - `core/model-router.mjs`：移除 `useForcedModel` 中旧 `concurrent-overflow` 绑定对强制模型的压制；高优会话（`priority > 0`）溢出绑定满 5 分钟后不再受 `modelAtCeiling` 阻塞回切；支持 `force.immediate` 在工具循环中也立即跨模型切换（仍受上下文/输出/能力硬上限与夜间硬规则约束）。
  - `core/go-free-pool.mjs`：`buildFreeSegment` 接收并透传 `forced` 至 `validateSwitch`。
  - `relay-retry-proxy.mjs`：`BUILD = '2026-12-25b'`；`effectivePriorityOf` 为命中强制模型的会话自动 `+1` 排队优先级；`isOverflowEligible` 排除强制模型会话与高优会话（哪怕空闲 ≥ 5 分钟也不溢出分流到兜底模型如 `glm-5.4`，改为留在目标模型队列优先等待；额度耗尽/503 仍遵循 `允许兜底 / 不兜底`）；`POST ?force=1` 支持布尔 `immediate`；看板「会话」tab `.fwrap` 新增第 4 个下拉 `.fi`（`安全点切 / 立即切`，保持 14 列）。
- **版本 / 快照**：`BUILD = '2026-12-25b'`，入口 SHA-256 前 16 位 `D04B7AD284345A35`，快照 `builds\relay-retry-proxy.2026-12-25b\`（2026-12-25 12:33:47 已发布上线）。

## 2026-12-25a 上游不可达监测与实时区红色告警

- **起因（2026-12-25 10:06 线上排查）**：AnZhi-PC 切到 `Cowell_Lobby_Guest` 且 Cisco AnyConnect VPN 断开时，请求 `new-api.gaojihealth.cn` 触发 `HTTP 502 relay-retry-proxy upstream error: ENOTFOUND`，看板页面无显眼提醒。
- **改了什么（仅改 `relay-retry-proxy.mjs`，9 个 core 模块与 DAG、`ROUTING_KEYS` 27 项不变）**：
  - **被动即时告警 + 60s TCP 连通性探针**：维护 `upstreamHealth` 状态表（经 `recentData()` 与 `/__relay_proxy_health` 透出）；流量成功/失败即时更新，同时启动 1500ms 后每 60s 主动 TCP 探测一次（非强制探测首次失败后 800ms 复核，避免抖动误报；单飞合并并发探测）；夜间窗口跳过 `new-api` 主动探测。
  - **502 文案与手动重测接口**：502 错误信息与 `tr.errMsg` 附加原因排查提示（如 DNS 解析失败/连接被拒绝/超时）；新增 `POST /__dashboard?upstream_check=1`（需 Basic Auth、`application/json`、`{}`）。
  - **看板实时条红色告警**：`.rt-strip` 在任意上游 `state === 'down'` 时渲染红色脉冲胶囊按钮 `.rt-pill.rt-up-err`（含上游名、错误码、排查提示与持续分钟数），点击触发 `POST ?upstream_check=1` 立即重测；`#up_drawer` 卡片同步显示 `不可达 <code>` 或探测 RTT（`<rttMs>ms`）。
- **版本 / 快照**：`BUILD = '2026-12-25a'`，入口 SHA-256 前 16 位 `D21650BF9D2FB8B8`，快照 `builds\relay-retry-proxy.2026-12-25a\`（2026-12-25 11:13:52 已发布上线）。

## 2026-12-24i 识别 `kimi-k3.2-flash` 403/429 `"Concurrency limit triggered: ..."` 并发限流走重试

- **起因（2026-12-24 23:25–23:30 线上日志）**：`new-api` / `kimi-k3.2-flash` 返回 HTTP `403` `{"error":{"type":"<nil>","message":"Concurrency limit triggered: Potential API key leakage or unauthorized service distribution has been detected. Access is currently restricted. To appeal or resolve this issue, please contact code@***.ai. ..."}}`。原 `RE.concurrent` 为 `/concurrent/i`，未匹配 `Concurrency`，导致按 `403-其他(透传)` 直接交回客户端而未走重试。
- **改了什么（保持 9 个 core 模块与 DAG、`ROUTING_KEYS` 27 项不变）**：
  - `core/provider-adapter.mjs`：`RE.concurrent` 与 `RE.concLimit` 统一覆盖 `concurrent` / `concurrency`（如 `"Concurrency limit triggered: ..."`）及中文并发限流文案；原有 403 链路（跨中转分组快切、动态并发队列、退避耗尽归一 429、`forwardPlain`）自动复用，不冷却 key、不记额度。无并发关键词的通用 403 限制文案仍返回 `pass`。
  - `relay-retry-proxy.mjs`：`BUILD = '2026-12-24i'`。
- **版本 / 快照**：`BUILD = '2026-12-24i'`，入口 SHA-256 前 16 位 `5421F52E102BDA82`，`core/provider-adapter.mjs` SHA-256 前 16 位 `3FFF82CB852A38A9`，快照 `builds\relay-retry-proxy.2026-12-24i\`。

## 2026-12-24h Go 免费模型能力展示 + 不兼容子原因透传 + `go-free` 兜底链起点

- **改了什么（保持 9 个 core 模块与 DAG、`ROUTING_KEYS` 27 项不变）**：
  - `core/go-free-pool.mjs`：`summary({ detail: true }).candidates[]` 透出 `vision` / `reasoning` / `structuredOutput` / `maxOutput`；`buildFreeSegment` 的 `400 go-free-incompatible` 透传具体子原因 `detail`（如 `vision` / `context` / `output`）及可读文案。
  - `core/config-store.mjs`：允许 `go-free` 作为 `fallbacks` 兜底链起点（`go-free-chat` 仍仅允许直接调用）。
  - `relay-retry-proxy.mjs`：`BUILD = '2026-12-24h'`；看板 Go 免费模型表「能力」列显示 `看图` / `纯文本` / `看图?`、`思考`、`结构化` 标签（悬停看最大输出）；`buildGoReply` 将子原因写入 `tr.reason` / `tr.err`（响应头 `x-relay-proxy-reject` 保持精确 `go-free-incompatible`）；`go-free` 不可用/不兼容或免费候选全部失败时自动按 `fallbacks["go-free"]`（如 `["MiniMax-M3.1-Flash"]`）转入兜底模型。
- **版本 / 快照**：`BUILD = '2026-12-24h'`，入口 SHA-256 前 16 位 `06FD5BDA14B2CB95`，快照 `builds\relay-retry-proxy.2026-12-24h\`。

## 2026-12-24g 修复 Go 免费池探针连锁死锁 + 单线程 1s 完成间隔 + 探针日志 + 候选排序

- **起因（2026-12-24 15:12–16:00 线上复盘）**：目录中 `iceman-contributor-free` 排在 `beam-contributor` 前面，上游返回 HTTP `429`（`retry-after: 7`、`The inference service is overloaded. Please try again later.`）；`classifyGoFailure` 未匹配该文案，保守归入工作区级 `go-account-429` 并锁工作区 7s，导致紧随其后的 `beam-contributor` 被 `_probeAllowed` 跳过，且 `probe_on_change` 下手动点「同步并分类」每次仍先探 `iceman` 而重复死锁；此外旧间隔从探针开始时刻起算且未覆盖目录 GET 后。
- **改了什么（保持 9 个 core 模块与 DAG、`ROUTING_KEYS` 27 项不变）**：
  - `core/provider-adapter.mjs`：`GO_MODEL_429_RE` 增补匹配 OpenCode 429 `"The inference service is overloaded. Please try again later."`（及 `temporarily overloaded`），保留全部 `!wide && !unknown && !ambiguous` 保护（工作区头、配额词、HTML、截断仍停链）。
  - `core/go-free-pool.mjs`：`PROBE_SPACING_MS` 改为 `1000` 并抽取 `_waitOpenCodeSpacing()`，从目录 GET 完成与每次探针完成时刻起严格单线程串行间隔 ≥ 1s；`probe_on_change` 下优先探 `unverified` 再探曾失败项，瞬时失败（`go-model-429`/`go-account-429`/`go-model-503`/`delivery-unknown`/`timeout`/`transport-error`）满 `refresh_minutes` 允许定时重试（永久失败仍不自动重试）；若因未知工作区 429 跳过剩余 `unverified`，按冷却到期 + 1s 自动安排短补探；探针通过 / 失败输出脱敏单行日志（含 HTTP 状态、原因、`retryAfter` 与截断错误文案）；看板 `unavailable` 排序将免费候选排在 `paid` / `non-chat` 前面。
  - `relay-retry-proxy.mjs`：`BUILD = '2026-12-24g'`，`refreshQuotas` 多 key 查询之间串行间隔 1s。
- **版本 / 快照**：`BUILD = '2026-12-24g'`，入口 SHA-256 前 16 位 `30E583E6C3B09ED1`，快照 `builds\relay-retry-proxy.2026-12-24g\`。

## 2026-12-24f 看板精简美化：实时监控条 + 上游详情抽屉 + 设置改为 tab + 会话单行 + 手机端适配

- **改了什么（仅改 `relay-retry-proxy.mjs` 展示层，`core/*.mjs` 9 个模块与 `ROUTING_KEYS` 27 项未动）**：
  - **实时监控条（`.rt-strip`）+ 可折叠上游详情抽屉（`#up_drawer`）**：顶部精简为标题/版本/刷新时间 + 独立实时条（实时在途/排队与活跃模型、动态并发压榨状态与 `触顶兜底(5m)` 标签、OpenCode 官方剩余额度、限额错总数、免费池摘要按钮、会话分流/夜间规则胶囊）；非实时的各上游 24h 汇总卡片与全宽 `Go 免费模型` 候选表收进 `#up_drawer`（点 `上游详情` 或 `免费池` 胶囊展开，刷新保持展开态与滚动位置）。
  - **右上角 3 按钮合并为分段工具栏（`.acts`）**：`刷新` / `清熔断` / `存盘` 统一收至顶部右侧带矢量图标的分段按钮组（窄屏 `<= 440px` 自动退为紧凑图标按钮）；`data-persist` 标记避免页面脚本含中文状态词。
  - **「设置」改为独立 tab（`?tab=settings`）**：移除 `#gear` 与模态 `<dialog id="dlg">`，改为 5 个 tab（右对齐带设置图标），双列 Bento 卡片布局 + 吸顶分组导航 `.set-bar` + 吸底保存栏 `.df`（`html`/`body` 改 `overflow-x: clip` 保障 sticky 生效），后台自动刷新不冲掉正在编辑的表单。
  - **数据行单行紧凑排版**：「会话」tab（`table.ts`）缩短 4 个冗余表头（`压缩` / `均值间隔` / `间隔` / `前 → 后`，完整说明留在 `title`），桌面端 `1366px+` 14 列全部保持单行 **28px** 高（`强制模型` / `思考` / `兜底` 三下拉同行对齐）；「调用」tab（`table.tr`）说明列单行省略并保留完整 `title` 悬停。
  - **手机排版精简（`<= 1040px` / `<= 720px` / `<= 440px`）**：隐藏次要元标签、`.rt-pill` 自动换行、5 个 tab 均分一行、设置页单列卡片、`390px`/`320px` 零横向溢出。
- **版本 / 快照**：`BUILD = '2026-12-24f'`，入口 SHA-256 前 16 位 `A65F66EA3DD32DE4`，快照 `builds\relay-retry-proxy.2026-12-24f\`（2026-12-24 15:12:58 起已发布上线，保留 `24e` 线上配置 `concurrent_overflow_fallback: true` / `5m`）。

## 2026-12-24e 并发触顶溢出兜底 + 全部设置热加载 + 模型兜底可视化 + 强制模型兜底开关

- **改了什么（保持 9 个 core 模块与 DAG、不改 `ROUTING_KEYS` 27 项）**：
  - `core/config-store.mjs`：新增热加载 **`concurrent_overflow_fallback`**（默认 `false`，按需开启）和 **`concurrent_overflow_idle_minutes`**（`0–1440`，默认 `5`）；将 `model_upstreams` / `model_providers` / `idle_timeout_ms` / `max_concurrent` / `upstream` 全部纳入 `HOT_KEYS` 并补齐校验（仅 `port` / `host` / `log_file` 仍为启动读取）。
  - `core/transport.mjs`：`Transport` 新增优雅热变更 `removeEndpoint()` / `updateEndpointLimit()` / `replaceEndpoint()`（`release()` 在调低上限时保护并等 retired 在途归零再 `agent.destroy()`）；`AdaptiveConcurrency` 新增 `totalOverflow` / `noteOverflow()` / `isAtCeiling()` / `shouldOverflow()`（保留 `_isSaturated()` 原有双态逻辑不变）。
  - `core/session-store.mjs`：`snapshot()` 仅在 `force.fallback === false` 时持久化 `fallback: false`（默认 `true` 省略，兼容旧状态文件）。
  - `core/model-router.mjs`：`ModelRouter.evaluate()` 新增 `forceFallbackDisabled` / `forceHasConfiguredChain`，`force.fallback === false` 时移除跨模型兜底但保留 `same-model-failover`；实现 **策略 A**：`concurrent-overflow` 绑定仅在空闲满 `concurrent_overflow_idle_minutes`、原模型未触顶且处于安全点时切回原模型（`count_tokens` 维持原绑定；用户改强制模型或关 `fallback` 立即生效）。
  - `relay-retry-proxy.mjs`：`BUILD = '2026-12-24e'`；① `syncUpstreams()` 差量热同步所有上游 endpoint 与连接池、动态 `goEndpoint()`、`restartNeeded = () => false` / `restart = []`；② 动态并发触顶溢出：新对话或空闲满阈值且处于安全点的旧对话不排队、不熔断原模型直接走兜底（进行中热会话与 `midLoop` 留在原模型）；③ `POST ?force=1` 支持布尔 `fallback`（默认 `true`），「会话」tab 仍保持 14 列并在 `.fwrap` 新增 `允许兜底 / 不兜底` 下拉，关闭后额度耗尽 / 503 / 并发触顶溢出均直接报错返回（并发触顶回 `429` + `x-relay-proxy-reject: force-fallback-disabled`）；④ 设置对话框 `New API` 分组新增「并发触顶时溢出走兜底」「旧对话空闲分钟数」及可视化「模型兜底」规则编辑器（与高级 JSON 双向同步），移除“需重启代理”提示。
- **版本 / 快照**：`BUILD = '2026-12-24e'`，入口 SHA-256 前 16 位 `FEA22EB0D8E1823C`，快照 `builds\relay-retry-proxy.2026-12-24e\`（2026-12-24 14:47:51 起已发布上线，并已热开启 `concurrent_overflow_fallback: true` / `concurrent_overflow_idle_minutes: 5`）。

## 2026-12-24d Claude CLI Session ID 展示 + 会话并发优先级 + 强制模型加入 go-free + 动态并发常驻行

- **改了什么（保持 9 个 core 模块与 DAG、不改 `ROUTING_KEYS` 27 项）**：
  - `core/session-store.mjs`：新增 `priorityOf()` / `setPriority()`；优先会话（`priority === 1`）淘汰时受保护；`snapshot()` / `restore()` 在会话元对象内可选保存 `priority`（`1` / `-1`，兼容旧状态文件）。
  - `core/telemetry.mjs`：`recentOf()` 校验并保留合法 UUID 格式的 `cliId`（转小写）。
  - `core/transport.mjs`：`AdaptiveConcurrency` 支持动态 `priorityOf(session)`（已入队请求调优先级立即生效），基准槽严格按 `1 > 0 > -1` 排队（同级保持会话公平），超发快路径与 `_boostWaiterIndex` 不允许低优请求偷走可超发高优队头的槽（饱和态队头 `>512 KiB` 不可超发时仍允许小请求探针）。
  - `core/model-router.mjs`：`switchOk` 支持强制 `go-free`（工具循环中退让等安全点）；`outerHasGoFree` 放行强制 `go-free` 的已绑定续接；夜间 `whenUnavailable` 与 `providerAllowed` 识别 `go-free → opencode`。
  - `relay-retry-proxy.mjs`：`BUILD = '2026-12-24d'`；① **会话 ID 展示**：捕获 `x-claude-code-session-id` 为 `cliId`（`调用` / `会话` 表头改为「会话 ID」，展示前 8 位、悬停看全量、点击复制完整 36 位 UUID，内部键/接口/`data-sid`/备注仍用 12 位摘要兼容历史数据，无 `cliId` 的旧条目回退显示 12 位摘要）；② **会话优先级**：「会话」tab 新增第 14 列「优先级」（`优先` / `普通` / `低优`，位于「强制模型」前），新增 `POST /__dashboard?priority=1`（不受 `claude_session_force` 限制），「调用」tab 会话 ID 旁显示 `优先`/`低优` 徽章，搜索支持前 8 位/全量 UUID/12 位摘要与「已调优先级」筛选；③ **强制模型加入 `go-free`**：`go_free.enabled` 时 `forceModels` 自动加入 `OpenCode · go-free`（不触发套餐兜底）；④ **动态并发常驻行**：未限流时 New API 卡片也常驻显示 `动态并发（压榨） <在途模型> · 未限流（不限，超发 +N）`。
- **版本 / 快照**：`BUILD = '2026-12-24d'`，入口 SHA-256 前 16 位 `7B0B7D2E5FBE110B`，快照 `builds\relay-retry-proxy.2026-12-24d\`（保留 `24c` / `24b` / `24a` / `23c` / `23b` / `23a` 快照未改）。

## 2026-12-24c 补 kimi-k3.2-flash 能力表 + 4 模型过滤 + API/实际速率 + 40/50 上限 + 饿态超发续命

- **改了什么（保持 9 个 core 模块与 DAG、不改 `ROUTING_KEYS` 27 项）**：
  - `core/model-router.mjs`：`CAPABILITIES` 补齐 `kimi-k3.2-flash@new-api`（`context_window: 1048576`、`max_output_tokens: 1048576`、`thinking: 'forced'`、`vision: true`、`tool_use: true`、`usage: 'anthropic'`），修复 `glm-5.4 → kimi-k3.2-flash` 安全点切回触发 `400 跨模型被拒：unknown`；保留旧 `kimi-k3` 供历史 mock 回归。
  - `core/config-store.mjs`：`DEFAULTS.recent_page_count = 40`、`DEFAULTS.session_max = 50`；新增热加载项 **`primary_models`**（`HOT_KEYS`，校验为有效模型名数组并按 `fbName` 去重，默认 `[]`）；`recent_page_count` 回退值同步为 `DEFAULTS.recent_page_count`。
  - `core/telemetry.mjs`：`recentMax = 40`；`noteRequest` 向 `noteTokens` 传总耗时 `rec.ms`（原 `rec.gen`），使 **用量 tab** 平均速率按 **实际速率** 加权计算。
  - `core/transport.mjs`：饿态超发节流 `boostPacesMs` 扩展为 `[800, 1500, 2500, 4000]`。
  - `relay-retry-proxy.mjs`：`BUILD = '2026-12-24c'`、`RECENT_MAX = 40`、`forceModelList()` 按 `PRIMARY_MODELS` 播种并过滤 `new-api` 下拉列表（直发其它模型仍照常透传）、`deny()` 在 `tr.upstream` 为空时补填、`allowBoost` 预留线由 `maxAttempts - sends > 2` 放宽到 `> 1`（消除 24b 线上第 10 次重试后的 27.3s 死等）、`MODEL_COLORS` 将 `kimi-k3` 换为 `kimi-k3.2-flash`；**调用 tab** 表头改为 **`API速率` / `实际速率`**，**用量 tab** 表头改为 **`实际速率`**。
- **版本 / 快照**：`BUILD = '2026-12-24c'`，入口 SHA-256 前 16 位 `65C02A29A509CA5C`，快照 `builds\relay-retry-proxy.2026-12-24c\`（保留 `24b` / `24a` / `23c` / `23b` / `23a` 快照未改）。

## 2026-12-24b 压缩等待与 TTFB + 调用 tab「真实速率」列

- **起因（2026-12-24 上午 `24a` 线上 10 分钟日志复盘）**：`24a` 把 `kimi-k3.2-flash` 真并行 2 路占比从 `7.0%` 抬到 `57.3%`，但 96.4% 超发请求撞 403 且 1.13MB 大请求多次被踢去上传必败探针、双探针抢占 8 Mbps 上行、151 次 `nextCandidate()` 空转解析 JSON、14 次 `在途 1/2` 误入超发节流，导致 `ttfb avg=24.1s / p50=16.0s`、0 重试 `p50` 从 `3.5s` 升到 `5.6s`。
- **改了什么（保持 9 个 core 模块与 DAG、不改 `ROUTING_KEYS` 27 项与落盘结构）**：
  - `core/transport.mjs`：① 超发挑队 `_popBoostWaiter` 跳过公平队头并优先选最小 `bodyBytes`（小体探针保大请求队头），饱和态下 `>512 KiB` 单人大请求也不踢去超发；② 双态封顶与节流：饿态/恢复期 full boost、`0.8s→1.5s→2.5s`，饱和态（`limit≥2` 且 `confirmed≥limit` 且连续超发失败≥1）封顶 1 个探针、`2s→4s→6s`；③ 修复 `releaseOnLimit` 在 `boosted=true` 但 `otherInFlight<limit` 时误入超发节流的 bug（回落基准毛刺保护/缩容），毛刺暂停 `1s → 0.5s`；④ 新增只读 `wouldQueue()`。
  - `relay-retry-proxy.mjs`：⑤ `403` 并发 Branch A / B 改为惰性 `nextCandidate()`（仅接近预算/次数保留线或重试耗尽时才校验下一层）；⑥ 排队前非阻塞预热 `preLive.full() + transport.gzipFor()`（不改 `live`/`rawBody` 引用），放行后直接命中 `gzCache`；⑦ **调用 tab**「速率」旁新增 **「真实速率」** 列（`输出 token ÷ 总耗时 r.ms`，含排队、限流重试、上传与首字节等待），纯展示现算，历史记录即刻生效。
- **版本 / 快照**：`BUILD = '2026-12-24b'`，入口 SHA-256 前 16 位 `EC96AB7F361EE65B`，快照 `builds\relay-retry-proxy.2026-12-24b\`（保留 `24a` / `23c` / `23b` / `23a` 快照未改）。

## 2026-12-24a 压榨并发（探测基准 + 可配超发槽位）+ 移除 23b 改留 23c 稳态模式

- **起因（2026-12-24 上午线上复盘）**：`23c` 在 `kimi-k3.2-flash` 上做到 0 客户端 429，但真并行 2 路流式占比从 `22e` 的 **73.4%** 被压到 **3.0%** —— 单次外部 403 就把上限砸成 `1`、低并发时无法触发上探而挂 `上限 1 · 在途 0` 整整 5 分钟、无超发余量吃不到上传重叠也抢不过外部调用方。用户定：`23b` 策略移除，稳态少错保留 `23c`；新增压榨模式默认启用。
- **改了什么（保持 9 个 core 模块与 DAG 不变，不改 `ROUTING_KEYS` 27 项）**：
  - `core/config-store.mjs`：新增热加载项 **`adaptive_concurrency_boost`**（整数 `0–16`，默认 **`2`**）。
  - `core/transport.mjs`：`AdaptiveConcurrency` 拆出探测基准 `limit` 与实际放行上限 `effectiveLimit = Math.min(maxLimit, limit + boost)`；`adaptive`（压榨，默认）使用 `8s / 30s / 120s` 节奏 + 超发带短节流（`1.5s → 3s → 5s`，`500ms` 合并，不压低基准、不影响基准槽 0ms 放行）+ 超发证实真并发 2xx 立即拉升基准并清节流 + 稳态基准槽毛刺保护（10s 内第 2 次才降 1）+ 0 排队连续成功自动回弹至已证实峰值；`smooth` 改为 **`23c` 稳态公平排队**（`boost=0`、`fair=true`、`timerProbe=true`、`15s / 60s / 300s`，无毛刺保护与自动回弹）。
  - `relay-retry-proxy.mjs`：接入 `CONC_BOOST`，低剩余重试次数（`maxAttempts - sends <= 2`）禁用超发只走安全基准槽；超发请求不触发 `canQuickSwitch`；看板上游卡展示 `放行 X（基准 Y+超发 Z）` 与 `超发歇 Ns`；「设置 → New API → New API 并发限流」新增「并发超发」输入框（仅 `adaptive` 可编辑），`smooth` 文案改为「稳态少错（公平排队 23c）」。
- **版本 / 快照**：`BUILD = '2026-12-24a'`，入口 SHA-256 前 16 位 `C8775CE46B4C676F`，快照 `builds\relay-retry-proxy.2026-12-24a\`（保留 `23a` / `23b` / `23c` 快照未改）。

## 2026-12-23c 公平动态并发 + 短 Retry-After 防 Claude CLI 停机 + 设置页三种限流策略切换

- **起因（2026-12-23 23:32–23:38 线上复盘）**：`23b` 排队超时直接把 `timeoutMs`（120s）换算成 `Retry-After: 120` 返回给 Claude CLI，导致客户端 SDK 直接停机不再重试；且长流（158s / 135s）独占 `limit=1` 时没有 `probeTimer` 定时上探，后续 3 个会话被白白卡死 120s；`canQuickSwitch` 提前释放 `modelSlot` 会唤醒额外请求并清掉 `probingUp`；`adaptive-timeout` 在 `round > 0` 时误落入 `budgetOut()` 返回 15s。
- **改了什么（保持 9 个 core 模块与 DAG 不变，不改 `ROUTING_KEYS` 27 项）**：
  - `core/config-store.mjs`：新增热加载项 **`concurrent_limit_mode`**（`'adaptive'` 默认 / `'smooth'` / `'legacy'`）和 **`adaptive_queue_timeout_s`**（`1–600`，默认 `90`）。
  - `core/transport.mjs`：`AdaptiveConcurrency` 新增 `probeTimer` 定时上探（队列非空且当前在途已 2xx 满 `probeIntervalMs` 即触发，默认 `baseProbeMs=15s` / `maxProbeMs=60s`）、按会话公平排队（无在途槽优先 + 半衰期忙时惩罚封顶 60s）、排队超时短 `Retry-After`（`<=5s`，保留 30s 原 `t0` 排队信用供重连保位），以及 `setMode('adaptive' | 'smooth')`。
  - `relay-retry-proxy.mjs`：提升 `modelSlot` 到循环外并加 `try/finally` 防泄漏；`canQuickSwitch` 保留 `modelSlot`；`adaptive-timeout`（含 `round > 0` 且未超总预算）统一返回 `429` + 短 `Retry-After <= 5s` 并在入队前写入 pool `key`/`group`（看板不再误显「客户端自带 / 无」）；修复 `动态并发 []` 空括号日志；在 **「设置 → New API → New API 并发限流」** 内提供三种策略即时切换与排队上限配置：
    1. **`adaptive`（公平动态并发，推荐）**：自动探测上限 + 长流定时上探 + 按会话公平排队 + 短 `Retry-After`。
    2. **`smooth`（稳态少错 23b）**：保守上探（`20s / 120s`）、纯 EAF FIFO、不定时上探长流，最大限度减少上游 403。
    3. **`legacy`（传统换 key 退避 22e）**：不本地排队，遇限流直接换 key 退避（保留 `22e` 行为并已修 `sends === maxAttempts` 白睡 bug）。
- **版本 / 快照**：`BUILD = '2026-12-23c'`，入口 SHA-256 前 16 位 `38D5C21596A0A817`，快照 `builds\relay-retry-proxy.2026-12-23c\`（保留 `23a` / `23b` 快照未改）。

## 2026-12-23b 修复 AIMD 上探两个时序细节（23a 线上日志复查）

- **① 防止上探确认后立即连探**：`_canProbeUp()` 改为 `now - Math.max(s.lastLimitAt, s.lastChangeAt) >= s.probeIntervalMs`，避免 `1 → 2` 确认后（`lastLimitAt` 已旧）在 1.1s 内立刻连探 `2 → 3` 碰撞跌回 `1`。
- **② 避免漏翻倍上探退避间隔**：`releaseOnLimit()` 新增 `probedUp` 参数（入口传 `modelProbedUp`），即使普通请求先结束把 `s.probingUp` 清掉，上探请求自身撞限流时仍翻倍 `probeIntervalMs`（`20s → 40s → … → 120s`）。
- **版本 / 快照**：`BUILD = '2026-12-23b'`，入口 SHA-256 前 16 位 `8173B186E411C6FA`，快照 `builds\relay-retry-proxy.2026-12-23b\`（保留 `23a` 快照未改）。

## 2026-12-23a 动态并发控制（AIMD + EAF 排队，修复 kimi 并发限流雪崩与 sticky 抖动）

- **起因（2026-12-23 21:25–21:40 线上实测）**：new-api 上 `kimi-k3.2-flash` 的多个中转分组（`jszt` / `zhmd` / `huyi` / `zhgyl` / `yunwei` / `fuwuduan`）当时实际共用上游并发上限 **2**（120 个成功请求中流式重叠最大值均为 2，3+ 为 0）。`22e` 没有动态并发门控，6–9 个请求同时打上去，且 3 秒 `concSkip` 在 500KB–1MB 上传耗时里过期导致单请求循环撞完 `max_attempts=12`（13 分钟窗口 `200=109` vs `gaveUp/429=125`，失败率 >50%）；同时 `403-concurrent` 在 `sends === maxAttempts` 时仍多睡一轮退避再报 429，且 `weightedPick` 在 `sticky` 下改写 `pool.hold` 狂刷「不可用了」日志。
- **改了什么（不增加 core 模块，保持 9 模块 DAG）**：
  - `core/transport.mjs` 新增 **`AdaptiveConcurrency`**（按 `providerId|model` 维度的 AIMD + 最早到达优先 EAF 排队）：未限流模型 `limit === Infinity` 且归零即删（零稳态开销）；撞 403/429 并发限流时**先减 `inFlight`、收紧 `limit` 到当时真实在途数（至少 1），再按到达时间 `t0` 排队放行**（防止冷启动雪崩提前唤醒）；持续成功满 `20s` 且连续成功 ≥ `max(2, limit)` 小步上探（`<12` 加 `1`，`≥12` 加 `2`），仅真并发 2xx（`confirmed > prevLimit`）算确认并重置探测间隔，`probingUp` 撞限流退回并翻倍退避间隔（封顶 `120s`）；连续 `300s` 无限流或探至 `32` 确认后自动解除；在途归零且队列非空时启用共享 `pauseUntil` 退避门控（防 0ms 乒乓）。
  - `core/key-pool.mjs` 新增非 sticky 的 **`pickAlternate()`**：并发限流临时换 key 不读/不改 `pool.hold`，也不刷「不可用了」日志。
  - `relay-retry-proxy.mjs`：403/429 并发限流统一走动态并发；单请求快速跨组换 key 最多 **1** 次，配合 3 秒共享软繁忙提示 `rgBusyUntil` 优先避开刚限流的中转分组；修复 403-concurrent 在 `sends === maxAttempts` 时仍白睡退避再报 429 的 bug；健康检查 / `?json=1` 透出 `adaptiveConcurrency`，看板上游卡片在限流生效时显示「动态并发」摘要行；`POST ?reset=1` 一并重置动态并发状态。
- **线上配套热配置**：`retry_waits_ms` 由 `[3000,6000,12000,24000,30000]` 调为 `[1000,2000,3000,6000,12000,20000]`，`retry_jitter` 设 `0.15`（备份 `relay-proxy.config.json.bak-20261223-conc`）。
- **版本 / 快照**：`BUILD = '2026-12-23a'`，入口 SHA-256 前 16 位 `415617CB674C65B4`，快照 `builds\relay-retry-proxy.2026-12-23a\`。

## 2026-12-22e 模型名右边显示思考级别（纯展示：调用 tab + 会话 tab）

- **调用 tab**：每行「模型」格里的模型名右边多一个小标签显示这次请求用的思考级别（`low` / `medium` / `high` / `max`）。会话强制了思考级别的用强制的值并高亮（鼠标提示「会话强制思考级别」）；没强制的显示客户端请求里 `output_config.effort` 的值（灰色小标，提示「本次请求的思考级别（output_config.effort）」）。请求里没有 `output_config.effort` 的行不加标签。
- **会话 tab**：每行模型名右边同样加这个小标签 —— 优先显示这个会话当前强制了的思考级别（高亮；设完下拉框立刻变，不用等下一条请求）；没强制思考时显示这个会话最近一次成功请求的思考级别。
- **实现方式（不改路由 / 选 key / 重试，仍是 13 列、不加表格列）**：小标签放在原有「模型」单元格 `<td>` 内（`<span class="ef">` / `<span class="ef on">`）。
  - 取值不解析整份 JSON：`core/provider-adapter.mjs` 新增 `bodyEffort(buf)` —— 用原生 `Buffer.lastIndexOf('"output_config"')` 定位键名，只读它后面最多 512 字节匹配四档 `effort`。会话强制了思考时直接取 `forceEffort`（更不用扫字节）。
  - 只在请求结束 `noteRecent` 里调用一次（挂在 `tr.getEffort` 闭包上，从已缓冲的 `wholeBuf` / `rawBody` / `StreamBody` 缓冲里取），热路径零额外解析。
  - 落盘白名单补两个可选字段：`core/telemetry.mjs` 的 `recentOf` 认合法的 `effort`（和 `effortForced: true`，非法 `effort` 两个都不收）；入口 `sessionStatsOf` 认 `st.effort`（存在会话 `stats.effort` 里，表示最近一次请求的思考级别）。状态文件老数据没有这两个键时照常读回（不显示标签）。

**版本 / 验证 / 快照**：`BUILD = '2026-12-22e'`，入口 SHA-256 前 16 位 `5F6A1BE718340D0A`，快照 `builds\relay-retry-proxy.2026-12-22e\`。按用户要求只跑最小范围两套：`test_routing_core`（638 项，新增 F8c/F8d `recentOf` 思考字段白名单、G12 `bodyEffort` 取值边界）、`test_sessions`（180 个请求，末尾新增一块覆盖：客户端 `max` 在两个 tab 模型名右边显示非高亮标签、设强制 `low` 后会话 tab 立即显示高亮 `low`、客户端发 `max+disabled` 被改写后调用 tab 显示高亮 `low` 且上游实收 `low+adaptive`、无 `effort` 请求不带标签、`effort` 和 `effortForced` 字段正确），全过。`test_force` 里 `14h` 的版本头字面量改成了 `22e` 但未重跑 `test_force`（没改强制逻辑）。其余版本字面量更新未跑的：`test_settings`、`test_release_routing`、`test_perf.ps1`、`test_recent.ps1`。

## 2026-12-22d 403 并发限流也跨中转分组立即换 key（22c 的线上补全）

- **线上实测起因（22c 上线后 18:38–18:40）**：22c 上线后看板出现了「并发限流，重试后成功」的正常记录，但 18:40:06 会话 `8ca991db5917` 仍有一条 **84.6 秒后回 HTTP 429** 的错误，详情原文还是那句 `You've reached your concurrent request limit. Please wait...`。
- **拉线上代理日志查明的根因（实测，不是推测）**：new-api 对 Kimi 并发限流**有时回的是 HTTP 403**（正文同样带 `concurrent` 那句英文），不只是 429。这条请求从 18:38:41 起进了老的 **`403-concurrent`** 分支（22c 特意没动它）：
  - 老分支只按 `retry_waits_ms`（3 + 6 + 12 + 24 + 30 = **75 秒**）干等退避，**不主动换 key**；循环顶部重新选 key 时「最小时长」（`key_pick = sticky`）总选组 a 盯着的 `#1(jszt)` 或组 d 盯着的 `#10(huyi)` —— 6 次尝试全落在这两组（`#10, #1, #1, #10, #1, #1`）。
  - 同一时段组 b 的 `#4(zhgyl)` 在别的会话上连续 200（3.8–4.3 秒首字节），但这 6 次一次都没轮到它。期间每次检查兜底 `glm-5.4` 都因「工具循环还没结束」（跨模型硬校验 `history`）不能切，所以 `hasNext = false`，也不走兜底模型。
  - 第 75 秒退避用完后走老分支的 `concurrent429()`：代理自己给客户端回 **HTTP 429**（`rate_limit_error`、`x-relay-proxy: concurrent-limit-exhausted`），而看板「最近记录」的 `err` 字段记的是上游报错原文（`tr.errMsg`），所以弹窗标题是 HTTP 429、正文却是上游那句英文。用户 17:24:58 报的 429 很可能也是这条老路径产出的。
- **22d 的改法（只动入口 403 并发分支，429 分支维持 22c 不变）**：在 403 `concurrent` 分支开头加一步**跨中转分组立即换 key 重试**：
  - 条件：池子请求（`pooled`）且当前 key 的中转分组（`relayGroup`）已知（非空）；把刚报 403 限流的 key 放进本请求私有的 `concSkip`（避开 3 秒，上游带 `Retry-After` 时按其值封顶 15 秒，不写池子冷却、不影响别的请求）；在池子当前可用 key 里找**中转分组非空且与当前分组不同、且不在 `concSkip` 避开期**的 key（`others`）。
  - `others` 非空且还在 `max_attempts` / `retry_budget_ms` 预算内 → `weightedPick` 立即挑一把重发（不等退避、不熔断 key、不切模型），直到这些跨组 key 都在本请求里试过。
  - **没有跨组可换的 key 时**（例如单中转分组、mock 池 `relayGroup` 为空、或各组刚都试过且避开期没过）→ **原样落入 16h 以来的 403 并发退避 / 让给下一层兜底模型 / `concurrent429()` 归一逻辑**，一行没改。这样 `test_resources` D1（700ms 预算精确打 3 次）和 `test_release_routing` D06/M07/C06（让层 GLM 与 `concurrent-limit-exhausted` 标记）全部原样通过，客户端永远收不到原始 403。
- **版本 / 测试 / 快照**：`BUILD = '2026-12-22d'`，入口 SHA-256 前 16 位 `1922E834A996F538`，快照 `.ai-agents\relay-hub\builds\relay-retry-proxy.2026-12-22d\`。测试池两把 key 由 mock 探测分成 `rgA`/`rgB` 两个中转分组，新增 `14f`–`14h`（403 跨组立即换 key 不睡退避不切模型、跨组试过仍限流落回原退避后成功、持续 403 客户端绝不收到原始 403）。按改动范围跑 `test_force`（86）、`test_routing_core`（635）、`test_resources`（331）、`test_release_routing`（494）、`test_chain`（31）全过，未跑全量。

## 2026-12-22c 强制思考级别 + 429 并发数限流自动重试（含 22b）

**① 强制思考级别（会话级 `output_config.effort`）**

- 在「会话」tab 最后一列、模型下拉框旁边多了一个思考下拉框：`思考跟随`（默认，不改客户端发来的思考参数）/ `思考 low` / `思考 medium` / `思考 high` / `思考 max`。两个下拉框放在同一格（第 13 列），改其中一个会把两个值一起 `POST ?force=1`（`{ session, model, effort }`）。选「跟随规则」取消模型时思考一起取消；没选强制模型时单选思考下拉框会在右上角提示「先选一个强制模型」，不发请求。
- 设了强制思考级别后，这个会话所有 `/v1/messages` 请求（`count_tokens` 不改）发上游前都会整份改写请求体：`output_config.effort` 写成强制值（保留 `output_config` 里其它键如 `format`），`thinking` 只要不是 `adaptive` 就统一改成 `{ type: "adaptive" }`（`disabled` 在 `kimi-k3.2-flash` 上会直接 400；`enabled + budget_tokens` 会和 `effort` 抢控制），并补上 `anthropic-beta: effort-2025-11-24`（若还没有）。因为这种改写必须拿到完整请求体，这类请求**不走第一块边收边发的流式快路径**。
- 跨模型硬校验里，「请求关了 thinking 而目标模型 thinking 关不掉」这一条在会话强制了思考级别时不拦（因为发出去时 `thinking` 已经被改成 `adaptive`）；没强制思考级别的会话这条保护原样保留。
- 接口与持久化：`POST ?force=1` 的 `effort` 白名单是 `''`（跟随）和 `low / medium / high / max`（大小写不敏感），其它值（或非字符串）回 400 且不改变原状态；`model: ''` 永远清掉整个强制记录。`force` 存进状态文件 / 读回 / 会话 JSON 时都只在 `effort` 非空时带这个键（老数据格式不变）。响应头 `x-relay-proxy-effort: <level>` 只在这次请求真的被强制了思考级别时返回，方便排查。
- 注意：强制思考级别是「网关侧覆盖」，对客户端透明。它**不会**替你省客户端已经发出的 `thinking` 参数解析（那些本来就在请求里），但会真实改变上游生成思考的长度（见实测评估 `glm-5.4` / `kimi-k3.2-flash` 对 `output_config.effort` 有响应）。

**② HTTP 429 并发数限流自动重试（修 kimi-k3.2-flash 报 `concurrent request limit` 被直接透传给客户端的问题）**

- 起因（2026-12-22 17:24 用户报）：`kimi-k3.2-flash` 在 key #10（中转分组 `huyi`）上回 `HTTP 429`：`You've reached your concurrent request limit. Please wait for your ongoing requests to finish and try again.`。之前 `classifyError` 只在 **403** 上认并发限流；这个 429 既不含 `rate limit` / `请求数限制`（`key_error_pattern`）也不含 `1308 / 2056`（`fallback_error_pattern`），被判成 `pass` 直接原样透传给客户端（零重试，回合直接报错）。
- 现在：`classifyError` 在主站 429（`fbOn` 时）先用 `RE.concLimit` 认「并发数限流」（英文 `concurrent … limit` / `concurrency limit` / `max_concurrent` / `too many concurrent`，中文 `并发…限制/上限/过多` / `并发数`），归为 `concurrent`（`reason = '并发限流（429）'`）。`rate limit`、1308/2056、非主站 429 的判断顺序与结果完全不变。
- 入口对 **429 并发限流**的处理（和 403 并发限流分开，403 原逻辑一行没动）：
  1. **不熔断 key、不写 `keyCool`/`pairCool`、不记进「额度限制」**（这是瞬时限流，不是额度用尽或 key 坏了，不影响别的会话用这把 key）。
  2. **先换 key 立即重试（不等退避）**：在这个请求自己的内存名单 `concSkip`（`key.id → 避开截止时间`，默认 3 秒、上游带 `Retry-After` 时取其值封顶 15 秒，只在本次请求内有效）里短时避开刚报 429 的 key，优先挑**中转分组（`relayGroup`）不同**的可用 key 马上重发；不同中转分组的没有了才在同分组里挑没避开的。
  3. 此刻所有可用 key 都在 `concSkip` 避开期里时，按 `retry_waits_ms`（带 `retry_jitter`）**退避休眠后接着重试**；退避序列走完了就按最后一档接着等（不像 403 那样 5 次退避完就放弃）。
  4. **不因它切兜底模型**：不会因为 `kimi-k3.2-flash` 瞬时并发满就切去 `glm-5.4`（用户定：「是限流的，记得自动重试，不能丢」）。
  5. 只有到达 `max_attempts`（默认 12）或 `retry_budget_ms`（默认 120 秒）时才停止重试，把上游 **429 原文 + `Retry-After`**（上游没带就补 `final_retry_after_s`，默认 15 秒）交回客户端，让 Claude Code 走原生 429 重试，绝不把 429 变成连接断开或静默丢请求。客户端中途断开则立即停止重试。

**版本 / 验证**：`BUILD = '2026-12-22c'`，快照 `.ai-agents\relay-hub\builds\relay-retry-proxy.2026-12-22c\`（入口 SHA-256 前 16 位 `DC71B7C5BF7313D1`）。按改动范围跑了 7 套本地套件全过（`test_routing_core` 635、`test_force` 82、`test_sessions` 177、`test_settings` 138、`test_persist` 150、`test_upstreams` PASS、`test_chain` 31；未跑全量及未覆盖套件，清单见 `测试套件.md`）。

## 2026-12-22b 用量金额 2 位小数 + 会话上限默认 100（2026-12-22 18:03 已上线，随后并入 22c）

- **用量 tab 金额保留 2 位小数**：`usd` 从最多 9 位小数改为固定 2 位（`$x.xx`）。OpenCode 按订阅标价折算的金额不再出现 `$0.0040153*` 这种长小数；合计按总金额算到 2 位，不是各格四舍五入后相加，单格不足半分显示 `$0.00`（`unpriced` 的 `*` 标记照旧）；New API 本来就是 $0.01 的整数倍，显示不变。
- **会话 tab 默认上限 100、默认保留 3 天**：`DEFAULTS.session_max` 从 10000 改为 100，`session_ttl_minutes` 默认本来就是 4320（3 天）。被强制的会话和在途会话仍不被上限淘汰（和原来一样）。
- 线上（AnZhi）在 2026-12-22 17:10 已经把 `session_max: 100`、`session_ttl_minutes: 4320` 热加载进配置，配置文件里这两条保留着（不删）；代码默认上限也是 100，部署后一致。

## 2026-12-22a 「最小时长」到点换 key

设置里「组内选 key 的策略」选「最小时长」（`key_pick = "sticky"`）时，一个对话过了 `key_hold_seconds` 还一直用同一把 key（线上见过一把 key 连用好几个小时）。原因从 17a 起就在：Claude Code 的请求成功一次就有会话绑定，而 `KeyPool.choose()` 不看当前策略、只要绑定着的 key 还可用就先返回它 —— 「最小时长」的会话实际和「会话粘住」一样，永远走不到到期换 key 的逻辑。

- **现在 `sticky` 下不认会话绑定**：每条请求都按 组权重 → 该组此刻盯着的那把 key 来；用满时长后来的第一条请求换到组里下一把，盯着的 key 被限流立即换（16e 的设计）。OpenCode 等别的上游的池子同样。
- **「会话粘住」（`session-sticky`，默认）不变**。会话绑定照常记（调用记录、会话页、夜间恢复用它），只是 `sticky` 下不参与选 key；两种策略之间热加载后，下一条请求就按新策略来。
- **时长按组算，不按对话**：每条请求先按组权重挑组，所以同一个对话在时长内也可能在组之间来回（a:b = 7:3 时约三成请求去 b）；每组内部那把 key 至少用满时长才换。没人发请求就不换（「换」发生在下一条请求上），这时健康检查的 `keyPool.sticky.<组>.leftS` 是 0。
- 只改了 `core/key-pool.mjs` 的 `choose()`；没有新配置项，线上配置不用动。

**版本 / 验证 / 快照**：`BUILD = '2026-12-22a'`；两条回归先在 19f 上跑出 FAIL（`test_routing_core` D4e、`test_sticky` 8a），修复后 `test_routing_core` 626、`test_sticky` 37、`test_settings` 138 全过，按改动范围跑、没有跑全量；快照 `.ai-agents\relay-hub\builds\relay-retry-proxy.2026-12-22a\`（入口 384,255 字节，SHA-256 前 16 位 `372A2B96B0E7FC54`）。2026-12-22 12:10:45 已发布到 AnZhi-PC，线上只读核对过同一个对话在组之间走、a 组到点换 key；记录见 `.ai-agents\relay-hub\部署与回滚.md`。

## 2026-12-19f 按模型选代理和分上游计费

19e 上线后复验发现 Go 订阅请求缺少会话 ID 时会报 400。19f 为无会话头的 Go 请求补充单次请求级 ID，重试复用，并在上游目录诊断中去掉已下架的 M4。

- 会话下拉框显示首选上游和模型原名，保留原来的高峰和夜间规则。窄屏直接在模型下方选择。已从可选项、内置能力、默认巡检和上线彩排移除 `minimax-m4`。历史统计保留，直接请求仍遵循通用透传策略。
- 右上角设置 → OpenCode → 走代理的 OpenCode 模型。填写真实 ID，多个用逗号分隔，留空全直连。对应 `go_free.proxy_models`，例如 `["beam-contributor"]`。适用于指定的免费和订阅模型，不接受两个池别名。探测和业务调用经安智的 HTTP CONNECT 代理 `127.0.0.1:1080`，按模型复用独立于直连的连接池。目录、额度、New API 与智谱始终直连。安智使用 Node.js 24.22。
- 从禁用名单移除后必须通过分类才能加入免费池。更改线路会立即撤回对应的旧资格，同步目录后重新分类。运行 `node classify_go_free.mjs` 查看 proxyModels 与两个池的结果。Beam 的目录声明允许训练，受 `allow_training` 控制。
- 近 24 小时按实际应答的上游和模型聚合。上游开始 2xx 应答才算一次，重试失败不累计。New API 每次 $0.01，免费路由和智谱 Flash 为 $0。OpenCode 订阅按响应的 `usage.opencode.list_cost` 美元标价计算，流式使用累计值，不累加各事件。该值用于比较用量，并非额外扣款或剩余额度。
- `usage.cost` 是已知金额合计，`unpriced` 是没有可用报价的次数，`usage.price` 仅表示 New API 单价。旧快照缺失的订阅标价、未返回报价及超过 1 MiB 的非流式响应不计入已知金额。按组、模型、上游的报价随 10 分钟桶滚动和落盘。回退到 19d 前需恢复备份中的配置或移除 `go_free.proxy_models`。

## 2026-12-19d 免费编码和聊天

用 Anthropic Messages 客户端向 `https://rh.1gh.net/v1/messages` 发送请求，凭据仍使用 relay 客户端 key。

| 模型名 | 用途 | 选取规则 |
|---|---|---|
| `go-free` | Claude Code 等编码代理 | 仅选已通过工具名、参数、结束事件和零计费检查的 OpenCode Go 模型 |
| `go-free-chat` | 小凡、普通文字聊天 | 包含编码池及通过纯聊天验证的模型，按能力和健康评分排列。最后可用独立的智谱 `glm-4-flash`，并发固定为 1 |

携带工具或工具历史、图像等内容时只走编码候选。工作区限制、政策拒绝或送达状态不明即停。聊天入口不接套餐。两池共用探测预算。未开启时返回 503，计数能力未经验证时返回 501。计数只读已确认的目标，不能触发探测。界面的免费标记表示路由选择，实际扣费以供应商用量为准。

右上角设置按 OpenCode、New API、通用和高级分组。在 OpenCode 开启免费池，周期填 60 分钟并勾选增量探测。高级路由 JSON 对应 `go_free.enabled=true`、`refresh_minutes=60`、`probe_on_change=true`、`probe_daily_limit=24`、`subscription_fallback=null`。程序缺省关闭免费池。允许训练模型时应遵守数据使用约定，可设 `allow_training=false` 排除训练状态为真或未知的模型。

服务启动后定时读取认证目录。增量模式下按凭据、模型和能力签名比较，顺序变化、跨天或无变化不触发生成。下架和价格异常立即撤权。新模型或能力变化先验证工具，声明无工具的直接验证聊天，工具语义不符可再验证聊天。达到预算或用户占满并发时未发送的候选留待下次。已发送失败的候选等手动刷新或目录变化。进程重启、重新启用或凭据变化需重新建立资格。目录本身仍会过期，读取失败按退避策略重试。

在 AnZhi 的 `D:\relay-dashboard` 执行 `node classify_go_free.mjs` 查看两池名单和下次刷新时间。加 `--refresh` 与看板“同步并分类”共用服务端逻辑，手动刷新间隔 60 秒。脚本只连接回环地址，可用 `RELAY_PORT` 和 `RELAY_ADMIN_FILE` 指定端口及管理凭据文件。服务内已有定时器，无需另建计划任务。

智谱配置放在 `model_upstreams.zhipu`。指定官方 Anthropic 根地址 `https://open.bigmodel.cn/api/anthropic`、`models=["glm-4-flash"]`、`max_concurrent=1` 和独立的 `token_file`。更换上游配置后重启。现有普通模型的兜底链保持不变。

## 2026-12-19c：OpenCode Go 免费路由 19b 复查阻断修复（2026-12-20 12:34 已发布 `69bb658`）

> 按 `docs/2026-12-20-relay-hub-go-free-19c-fix-plan.md` 完成 R-01～R-08 / T-01～T-08 修复与 C-01～C-08 回归。保留 `go_free.enabled` 默认 `false`、`subscription_fallback = null` 与 B-02 余额门禁。该版上线时免费池保持关闭。

1. **严格定价与用量准入（T-01）**（`core/go-free-pool.mjs`）：`inspectPricing` 递归检查所有价格分支，未知嵌套对象 / `null` 金额叶子 / 深度超限保守拒绝（`paid` / `unverified-price`），仅白名单元数据键（`threshold`/`min_tokens`/`max_tokens` 等）跳过；`inspectMonthlyUsage` 要求 `go.monthly_usage` 显式存在且 `=== null` 才允许自动免费准入（正数 → `subscription-usage`，其他不明形状 → `unverified-usage`，`∞` → `infinity-unverified`）。新目录使候选失效时立即清探针缓存、待探队列并重新发布，`_liveProbeRec` / `_probeOne` / `admitAttempt` 复核实时 `keyState`、`metaSig`、`eligGen`。
2. **先识别受保护身份，再执行 `deny`（T-02）**（`core/go-free-pool.mjs`）：`normalizeModel` 先提取价格 / 用量 / 免费证据再查 `denySet`；缓存 `_denyIdsSet(cfg)`，冷启动对明确 `deny` 且未注册为普通模型的 ID 本地拦截 `403 go-free-forbidden`（不误伤 `glm-5.4` / `kimi-k3` / `deepseek-v4.1-flash` / `minimax-m4`）；热加载新增 `deny` 立即撤候选与待探任务。
3. **送达不明禁止重放 & 范围冲突从严（T-03 / T-04）**（`core/provider-adapter.mjs`、`relay-retry-proxy.mjs`）：`500`、`502`、`504`、模糊 `503` 与错误体截断（`>64KiB`）统一归为 `delivery-unknown`（`stopChain: true`、`healthSample: false`，0 追加发送）；明确完整 `model busy` / `overloaded` / `model_busy` / `model_overloaded` / `model_capacity` 的 `503` 仍可切换。独立解析 `x-ratelimit-scope` 与 `x-error-scope`，宽范围（`workspace`/`account`/`organization`/`global` 等）或双头冲突一律覆盖 `model_rate_limit`。
4. **工作区级限制跨请求持久化与单飞恢复（T-05）**（`core/go-free-pool.mjs`、`relay-retry-proxy.mjs`）：维护 `wsLimits`（按 provider + account / `__unidentified__` / `__global__`）。`429` 冷却期本地拒绝，到期后单飞恢复试请求（`wsProbeTokens` 惰性创建并在 `finish()` 幂等释放）；`403` 失效旧资格并递增代次，拒绝前发起的旧目录 GET 不得恢复，需新目录认证 + 新探针通过才恢复；独立工作区可继续服务新请求。
5. **`count_tokens` 逐 key 校验与生成健康隔离（T-06）**（`core/go-free-pool.mjs`、`relay-retry-proxy.mjs`）：计数先固定目标（有效绑定 > 首个未受工作区限制且非冷却模型），禁止为计数能力跨 ID 搜索；按每把 key 的 `caps.count_tokens === true` 与工作区状态求交集，无能力回 `501 count-tokens`；计数成功 / `429` / `504` 不写生成健康、绑定与池统计（仍执行独立 `401` 撤权与工作区 `429`/`403`）。
6. **消除复用 socket 监听器累积与热路径优化（T-07）**（`core/transport.mjs`、`relay-retry-proxy.mjs`、`core/go-free-pool.mjs`）：`attachSendState` 对已连接 socket 直接走 `NOOP_CLEANUP` 零监听快路径，新连接只挂一次性 `connect`（不再挂 `secureConnect`），所有结束路径幂等清理；`halfOpenTokens`/`wsProbeTokens`/`freeKeyRetried` 改为惰性集合，`NORMAL_FAST` 冻结返回，纯辅助函数上提模块作用域。
7. **跨平台统计增量断言（T-08）**（`.ai-agents/relay-hub/scripts/test_go_free.mjs`）：`19b-A-15` 改为比较单次请求前后 `entered`/`succeeded`/`exhausted` 增量（`1/0/1`）并核验 `rec14.via === 'kimi-k3'`。

**版本 / 验证 / 快照**：`BUILD = '2026-12-19c'`；`19c` 附录复现 **5/17 → 17/17 PASS**（`socket=1 connect=0 secureConnect=0`），`19b` 附录复现 **19/19 PASS**，均 0 警告；全量 16 套最终轮（`full-16-final.log`）14/16 一次通过、`test_ajax` `J2c`（跨 `10:30:00` 十分钟桶边界）与 `test_model_switch`（偶发 502）串行重跑通过（`test_model_switch` **131**、`test_ajax` **49**），此前一轮 `full-16.log` 16/16 一次全过；各套件最新通过数：`test_go_free` **143**、`test_routing_core` **582**（含 J9）、`test_release_routing` **389**、`test_resources` **159**、`test_model_switch` **131**、`test_persist` **144**、`test_sessions` **177**、`test_settings` **133**、`test_ajax` **49**、其余 7 套全过，**0 `MaxListenersExceededWarning`**；`tplcheck.mjs` **26/26**（`SYNC script=5E32C1DEBE5ED165 ok=True build=2026-12-19c core=9`）；`guardtest.mjs` **40/40**；`mirror_local.mjs` 四变体（`off`/`default`/`pending`/`active`）各 `exit=0`；A-31 六场交错压测（三轮中位数）全部通过门禁（`2-19c-off` P95 `+0.69ms` / CPU `+0.95%` / 堆 `+0.70MiB`；`3-19c-on-unused` P95 `-0.17ms` / CPU `+0.92%` / 堆 `+0.87MiB`；`sync=0/0`、`sockMax=(c=0,s=0)`、场景 4/5/6 **9/9 PASS**、0 警告）。快照 `.ai-agents/relay-hub/builds/relay-retry-proxy.2026-12-19c/`（10 个源码文件 + `manifest.json`，入口 `363,388` 字节，SHA-256 前 16 位 `5E32C1DEBE5ED165`；`17g`/`19a`/`19b` 快照未改）。**未做**：`git commit`/`push`、A-32 真实账号核验、AnZhi-PC 发布。

## 2026-12-19b：OpenCode Go 免费路由 19a 复查修复（候选，本地验证完成，未发布；线上仍为 `17g`）

> 按 `docs/2026-12-19-relay-hub-go-free-19b-review-fix-plan.md` 修复 19a 复查的 R-01～R-10（T-01～T-10），保留 `go_free.enabled` 默认 `false`、不自动开启套餐末级。**未执行 A-32 真实账号核验与 AnZhi-PC 发布**；线上仍为 `2026-12-17g`。

1. **身份、分类与目录证据分离（T-01 / T-02）**：
   - `classifyRequest` 固定顺序：精确逻辑名 → 已保护真实 ID（`knownFreeIds` / `pinned_ids` / `-free` / 当前独立免费证据）→ 已注册 Go 前缀 → 普通路由；旧目录行（含 `unavailable` 与静态同名行）只作诊断，不凭成员关系进入受保护集合或历史。静态真实冲突 / 跨 key 改价只隔离对应 ID（`go-free-collision`）；普通付费项、缺价项不污染索引。
   - 目录能力字段与受控 `report_sum` 探针共用证据：`tools.supported` 三态合并（任一显式 `false` 拒绝）、`tool_choice` 只保留端点声明的 `auto`/`none`、图片精确匹配 `image/png|jpeg|webp` 且显式禁用优先；归一能力 / 限制 / 端点进 `metaSig`，目录元数据变化即撤旧探针并重走两阶段发布。探针与兼容集合按 key × 真实 ID 隔离，全部不兼容回 400 `go-free-incompatible`，未验证的 `count_tokens` 回 501。已注册的 Go 前缀普通模型正文按真实 wire ID 重写（gzip / 明文均改写），未知前缀 404、带前缀逻辑名 400。
2. **认证拒绝即时撤权与到期（T-03 / T-06）**：
   - 目录 401/403 到达即按 key 置 `keyBlocked`、递增资格代次，清旧探针 / 排队操作；全批失败也不等刷新结束。合法 200 空表 / 删 ID 立即移除，空表或全拒绝 `blocked` + 503 `go-free-catalog`（业务 / 探针 0 命中）；临时 5xx 沿用有效旧记录，恢复须新探针通过。热删 / 换 key 不复活。
   - `catalogUntil = lastGoodCatalog + (refresh_minutes + 15) min`，`usableUntil = min(catalogUntil, expires_at, probeAt + 24h)`；A 在 12:05 到期后 12:06 B 仍可点名 / V 首选 / 会话续接，12:07 全过期本地拒绝 0 命中；每把 key 每模型独立到期，互不续期。
3. **发送边界与不可重放（T-04）**：
   - 免费分支在最终准入通过且创建真实请求前一次性记账（实际 ID / key / sends / hadRealSend），预检不记账；`Transport` 区分未创建、确证未接通、可能已送达、已提交。仅确证未接通且无下游提交时逻辑池可转下一 ID；送达不明 / 写后断连 / 超时 / SSE 开始后断连 / 半截非流均不重放，本地 502 或关闭已提交流；取消与上传失败不重放、不转外层或套餐。
4. **冷却 / 半开 / 过期与 429 恢复时间（T-05 / T-09）**：
   - 排队 / 压缩等异步操作后、发送前同段复核资格 / 预算 / 冷却并取得半开所有权；并发槽 1 下首请求 429 冷却后，排队同 ID 请求本地拒绝，不再发送。半开在途峰值 1，令牌绑定 `coolGen`，成功 / 429 / 取消均幂等释放，20 轮 queue 与 20 轮 half-open 回归通过。
   - 全池仅可恢复模型级限流时返回 429 + `max(1,ceil((minDeadline-now)/1000))` 的 `Retry-After`（含已有历史冷却、HTTP 日期、缺省 60 秒、最小 1 秒）；账号级 / 混合错误 / 预算用尽不伪造全池 429。
5. **免费段与整条请求分别结算（T-07）**：
   - 免费段进入保存父意图 / 路径位置，离开仅结算一次；实际发出时追加目标，最终计费取最终目标。GLM 配额耗尽 → A 429 → B 成功即停且 billing `free`、池 `succeeded=1`；B 也耗尽且有 Kimi 时路径 `glm-5.4 → go-free → alpha-free → bravo-free → kimi-k3`、billing 非 `free`、`succeeded=0/exhausted=1`；无 Kimi 不追加。工具循环续接仅认可合法绑定，安全点再回 GLM；同一会话三个 requested 状态隔离。
6. **状态持久保护、401 换 key 上限与 17f 小项（T-08 / T-10）**：
   - 免费身份状态独立 `go-free-<port>/go-free-state.v1.json`（位于 `PERSIST.file` 同目录，否则配置目录），含 `knownFreeIds`（上限 4096）/ UTC 日探针预算；新 ID 先待保护、串行原子落盘成功后才发布，写失败继续拦截并下轮重试；损坏 / 不可读明确告警、拒绝覆盖与新增放行，仅拒绝未知无后缀模型，已注册普通模型可用。热关闭保留保护、不发现 / 不探测 / 不写盘、缺文件不建目录；不同端口不互读。
   - 同一真实 ID 整条请求最多一次 401 换 key（排除旧 key、只用同 ID 同渠道已核验兼容替补，创建时消费许可）；3 把 key 全 401 最多两次发送，第二次 401 立即 401；`count_tokens` 至多一次；替补排队期间撤权不复活。
   - `ToolChoice` 透传、`metaSig` 目录验证与 401 / 429 / 500 / 超时分类沿用既有策略；新增 `go-free-catalog` / `go-free-collision` / `go-free-incompatible` / `go-free-state-corrupt` 明确拒绝码。

**版本 / 验证 / 快照**：`BUILD = '2026-12-19b'`；附录 `A-01～A-19` 复现 **19/19 PASS**；定向 9 套 / 全量 16 套 `run_all.ps1` 全部 exit=0、0 FAIL（`test_go_free` 110、`test_routing_core` 550、`test_model_switch` 131、`test_release_routing` 367、`test_resources` 154、`test_persist` 144、`test_sessions` 177 次请求、`test_settings` 133、`test_ajax` 49 等）；`tplcheck.mjs` exit=0（`SYNC script=D7670ABDBC66D420 ok=True build=2026-12-19b core=9`，26/26）；`guardtest.mjs` **40/40**；`mirror_local.mjs` 四变体（`off` / `default` / `pending` / `active`，带 `persist live`）各 **55 PASS / 0 FAIL**；A-31 六场复验通过（`2-19b-off` P95 `+0.32ms` / CPU `+0.5%` / heap `+6.19MiB`；`3-19b-on-unused` P95 `+0.22ms` / CPU `-1.6%` / heap `+6.38MiB`；六场 sync `0/0`；场景 4/5/6 发送序列硬条件全部核对）。快照 `.ai-agents/relay-hub/builds/relay-retry-proxy.2026-12-19b/`（10 个源码文件 + `manifest.json`，入口 `359,369` 字节，SHA256 前 16 位 `D7670ABDBC66D420`；历史 `17g` / `19a` 快照未改）。**未做**：A-32 真实 OpenCode Go 账号核验（待授权）、AnZhi-PC 发布与回滚演练。

## 2026-12-19a：OpenCode Go 免费模型自动发现、`go-free` 路由与嵌套兜底（开发完成，未发布；线上仍为 `17g`；19b 已修复其复查问题）

> 按 `docs/2026-12-19-relay-hub-go-free-routing-plan.md` 实施。新增 `core/go-free-pool.mjs`（core 模块 8 → 9 个，仍零第三方依赖、单向无环）。**默认关闭（`go_free.enabled = false`）**，尚未执行真实账号联调（A-32，待授权）及 AnZhi-PC 发布，当前线上仍为 `2026-12-17g`。

1. **免费模型发现、评分与探针**（`core/go-free-pool.mjs`）：
   - 仅在 `model_upstreams.opencode.base_url` 指向可信 OpenCode Go 源站时启用；拉取认证目录（`/inference/go/v1/models`），按成本、免费证据、训练数据策略（`allow_training`）、能力字段做规范化与双阶段原子发布（epoch 防旧覆盖）。
   - **40 / 25 / 15 / 20 综合评分**与排序；后台对头部候选发起受控工具调用 SSE 探针（`report_sum`），通过后才纳入活跃免费池；单飞行 half-open 冷却（`claimCooling` / `releaseHalfOpen`）与按失败范围分级冷却（`provider-adapter.mjs` `parseRetryAfterMs` / `classifyGoFailure`）。
   - 状态独立原子持久化至 `go-free-<port>/go-free-state.v1.json`（不污染主状态文件 v2）。
   - 热路径零分配快路径：缓存 `_catalogIds` / `_pinnedSet`，常规模型请求（`go_free` 关闭或未引用）不分配集合、不跑正则、不触发目录/探针同步 I/O。
2. **`go_free` 配置项**（`core/config-store.mjs`，已加入 `HOT_KEYS` 与 `ROUTING_KEYS`）：
   - 支持 `enabled`（默认 `false`）、`refresh_minutes`、`probe_top`、`allow_training`、`pinned_ids`、`deny`、`subscription_fallback`（默认 `null`，直调 `go-free` 套餐末级须满足 **B-02** 门禁确认服务端禁用余额透支，否则 `balance-unverified` 拒发）。
   - 保留别名 `go-free` 仅允许用于直接请求或 `fallbacks` 目标数组 / `routing_rules` `fallback` 阶段 `appendFallback.models`；禁止作为 `fallbacks` 起点、`night_model`、`fallback_force` 或带前缀写法（`opencode_go/go-free`）。
3. **三种路由模式与嵌套兜底**：
   - **直调 `go-free`**：进入免费池按排名尝试；**点名免费模型**（`opencode_go/<id>` 或已知免费 ID）：锁定该模型不静默换模型。
   - **嵌套 `go-free` 兜底节点**：`ProviderRouter.levels()` 输出虚拟 `pool` 节点（不伪造 `wireModel`）；单次请求最多展开一次（防重入）；`SessionStore` 绑定数组可选追加第 10 项 `{ via, parentIntent }`（向后兼容 8 / 9 项旧快照），工具循环中安全续跑或撤销保护。
4. **管理接口与看板**：
   - 新增 `POST ?go_free_refresh=1` 手动刷新目录（拒绝与其它写操作混用）；`GET ?routing=1&detail=1` 暴露详细候选与追踪；看板新增可折叠 `<details class="gfp">`「Go 免费模型」面板（保留展开态、刷新按钮、状态/主用切换去重 Toast，全部字段 HTML 转义）；`Telemetry` 新增 `goFree` 计数与 `routePath` / `viaNode` / `billing` 字段。

**版本 / 验证 / 快照**：`BUILD = '2026-12-19a'`；`test_go_free.mjs`（**75/75**，先在 `17g` 快照上验证 A-01 行为级 FAIL）+ `run_all.ps1` **16 个套件全过**（`routing_core` 489、`settings` 129 等）；`tplcheck.mjs` exit=0（`core=9 build=2026-12-19a`）；`guardtest.mjs` **40/40**；`mirror_local.mjs` 四变体（`off` / `default` / `pending` / `active`，带 `persist live`）各 **55 PASS / 0 FAIL**；A-31 交错压测全部门禁通过（`2-19a-off` CPU `+1.9%` / P95 `+0.53ms`；`3-19a-on-unused` CPU `+4.0%` / P95 `+0.92ms`；`sync=0/0`）。快照 `.ai-agents/relay-hub/builds/relay-retry-proxy.2026-12-19a/`（10 个源码文件 + `manifest.json`，入口 `342,169` 字节，SHA256 前 16 位 `698608CF2BEB75F0`）。**未做**：A-32 真实 OpenCode Go 账号联调（待用户授权）、AnZhi-PC 线上发布。

## 2026-12-17g：改名 relay-hub、前端美化与手机兼容、d 组权重 0 暂停 + 4 项小尾巴修复（**2026-12-18 23:12 已发布，线上 = 17g**）

1. **项目改名 `relay-hub`**：仓库代码目录 `relay-dashboard/` → `relay-hub/`、文档/测试脚本目录 `.ai-agents/relay-dashboard/` → `.ai-agents/relay-hub/`、看板标题与页头改为「`relay-hub 中转看板`」；保留入口文件名 `relay-retry-proxy.mjs`、管理端点 `/__relay_proxy*`、响应头 `x-relay-proxy*` 与远端运行目录 `D:\relay-dashboard`。
2. **前端美化、便捷操作与手机兼容**（`relay-retry-proxy.mjs`）：
   - tab 栏新增快捷按钮（立即刷新、2 次确认清熔断、立即存盘 + Toast 反馈）；「调用」与「会话」tab 增加客户端筛选条（全部/异常/兜底/已强制/有备注 + 关键词搜索，自动刷新保留筛选状态）；点击会话摘要 `code.sid` 一键复制、`#qpop` 增加「复制」按钮、会话页底部说明折行挪到 `.wrap` 外。
   - 设置弹窗改为粘性头/尾弹性布局（小屏可顺畅滚动）；New API 分组负载改为紧凑卡片网格并实时显示占比预览（含 `0` = 暂停分配），JSON 路由区增加「格式化」按钮。
   - 手机窄屏（`<= 720px`）下 `.bar` 自动折行，4 个 tab 横向不裁切，图例表 `table.ut` 与记录宽表在容器内横向滚动且首列 sticky。
3. **New API 组显式权重 `0` = 暂停分配**（`core/key-pool.mjs` + 入口）：`group_weights` 里某组写 `0` 时，该组保留在活动列表中且占比为 `0%`，不参与路由候选、不发后台 key 探测、不计入全池耗尽判断；输入框留空 / `null`（从 `group_weights` 移除）仍按默认权重 `1` 算。**部署顺序注意**：AnZhi-PC 当前运行 `17f`（把 `0` 当 `1`），需等切换至 `17g` 后再将 `keys.json` 中 `d` 组从 `disabled_groups` 移出并设置 `"group_weights": { ..., "d": 0 }`。
4. **4 项问题 / 小尾巴修复**：
   - 修复 `probeKeys` 的 `POST /v1/messages` 探测缺少 `'content-type': 'application/json'`（17a 拆分时丢失、上游返回 400 的回归，新增单测 `J12` + 在 17f 快照上复现失败并在 17g 上通过）。
   - 修复 `Install-RelayProxyTask.ps1` 里 `Get-ProxyHealth` 在 AnZhi-PC curl 8.0.1 下 `-K -` 标准输入被忽略导致健康行显示 401（改为临时 `-K` 配置文件并在 `finally` 删除）。
   - 更新 `.ai-agents/relay-hub/scripts/deploy-switch.tpl.ps1`（补括号修正 `CheckStage` 返回数组被逗号优先拆散的问题，恢复 `SYNC` 行 `core=8`）。
   - 更新 `.ai-agents/relay-hub/scripts/verify_page.mjs`、`mirror_local.mjs`、`test_live.mjs`、`guardtest.mjs`（修正 `minimax-m4` 兜底链旧预期 `[]`、`relay-hub` 标题、`group d` weight `0` / 10 把活动 key 与 `2026-12-17g`）。

**版本 / 测试 / 快照**：`BUILD = '2026-12-17g'`；`run_all.ps1` 15 个套件全部 exit=0（`routing_core` 483、`settings` 129、`recent` 125、`ajax` 44、`persist` 132、`sticky` 31、`release_routing` 319、`resources` 138、`sessions` 177、`model_switch` 113、`force` 63、`keys` 65、`perf` 53、`chain` 31、`upstreams` 全过）；`tplcheck.mjs` 26/26（`SYNC ... core=8`）；`mirror_local.mjs`（off + persist + live 55 PASS，及 default / pending / active 各 46 PASS）；`guardtest.mjs`（情形 0/2/3/4 + 修复后的情形 1 共 40 项全过）。快照 `.ai-agents/relay-hub/builds/relay-retry-proxy.2026-12-17g/`（入口 `307,566` 字节，SHA256 前 16 位 `3E6084656B14F664`）。

## 2026-12-17f：17e Review 的两个已复现问题（上游错误原样交回时的请求体 / 这个请求不再选的 key；**2026-12-18 21:12 已发布，线上 = 17f**）

> 按 `docs/2026-12-18-relay-core-routing-17f-review-fix-release-plan.md` 修 17e Review 里两个已经复现的问题。改了入口 `relay-retry-proxy.mjs` 和**一个** core 模块（`core/key-pool.mjs`），其余七个 core 模块没改（与 17e 快照的 SHA256 相同）；配置项、页面、部署模板、持久化格式、路由规则和已确认的业务策略都没动。写作时线上还是 2026-12-16h、没有动；**2026-12-18 21:12 已发布**，发布记录见 `.ai-agents\relay-dashboard\部署与回滚.md` 的 17f 一节。

1. **上游的错误原样交回、而请求体还没收完**（入口 `passThrough`）：和 `replyJson` / `passError` 一样走 `dropUpload` / `lingerClose` —— 剩下的上传只排空、不保留、不记账；这条连接是回完即关的，应答改成 keep-alive。17e 漏了这一条路（不读错误体、直接交回的那些状态，如 500 / 502 / 404）：8 MiB 的请求在错误应答开始以后，剩下的请求体还整份留着并记账；预算被别的在途请求占着时会多出一次 Buffer 拒绝，并把已经开始交回的错误应答掐断（客户端只拿到前半段 + 连接复位）；`Connection: close` 的应答头还是 close。
2. **这个请求不再选的 key（`shunned`）统一生效**（`core/key-pool.mjs` 的 `candidates` / `earliestKey` / `tryProbe` 多一个 `skip`）：17e 只在「正常选 key」那一处过滤，half-open 回探和额度错误后的 key 轮换不看它 —— 同一个请求刚说过「不再用它发送」，转头又拿它回探 / 重发。现在三处都带着这份名单；池里的 key 都被这个请求放弃过时它不回探，也不占回探的名额（`probing`、回探节奏都不动），下一条请求照常回探、恢复。

**有意识的语义变化（相对 17e）**：① 上游错误原样交回而请求体没收完 → 剩下的只排空、不记账，`Connection: close` 的连接应答改成 keep-alive（17e 的第 ② ④ 条扩大到 `passThrough` 这条路；这类请求在「最近记录」里的请求大小是应答开始前已经收到的字节数）；② half-open 回探、额度错误后的 key 轮换不选本请求放弃过的 key，全被放弃过时这个请求不回探、由下一条请求回探；③ build 号 `2026-12-17f`。O-01～O-04 继续延期。

**版本 / 测试 / 快照**：`BUILD = '2026-12-17f'`；新增 H01–H06（`test_resources.mjs` K 段 13 项、`test_release_routing.mjs` H 段 19 项）和单测 6 项（D14–D14f），每一块都先在 17e 快照上跑出 FAIL、再在修复后跑出 PASS；没有放宽断言、没有增大限制、没有删测试。最终候选的完整回归一轮（`run_all.ps1`，960 秒）：十五个套件全部 exit=0 —— chain 31、keys 65、perf 53、recent 125、ajax 44、persist 132、sessions 177 次请求、upstreams、sticky 31、force 63、settings 127、model_switch 113、release_routing 319、resources 138、routing_core 477；`tplcheck.mjs` 26/26；`mirror_local.mjs`（active + persist + live）55 PASS / 0 FAIL。 逐项证据、日志和计数见 `.ai-agents/relay-dashboard/测试套件.md` 的 17f 一节，上线 / 回滚见 `.ai-agents/relay-dashboard/部署与回滚.md` 的 17f 一节。快照 `.ai-agents/relay-dashboard/builds/relay-retry-proxy.2026-12-17f/`（入口 + `core/` 8 个 + `manifest.json`；入口 299,780 字节，SHA256 前 16 位 `ABD2A09637A133AC`）。**独立 Linux F5 实测没有做**（本机没有 Linux 环境，也没有拿到现成的结果），见计划文档第 9 节。

## 2026-12-17e：P1 修复收口（统一夜间硬约束 / 请求资源生命周期 / key 池热加载一致性 / 统一最终发送准入 / 有效应答才确认；**已随 17f 于 2026-12-18 21:12 上线**）

> 按 `docs/2026-12-18-relay-core-routing-17e-p1-fix-release-plan.md` 修 17d Review 的四项 P1 和「回探拿到 500 被当成回探成功」。改了入口 `relay-retry-proxy.mjs` 和**两个** core 模块（`core/transport.mjs`、`core/model-router.mjs`），其余六个 core 模块没改（与 17d 快照的 SHA256 相同）；八个模块的结构、配置项、页面、部署模板、持久化格式都没动。规则优先级、高峰 / 夜间默认窗口、兜底链、能力硬校验、CAS、Basic Auth 等既有决策不变。写作时线上还是 2026-12-16h，没有动、没有发布（2026-12-18 已随 17f 上线）。

1. **夜间硬约束只有一份**（`core/model-router.mjs` 的 `nightConstraint`）：时间窗、允许的 provider、宽限 / 强制截止都从**编译后的夜间规则**里取，规则评估（`ModelRouter.nightActive`）和发送前的准入复核（`ProviderRouter.checkAdmission`）不再一个看 `routing_rules`、一个看旧字段。`routing_rules` 里对夜间两条规则只认 `enabled` / `match.timeWindows` / `action` / `switch`（`forceAfterSeconds`，旧写法 `graceSeconds`；`mode`）；写了别的键、两条规则的时间窗不一样、改成两个时间窗 → 整份配置拒绝（热加载保留上一次有效的那份）。配置文件 / 命令行里**显式写了** `night_providers`、里面却没有现在就有的 provider → 启动和热加载都拒绝，夜间规则不会因为名字写错而失效（没显式写、也没有叫 `opencode` 的 provider 的老配置照旧不生效，日志里提示一次）。
2. **请求资源生命周期**（`core/transport.mjs`）：Buffer 预算的记账单在请求结束时关闭，之后 `add` 直接拒绝、不记账 —— gzip 期间客户端断开时，晚到的压缩副本不再记一笔没人放的账（以前 `buffered` 会一直停在那儿）。代理提前应答而请求体还没收完时（`StreamBody.discard`）：剩下的上传只排空、一块都不留。
3. **key 池热加载一致性**（入口 `handle`）：key 一律按稳定 `keyId` 到**此刻的那一份**池子里重新找，不认发请求那一刻的实例和下标。拿到并发槽之后、每次真正发送之前都复核：排队 / 退避 / 压缩期间池子重载过、这把 key 被删了 / 停用了 / 被别的请求熔断了 → 不再发，本地重新选一把（这个请求里不再选它）。这把 key 专属的写入（冷却、限额）只在它还在当前池子里时写；session-sticky 不变。
4. **统一最终发送准入**（`Transport.send` 的 `admitted`，`handle` 和 `forwardPlain` 共用一套判断）：所有异步准备之后、创建 HTTP request 之前同步复核 ① 客户端已取消 ② 最新的夜间硬约束 ③ 这把 key 还在池里、还可用 ④ 真实尝试次数没用完 ⑤ 重试时间预算没用完。被拒的不发、不占真实尝试次数：key 那一项是本地重新选，夜里那项是重算一次意图（每个请求最多一次），其余按现有方式收尾（夜间 503 / 并发 429 / 最后一次真实的上游错误 / 结构化 503 + Retry-After）；每被拒一次这个请求里就少一把可选的 key，不会无限重新选路。第一次正常发送仍不受总预算限制（上传 / 排队各有自己的超时），成功流的生成时间不受限。
5. **有效应答才确认**（入口 `passThrough` 的 `confirm`）：回探成功、清这把 key 的限额证据、确认会话绑定 / 恢复目标都在同一个点做 —— 非流式要 2xx 且 HTTP 完整结束，流式要一个完整、合法的 `message_start` 事件。回探拿到 HTTP 500、只有响应头、半截 SSE 都**不算**回探成功：不解除熔断、不确认绑定、不清恢复目标。
6. **提前应答 + `Connection: close`**（入口 `lingerClose`；计划外，新的回归 E04a 暴露的）：请求体还没收完就要应答、而这条连接是客户端要求「回完即关」的 → 应答改成 keep-alive 的。Node 对这类连接是应答一写完就关，客户端还在往里写时带着没读走的数据关连接 = 对端复位，这个应答可能丢（本机 Windows 实测：上传 8 MiB 的途中回 401，300 次里丢 10 次，17d 同样会丢；改成 keep-alive 以后 300 / 300 完整）。发完的由客户端自己关；发到一半不发的由 `upload_idle_timeout_ms` 断开。线上经 frpc（Go ReverseProxy）进来的连接本来就是 keep-alive，不受影响。

**有意识的语义变化（相对 17d）**：① 夜间规则的覆盖范围收紧、显式写错的 `night_providers` 被拒（见 1）；② `clearQuota`（清限额证据）从「2xx 响应头」改到「有效应答」，`count_tokens` 的 2xx 也要等 HTTP 完整结束；回探只有有效应答才算成功（见 5）；③ 代理自己的上传方式被上游拒绝（分块上传回 400 / 411 / 415、gzip 没解开回 400 / 415）时不再把那个响应当成「上游对这个请求的结论」——重发不了（次数 / 预算用完）时回 503 + Retry-After（以前把这个 400 / 411 原样交回）；④ 提前应答的连接处理（见 6）；⑤ build 号 `2026-12-17e`。`strict` 策略和 `compatible` / `aggressive` 的差异只记录、不改（O-01～O-04 继续延期）。

**版本 / 测试 / 快照**：`BUILD = '2026-12-17e'`；新增 E01–E10（`test_release_routing.mjs` G 段 49 项（含自带凭证的回探 E08b–E10b）、`test_resources.mjs` J 段 E03 / E04a / E04b / E04c 7 项）和单测 12 项（`nightConstraint`、预算关闭后不再记账），每一条都先在 17d 快照上跑出 FAIL、再在修复后跑出 PASS；F5 改成三种量法（强制 GC 后的存活堆 / ArrayBuffer 不涨 = 没有真实泄漏；不 GC 的 RSS 只用来排除「随流量线性增长」；数字进日志给 Linux 上核对），没有提高任何阈值。最终候选的完整回归一轮（`run_all.ps1`，940 秒）：十五个套件全部 exit=0 —— chain 31、keys 65、perf 53、recent 125、ajax 44、persist 132、sessions 177 次请求、upstreams、sticky 31、force 63、settings 127、model_switch 113、release_routing 300、resources 125、routing_core 471；`tplcheck.mjs` 26/26；`mirror_local.mjs`（active + persist + live）55 PASS / 0 FAIL。 逐项证据、日志和计数见 `.ai-agents/relay-dashboard/测试套件.md` 的 17e 一节，上线 / 回滚见 `.ai-agents/relay-dashboard/部署与回滚.md` 的 17e 一节。快照 `.ai-agents/relay-dashboard/builds/relay-retry-proxy.2026-12-17e/`（入口 + `core/` 8 个 + `manifest.json`；入口 297,638 字节，SHA256 前 16 位 `C0AAF539DF5DEFA5`——17f 这轮按快照的 `manifest.json` 更正，原来写的 297,432 / `C4F0FBA8B7CCBA5A` 和入库的快照对不上）。

## 2026-12-17d：上线阻断项最小修复（并发槽所有权 / 有效应答才确认绑定 / 真实尝试次数；**已随 17f 于 2026-12-18 21:12 上线**）

> 按 `docs/2026-12-18-relay-core-routing-17d-fast-release-plan.md` 只修三个 P1 发布阻断项（R-01～R-03），**只改入口 `relay-retry-proxy.mjs`，八个 core 模块一个字节都没变**（17c / 17d 快照里 core 的 SHA256 相同）；配置项、页面、部署模板、持久化格式都没动。规则优先级、高峰 / 夜间窗口、兜底链、能力硬校验、CAS、Basic Auth 等既有决策不变。写作时线上还是 2026-12-16h，没有动、没有发布（2026-12-18 已随 17f 上线）。

1. **R-01 非 Anthropic 请求的并发槽所有权**（`forwardPlain`）：只有 `transport.acquire` 正常返回（真的占到槽位）之后才 `release`；排队满 / 排队超时 / 排队时客户端断开都没有占到槽位，不再把别人正在用的槽位放掉、把排队中的请求提前放进去 —— 在途计数不会变负，FIFO 不乱。透传期间仍由 `passThrough` 持槽到响应结束（17c 的 P1-01 不变）。
2. **R-02 只有有效应答才确认会话绑定 / 恢复目标**（`passThrough`）：非流式要等 HTTP 完整结束（`res.complete`，而且此前没有 abort / error / 客户端先断开）；流式要等到一个被空行完整结束、`data` 能解析成 JSON 且 `type = message_start`、`message` 是对象的完整事件（`sseDecoder` 在 end / error 时补 flush 出来的半截事件不算）。只收到 2xx 响应头不算：之后断流 / 出错 / 客户端断开的，实际绑定、gen、恢复目标保持原样，也不重放。有效的 `message_start` 仍然立刻确认（不用等 `message_stop`），它之后断流不回滚；`count_tokens` 和非 Anthropic 请求本来没有绑定回调，行为不变。
3. **R-03 真实上游尝试次数与本地路由动作分开**（`handle`）：重试预算只数真正发出去的上游请求（`sends`）；排队、跳过候选、换 key、发送前被夜间准入拒绝都不占次数（去掉旧的外层循环计数和 `attempt--` 特例）。重算 / 重试之后每次再发之前都再看一眼总预算（超了回结构化 503 + Retry-After，零新增上游请求）。并发限流的"给下一层留至少 1 次尝试 + 10 秒"改按剩余真实次数判断：剩余 ≥ 2 才再退避一次试本层，只剩 1 次直接让给下一层。`reroute` 每请求仍最多一次、`t0` 不重置、最后一步的同步 `admitted` 仍然有效。
4. **延期（记录，不影响上线）**：O-01 `forwardPlain` 最终 429 的标记统一与历史错误选择；O-02 `tr.sentAt` 回滚与性能指标精度；O-03 新渠道 / 同模型跨 provider 能力校验 / 分时计费；O-04 真实模型兼容矩阵、真实跨昼夜、24h 压测、旧版迁移演练、UI。

**版本 / 测试 / 快照**：`BUILD = '2026-12-17d'`；新增 D01–D06（`test_resources.mjs` I 段 20 项、`test_release_routing.mjs` F 段 41 项），十五个套件最终全 exit=0（`test_recent.ps1` 首轮有 4 项 FAIL，原因是脚本里 4 处写死的旧版本号，改脚本后单独重跑 125 / 0；产品代码两轮之间没变）；逐项证据、日志和计数见 `.ai-agents/relay-dashboard/测试套件.md` 的 17d 一节，上线 / 回滚见 `.ai-agents/relay-dashboard/部署与回滚.md` 的 17d 一节。快照 `.ai-agents/relay-dashboard/builds/relay-retry-proxy.2026-12-17d/`（入口 + `core/` 8 个 + `manifest.json`；入口 283,402 字节，SHA256 前 16 位 `22A15BBFA0662BC1`）。

## 2026-12-17c：最小发布收口（并发槽生命周期 / 发送前夜间准入 / 并发 403 归一 / 宽限按实际绑定 / 恢复目标与来源分离；**已随 17f 于 2026-12-18 21:12 上线**）

> 在 17b 上只修 `docs/2026-12-17-relay-core-routing-17c-minimal-release-plan.md` 的 P1-01～P1-05，**结构、依赖、页面、核心模块数量都不变**；没有扩大重构，也没有做真实模型能力专项验证。写作时线上还是 2026-12-16h，没有动、没有发布（2026-12-18 已随 17f 上线）。

1. **P1-01 正常响应不再提前释放并发槽**：非流式 / SSE 正常透传时 `passThrough` 持有已取得的槽位（`active` / `transport.release`）到上游响应 `end` / `error` 或客户端断开 / abort 为止（幂等 `finish()`）；`forwardPlain` 同样不提前释放。`max_concurrent=1` 时 A 已回 SSE header / `message_start` 但 `message_stop` 未到，B 继续排队、上游收到的 B 请求数 = 0；慢非流式响应也持槽。
2. **P1-02 真正发送前的同步夜间准入**：`core/transport.mjs` 的 `send` 增加内部可选 `admitted` 回调，在最后一次 `await`（完整请求体准备 / 异步 gzip / `StreamBody.full` 降级）之后、创建上游 `request` 之前**同步**调用；入口传入 `ProviderRouter.checkAdmission({ providerId, logicalModel }, graceBinding(), Date.now())`（读最新快照）。拒绝抛 `TransportError('admission-denied')`，不创建 socket / 请求、不创建上游请求、不计上游尝试次数，并释放本次槽位 / 探测 / active；客户端尚未收到输出时最多按最新时刻重算一次意图（有预算则改发 OpenCode，预算已耗尽则明确 503，不重试）。`forwardPlain` 在每次真正发送前（含排队、403 退避之后）也检查准入，跨 23:00 一律回夜间 503 + `Retry-After`，不改造成 Anthropic 请求。
3. **P1-03 并发限流不泄漏原始 403**：复用 `classifyError` 的 `concurrent` 分类，把最终透传路径（giveUp、缓存 / 历史错误、`upstream-aborted` 使用 `lastErr`、`forwardPlain`）的 **403 + concurrent** 统一归一为 `429 rate_limit_error`，保留 `retry-after: final_retry_after_s` 并带 `x-relay-proxy: concurrent-limit-exhausted`。真正的 403 鉴权保持 403；后续候选返回其他错误时按最后真实有效错误处理；并发限流不记熔断 / 额度耗尽。
4. **P1-04 夜间宽限以实际 Session 绑定为准**：`evaluate` 取同一 `requested` 的最后确认实际绑定 `actualBinding`（model / provider / trusted / since），不再用 `bindingOf(day.model)`；同 Session 的其他 `requested` 不借用宽限，窗口前未绑 / 非可信绑定 / 新会话没有宽限，安全点立即切，23:05:00 整无宽限；入口 `graceBinding` 用同一绑定语义和最新快照复核。
5. **P1-05 恢复目标与实际绑定 / 历史来源分离**：`actualBinding` / `fromModel` / `currentModel` 始终是当前 `requested` 最后一次已确认的实际应答；`SessionStore` 用绑定上的可选字段 `restore` 保存恢复目标（按 `requested` 隔离；旧绑定迁移时保留原 `by/want`，夜间新建非 Flash 会话按白天意图记目标且 `trusted/confirmed=false`；无模型 / provider 变化不产生记录），删除了旧的 `nightMigrated` / 入口发送前 `restoreNight`。只有实际目标成功确认（沿用 generation CAS）才清除恢复记录；4xx/5xx、发送前拒绝、连接失败、工具循环中的跨模型拒绝都保留实际绑定和恢复目标；SSE 在首个 `message_start` 后提交绑定 / 恢复；`count_tokens` 只读当前绑定 / 意图，不确认也不消耗恢复记录；跨模型恢复仍用真实 `fromModel/provider` 与目标能力做硬校验（不借用 `forcedByDeadline`）。状态文件仍为 v2，绑定数组在存在恢复目标时追加可选的第九项 `[model, providerId, keyTail, group, since, by, want, trusted(0/1), confirmed(0/1)]`，会话对象不再写顶层 `night` 字段；不做旧版状态迁移专项。

**版本 / 测试 / 快照**

- `BUILD = '2026-12-17c'`；C01–C14 Mock 回归落地见 `.ai-agents/relay-dashboard/测试套件.md` 的 17c 一节（`release_routing` 210、`resources` 96、`model_switch` 113、`routing_core` 459、`persist` 132 等，十五套件全 exit=0）。
- 快照 `.ai-agents/relay-dashboard/builds/relay-retry-proxy.2026-12-17c/`（入口 + `core/` 8 个 + `manifest.json` 共 9 个源码文件；入口 277,567 字节，SHA256 前 16 位 `EBC4A2ED5328B534`）；`tplcheck.mjs` 26/26；`mirror_local.mjs` 四变体（off / default / pending / active，带 persist + live）各 55 PASS。
- 生产配置核对与上线步骤见 `.ai-agents/relay-dashboard/部署与回滚.md` 的 17c 一节；本轮没有读取或修改线上配置 / 进程。

## 2026-12-17b：路由收口（统一优先级 / 迁移策略 / 双向兜底 / 并发退避；**已随 17f 于 2026-12-18 21:12 上线**）

> 在 17a（和 16h）的基础上只收口路由合同，**八个 core 模块和目录结构不变**，没有新依赖、没有新页面。方案与验收矩阵见 `docs/2026-12-17-relay-core-routing-release-plan.md`。和 17a 那一节说法不一样的地方（§13 强制与分流的先后、含 `minimax-m4` 的兜底链样例、高峰 GLM 限额的退路）**以本节为准**。线上仍是 2026-12-16h，没有动；真实昼夜切换 / 真实模型能力（R18 等）按计划暂缓，Mock 通过只说明路由和协议结构转发是对的。

**规则优先级（全部在 `routing_rules` 一张表里，大的先）**

| phase | rule id | priority | 作用 |
|---|---|---:|---|
| constraint | `night-limit` | 1000 | 北京时间夜间只允许 `night_providers`（默认 opencode） |
| intent | `night-switch` | 1000 | 夜间改发夜间模型（默认 `deepseek-v4.1-flash`） |
| intent | `weekday-peak` | 900 | 高峰期（工作日 09:00–12:00、14:00–18:00）把符合条件的 Flash 会话切到 GLM-5.4 |
| intent | `manual-force` | 800 | 手动指定（「会话」tab 的下拉框）；非更高优先级规则接管时保持 |
| intent | `existing-binding` | 700 | 已有绑定（同一个会话接着用上次应答的模型） |
| intent | `requested-model` | 0 | 客户端请求的模型 |
| fallback | `same-model-failover` | 900 | 同模型换 key / provider |
| fallback | `configured-model-chain` | 700 | 配置 `fallbacks` 的直接候选 |

- **手动指定和高峰分流的先后**：高峰规则（900）只在会话**确实满足它的条件**时（新会话没有 assistant 回合；或既有绑定空闲满 `switch.idleMinutes` 且在安全点；或刚从兜底模型回来）排在手动指定（800）前面；其余时候手动指定照常生效（出高峰也照常）。手动指定的记录不会因为被高峰压过而丢。夜间（1000）始终最高。这一条按计划 §3.1 / §10.4 的"高峰次优先级"解释。
- **规则的 `switch` 统一成 `{ mode, idleMinutes, forceAfterSeconds }`**（`core/model-router.mjs` 的 `evaluateSwitchPolicy`，纯函数，时钟 / 会话状态由调用方传入）：
  - `mode`：`prefer-safe`（只在安全点切，越过不了任何门槛）或 `force`（到了强制截止就连"等安全点 / 工具循环没验证过"也越过，硬能力照查）。
  - `idleMinutes`：整数 0 ~ 1440（默认 0）。只管已有绑定的会话要**空闲满多久**才主动迁（从最后一次请求结束算起，在途不算；等于即满足；新会话不等）。旧的 `claude_session_idle_minutes` 现在编译成 `weekday-peak` 的 `switch.idleMinutes`，不再有独立的 10 分钟常量。
  - `forceAfterSeconds`：整数 0 ~ 600 或 `null`（默认 `null`，永不强制）。从规则时间窗"这一轮"的起点（`windowStart`）算，同一条规则的会话共用一个截止，**不随请求 / 会话重置**；只能写在带时间窗、`mode: "force"` 的规则上。旧的 `night_switch_grace_seconds` / `switch.graceSeconds` 就是夜间规则的这一项。
  - 夜间两条规则（`night-limit` / `night-switch`）必须带时间窗、`mode: "force"`、`forceAfterSeconds` 是 0 ~ 600 的整数；`routing_rules` 里改哪一条都行，两条写得不一样或写成 `null` = 配置冲突，拒绝保存（不会半生效）。
  - 内置高峰规则：`{ mode: "prefer-safe", idleMinutes: 10, forceAfterSeconds: null }`；夜间：`{ mode: "force", idleMinutes: 0, forceAfterSeconds: 300 }`。健康检查 / JSON 的 `routing.rules[].switch` 就是这个形状。
  - 以后加"什么时段、哪些会话、等多久再强制"的规则只改配置（`routing_rules` 加一条或覆盖内置 id）。
- **高峰分流**（和 17a 的判定一致，优先级改了）：工作日 09:00–12:00、14:00–18:00，新的 DeepSeek Flash 会话直接 GLM-5.4；已有 Flash 会话空闲满 10 分钟并且到了安全点，下一条请求才迁；在途的、工具循环没结束的保持原模型等安全点（不强制）；GLM 成功接管后绑定保持，高峰结束也不切回。**GLM 额度耗尽不再退回 Flash**：`peak-glm-exhausted` 停用，GLM 额度耗尽走配置里给 `glm-5.4` 写的普通兜底链（推荐的 `glm-5.4 → kimi-k3`），和直接请求 GLM 一样；`fallback_error_pattern` 命中才按额度类错误处理（推荐把 `1308` 这类 GLM 额度报文写进去，见下"发布前配置核对"）。
- **双向兜底链**：`fallbacks` 的每一项是有序、有限的**直接候选**（不再要求"不能成环"）；`glm-5.4 → kimi-k3` 和 `kimi-k3 → glm-5.4` 可以同时写。校验每条列表：非空、不指向自己、归一化后不重复（`glm-5.4` 和 `glm-5.4[1m]` 算重复）。一次请求里**每个模型最多走一遍**（不会 A → B → A），候选按意图模型选、去重；手动强制仍按链成员推导候选（不重复）。
- **403 并发限流 + 兜底**：退避按原序列（3/6/12/24/30 秒，默认累计 75 秒），但后面还有能用的下一层候选时，给下一层留至少 1 次尝试和 **10 秒**预算（`NEXT_RESERVE_MS`）——再等一次就要吃掉这份预留、或退避序列等完了，就直接放下这一层换下一层；没有下一层照旧等完整个序列再回 429。并发限流不记熔断、不算额度耗尽。
- **夜间截止（`forcedByDeadline`）**：宽限期内优先在安全点切；过了截止（默认 23:05）即使会话还在工具循环里也**强制尝试**改发 OpenCode，不再因为"中途切换没验证过"只等安全点。越过的只有"等安全点 / 工具循环没验证过"两道门槛，**硬校验照旧**（目标能力未知、超上下文 / 输出上限、缺视觉 / 工具、`mcp_tool_use`、thinking 关不掉 → 明确 400，不删改历史）。截止落在排队 / 退避 / 换 key 中间的请求，拿到发送机会时复核准入不通过 → 用当前时刻重算一次意图（每个请求最多一次）；已经在输出的 SSE 不打断、不重放。截止后的新请求、重试、count_tokens、后台探测一律不打 New API。夜间目标不可用照旧回明确错误，不逃回 New API。
- **兜底层激活 / 跳过**：兜底那一层过不了激活条件（`match.failureKinds`：如只在额度耗尽后才用）或跨模型硬校验时整层跳过，不再被当成"回探"打一遍（17a 的漏洞）。
- **推荐的线上有效配置**（计划 §6.1；只列路由相关字段，不动 Key / 上游）：

  ```json
  {
    "claude_session_routing": true,
    "claude_session_idle_minutes": 10,
    "night_opencode_enabled": true,
    "night_opencode_from": "23:00",
    "night_opencode_to": "08:59",
    "night_switch_grace_seconds": 300,
    "night_model": "deepseek-v4.1-flash",
    "night_providers": ["opencode"],
    "fallbacks": {
      "glm-5.4": ["kimi-k3"],
      "kimi-k3": ["glm-5.4"],
      "minimax-m3.1-flash": ["glm-5.3-flash"]
    },
    "retry_waits_ms": [3000, 6000, 12000, 24000, 30000],
    "retry_budget_ms": 120000,
    "max_attempts": 12
  }
  ```

  - 删掉 `fallbacks.minimax-m4`（旧链 `minimax-m4 → glm-5.4 → kimi-k3`）；M4 本身仍可直接请求、正常换 key（`minimax-m4` 不进入任何链）。
  - `fallback_error_pattern` 要覆盖 GLM 的额度类 429（例如含 `1308`；默认只有 `2056|Token Plan|使用上限|公平使用`）。17b 起 GLM 的额度错误算不算"可兜底"只看这一项，不再有"高峰分流的 GLM 特殊认 1308"的分支。
  - 线上配置没有在本轮读取；发布前按上面清单和 `.ai-agents/relay-dashboard/部署与回滚.md` 的 17b 一节核对实际值（不打印 Key / 口令）。
  - **规则生效后的实际路由关系**（单次请求的最大模型候选顺序）：M4 → M4；GLM-5.4 → GLM-5.4 → Kimi-K3；Kimi-K3 → Kimi-K3 → GLM-5.4；MiniMax M3.1 Flash → MiniMax M3.1 Flash → GLM-5.3 Flash；高峰分流的 Flash → GLM-5.4 → Kimi-K3；夜间 → OpenCode 的 DeepSeek V4.1 Flash。

**测试与脚本**

- 新套件 `test_release_routing.mjs`（176 项，收口计划 §8 的 M01–M34 矩阵；见 `.ai-agents/relay-dashboard/测试套件.md`）；`run_all.ps1` 现在十五个套件全过：chain 31、keys 65、perf 53、recent 125、ajax 44、persist 132、sessions 177 次请求、upstreams、sticky 31、force 63、settings 127、model_switch 102、release_routing 176、resources 78、routing_core 439。`tplcheck.mjs` 26/26；`mirror_local.mjs` 四个变体（off / default / pending / active，带 persist + live）各 55 PASS（verify_page 46 + test_live 8 + 合计行）。
- 新快照 `.ai-agents/relay-dashboard/builds/relay-retry-proxy.2026-12-17b/`（入口 + `core/` 8 个 + `manifest.json`，SHA256 清单核对一致；入口 SHA256 前 16 位 `0FC6BDF1B38B5CC4`，271,998 字节）；17a 的快照原样保留。

## 2026-12-17a：核心模块拆分、统一规则表、夜间硬约束、管理端点统一口令（**已随 17f 于 2026-12-18 21:12 上线**）

> 这一节的改动**还没发布**，线上仍是 2026-12-16h（单文件）。拆分方案与验收见 `docs/2026-12-17-relay-claude-routing-plan.md`；回滚 / 切换步骤见 `.ai-agents/relay-dashboard/部署与回滚.md`。

**组成**

- 入口 `relay-retry-proxy.mjs`（Composition Root：读配置、组装模块、HTTP 服务、管理端点、看板）+ `core/` 下八个原生 ESM 模块（零依赖）：`model-router`（能力注册表、规则编译与评估、跨模型校验、历史检查）、`provider-router`（候选展开、失败分类后的下一候选、各类准入检查）、`key-pool`（稳定 key ID、session-sticky / sticky、半开探测、熔断）、`session-store`（会话状态、绑定、generation CAS、备注）、`provider-adapter`（Anthropic 请求 / SSE 解析、换 model、错误分类、usage 归一）、`transport`（连接池、gzip、排队与缓冲预算、流式收 / 发、小请求）、`config-store`（默认值只有这一份、校验、热加载、串行原子写）、`telemetry`（attempt / usage / 会话聚合、Float64 环形窗口、快照恢复）。
- 一份 build = 入口 + `core\*.mjs`（按文件名排序）；清单 / 复制 / 核对用 `scripts/lib/relay-build.mjs`（`buildFiles` / `copyBuild` / `buildManifest` / `manifestDoc` / `verifyBuild`），PowerShell 侧是 `lib/relay-build.ps1`（同一规则）。新 build 的完整快照（入口 + `core\` + `manifest.json` 里的 SHA256）在 `.ai-agents/relay-dashboard/builds/relay-retry-proxy.2026-12-17a\`，用 `node .ai-agents/relay-dashboard/scripts/snapshot_build.mjs` 生成 / 核对。发布时暂存成 `relay-retry-proxy.mjs.new` + `core.new\` + `manifest.new.json`（入口和 core 必须同一个版本；禁止新入口搭旧 core）；旧的单文件 16h 快照原样保留，可以直接回滚。

**统一路由规则与跨模型切换**

- 所有"什么时候、对哪些会话、用哪个模型、允许哪些 provider、失败后怎么兜底"收口为 `routing_rules`（`{ id, enabled, priority, phase, match, action, switch }`；phase = constraint / intent / fallback；match 支持 logicalModels、requestedAliases、originalProviderIds、weekday、timeWindows、sessionState、forcePresent、idleMinutes、failureKinds；action 支持 restrictProviders、preferModel、keepBinding、useForcedModel、useRequestedModel、appendFallback）。内置规则（`night-limit` / `night-switch` / `manual-force` / `existing-binding` / `weekday-peak` / `requested-model` / `same-model-failover` / `peak-glm-exhausted`）由现有字段（`night_opencode_*`、`claude_session_*`、`fallbacks`、`model_upstreams` 等）各编译一次；配置里的 `routing_rules` 按 id 覆盖内置规则（不能删除，`requested-model` 不能停用）或新增规则。时间统一北京时间、半开区间、可跨零点；旧写法 `to: "08:59"` 归一成不含 09:00 的 `to`（`toExclusive: "09:00"`）。
- 跨模型策略 `model_switch_policy`（默认 `aggressive`；`strict` / `compatible` / `aggressive`，设置对话框里可选）：硬校验任何模式都会做——目标能力未知、超上下文 / 输出上限、缺视觉 / 工具、`mcp_tool_use` 历史目标不认、thinking 关不掉 → 不切（不静默删历史，返回明确错误）。**安全点**由真实遍历 `messages` / content blocks 判断（最后一轮结束、最后一条是用户的新输入；工具循环中不是安全点）。安全点上的跨模型切不受"循环中"限制；**工具循环中**（mid-loop）只有验证过的目标才能切（`history_compat_group` 相同，或 aggressive 且 `midloop_verified: true`），否则拒绝 / 等到下一个安全点。能力表初始只按官方文档填了 6 个模型的硬数字，`history_compat_group` / `midloop_verified` / `count_tokens` / `mcp_tool_use_history` 全是未知 —— 详见 `.ai-agents/relay-dashboard/模型能力核验.md`（怎么覆盖、怎么实测）。
- 空闲多久不再是跨模型的理由（只影响会话状态和时段分流）；不同逻辑模型的绑定互不串。

**夜间硬规则（默认开，23:00–08:59 北京时间）**

- 时段内**一个 New API 请求都不发**：含重试、`count_tokens`、排队后出队、后台 key 探测、`emergency` 路径；已经在途的 SSE 响应照常结束。宽限 `night_switch_grace_seconds`（默认 300，0 ~ 600，设置里能改）只给"时段开始前就真实绑在 New API 上的已授权会话"完成当前这一轮；宽限结束（默认 23:05）后一个也不发。夜间目标不可用时回标准 503（`Relay-After` = 距时段结束或 `final_retry_after_s`）；重试跨过截止时也是标准 503，不会把截止前的上游错误重放给客户端。
- 夜间目标 `night_model`（默认 `deepseek-v4.1-flash`）/ `night_providers`（默认 `["opencode"]`）可配；没有叫 `opencode` 的模型上游或 `night_opencode_enabled: false` 时规则不生效（`night.enabled=false`）。原来"夜间直接换 model 发 OpenCode"的 if 已从 `handle` 删除，现在走 `night-limit` + `night-switch` 两条规则 + `checkAdmission`。
- `emergencyForward` 已删除：路由 / 池子自身出意外回标准 502 / 503，不再旁路转发。

**Key 池、会话、重试与资源**

- `key_pick` 默认 `session-sticky`：一个会话（× 模型 × provider）盯住第一次用到的那把 key；被限流 / 熔断后换下一把并记住；旧写法的 `random` 已停用——按 `session-sticky` 处理并在日志提示一次（配置里去掉这一项就不再提示），`sticky`（组盯住一个 key 用满 `key_hold_seconds`）保留 —— 2026-12-22a 起 `sticky` 下不认会话绑定，带会话的请求到点照换（见上面 22a 一节）。key 有稳定 ID（下标变了、热加载了仍然认得同一把），热加载保留仍存在的 key 的冷却；`POST ?reset=1` 才清熔断（热加载不再顺带清）。半开探测同一时刻只放一个。
- 会话路由状态和"最近记录"脱钩：`session_max`（默认 100，`2026-12-22b` 起，此前 10000）、`session_ttl_minutes`（默认 4320）；`recent_page_count` 只管看板和最近记录条数。被强制的会话不被上限淘汰。
- 内部重试统一预算：`max_attempts`（默认 12）、`retry_budget_ms`（默认 120000，从第一次尝试算起）、`retry_jitter`（默认 0，0 ~ 0.5）；SSE 已经输出后不再重放；所有槽位 / 缓冲在 finally 里释放。所有候选都在熔断时不再"强制试最后一级"。
- 资源上限：`max_request_bytes`（默认 64 MiB，超了由代理本地回 413 `request_too_large`）、`max_buffered_bytes`（默认 512 MiB，全局留住的请求体 / 改写副本 / gzip 副本）、`max_queued`（默认 128，每上游队列）、`queue_timeout_ms`（默认 120000）、`upload_idle_timeout_ms`（默认 120000，只管上传阶段，不管 SSE）；超时 / 满队列 / 预算不足回 503 + `Retry-After`、上传不动的回 408；错误响应缓冲 64 KiB 封顶，不缓存整份请求体做错误回放。16h 的 `Connection: close` 丢 413 的问题已改：先 `drainRest` 丢掉剩余上传、连接保持可用。**上游返回的 `/v1/messages` 413 与本地 413 不同**：自 `2027-01-01a` 起改回 `400 prompt is too long` 触发客户端自动压缩（见顶部 `2027-01-01a` 一节）。

**管理端点（health / recent / settings / force / note / save / reset）**

- **一律 Basic Auth**（`recent_page_user` + `recent_page_pass_sha256` = sha256("用户名:口令")），没有"本机直连不用口令"，也不信 Host 头；没配口令 = 403 关闭；不认识的 `/__relay_proxy*` 路径 = 404（管理路径绝不转发给上游）；凭证错误 = 401 + `WWW-Authenticate`。
- **改变状态的动作只认 POST**（必须带 `?force=1` / `?note=1` / `?settings=1` / `?save=1` / `?reset=1` 之一）：`POST ?save=1`（立刻落盘，200 / 409 没开或没东西可存 / 500 写失败）、`POST ?reset=1`（清空熔断，回 `{ ok, cleared }`）、force / note / settings 照旧要求 `application/json`（否则 415）。**GET `?save=1` / `?reset=1` → 405**（`Allow: POST`，JSON `{ ok:false, error }`）。
- 健康检查 / JSON / 设置多了这些字段：`policy`、`routing`（`{ policy, idleMinutes, rules[], chains, capabilities[] }`，直接消费 ModelRouter 的结果）、`sessions`、`resources`（传输层计数与预算）、`limits`、`retry`、`tele`、`config`（配置文件热加载状态 `{ file, state, error, reloads }`）；JSON 还有 `sessionsMax`、`sessionTtlMinutes`。`night`（JSON / 健康检查 / 设置三处同一份）多了 `graceSeconds` 和 `policy`：`{ enabled, from, to, active, model, upstream, graceSeconds, policy }`。设置只读视图 12 项（多了 `policy`、`config`）；`pool.pick` 是 `session-sticky` 或 `sticky`（设置里选 `random` 会被拒 400）。
- 设置保存的"路由配置"白名单 `ROUTING_KEYS` 扩到 26 项：原来的 9 项 + `model_providers`、`model_switch_policy`、`night_switch_grace_seconds`、`night_model`、`night_providers`、`routing_rules`、`model_capabilities`、`session_max`、`session_ttl_minutes`、`max_request_bytes`、`max_buffered_bytes`、`max_queued`、`queue_timeout_ms`、`upload_idle_timeout_ms`、`retry_budget_ms`、`max_attempts`、`retry_jitter`。设置里的 `night` 也接受 `graceSeconds`。
- 配置新增项（默认值只在 `core/config-store.mjs` 的 `DEFAULTS` 里一份）：`night_switch_grace_seconds` 300、`night_model` "deepseek-v4.1-flash"、`night_providers` ["opencode"]、`model_switch_policy` "aggressive"、`session_max` 10000、`session_ttl_minutes` 4320、`max_request_bytes` 64 MiB、`max_buffered_bytes` 512 MiB、`max_queued` 128、`queue_timeout_ms` 120000、`upload_idle_timeout_ms` 120000、`retry_budget_ms` 120000、`max_attempts` 12、`retry_jitter` 0、`fallback_force`（内部联调钩子，默认空）。旧配置照常能用；`key_pick: "random"` 会提示一次并按 `session-sticky` 处理。

**统计与落盘（状态文件 v2）**

- 新 `core/telemetry.mjs`：token / 用量用 Float64 环形窗口（单槽 3,000,000,000 token 不溢出）、attempt 级结果（成功 / 不完整 / 失败 / 协议错误）、按模型和按组聚合；快照不含 key、请求体或原始会话 ID。
- 状态文件 `v: 2`（多了会话绑定、模型能力相关的会话元数据、`tele` 的 attempt/metrics 等）；**16h 写的 v1 照样读**（下一次保存写成 v2），16h 以前的"页面 JSON 种子"也照样能导入。回滚到 16h 前先备份状态文件（16h 不认 v2）；部署脚本切换前照旧先 `POST ?save=1`。
- 看板 / JSON / 设置只消费共享结果（`routingInfo()`、`nightInfo()`、`tele.view()`、`config.status()`），不再自己重复算规则。

**测试与脚本**

- 新套件 `test_routing_core.mjs`（388 项：八个模块单测 + 结构 / 依赖 / 构建清单 / 16h 旧 build 冒烟）、`test_model_switch.mjs`（98 项：夜间硬规则 / 宽限 / 截止后不打主站 / 三种模式 / 硬校验 / 绑定隔离 / 第三个 mock provider / SessionStore 上限 / 探测 / CAS）、`test_resources.mjs`（78 项：请求体上限 / 缓冲预算 / 队列 / 超时 / 重试预算 / 熔断期间不打上游）；共用夹具 `scripts/lib/relay-test-kit.mjs`（假时钟、假上游、管理口令、复制 build 都从这里来）。`run_all.ps1` 已包含这三套。
- 部署链：`deploy-rehearsal.tpl.ps1` / `deploy-switch.tpl.ps1` 会核对 `manifest.new.json`（入口 + core.new 文件清单和 SHA256，单文件旧 build 走 legacy），管理 curl 全部带 `-u`，存盘用 `POST ?save=1`（旧 build 自动退回 GET）；`tplcheck.mjs` 26 项（对本机副本用 PowerShell 5.1 经 stdin 实跑两个模板）、`mirror_local.mjs` 四个变体各 46 项 + `test_live.mjs` 8 项、`verify_page.mjs`、`preview_setup.ps1` / `preview_gen.mjs` / `preview_shot.ps1`、`Install-RelayProxyTask.ps1`（健康检查带口令）、`relay-retry-proxy.bat`（不变：相对路径跑同目录的入口，自动找到 `core\`）都已跟到多文件 build 和统一口令。

## 看板改名、设置对话框、夜间规则、会话备注（2026-12-16h，2026-12-16 23:44 已发布）

16h 在 16g 的基础上做的，发布时 16g 的内容一起上线；发布时线上是 16h（2026-12-16 23:44 上线；发布时正在夜间规则时段内，切换完立刻生效）；**2026-12-18 21:12 起线上是 17f**。

- **页面改名**：标题和页头叫「**relay-dashboard 中转看板**」（只是显示的名字——网址、响应头 `x-relay-proxy`、脚本和配置的文件名、口令都没动）。页头「刷新于」后面写明「每 N 秒自动刷新」。
- **自动刷新间隔**默认从 5 秒改成 **10 秒**（配置 `recent_refresh_s`，3 ~ 300，热加载）。在「设置」里改了以后，已经开着的页面不用重新打开，下一次取数就按新的间隔。
- **「设置」按钮**（tab 栏右边）打开一个对话框；「保存」后立刻生效、不用重启代理（只有「模型上游」那一项例外，要重启）。「还原」把表单恢复成代理里现在的值；Esc、点 `×` 或点卡片外面的遮罩关闭。

  | 对话框里的一块 | 改的是 | 说明 |
  |---|---|---|
  | 页面：自动刷新间隔 | `recent_refresh_s` | 3 ~ 300 秒 |
  | 夜间规则：开关、从 / 到 | `night_opencode_enabled`、`night_opencode_from`、`night_opencode_to` | 见下面「夜间规则」 |
  | 会话：按时段分流、允许给会话强制模型、空闲分钟数 | `claude_session_routing`、`claude_session_force`、`claude_session_idle_minutes` | |
  | New API 分组里的 key：组内选 key 的策略、最小时长 | `key_pick`（随机 = `random`，最小时长 = `sticky`）、`key_hold_seconds` | |
  | New API 各分组的负载：每个组一个权重 | key 池文件 `keys.json` 的 `group_weights` | 填 0 或留空 = 不单设（按 1 算）。保存时**只改写文件里的这一项**：key、`allow`、停用的组、注释一字不动（写之前读回来核对），马上生效——直接换进正在用的池子，不重新加载，熔断和 sticky 盯住的 key 都不清。停用的组（d）这里改不了 |
  | 路由配置（JSON 文本域） | `fallbacks`、`fallback_error_pattern`、`fallback_cooldown_ms`、`fallback_probe_ms`、`retry_waits_ms`、`key_probes_per_level`、`key_probe_budget_ms`、`key_error_pattern`、`model_upstreams` | 文本域里是这几项现在在配置文件里的 JSON。只认这几项；某一项写 `null` = 删掉它、回到默认值。保存时整份校验——热加载会查的那几项、重启以后起不起得来、兜底链不能跨上游、`glm-5.4` 不能离开主站——不通过就不写入，原因写在对话框底栏 |

  - 保存 = 合并进配置文件里**现有的内容**（别的项和注释项原样留着，新项加在最后；值和默认值一样、文件里又没写的，不往文件里写）→ 校验 → 写文件（先写 `.tmp` 再改名）→ 立刻热加载；热加载没通过就把原来的文件写回去。口令的哈希、监听端口、日志 / 落盘文件的路径不在对话框里，页面既看不到也改不了。日志里每次保存记一行。
  - 接口（口令和看页面是同一套）：`GET /__dashboard?settings=1` 是对话框里的那一份数据（没有 key、没有口令的哈希）；`POST` 同一个网址、JSON：`{ "refreshS": 10, "night": { "enabled": true, "from": "23:00", "to": "08:59" }, "session": { "routing": true, "force": true, "idleMinutes": 10 }, "pool": { "pick": "sticky", "holdSeconds": 300 }, "groups": { "weights": { "a": 2, "b": 4 } }, "routing": { "fallbacks": { … } } }`，每一块都可以只带一部分。回 `{ ok, changed: [真正改了的项], restart: [], settings: { … } }`；校验不过 `400`（原因在 `error` 里）、不是 JSON `415`、没带口令 `401`。
  - 配置文件和 key 池文件都在 Syncthing 的同步目录里：页面上保存以后，另一台机器上那一份约 1 分钟后跟着变（正常的同步，不用管）。
- **夜间规则**（默认开）：配置 `night_opencode_enabled`、`night_opencode_from` / `night_opencode_to`（默认 `"23:00"` / `"08:59"`），都热加载。
  - 时段：默认 **23:00 – 08:59**，按北京时间算（和会话分流的口径一样，不看机器的时区），"到"那一分钟算在内；"从"晚于"到"就是跨零点，两头相同 = 全天。
  - 时段内**不调用 New API**：按模型本来要发 New API 的请求（没配专用上游的：`glm-5.4`、`kimi-k3`、`minimax-m4` 这些）改发 OpenCode——OpenCode 配了同名模型的原样发（那本来就走它），没配的把请求体里的 `model` 换成 OpenCode 配置里的第一个模型（现在是 `deepseek-v4.1-flash`：OpenCode 没有 glm / kimi）。本来就走 OpenCode 的请求（Flash）不受影响。`count_tokens` 也一样。
  - 优先级：**夜间规则 > 强制模型 > 按时段分流**。后两样管的是"走 New API 的哪个模型"，时段内都不生效（「调用」tab 的说明里写「glm-5.4 → deepseek-v4.1-flash（夜间规则，强制暂不生效）」）；时段过了，会话的绑定和强制原样接着用。
  - 两种情况直接回 `503`、不转发（报文里写明是夜间规则）：① 客户端的凭证不在许可名单里（`keys` ∪ `allow`）——OpenCode 的令牌是代理自己的，不拿去给别人用；② 不是 Anthropic 格式的请求（`/v1/messages`、`/v1/messages/count_tokens` 以外的，比如 `GET /v1/models`、`/v1/chat/completions`）。
  - 时段内也不去问 New API 每个 key 的中转分组和模型清单（「分组负载」里已经问到的照旧显示；时段内启动的代理要等时段过了才问，最多晚 5 分钟）。OpenCode 自己报错（429 等）时原样交回客户端，**不会**拿 New API 的模型来兜底。
  - 关掉：对话框里取消「开启」，或配置里写 `"night_opencode_enabled": false`。没有叫 `opencode` 的模型上游时规则不生效（页头那一行也不显示）。
  - 页面和数据：页头多一行「夜间规则」——`关` / `未到时段 · 23:00–08:59 · New API 的请求改发 deepseek-v4.1-flash` / `生效中 · …`。JSON 顶上的 `night`（`{ enabled, from, to, active, model, upstream }`）、`recent[].night`（0 不是；1 普通改发；2 这个会话强制了别的模型；3 这个会话按规则该走 GLM），健康检查的 `night`。日志里这类请求带 `[夜间规则]`。
- **会话备注**：「会话」tab 的会话摘要后面有个 ✎，点开变成输入框：回车保存、Esc 取消，最长 40 个字。「调用」tab 的会话摘要一栏也跟着显示（灰色）。备注单独记（会话摘要 → 文字）：会话被上限淘汰了备注还留着，同一个会话再出现照样显示；跟着落盘（状态文件的 `notes`），重启不丢；最多 300 条，满了淘汰最早写的。接口：`POST /__dashboard?note=1`，`{"session":"<12 位会话摘要>","note":"<文字；空字符串 = 删除>"}`；没有这个会话 `404`（备注只能写给已有的会话，会话不在了还能删）。JSON：`sessions[].note` 和顶上的 `notes`（会话摘要 → 文字）。
- **额度那一栏的标签**：「官方剩余额度」的数据超过 75 秒（刚打开页面、正在重新查）时写「更新中…」，上一次没查成时写「更新失败，显示上次数据」（以前这两种都写「旧数据」）。

## 查询页面改版（2026-12-16b）

- 四个 tab 改名为「用量 / 调用 / 会话 / 分组负载」（网址仍是 `?tab=usage` / `recent` / `sessions` / `groups`）。
- 顶部一行只显示版本、在途、排队、「近 24h 数据 仅内存」和刷新时间；页面上其他地方不再出现「24 小时」字样。
- 页头卡片按上游显示：成功调用次数、当前并发（达到 `max_concurrent` 上限后等空位的请求才显示「排队」）、活动 key 数、限额错误次数，以及剩余额度（OpenCode 显示官方 5 小时 / 周 / 月剩余百分比，New API 显示「无官方数据」）。右侧小卡片显示会话分流状态（build `2026-12-16d` 起实时并发挪进「用量」页两张图例的「并发」一栏：按模型 = 记在实际应答的模型上的在途请求数，按组 = 正在用的 key × 在途数，合计行是全部在途请求数）。
- 统计默认只在内存（144 个 10 分钟格、最近 N 条调用、最近 N 个会话；N = `recent_page_count`，build `2026-12-16d` 起调用和会话共用这一个上限，线上是 30），不写硬盘，重启清零；默认唯一落盘的是日志。**build `2026-12-16d` 起配置里写了 `persist_file` 就另外落盘**（最近记录、144 格、额度限制、会话的绑定和统计；有变化时最多每 `persist_interval_s` 秒写一次，代码默认 60、线上配的 1800 = 30 分钟；重启时读回。发布时切换脚本先 `?save=1` 再停，所以发布不丢；崩溃 / 断电最多丢一个间隔）。线上已经开了，状态文件是 `C:/Users/AnZhi/AppData/Local/Temp/relay-proxy/relay-proxy-state.json`（同步目录之外）。
- 会话 tab 的压缩相关列写明「疑似压缩次数 / 平均压缩间隔 / 压缩间隔数」（压缩间隔数 = 疑似压缩次数 − 1，是算平均压缩间隔用的间隔个数）。
- 手机排版（≤ 720 px）：单列卡片、紧凑间距、tab 条可横向滑动、表格在自身容器内横向滚动，页面本身不横向溢出。

## 会话分流与同站负载均衡（2026-12-16a）

- `claude_session_routing` 启用 Claude Code 会话分流，启动时读取。仅针对发到本入口、使用 Flash、有 claude-cli User-Agent 与原生 x-claude-code-session-id 的请求。北京时间周一至周五 09:00–12:00、14:00–18:00，含起点、不含终点。以首条消息到达代理为准。
- 窗口内新会话用 New API 的 `glm-5.4`。已有 Flash 会话从最后一个响应结束算起，空闲满 `claude_session_idle_minutes`（默认 10 分钟）后，窗口内下一条消息才切换。仅改这个数字约 2 秒热加载，跨机器另计同步耗时。正在处理的请求不切换。计数请求只读会话绑定。GLM 绑定跨时间边界保留。
- 首次见到且带历史的会话先走 Flash。无法识别 CLI 或 ID 的请求走原路由。代理无法判断从未见过的会话此前空闲多久。只保留最近 `recent_page_count` 个会话（默认 20，线上 30；和「最近调用」共用这一个数）的摘要、选路和统计，被上限淘汰后按首次见到处理（之前绑定 GLM 的也回到 Flash，再空闲满 10 分钟才切回来）。配了 `persist_file` 时重启后读回（build `2026-12-16d`）。转发中的会话保持选路至响应结束。
- 因会话规则转到 GLM 的请求，只有 GLM 所有 key 均有有效限额记录时才回 OpenCode Flash。主站逐个换 key，单次最多一轮并保留总探测时间上限；未证实全池限额的故障不跨站。限额到期后已绑定 GLM 的会话可重新走 GLM。显式选择其他模型的请求沿用原链。
- 上游各自管理并发槽、队列、额度错误、熔断、组权重、key 权重。OpenCode 的 `token_file` 兼容为组 a、权重 1、一个 key；扩容可改用和主站相同格式的 `key_pool_file`。凭据文件内容热加载，路径更改需重启。分组表按上游独立计算流量占比；趋势图中 OpenCode 的 a 组标为 `opencode/a`。未提供官方额度的上游在卡片上显示「无官方数据」，JSON 里的 quota 为 null。
- `?tab=sessions` 按会话显示成功调用、最近输入 token（含缓存）、峰值、疑似压缩次数、平均压缩间隔、压缩间隔数、最近压缩及压缩前 → 后。build `2026-12-16d` 起「调用」tab 有单独一列会话摘要（和这里的是同一个），行样式也和「调用」tab 一致：时间灰字、左侧色条（这里 = 上游的颜色）。16e 起第一列叫「时间」只写时刻（日期在鼠标提示里），最近输入 / 峰值 / 压缩前 → 后带 K / M（精确数在鼠标提示里）。可识别 ID 的请求才有记录，统计不保存正文。没有可靠的客户端窗口上限，输入量仅代表这次调用。
- **强制模型（build `2026-12-16f` 起）**：「会话」tab 每行最后一个下拉框，默认「跟随规则」。给会话选了模型之后，它的请求（`count_tokens` 也算）都改用这个模型发出去，再走这个模型**原本的路由**——上游、key 池、兜底链全部复用，不另写一套：DeepSeek（`deepseek-v4.1-flash`）→ OpenCode；`glm-5.4` → New API，兜底 `kimi-k3`；`kimi-k3` → New API，兜底 `glm-5.4`。表格下面一行「强制后各走哪里」列出了能选的模型和各自的走法（别的上游的模型 + 主站这边认识的模型，常用的排在前面，最多 60 项）。
  - 模型名按上游那边的**原文**写：中转报出来的模型名带大小写（key 清单里有 `Kimi-K2.6`、`MiniMax-M3.1`、`MiniMax-M3.1-Flash`），写成小写不保证它认；`[1m]` 这类后缀对上游也有意义（`glm-5.4[1m]`）。所以下拉框里列的是原文——同一个模型有几种写法的各算一项（`glm-5.4`、`glm-5.4[1m]`），归一后的名字（小写、去掉后缀）只用来选路、记统计、认兜底链。
  - 强制优先于上面的分流规则：强制的会话不再按时段 / 空闲切 GLM，也不因 GLM 全池限额回 Flash；选回「跟随规则」就取消、回到规则。（2026-12-17b 改：手动 800 低于匹配的高峰分流 900，见上面 17b 一节；其余时候（含非高峰）强制仍优先于已有绑定。）
  - 兜底链的口径：配置 `fallbacks` 里给这个模型写了的照用；没写、但它是某条链上的成员的，用它在那条链里排在后面的部分（`glm-5.4` 没写链，它在 `minimax-m4` 的 `[glm-5.4, kimi-k3]` 里 → 兜底 `kimi-k3`）。**这一条只对强制的会话生效**，没强制的请求兜底链还是只认配置里写的那几条。
  - 被强制的会话不被会话上限淘汰（全是强制的才淘汰最久的）；强制跟着落盘，重启不丢（读回时只核对「像个模型名」，不核对可选清单——刚启动时 key 清单还没探测回来）。配置或上游变了以后，模型不在可选范围里的，下拉框里会标「已不在可选范围」，选回「跟随规则」即可。
  - 见过的写法跟着落盘（build `2026-12-16g` 起；16g 没有单独发布，随 16h 一起于 2026-12-16 23:44 发布）：状态文件多一项 `models`（只有模型名），重启后下拉框里照样有这些写法；强制记录里的写法也算进清单，代理重启不会把强制成 `glm-5.4[1m]` 的会话换成 `glm-5.4`。
  - 页面脚本走 `POST /__dashboard?force=1`，请求体 `{"session":"<12 位会话摘要>","model":"<模型名，空字符串 = 取消>"}`；口令和看页面是同一套，只收 JSON。`model` 给清单里的原文最好，手写归一名字（小写）也认，按清单里这个模型的写法发。JSON：`forceModels` 每项 `{ model, as, via, chain }`（`as` = 原文）、`sessions[].force = { model, as, at }`。
  - 配置 `claude_session_force`（默认 `true`，热加载）设成 `false` 可以整个关掉：已设置的强制留着、不生效，下拉框变成禁用。
- 仅比较同上游、同模型、没有重叠的成功请求。输入减少至少 40% 且至少 16,000 token、请求体减少至少 25%，下一轮输入和体积仍低于原来的 80% 和 90% 才计一次。间隔按两次下降请求到达的时间差计算，包含空闲时间，至少两次才显示。切换分支或回退也可能造成下降。
- 监控 JSON 的 `usage.upstreams`、`groups[].upstream`、`groups[].inFlight`、`groups[].keys[].inFlight`、`recent[].requested` 分别表示上游汇总、分组归属、组并发、key 并发、客户端请求的模型。实际处理模型见 `via || model`。本地健康检查的 `sessionRouting` 展示开关、窗口和空闲分钟数；16f 起还有强制模型的开关（`force`）和强制中的会话数（`forced`）。

## 模型路由与监控

- 默认上游由 `upstream` 指定。New API 使用 9 个活动 key，a/b/c/e 权重 2/4/4/4。原 d 组保存在 `keys.json` 的 `disabled_groups.d`，不参与鉴权、探测和请求。e 组现为 #9，旧记录按末四位辨认。
- `model_upstreams.opencode` 指定 `base_url`、`models` 和 `token_file`。`deepseek-v4.1-flash` 的消息与计数请求默认使用 OpenCode Go，保留查询参数及 Claude 原生会话头。客户端需提供活动池或 allow 中的凭据。专用令牌仅从 `.envKeys/relay-retry/opencode.token` 读取，使用 Bearer 转发。会话限额回退见上文，连接池及压缩退避独立。新增路由需重启。
- `/__dashboard` 默认每 10 秒刷新（build `2026-12-16h` 起，以前是 5 秒；配置 `recent_refresh_s`，「设置」里能改）。页头按上游卡片列出成功调用次数、当前并发（达到 `max_concurrent` 上限后等空位的请求才多显示「排队」）、活动 key 数、限额错误次数和剩余额度（OpenCode 显示官方剩余额度，New API 显示「无官方数据」）；右侧小卡片是会话分流状态（16h 起下面多一行「夜间规则」；实时并发 16d 起挪进了用量图例的「并发」栏）。每次上游尝试从发送阶段计到响应结束，排队、退避、后台探测不计入；自带凭据合并显示。分组页 × 数字为当前并发。最近记录按上游区分。JSON 见 `usage.upstreams`、`concurrency`、`recent[].upstream`、`goQuota`。
- OpenCode 额度来自 [Go 官方接口](https://opencode.ai/docs/console/go/#usage)，表示账号的 5 小时、周、月剩余百分比，悬停看重置时间。打开监控页后按需更新，缓存 60 秒；上一次没查成时标「更新失败，显示上次数据」（16h 起，以前标「旧数据」；数据超过 75 秒、正在重新查时写「更新中…」）。调用费用仍为原页面固定单价估算，不能用来推算订阅剩余额度。

## 默认上游处理流程

1. **403 并发限流自动重试**：中转回 `403 You've reached your concurrent request limit` 时，按 3/6/12/24/30 秒退避重试；仍不行就转成 429 交给客户端自己重试，不让回合直接死掉。
2. **跨模型兜底**：某一级模型报额度类 429（MiniMax 的 2056 Token Plan、glm 的 1308/1310 使用上限、1313 公平使用）时，同一请求先**换一个 key** 再试，不行才改用链上下一个模型。当前链（`kimi-k3` → `glm-5.4` 是 2026-12-11 晚新增的，m4 的链一直没变；**2026-12-17b 起的目标配置是删掉 `minimax-m4` 的链、`glm-5.4` ↔ `kimi-k3` 双向、`MiniMax-M3.1-Flash` → `glm-5.3-flash`，见上面 17b 一节和 `fallbacks` 的推荐值**）：
   - `minimax-m4` → `glm-5.4` → `kimi-k3`
   - `kimi-k3` → `glm-5.4`
   - `MiniMax-M3.1-Flash` → `glm-5.3-flash`

   **链尾只是临时兜底**：某一级所有 key 都在熔断中时，每 30 秒（`fallback_probe_ms`）放一个请求回去探，一成功就切回，不会一直停在链尾。
   **模型回 503 也兜底**（2026-12-11 起）：中转对某个模型回 503（"分组 X 下模型 … 无可用渠道" = 上游通道下线，或只是这个 key 的分组没有这个模型；报文有中文也有英文，都认）。池子里的请求先换一个别的 key 再试；短时间内有 2 个不同的分组都回 503，就按"整个模型不可用"处理，链上还有下一级时直接走下一级，这一级只留给回探（每 30 秒一个）。只有某一个分组的 key 没有这个模型时不算，照旧用别的 key。没有下一级可退时（链尾、不在链里的模型）把 503 原样交回。
3. **key 池：按权重分担 + 不可用自动切换**：客户端出示的凭证在 `keys.json` 里时，由池子代为出 key。

## key 池

`D:\home\.envKeys\relay-retry\keys.json`（Syncthing 同步到 AnZhi-PC，改完保存 2 秒内热加载）：

```json
{
  "group_weights": { "a": 2, "b": 4, "c": 4, "e": 4 },
  "group_notes": { "a": "rocky", "b": "hxj", "c": "mse", "e": "czc" },
  "keys":  [ { "key": "sk-…", "group": "a" }, { "key": "sk-…", "group": "b" }, { "key": "sk-…", "group": "b", "weight": 4 } ],
  "allow": [ "sk-…" ]
}
```

- **两级分担**：先在组之间按 `group_weights` 平滑加权轮询（当前 a : b : c : e = 2 : 4 : 4 : 4），再在选中的组里选 key。组间权重除了改这个文件，16h 起也能在查询页面「设置」对话框的「New API 各分组的负载」里改（保存后写回这个文件的 `group_weights`，其余一字不动，马上生效）。
- `group_notes`（可选，2026-12-11 起）：组的备注（谁的组），组名 → 文字，最长 20 个字。**只用于显示**：分组表和用量图的图例里跟在组名后面，鼠标停在组徽章上也能看到；不参与选 key。没有 key 的组不会出现在页面上。
- **组内**（两种策略，配置 `key_pick`，build `2026-12-16e` 起）：① `random`（默认）= 有带 `weight` 的 key 就按权重分；都没有 `weight` 就随机。② `sticky`（**线上用的是这个**）= 这个组盯住一个 key 连续用满 `key_hold_seconds`（线上 300 秒）才换下一个（候选里排在它后面的那个，到头绕回），换的时候重新计时；盯住的 key 被限流 / 熔断后，下一次选择马上换到别的 key，不用等满。两种策略下都是：不写 `weight` 的 key 只在同组带 weight 的都不可用时才用；重载 key 池后从头来。盯住谁、从何时起、还剩几秒见健康检查的 `keyPool.sticky`，换 key 时日志写一行「组 a：key #2(…alCx) 用满 300 秒，换到 #3(…BGS1)，至少用 300 秒」。
- **可用性按整体判断**：一个模型只在"能用它的 key"上发——1 个 key 能用就全给它，2 个能用就它俩分担，以此类推；所有 key 都不能用这个模型时，整体切到下一个模型（如 glm-5.4），由下一个模型承担全部流量。
- **某个 key 不可用时**（401 无效、被封禁、自身额度 / 频率限额、分组下没有这个模型、令牌没开这个模型）自动切到其余可用的 key；某个组的 key 对某个模型都不可用时，这个组自动退出，流量全落到其它组。中转的提示语跟着请求的语言走（同一件事有中文也有英文），代理两种都认；其中"只是这个 key × 这个模型不行"的（分组下没有这个模型、`This token has no access to model …` 该令牌无权访问模型）只熔断这一对（30 分钟），这个 key 请求别的模型照常。
- **尽快找到能用的 key**：同一个模型上换 key 去试，最多 6 个、且失败累计耗时不超过 8 秒——失败回得快（key 自己的限额）就多试几个，力争一次请求内找到；失败回得慢（整条通道被限）就不多试，尽快换下一个模型。
- `allow`：额外接受的客户端凭证——客户端拿它进来，由池子代为出 key，本身不参与分担。
- **只有出示 `keys` 或 `allow` 里凭证的请求才会被接管**；其它凭证原样转给中转（由中转自己去拒）。入口在公网上，不能变成"谁来都能用池里的 key"。
- 日志、健康检查、响应头里只出现"序号(末 4 位)"，不出现 key 本身。**不要把这个文件的内容贴到聊天或日志里。**

当前池（2026-12-15 起，d 组停用）：a 组 5 个 key，b 组 2 个 key，c 组 1 个 key，e 组 1 个 key，组间 2 : 4 : 4 : 4。实测（2026-12-14、d 组还在的时候）：加 e 组之后经入口发 30 个请求，落点 4 : 7 : 7 : 6 : 6。组的备注（2026-12-11 起，e 是 12-14 加的）：a rocky、b hxj、c mse、e czc（d zy 已停用）。每个 key 在中转那边的分组：#1 jszt、#2 zhmd、#3 huyi、#4 zhgyl、#5 yunwei、#6 fuwuduan、#7 zhgyl、#8 huyi、#9 huyi（页面「分组负载」里每个 key 后面带着，2026-12-14 起代理自己问的）。

加 key：`node D:\projs\ai-agents\.ai-agents\relay-hub\scripts\add_pool_key.mjs <key 文件> <组> [组权重] [备注]`（追加到 `keys` 末尾，组的权重、备注没有才写，其余一字不动）。入池前先直连中转验证：`newkey_probe.mjs`。

新 key 入池前先直连中转验证（`node D:\projs\ai-agents\.ai-agents\relay-hub\scripts\newkey_probe.mjs <key 文件>`，再拿 `tools\key-probe.mjs` 和池里的 key 对照）：**验证 glm-5.4 和现有兜底链的可用性**。例外（2026-12-14 你定的先例，…o0DB 就是这么加的）：主力模型中转本身已经不提供了——池里所有 key 的模型清单里都没有它——就不拿它卡新 key，只要新 key 在其余链上模型的表现和池里的 key 一致；拿不准时问一句。令牌限定了模型范围的 key（没开的模型回 403 `This token has no access to model …`）放进池子后，轮到它的请求会白试一次再换 key——能用，但对主力模型没有贡献。

## 运行方式

- 计划任务 `relay-retry-proxy`：开机 25 秒后以 SYSTEM 启动 `relay-retry-proxy.bat`，bat 里循环拉起 node（异常退出 5 秒后重启）。
- **任务停了，relay-hub 的全部入口都拿不到正常应答**（公网 `https://rh.1gh.net` 与旧 `6015` 转发后端都是它，备用隧道 `:666` 直连的也是它）。
- 日志：`C:\Users\AnZhi\AppData\Local\Temp\relay-proxy\relay-proxy.log`（故意不放在本目录，`D:\home\.app` 是 Syncthing 同步目录）。

## 日常操作

```powershell
# 在 AnZhi-PC 上，用管理员 PowerShell：
powershell -NoProfile -ExecutionPolicy Bypass -File D:\relay-dashboard\Install-RelayProxyTask.ps1 -Action Query    # 状态 + 健康检查
powershell -NoProfile -ExecutionPolicy Bypass -File D:\relay-dashboard\Install-RelayProxyTask.ps1 -Action Restart # 重启
```

- 健康检查（仅限 AnZhi-PC 本机）：`curl.exe -s --noproxy "*" http://127.0.0.1:6016/__relay_proxy_health`，其中 `keyPool.keys` 是各 key 的权重与状态（active / cooling Nmin；`relayGroup` 是从 503 报文里学到的、这个 key 在中转那边的分组），`keyPool.groupWeights` / `keyPool.groupNotes` 是组权重和组备注，`fallbackOpen` 是各模型当前的跳过情况（`skip` 被跳过的级、`using` 在用哪个、`down503` 其中哪些是因为回 503 整级不请求），`recent` 是查询页面保留的条数和当前已有的条数，`usage` 是近 24 小时（10 分钟一格）成功调用的次数和没成功的次数，`gzip` 是发给中转的请求体压缩设置（级别、起点大小、是否被暂时停用），`stream` 是边收边压边发是否开着、是否被暂时停用。
- 从任意客户端确认：响应头 `x-relay-proxy: <版本>`（经过了代理）、`x-relay-proxy-key: #序号(*末4位)`（这次用的是哪个 key）、`x-relay-proxy-model`（被兜底时的实际模型）。

## 查询页面

`https://rh.1gh.net/__dashboard`

备用打开方式：AnZhi 本机 `http://127.0.0.1:6016/__dashboard`（回环直连，同样要口令）；备用隧道 `http://<本机>:666/__dashboard`（纯 HTTP，隧道 RTT 较高见顶部实测表）。旧公网地址 `cloud.f-li.cn:6015/__dashboard` **已下线**，不要再用。

> **网址改名（`2026-12-29a` 起）**：看板及全部看板写接口从 `/__relay_proxy_recent` 迁到 `/__dashboard`（查询参数 `?json=1` / `?ajax=1` / `?settings=1` / `?ping=1`（2027-01-02a 起测延迟轻量探针） / `?force=1` / `?note=1` / `?priority=1` / `?settings=1` / `?save=1` / `?reset=1` / `?go_free_refresh=1` / `?upstream_check=1` 不变，Basic Auth 与 realm 不变）。旧地址 `/__relay_proxy_recent` **本地回 404、绝不转发给上游**；`/v1/*` 客户端调用路径和 `/__relay_proxy_health`、响应头 `x-relay-proxy*` 都不变。收藏夹或外部脚本里的旧网址请改到 `/__dashboard`。部署切换模板 `deploy-switch.tpl.ps1` 同时兼容切换前旧进程（先试 `/__dashboard` 再回退 `/__relay_proxy_recent`）。

页面分四个 tab：**用量 / 调用 / 会话 / 分组负载**，tab 记在网址里（`?tab=usage` / `?tab=recent` / `?tab=sessions` / `?tab=groups`）。**刷新不整页重载**：页面带一小段脚本，每隔 `recent_refresh_s` 秒（默认 10 秒；16h 起，以前 5 秒，「设置」里能改、改了不用重新打开页面）取一次 `?ajax=1`（JSON，里面是拼好的头部、tab 条和内容三段 HTML），哪一段内容变了才换哪一段，所以不会白屏闪，数据没变时页面完全不动；切 tab 也不跳页。页面最上面一行是版本、「浏览器延迟」（`2027-01-02a` 起：浏览器到服务端平均 RTT，每次刷新后测 3 次取平均）、在途、排队、「近 24h 数据 仅内存」和刷新时间；下面是各上游的卡片（成功调用次数、并发、key 数、限额错误、剩余额度）和会话分流小卡片（16h 起多一行「夜间规则」）；tab 栏右边的「设置」按钮见上面 16h 那一节。浏览器禁用脚本时退回每 30 秒整页刷新。页面在后台时不取数据，切回来立刻取一次。**代理换过版本后页面自己整页重载一次**（build `2026-12-11f` 起）：ajax 的 JSON 里带 `build`，和载入时记在 `window.__rb` 的不一样就 `location.reload()`——不然开着不走的旧页面会拿旧样式套新 HTML，排出没法看的版（2026-12-11 出过一次）。数据默认只放内存，代理重启后清空（配了 `persist_file` 的落盘、重启后读回，build `2026-12-16d` 起）；页面上没有 key 本身。

1. **用量**（默认，内存里保留 24 小时）：两张走势图**左右并排**（左"按组"、右"按模型"，build `2026-12-11c` 起），都是每 10 分钟一个点；图例各在**自己的图下面**（调用次数、≈费用（按上游和免费身份计算）、占比、并发、峰值；按模型的另加其中兜底 / 计费 tokens / 速率）。**并发**一栏是 build `2026-12-16d` 起从页头挪进来的：按组 = 这个组里正在用的 key × 在途请求数，按模型 = 记在实际应答的模型上的在途请求数，合计行 = 全部；没有在途请求的行留空。鼠标停在图上，会高亮所在的 10 分钟，并在左上角显示这一格每条线各几次（模型多的时候读数自动折成几行）。最右一个点是正在进行的 10 分钟，最后一段画得淡一些、末端是空心点。
   - **整页不用滚动**：页面脚本量出图例和下面「额度限制」那一块的高度，图的高度上限 = 窗口高度 − 160 px 页头 − 图例 − 额度限制，窗口矮一点图就矮一点（按 660 : 290 的比例缩）；常见窗口尺寸（1280 × 620 以上）都不用滚。窗口不到 1040 px 宽时两张图改成上下排；宽度 ≤ 720 px 时进入手机排版（单列卡片、紧凑间距，表格和图例在自己容器里横向滚动）。
   - **按组**：每个组一条线，颜色 = 组的固定颜色。图例里组名后面跟着组的备注（`group_notes`）。
   - **按模型**（2026-12-11 起）：每个模型一条线，颜色 = 模型的固定颜色，记在**实际应答的那个模型**上（kimi-k3 没额度、由 glm-5.4 回答的，算 glm-5.4）。图例多一列"其中兜底" = 原本请求的是别的模型、由它接住的次数。模型当前因为回 503 被整级跳过、或因为在熔断中，名字后面会标出来。线的顺序固定：兜底链上的在前，其余按调用次数；一天里超过 8 个模型时，剩下的并成"其他模型"。
   - **计费 tokens / 速率**（图例里的两列，build `2026-12-14a` 起为「非缓存读 / 缓存读 / 速率」三列，14c 改名调序，`2026-12-16d` 起前两列并成「计费 tokens」= 输入（非缓存读 + 缓存读）+ 输出，只写总数、悬停看四项明细；是 token 数不是费用，各部分单价不同）：24 小时窗口内的输入 token 里，多少是**非缓存读**（普通的输入 + 这一次写进缓存的）、多少是**从缓存读的**；以及该模型的**流式输出平均速率（tok/s）**（总流式输出 token ÷ 总生成耗时，鼠标停在走势图任意 10 分钟格也能看到该格速率）。数字来自中转应答里的 usage（流式的在最后的 `message_delta` 里，非流式的在 JSON 末尾），按实际应答的模型记、和调用次数同一格。流没走完就断开的调用记不到 token 和速率。表头上有口径说明。
   - 一次调用记在**最终应答的那个组 / 模型**、**请求开始的那个 10 分钟**。上游用 2xx 开始应答了才算一次（之后客户端中途断开的也算）；429 这类没成功的不算，只在标题里写"另有 N 次没成功"。
   - 不经池子、用客户端自带凭证成功的调用单独记成"自带凭证"。不按 key 拆。
   - 只留最近 144 个 10 分钟格，过期的自动作废。
   - **额度限制**（两张图的下面，build `2026-12-12a` 起，14d 加中转分组和报错原文弹框）：24 小时窗口内**哪个组 / key / 模型被额度或限额拒过**。一项 = 一个 key × 模型：组徽章 + 备注 · key · **中转分组** · 模型（模型的固定颜色）· 错误码 × 次数 · 最近一次的时刻 · 24 根小条（24 个小时各几次，最右是当前小时）。按组 → key → 模型的固定顺序排（不随次数变，刷新时不跳），排满一行换下一列；每项记下最新 1 条报错原文（脱敏），**鼠标移上去预览、点击固定弹出对话框可复制**（点 `×`、空白处或按 Esc 关闭，每 5 秒刷新不打断）。没有错误时只写一行「没有额度限制错误」。
     - 只记代理认出来的两种：**额度类 429**（`fallback_error_pattern`：2056 Token Plan、使用上限、公平使用……）和**这个 key 自身的额度 / 频率 / 速率限额**（429、403，报文里带"额度 / 请求数限制 / 速率限制"，页面上写"限额"，build `2026-12-14f` 起含 `[1302]` 账户速率限制）。503（无可用渠道）、403 并发限流、401 不算。每次上游报错算一次：同一个请求换 key 再试、每 30 秒一次的回探，都各算各的，所以次数比"受影响的请求数"多。
     - 和用量共用同一圈 10 分钟格：只留 24 小时、只放内存、重启清零；最多记 400 个 key × 模型。客户端自带凭证的请求报的额度错误也记（写成"自带凭证"，排在最后）。
2. **调用**（最近 N 条 `/v1/messages` 调用，N = `recent_page_count`；列序 build `2026-12-16e` 起）：时间、**会话摘要**（16d 起；和「会话」tab 里的是同一个，不带会话 ID 的写「无」）、上游、模型（被兜底时写成 `kimi-k3 → glm-5.4`）、key、**组 - 中转分组**（16d 起原来两列并成一格：组徽章 + `-` + 这个 key 在中转那边的分组，鼠标停在中转分组上看它能用的模型清单；没有中转分组的（自带凭证、别的上游、令牌限定了模型范围读不到）只显示组）、结果（正常 / 兜底 / 错误）、**计费 tokens**（build `2026-12-16d` 起原「非缓存读 / 缓存读」两列并成一列 = 输入（非缓存读 + 缓存读）+ 输出；格子里是总数，16e 起灰色部分把 非缓存读 / 缓存读 / 输出 三样都列出来，如 `383K · 非缓存读 120 · 缓存读 2.0K · 出 151`，鼠标停上去看带千分位的明细；失败或流中断没读到时留空；口径同用量图例，是 token 数不是费用）、请求大小（原「大小」；请求体 → gzip 后，只是传输量）、首字节（中转多久开始应答，从请求到达代理算起；`2027-01-02a` 起**鼠标停上去看三段分解**「发前 ＋ 重试/换key ＋ 上游应答」与客户端上传网速，表上方另有 `.chain-sum` 均值汇总）、耗时、**速率**（build `2026-12-14c` 起；输出 tokens/s，流式按第一个内容块到流结束的生成耗时算，非流式或单包按总耗时算，悬停看计算公式）、换 key 次数和原因（按时段分流到 GLM 的写「deepseek-v4.1-flash → glm-5.4（会话分流）」，16f 起强制了模型的写「… → glm-5.4（强制）」，16h 起夜间规则改发的写「glm-5.4 → deepseek-v4.1-flash（夜间规则）」并写明哪一样安排暂不生效）。会话摘要后面灰色的字是这个会话的备注（16h 起，在「会话」tab 里写）。非 2xx 错误行（含 500 / 502 / 504 / 4xx，build `2026-12-14e` 起）若上游返回了报错正文，徽章带 `▾`、说明列提示「点击看报错」，点击该行任意位置弹出对话框显示脱敏后的原文。
3. **分组负载**：每个组的权重、占总流量、最近调用（最近 N 条里出现几次）、成员（序号 · 末 4 位，× 数字为当前并发）和状态。每个 key 后面跟着它**在中转那边的分组**（build `2026-12-14a` 起；鼠标停上去能看到它能用的模型清单）——代理在池子加载后自己在后台问的，只用于显示；令牌限定了模型范围时分组读不到，写"—"。配了组备注时第一列表头是"组 · 备注"，组徽章后面跟着备注（鼠标停在"调用"tab 的组徽章上也能看到）。状态一栏只列不可用的 key（暂不用于哪个模型、还有几分钟），其余的写"其余 N 个可用"。
4. **会话**（build `2026-12-16a` 起；16d 起条数跟着 `recent_page_count`、行样式和「调用」tab 一致，16e 起第一列叫「时间」只写时刻、token 数带 K / M）：最近 N 个会话的摘要（时间、会话摘要、上游、模型、成功、最近输入、峰值、疑似压缩次数、平均压缩间隔、压缩间隔数、最近压缩、压缩前 → 后；16f 起最后一列「强制模型」是每行一个下拉框，见上面「强制模型」；16h 起会话摘要后面的 ✎ 可以给这个会话写一句备注，见上面「会话备注」）。口径和判定规则见上面「会话分流与同站负载均衡」。

**颜色是写死的**（脚本里的 `PALETTE` / `GROUP_COLORS` / `MODEL_COLORS`），同一种里互不相近，扫一眼就能按颜色归堆：

- 组：a 玫红、b 金黄、c 翠绿、d 蓝紫、e 青（f–l 也已经排好）。走势图的线、图例、每条记录左侧的色条和组徽章都是这个颜色。
- key：按末 4 位的哈希从 12 色主盘里取，撞了就顺延，所以池里的 key 颜色互不相同，新加 key 也不影响已有 key 的颜色。key 标签的边框和字就是它的颜色。
- 模型：MiniMax-M3.1-Flash 天蓝、glm-5.4 黄绿、glm-5.3-flash 青蓝、kimi-k3 品红；别的模型按名字哈希取色。模型名前面的圆点和字、按模型的走势图的线、额度限制里的模型名和小条就是它的颜色。走势图上别的模型取色时会避开已被占用的颜色和"色盲模拟下分不开"的颜色对。

要改颜色：改脚本里那三个常量，然后跑 `node tools\palette-check.mjs relay-retry-proxy.mjs [keys.json]` 复核（不通过时退出码 1）。现在这套的底数：12 色两两色差 ≥ 15；组 a–d 两两 ≥ 20，在红绿色盲模拟下也 ≥ 11；当文字色用时和页面底色的对比度最低 5.2 : 1。按模型的走势图用的 5 个模型颜色，两两在红绿色盲模拟下最小色差 8.8（要求 ≥ 8）。

怎么打开：

- **经入口打开要输入用户名和口令**（浏览器会弹框）。用户名和口令在 `D:\home\.envKeys\relay-retry\recent-page-password.txt`。
- 在 AnZhi-PC 本机打开也要口令（build 2026-12-17a 起没有"本机直连免口令"；`curl.exe -u 用户名:口令 http://127.0.0.1:6016/__dashboard`）。16h 及以前本机直连不用口令。
- 要 JSON 就在地址后加 `?json=1`（`groups` 分组、`colors` / `palettes` 配色、`recent` 最近记录、`usage` 近 24 小时的 144 个 10 分钟格；16h 起还有 `refreshS` 刷新间隔、`night` 夜间规则此刻的样子、`notes` 会话备注，`sessions[].note`、`recent[].night`）。`usage.series` 是按组的合计（每项带 `note` = 组的备注），`usage.models` 是按模型的合计（`calls` / `peak` / `fallbacks` 其中兜底的次数 / `state` 当前状态），每格里 `g` 是各组的次数、`m` 是各模型的次数、`fb` 是各模型其中兜底的次数。`usage.quota` 是额度限制：`total`（次数）和 `rows`，每项 `{ group, key, relayGroup, model, calls, last, codes: { 错误码或"额度" / "限额": 次数 }, slots: [[格子起点, 次数]…], msgs: [{ at, code, msg }…] }`，按组 → key → 模型排好；`key` 是"序号(*末 4 位)"，客户端自带凭证的请求 `group` / `key` / `relayGroup` 是空串，`msgs` 留最新 1 条窗口内脱敏后的报错原文。`usage.tokens` 是近 24 小时的 token 用量 `{ read, create, input, output }`（缓存读、写进缓存、普通输入、输出），`usage.models[].tokens` 是每个模型同样的四项（没有数据的是 null）；`usage.tps` / `tpsOut` / `tpsMs` 与 `usage.models[].tps` / `tpsOut` / `tpsMs` 是近 24 小时的流式输出加权平均速率与分子分母，每格 `usage.buckets[].tps` 是该 10 分钟格各模型的平均速率。`groups[].keys[]` 每项带 `relayGroup`（中转那边的分组）、`models`（它能用的模型清单）、`infoAt`（什么时候问到的）。`recent` 每条带 `relayGroup`（这个 key 在中转那边的分组，字符串）、`err`（非 2xx 报错原文，脱敏，成功为空串）、`tokens`（本次调用的 `{ read, create, input, output }`，失败或流中断没读到时为 `null`）、`tps` / `gen`（输出速率 tok/s 与流式生成毫秒数，非流式/单包 `gen` 为 0）、`kb` / `gz`（请求体大小、gzip 后大小，KB）、`read`（收完请求体用了多久）、`ttfb`（中转多久开始应答）、`pre` / `rty` / `uph`（`2027-01-02a` 起 `ttfb` 的三段拆分，相加等于 `ttfb`）、`cw`（动态并发排队累计 ms；旧落盘记录无这四项时按原样读回、不补字段）。另有 `GET /__dashboard?ping=1` 轻量延迟探针（同 Basic Auth，回 `{"ok":true}`，不统计、不碰上游）。
- 右上角出现"刷新失败（…），N 秒后重试"（N = 当前的刷新间隔）：取数据失败了（代理在重启、网络断），旧内容留着，下一轮自动重试。出现"口令不对或已经换过"：点旁边的"重新打开页面"重新输口令。
- 日志里出现「中转没收分块上传的请求体（…），改用整份重发」：中转这次没接受不带 `Content-Length` 的上传，同一个请求已经自动改回"收完再发"重发，之后 10 分钟内都走"收完再发"，到时自动恢复；要立刻恢复就重启代理，或者把 `upstream_stream` 设成 `false` 一直走老路。出现「中转没解开 gzip 压缩的请求体…」同理，是压缩那一层被暂停 10 分钟。

配置（`relay-proxy.config.json`，保存后 2 秒内热加载）：

- `recent_page_count`：保留几条，默认 20。
- `recent_refresh_s`：页面自动刷新的间隔（秒），默认 10，3 ~ 300（build `2026-12-16h` 起；「设置」里改的就是它）。
- `night_opencode_enabled`、`night_opencode_from`、`night_opencode_to`：夜间规则的开关和时段，默认 `true` / `"23:00"` / `"08:59"`（build `2026-12-16h` 起，见上面）。
- `recent_page_user`、`recent_page_pass_sha256`：管理端点的用户名，以及 `sha256("用户名:口令")` 的十六进制。**2026-12-17a 起所有管理端点一律要口令（本机直连也一样）；两项清空 = 管理端点关闭（403），不会再回到"只在 AnZhi-PC 本机可用"。** 16h 及以前经入口要口令、本机直连不用。
- 换口令：算出新哈希写进配置，再把 `recent-page-password.txt` 里的口令改掉（不用重启，几秒内生效）：
  `node -e "console.log(require('crypto').createHash('sha256').update('用户名:新口令').digest('hex'))"`

## 性能：代理有没有拖慢请求

2026-12-10 在 AnZhi-PC 上实测，结论是**代理自己的开销很小，慢的是它到中转的那条上行**，已经改了三处：

| 环节 | 实测 | 代理怎么处理 |
|---|---|---|
| 到中转的连接 | 新建一条（TCP + TLS 握手）205 ms，复用 76 ms；中转那一侧闲置 105 秒以上也不主动断 | keep-alive 连接池（最多 64 条，用完放回池里复用；同时有多少个请求在飞，就最多用多少条，不设固定个数）。日志里 48 小时、1 万多个请求没有出现过一次连接被重置或超时 |
| 发给中转的请求体 | 上行只有约 8 Mbps，传 1 MB 要 1 秒；Claude Code 的请求体常见 0.2 ~ 2.5 MB，偶尔 6 MB。中转是**读完整个请求体才开始处理**的，所以这段时间直接加在首字节上 | ≥ 2 KB 的 JSON 请求体先 gzip（级别 6）再发，中转前面的 Envoy 会解开。AnZhi-PC 直连中转实测：同一个 2.47 MB 的文本请求体，不压缩要 2.4 ~ 4.3 秒才传完，gzip 成 450 KB 后 0.5 秒 |
| 收请求体和传给中转 | 以前是"收完客户端的请求体 → 压缩 → 再传给中转"串着走；线上收 2 MB 约 0.5 秒、6 MB 约 2.2 秒，这段时间白白加在首字节上 | **边收、边压、边发**（build `2026-12-10f` 起）：第一次发的时候不等收完，收到多少就压多少、发多少（不带 `Content-Length` 的分块上传，中转实测收），两程重叠。线上对比（切换前后各一段真实请求的首字节中位数）：glm-5.4、请求体 1.4 MB 左右的从 3.3 秒降到 2.7 秒；minimax-m4、4.9 MB 左右的从 8.3 秒降到 7.4 秒（切换后的样本各只有十来个，模型那头本身波动大，看个方向） |
| 兜底改 model | 原来 `JSON.parse` + `stringify` 整个请求体，5 MB 要 38 ms（期间所有在途的流式响应都被卡住） | 只在字节上换掉开头那一个值，5 MB 1.6 ms |

- 代理进程本身很轻：工作集 43 ~ 85 MB（看同时在传的大请求有多少）；线上 CPU 约占单核的 3% ~ 5%（build 10d 运行 35 分钟用了 54 秒；10e 运行 42 分钟、处理 236 个请求用了 91 秒；10f 运行 8 分钟、处理 43 个请求用了 23 秒），整机负载个位数到 10%。
- 在 AnZhi-PC 上把代理单独拉起来对本机假上游压测（排除网络）：一个 1.3 MB 的请求，代理自己花 17 ~ 25 ms CPU、首字节比不经过代理多 17 ~ 19 ms（其中 gzip 约 20 ms，在线程池里，不占事件循环；主线程只有 5 ~ 17 ms）；6.3 MB 是 68 ms CPU、首字节多 64 ms。边收边压边发没有增加 CPU（反而省了一次整份拷贝）。40 多个请求只向上游建了 1 条连接（其余都是复用，边收边发的请求发完也把连接干净地放回池里）。CPU 的大头是转发流式响应：每转发一个事件，主线程约花 40 ~ 50 µs，一个几千到几万个事件的回合就是零点几秒。主线程每秒能转发两万多个事件，线上平均每秒几十个，离上限很远，所以这块没动。
- 同时来 12 个 1 MB 的请求，全部成功（本机回环压测）。日志用 `appendFileSync` 写一行中位 0.1 ms，不是瓶颈，没动。
- 想看真实数据：查询页面的"最近 20 条"里有**大小**（→ gzip 后）、**首字节**（`2027-01-02a` 起悬停看「发前 / 重试换key / 上游应答」三段和客户端上传 Mbps，表上方有均值与上行网速汇总）、页头有「浏览器延迟」平均 RTT；成功的日志行末尾有 `body=…KB(gz …KB) 边收边发 read=…ms ttfb=…ms`（"边收边发"表示这个请求是重叠发送的）。
- 压缩比看内容：纯文本的请求体约 3.3 倍（线上 2.1 MB → 615 KB）；带了约 1 MB 压不动的内容（没看内容，推测是截图一类的 base64）只有约 1.65 倍（2.4 MB → 1.43 MB、6.3 MB → 3.7 MB）。这部分 gzip 无能为力，是剩下的大头。
- 边收边压边发的几个边界：只用于"本来就要 gzip"的那种请求（`POST /v1/messages`、客户端声明了 `Content-Length`、JSON、自己没压缩过）；请求体仍然整份留在内存里，所以换 key / 换模型重发、上游半路断开重发都照旧，用的是完整的请求体；客户端发到一半断开时，上游那半截请求会被掐掉，不重发。

相关配置（`relay-proxy.config.json`，热加载）：

- `upstream_gzip_level`：gzip 级别，默认 6，`0` = 不压缩。
- `upstream_gzip_min_bytes`：小于这个字节数的请求体不压缩，默认 2048。
- `upstream_stream`：要不要边收边压边发，默认开；写 `false` 就回到"收完再发"。
- 保险一：中转要是没解开压缩（回 400 / 415，像是"请求体不是 JSON"），同一个请求自动改用不压缩重发，10 分钟内不再压缩，日志里记一笔；健康检查的 `gzip.pausedUntil` 不为空就说明正处在这 10 分钟里。
- 保险二：中转要是不收分块上传（回 400 / 411 / 415，像是"请求体不是 JSON"、"要求 Content-Length"），同一个请求改回"收完再发"重发，10 分钟内不再边收边发；健康检查的 `stream.pausedUntil` 不为空就说明正处在这 10 分钟里。压缩不受影响。

还剩一处不在代理手里，没动：

- **客户端 → 入口 → AnZhi-PC 这一段**（请求体的第一程）：2026-12-10 从 Xsy-PC 经旧入口实测只有约 6 Mbps（别的客户端快得多，1.4 MB 约 0.4 秒就到了）。frp 自带的压缩（frpc 的 `transport.useCompression`，只有开 / 关、没有档位）对这个入口**没用**：现在主入口 `rh.1gh.net` 走 frps https vhost 到 AnZhi 隧道、TLS 在 AnZhi nginx 才解开，隧道里跑的是密文流，压不动（2026-12-10 核对旧 `new_api_https` 时同样是密文结论，配置后来调整但「隧道内密文压不动」不变）。要压这一程只能在云服务器上先解 TLS 再压，等于在云服务器上再加一跳，没有做。

## 统计工具（按需，在 `tools\`）

四个零依赖脚本；key 相关工具输出里只有"序号(末 4 位)"，均不打印 key 或口令。

- `node tools\rtt-probe.mjs [--urls u1,u2] [--path /__relay_proxy_health] [--count 40] [--json]`：**入口线路 RTT 对比工具**（2027-01-02a 新增），默认测 `https://rh.1gh.net` 与 `http://127.0.0.1:666`，输出 TCP connect、复用 HTTP RTT（均值/P50/P95/min/max/标准差/socket 复用数）与新建连接 RTT，支持 `--json`；口令从 `recent-page-password.txt` 读且不打印。详见上面「入口与线路 RTT 实测」节。
- `node tools\key-stats.mjs [--model glm-5.4] [--since 6h] [--rows] [--pairs]`：**只读代理日志，不发请求**。给出每个 key 的成败次数、整个池子"全挂 / 全好 / 抖动"的时段，以及哪些 key 像是走同一个上游。在 AnZhi-PC 上直接跑（默认读那里的日志）；在别的机器上把日志喂给标准输入：`ssh … "type <日志路径>" | node tools\key-stats.mjs`。
- `node tools\key-probe.mjs [--rounds 5] [--interval 20] [--sequential]`：**同步探测，有成本**（每轮每个 key 一个最小请求）。打印"同一时刻哪些 key 能用、哪些不能用"。直连中转本体，不经代理。

页面配色另有两个脚本：`palette-check.mjs`（复核）和 `palette-search.mjs`（重新搜一套），用法见上面「查询页面」。

## 改配置

`relay-proxy.config.json`：

- **16h 起查询页面的「设置」对话框能直接改**（保存即生效，不用手改文件）：刷新间隔、夜间规则、会话分流的两个开关和空闲分钟数、组内选 key 的策略和时长、New API 各分组的组间权重、兜底链等路由配置。见上面 16h 那一节。
- 手改文件也一样：改兜底链（`fallbacks`）、匹配规则、熔断时长、回探间隔（`fallback_probe_ms`）、重试间隔、请求体压缩（`upstream_gzip_level` / `upstream_gzip_min_bytes`）、边收边压边发（`upstream_stream`）、强制模型开关（`claude_session_force`，16f）：保存后 2 秒内生效。`key_error_pattern`（哪些报文算"这个 key 自身的问题"——换 key 就解决，包括 401 / 被封 / 自身额度·频率限额、**`[1302]` 账户速率限制（12-14f 起，同一请求换 key 试同一个模型）**、"分组下没有这个模型"、"令牌无权访问模型"；不用配：默认已经把中转的中英文提示语都写全了，含 `This token has no access to model …`）也一样。
- 改 `upstream` / `port` / `max_concurrent` / `log_file`：要 `-Action Restart`。
- 改 frp / 入口那一侧（属线上配置变更，先问用户并先备份）：主入口 `rh.1gh.net` 的 vhost 在 `D:\home\.envKeys\frp\AnZhi-PC\fli-frpc.toml`（`rh-fli`），旧 `6015` 的 TCP 转发在 `...\proxies\anzhi-base.toml`（`new_api_https`），TLS 证书与 `server_name` 在 AnZhi `D:\home\.app\devices\AnZhi-PC\nginx\conf\nginx.conf`（`127.0.0.1:8443`）；备用隧道 `666` 在本机 `D:\home\.envKeys\frp\vps247\` 下各机 `frpc.toml`（`http.rh` / `http.rh.visitor`）。

## 回滚与入口逃生

- **代理版本回滚**：按 `.ai-agents/relay-hub/部署与回滚.md` 的「回滚」节用 `builds/` 快照与 `backup-*` 回滚（不要用改 frp 代替版本回滚）。
- **代理进程本身起不来时的入口逃生**：当前链路是「frps（`rh-fli` / `new_api_https`）→ AnZhi nginx `127.0.0.1:8443`（`server_name rh.1gh.net`）→ `127.0.0.1:6016`」。现配置里**已经没有 `https2http` 插件**，**不要再照抄旧版「把 `anzhi-base.toml` 插件从 `https2http` 改成 `https2https`、`localAddr` 改 `new-api.gaojihealth.cn:443`」的做法**（会写出无效/冲突配置；`proxies/anzhi-base.toml` 里还定义了 `anzhi_rdp`，直接拿 `retired-web-20270101/anzhi-base.toml` 覆盖会报 `proxy name [anzhi_rdp] is duplicated`，`restore-6015-20270101/apply.log` 实测报过这个错）。
- 真要绕过代理直连公司中转（`new-api.gaojihealth.cn`）：属于线上 frp/nginx 变更，必须先备份现 `proxies/anzhi-base.toml`、`fli-frpc.toml` 与 `nginx.conf`、经用户批准后，单独改 nginx 的 `proxy_pass` 到可用后端或另加指向 `new-api.gaojihealth.cn` 的反代入口并验证 TLS/Host，重启前用 `frpc verify -c` 与 `nginx -t` 预检。历史备份 `anzhi-base.toml.bak-20261208` 与 `retired-web-20270101/` 只作历史对照，不直接覆盖。
