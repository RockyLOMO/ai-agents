---
name: ec-item
description: 解析电商商品链接（京东/淘宝/天猫）并返回商品详细信息。当用户消息中出现 item.jd.com、item.taobao.com、detail.tmall.com、e.tb.cn 等商品链接或京东/淘宝商品 ID，并想查询商品信息时使用。只走远程 rx-mimic 服务（cloud.f-li.cn v1 API）；仅当 AnZhi 服务器连接层不可达时才启动本地兜底。
---

# 电商商品链接 → 商品详情

用户发来商品链接（可能带 ?pcdk=...&spm=a... 等跟踪参数，忽略即可），识别平台、提取商品 ID，调用爬虫服务抓取详情，整理后返回。

## 0. 服务路由：只用远程，AnZhi 挂掉才动本地（强制）

**默认且只走远程（AnZhi）服务。除非 AnZhi server 挂掉，否则绝不启动/使用本地服务。**

- 凭据：读 `D:\home\.envKeys\rx-mimic-access.json` 的 `baseUrl` 与 `apiKey`（**只在本会话内存中使用，严禁把 key 打印到输出/日志/提交内容里**；远程地址即 `https://cloud.f-li.cn:6400/crawler/api/v1`）。
- 远程探活：`GET {base}/tasks/probe-ec-item`（带 Bearer）——`404`/`400` = 服务正常（400 是 taskId 格式校验，同样证明鉴权与服务活着）。
- **判定「AnZhi 挂掉」的唯一标准**（同时满足才算）：
  1. 连接层失败：超时 / DNS 解析失败 / 连接拒绝，或网关类 `502`/`503`/`504`；
  2. 连续 2 次复测仍如此。
  此时才走第 2b 节启动本地兜底，并在回复里注明「AnZhi 不可达，已切本地」。
- **以下情形都不算挂、一律不启动本地**：
  - `401` key 失效 / `400` 参数错 / `404` / `409` / `500` 应用内部错——远程活着，把错误如实告知用户即可；
  - 任务 `FAILED`（含 `PAGE_CHANGED` 等业务失败）——按第 2 节假阴性规则取 result 处理，仍失败就如实报告，**不拿本地重跑**；
  - 搜索无结果 / 字段为空——重新提交远程任务即可。
- 本地兜底期间每次新请求先重探远程，恢复即切回；远程恢复后不再动本地。

## 1. 识别平台并提取商品 ID

| 平台 | URL 特征 | 提取 | action / 入参 |
| --- | --- | --- | --- |
| 京东 | `item.jd.com/(\d+)\.html`、`m.jd.com/product/(\d+)\.html` | skuId | `jdProductDetail` / `{"skuId":"..."}` |
| 淘宝 | `item.taobao.com/item.htm?id=(\d+)` | itemId | `tbProductDetail` / `{"itemId":"..."}` |
| 天猫 | `detail.tmall.com/item.htm?id=(\d+)` | itemId | 同淘宝 |
| 淘短链 | `e.tb.cn/h5/xxx`、`m.tb.cn/xxx` | 无法直接提取 | `{"productUrl":"<原样URL>"}` |

- 纯数字 ID 且上下文明确平台时也接受；多链接逐个处理；平台不明时先问用户。
- `skuId`/`productUrl` 二选一，另一侧自动补全。

### 1b. 京东自营搜索与过滤

**服务端没有自营过滤参数**，找京东自营商品的完整手法（两层）：

1. **搜索层过滤**：搜索关键字拼成 `{关键字} 自营`（空格 + 自营二字），京东搜索语法把自营货源顶到前排：
2. **详情层核实**：搜索结果 `shopName` 常为空（懒加载浮动），语法只是加权非严格过滤；要确认自营，对候选（按价格升序）逐个跑详情，用第 3 步判定规则（`shopName` 含「自营」子串）核实，找到即停。

### 1c. 搜索分页

两平台搜索（`jdSearchProduct`、`tbSearchProduct`）按 `maxResults` **自动翻页**，无需传页码：

- 页数 = ceil(期望条数 / 第一页实际条数)；京东一页约 30 条、淘宝约 46 条（以实际为准）。
- 安全上限 8 页；条数够/无下一页/两页同批商品即停。
- 要多量商品直接给大 `maxResults`（上限 100）；翻页进度看结果 diagnostics 的 `pageSize`/`pagesNeeded`/`pagesFetched`（淘宝另有 `channel=ajax|page`）。

## 2. 远程提交（v1 API，默认路径）

```bash
IDEMPOTENCY_KEY="ec-item-${itemId}-$(date +%Y%m%d%H%M)"
curl -s -m 20 -X POST "$BASE/tasks" \
  -H "Authorization: Bearer $API_KEY" \
  -H "Idempotency-Key: $IDEMPOTENCY_KEY" \
  -H "Content-Type: application/json" \
  -d '{"action":"jdProductDetail","request":{"skuId":"100310289393","downloadImages":false}}'
# 202 + {"data":{"taskId":"..."}}；taskId 是字符串，原样保存
```

- action：详情 `jdProductDetail`/`tbProductDetail`；搜索 `jdSearchProduct`/`tbSearchProduct`（request 用对应平台 DTO；`downloadImages` 默认 false，要图才 true）。
- `Idempotency-Key` 用业务稳定键（同 action+同参重试返回原任务，不重复入队）。

轮询与取结果：

```bash
curl -s -m 15 -H "Authorization: Bearer $API_KEY" "$BASE/tasks/$TASK_ID"          # 状态
curl -s -m 15 -H "Authorization: Bearer $API_KEY" "$BASE/tasks/$TASK_ID/result"   # SUCCESS 后取结果
```

- 状态：`PENDING` → `RUNNING` → `SUCCESS`/`FAILED`；另有 `WAITING_USER`（人工接管中）。
- **`FAILED` 时也取一次 result**：远程校验器可能假阴性（如 `businessStatus=PAGE_CHANGED`）而业务数据实际完整（title/price/shopName/specs 都在）——result 有数据就正常输出，注明「远端校验标记失败但数据完整」；result 确无数据才算真失败。
- `WAITING_USER`：浏览器在 AnZhi 运行机桌面（不在本机）——告知用户需人工在远端处理（或等管理员），处理完成后 `POST $BASE/tasks/$TASK_ID/resume` 恢复。
- 取消：`POST $BASE/tasks/$TASK_ID/cancel`。每 8-10s 轮询一次，远程单任务通常 1-3 分钟。
- 中文关键字搜索（远程同样）：请求体写 UTF-8 临时文件后 `curl -d @file`，避免乱码。

## 2b. 本地兜底（仅当 AnZhi 连接层不可达：超时/DNS/拒绝/502/503/504 复测 2 次；其余任何错误都不进本节）

探活 `http://127.0.0.1:81/custom/jd/task/1`（200/404 = 存活；000 = 未运行）。未运行时启动（WMI 脱离会话进程树）：

```powershell
powershell -c "Invoke-CimMethod Win32_Process -MethodName Create -Arguments @{CommandLine='cmd /c D:\projs_r\rx-mimic\start-crawler-detached.bat'}"
```

轮询探活直到 200/404（每 5s，最多 4 分钟）；日志 `D:\projs_r\rx-mimic\data\logs\crawler-service.log`。

本地端点（与远程 action 一一对应，无鉴权/幂等头）：

- 京东详情：`POST /custom/jd/product/detail`，body `{"skuId":"...","downloadImages":false}`，轮询 `GET /custom/jd/task/{taskId}`
- 淘宝详情：`POST /custom/tb/item/detail`，body `{"itemId":"...","downloadImages":false}`，轮询 `GET /custom/tb/task/{taskId}`
- 搜索：`POST /custom/jd/search` / `POST /custom/tb/search`；取消 `POST /custom/{jd|tb}/task/{id}/cancel`（仅 PENDING）

本地 `WAITING_USER`/`LOGIN_REQUIRED` 时浏览器在**本机**弹出，人工扫码/过验证码后程序自动继续（登录等待 180s、验证码人工 120s）。

## 3. 整理输出

SUCCESS 后从 result（远程 `GET .../result`；本地 `data.result`）整理（用 python -c 解析 JSON，别用裸 grep）。临时文件落 `%TEMP%\ai\<YYYYMMDD>\ec-item\`。

两平台字段同构：`title`、`price`、`shopName`、`specs[]`（name/value）、`mainImages[]`/`detailImages[]`（url/localPath/fileName）；京东详情另有 **`goodRate`（当前商品好评度，如 `100%好评`）**——点了「当前商品」后的真实值，不是评价区入口汇总。搜索卡片 `items[]` 另有 `goodRate`/`commentCount`/`soldCount`。

输出格式（Markdown 表格/列表）：

- **标题 / 价格 / 链接**
- **店铺与自营判定**（必输出，单独一行醒目展示）：
  - 京东：`shopName` 含「自营」子串（自营店命名 `XX京东自营旗舰店/自营专区`）→ `店铺：{shopName}｜**自营** ✅`；否则 `店铺：{shopName}｜第三方店`
  - 淘宝/天猫：无自营概念 → `店铺：{shopName}｜{淘宝店/天猫店}`
  - shopName 为空（懒加载浮动）→ 重新提交任务补齐，勿省略
- **好评度（京东）**：详情必列 `goodRate`；为空 = 评论过少无面板（如实标注，不算失败，诊断 `goodRateScope=currentSku` 证明取的是当前商品）。搜索卡片可顺带 `goodRate`/`commentCount`/`soldCount`（`soldCount` 如「已售1万+」较稳）
- **规格参数**：`specs[]` 全量列 name=value；`specs` 常只有 5-14 条基础项，**关键参数（分辨率/量程/功率/材质/套装清单等）往往只在详情长图里**——按 3b 节读图补齐，不要因 specs 缺失就答「未标注」
- **图片**：mainImages/detailImages 数量 + 按 3b 读出的图内信息（不跳过图片内容）
- **诊断**：`loginRequired`、`fingerprintPassed` 异常时才提
- 注明本次走的是**远程**还是**本地兜底**

### 3b. 详情图内容分析（必做，不跳过图片）

详情长图承载参数表、套装清单、尺寸图、使用说明——**只看 specs 会漏关键信息**。图片 URL 是公开 CDN（京东 360buyimg / 淘宝 alicdn），本地直接下载分析，不需要登录或爬虫服务：

1. **下载**（远程/本地模式的 result 里都有 `detailImages[].url`）：
   - 京东 `xxx.jpg.avif` → **去掉 `.avif` 后缀** curl 即得 `image/jpeg`（内容协商产物，去掉后缀是原图）；
   - 存 `%TEMP%\ai\<YYYYMMDD>\ec-item\{itemId}_d{N}.jpg`；单张下载失败跳过，不算任务失败。
2. **视觉分析**：用全局 `gj-vision` skill（或图片识别工具）逐张读图，提问式 prompt 提取：参数表数值（分辨率/量程/精度/功率/尺寸/材质）、套装清单（耦合剂/试块/配件）、认证信息。
3. **挑图策略**（长图可达 15-20 张，控制成本）：
   - 用户问具体参数 → 优先读中前段（参数表通常在第 3-8 张）+ 出现表格/数字阵列特征的图；
   - 要完整商品信息 → 逐张读（前 12 张基本覆盖参数+清单，中后段多为场景营销图可粗读）；
   - `detailImages=0`（如手机等文本模块品类）→ 如实说明该品类详情以文字模块为主，无长图可读。
4. **合并输出**：图内参数并入「规格参数」区，逐项标注来源（如 `分辨率 0.01mm（详情图 5）`）；与 `specs[]` 冲突时以详情图为准（通常更详细）并注明差异。

## 异常处理

| 现象 | 处理 |
| --- | --- |
| 远程 401 | key 失效：告知用户检查 `rx-mimic-access.json` / 服务端 `crawler.task-api.api-keys` 配置 |
| AnZhi 连接层失败（超时/DNS/拒绝/502/503/504）复测 2 次 | 判定 AnZhi 挂 → 切本地兜底（2b）并告知用户 |
| 远程 `401`/`400`/`409`/`500` 或任务 `FAILED` | **AnZhi 活着**：如实报告错误/按假阴性规则取 result，不启动本地 |
| `WAITING_USER`（远程） | 人工在 AnZhi 桌面处理登录/验证码，完成后 `POST /tasks/{id}/resume` |
| `LOGIN_REQUIRED`/验证码（本地） | 本机浏览器弹出，人工处理（3 分钟/120 秒窗口），重新提交任务等登录完成 |
| 淘宝「确认继续用以下账号登录」续期页 | 程序自动点击续期，一般无需处理；卡住时重新提交 |
| 价格/字段为空 | 页面懒加载浮动，重新提交任务即可 |

## 约束与背景

- 不要绕过登录/验证码；登录与验证码由人工完成。
- apiKey 只从 `D:\home\.envKeys\rx-mimic-access.json` 读取，不写入任何输出、日志、文档或提交内容。
- 本地源码在 `D:\projs_r\rx-mimic`（端口 81，`/custom` 兼容接口不对公网开放）；远程契约详见 `docs/README.md`（v1 API 章节）、平台细节 `docs/jd.md`、`docs/tb.md`。
- 远程结果由服务端保留（默认 7 天）；本地结果追加在 `rx-mimic/data/{jd-mall,tb}/output.jsonl`。
