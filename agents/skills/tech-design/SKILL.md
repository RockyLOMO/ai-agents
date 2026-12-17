---
name: tech-design
description: generate a technical design / proposal markdown document (技术方案 / 技术设计文档) from a product document. use when the user asks to 写/生成 技术方案, 技术设计, 技术方案文档, tech design, tech proposal, technical solution doc, 接口设计文档, or to 把产品文档/prd 转成技术方案. first converts the source product doc (docx/pdf/pptx) to markdown with images extracted for reuse, then produces a business-domain/module-structured technical design covering system architecture, key flows, domain model, use cases, db schema, enum dictionary, api design (each api with backend logic highlighting key points and difficulties), existing-system review, external integration, pending/confirmed items, and test cases. uses mermaid diagrams that explicitly mark what is 新增(new) vs 改造(modified) vs 现有(existing). enums store numbers in both api and db with chinese in comments.
---

# 技术方案文档生成 (Tech Design / Proposal)

## Purpose

把产品文档（PRD / docx / pdf / pptx）转成可复用的 Markdown，并据此生成一份结构化、按业务领域或模块划分的**技术方案**。产出可评审、可直接指导编码与测试。

## When to Use

命中以下任一即触发：

- 「生成技术方案」「写技术设计」「出技术方案文档」「技术方案 md」「接口方案」
- 「把这个 PRD / 产品文档转成技术方案」「根据需求文档写技术方案」
- tech design / tech proposal / technical solution / design doc / 技术方案を出して

## Inputs

1. **源产品文档**：docx / pdf / pptx / md 路径（必备）。
2. **补充提示词**：用户在对话里追加的需求、约束、口径（可选但常见）。
3. **项目上下文**：当前仓库（用于「现有系统梳理」「外部集成」；全新项目可跳过）。

## Workflow

### Step 0 — 确认范围与产物路径

- 临时文件放 `.ai/tmp/`。
- **产物放「需求文档同级」目录，不新建目录**（用户偏好，优先于「非源码放 docs/」的通用约定）。约定记法：
  - `<需求文档>` = 源需求文档路径（如 `D:\projs\xxx\退款需求.docx`）
  - `<目录>` = 源文档**所在目录**（如 `D:\projs\xxx\`）
  - `<文档名>` = 源文档名去扩展名（如 `退款需求`）
- 所有产物直接落在 `<目录>` 下、与源文档平级（图片是唯一可能用到的子目录）：

```
<目录>/
├── 退款需求.docx                 # 源需求文档（用户提供，勿动）
├── 退款需求.md                   # 产品文档转换稿（可复用，勿删）
├── 退款需求-assets/              # 抽出的图片（含原型图；唯一子目录，仅因图片需要）
├── 技术方案.md                   # 最终产物（主方案）
├── 技术方案-原型接口.md           # 原型接口：定义内容的源（原型图 base64 内嵌，单文件可传）
└── 技术方案-原型接口.docx         # 由 .md 生成、嵌入原型图、单文件便于传递（派生产物，勿手改）
```

- **同名冲突**：`<目录>` 下已有同名 `技术方案.md` 等文件时，不得直接覆盖（per AGENTS 不可逆操作）——确认是更新则就地改；若是不同业务，加业务名前缀（如 `技术方案-退款.md`）。
- 用户另行指定目录/文件名时，以用户为准。

### Step 1 — 产品文档转 Markdown（并提前抽取图片）

目标：得到一份干净的、图片引用正确的 `<文档名>.md`，供本方案及后续复用。

> **默认第三方组件：[markitdown](https://github.com/microsoft/markitdown)**（微软，一套覆盖 docx / pdf / pptx / xlsx / 图片 / html）。**默认就用它**；它缺了或某格式保真不够，再按下表换/补。docx 表格与抽图保真更高可用 pandoc（常已装）。**若发现更合适的工具或缺工具，按 AGENTS 工具安装规则自行安装/替换**（先查本机 → 用户级便携 → 登记 `~\.agents\installed-tools.json`），无需逐次询问。

| 源格式 | 默认 | 备选/升级（缺了/保真不够时自行安装） |
| --- | --- | --- |
| docx | markitdown | **pandoc**（常已装，表格与 `--extract-media` 抽图保真更高，**docx 首选**） |
| pdf（文字版） | markitdown | MinerU / marker（复杂版式、公式、图表还原好） |
| pdf（扫描版/无文字层） | markitdown + OCR | Tesseract / PaddleOCR（需 OCR，先与用户确认再装） |
| pptx | markitdown | pandoc / LibreOffice（`soffice --convert-to`） |
| xlsx | markitdown | pandas / openpyxl |

**安装（首次用、本机缺时；长期复用 → 建议装到 `D:\home\.app` 下的 venv 并登记）：**

```bash
# 1) 先查
python -m pip show markitdown 2>/dev/null; pandoc --version 2>/dev/null | head -1

# 2) 缺则装（全格式一次性装；只要部分可改 [pdf,docx,pptx] 更轻）
python -m pip install "markitdown[all]"
# 或建长期复用 venv（推荐，符合 AGENTS 规则）：
#   D:\home\.app\markitdown-venv 里 python -m venv，再 pip install "markitdown[all]"
#   登记 installed-tools.json（type=python-venv 或 shell），不入项目 PATH
```

**转换命令：**

```bash
# 通用：markitdown（pdf/docx/pptx/xlsx/图片都适用）
markitdown "<需求文档>" -o "<目录>/<文档名>.md"

# docx 用 pandoc（抽图到 assets/，保真更高）
pandoc "<需求文档>" -o "<目录>/<文档名>.md" \
  --extract-media="<目录>/<文档名>-assets" \
  --wrap=none --toc --toc-depth=2 --markdown-headings=atx
```

**图片引用校验（关键）：**
- 转换后逐个核对 `![](...)` 能解析到真实文件；统一改成相对路径（正斜杠，如 `./<文档名>-assets/image1.png`）。
- markitdown/pandoc 释放的媒体目录（`media/` 等）按需重命名/并入 `assets/`。
- 扫描版 PDF 抽不全的图表，用文字描述补全并标注「[需人工补充图]」。
- **保留转换稿**：`<文档名>.md` 与 `<文档名>-assets/` 是可复用产物，**不要删除**。

### Step 2 — 梳理上下文

1. 通读 `<文档名>.md` + 用户补充提示词，提炼：业务目标、核心角色、关键业务流程、业务领域/模块与边界。
2. 改造型项目：扫描当前仓库（controller/service/mapper/feign/mq/entity/ddl）→ 填「现有系统梳理」与「外部集成」。
3. 全新项目：第 8 节「现有系统梳理」标注「全新项目，本节略」。

### Step 3 — 生成技术方案

按下方「输出模板（12 节）」逐节填写，遵循「图约定」「枚举约定」「接口 JSON 约定」「后端逻辑约定」。完成后向用户汇报产物路径与「待确认事项」首条。

### Step 4 — 原型接口视图（技术方案-原型接口.md → .docx）

**触发：每次新增或改动第 7 节 API，技术方案本体更新完后，按顺序产出两个同级文件**——先 `技术方案-原型接口.md`（定义内容的源），再由它生成 `技术方案-原型接口.docx`（嵌入原型图、单文件、便于传递给前端/PM）。**md 只用于定义/编辑内容，docx 是派生产物，不要手改 docx**（要改就改 md 再重转）。

**与第 7 节的关系：第 7 节的接口最全；原型接口 = 把第 7 节的接口按页面重新分组**（同一接口只出现在它被调用的页面；跨页公共接口单列）。**接口结构（方法/URL/名称/新增·改造/入参 JSON/返回 JSON）直接从第 7 节 copy 过来，原样粘贴、不缩写、不重写**；后端逻辑/重点难点仍留在第 7 节，本文不重复。目的是让前端拿到一个**按页面、自带原型图和完整入参返回**的单文件，无需在两份文档间跳。正因是 copy，**第 7 节每次改动都要整页重生成**，避免两份不一致。

来源：`<文档名>.md`（原型/页面流程）+ 第 7 节接口清单；原型页面顺序不明时，先在「待确认」列假设或问用户。

文件模板：

````markdown
# 原型接口清单 - <业务名>: <主题>

- 日期 / 状态
- 主方案：./技术方案.md（第 7 节接口最全；本文按页面 copy 其入参/返回 JSON。后端逻辑/重点难点、待确认等仍在主方案第 7、10 节）
- 用途：按原型流程顺序、以页面为单位汇总各页接口，供前端对接速查

## 原型流程顺序
1. 登录 → 2. 首页 → 3. 商品详情 → 4. 下单 → 5. 支付 → 6. 退款申请 → 7. 退款详情

## 各页接口清单

> 每页先放**原型图**（**base64 内嵌**：`![标题](data:image/png;base64,...)`，取自产品文档转换时抽出的图；写稿时先用相对路径，4.2 脚本统一内嵌），再列该页涉及的接口；**接口结构（方法/URL/名称/新增·改造/入参 JSON/返回 JSON）直接从第 7 节 copy 过来，原样粘贴、不缩写**。内嵌后整个 md 单文件即可传递；找不到对应页原型图写「[缺原型图，待补]」，不留空链接。

### P1 登录页（流程第 1 步）
- 调用时机：进入应用首屏

![P1 登录页原型](data:image/png;base64,iVBORw0KGgo……)

#### 登录 [改造]
- POST /api/login
- 入参 / 返回 JSON：copy 自第 7 节（原样粘贴，含字段类型注释）

### P4 下单页（流程第 4 步）
- 调用时机：页面加载 / 点击「提交订单」

![P4 下单页原型](data:image/png;base64,iVBORw0KGgo……)

#### 订单预览 [新增]
- GET /api/order/preview
- 入参 / 返回 JSON：copy 自第 7 节

#### 提交订单 [新增]
- POST /api/order
- 入参 / 返回 JSON：copy 自第 7 节

### P6 退款申请页（流程第 6 步）
- 调用时机：点击「申请退款」

![P6 退款申请页原型](data:image/png;base64,iVBORw0KGgo……)

#### 创建退款 [新增]
- POST /api/refund
- 入参（copy 自 7.1.1）:
```json
{
  "orderNo": "OD20260806001", // String - 订单号
  "amount": 100.00,           // BigDecimal - 退款金额
  "reason": "商品瑕疵",        // String - 退款原因
  "channel": 1                // Integer - 渠道: 1=APP 2=Web
}
```
- 返回:
```json
{
  "code": 0, "msg": "ok",
  "data": { "refundNo": "RF20260806001", "status": 0 } // status 见枚举 RefundStatus
}
```

## 公共接口（跨页）
| 方法 | URL | 名称 | 新增/改造 | 说明 |
| --- | --- | --- | --- | --- |
| GET | /api/dict | 字典 | 现有 | 枚举下拉 |

## 全量接口一览（按页面）
| 页面 | 方法 | URL | 名称 | 新增/改造 |
| --- | --- | --- | --- | --- |

## 统计
- 新增接口 N 个 / 改造接口 M 个（与第 7 节一致）

## 待前端确认
- 字段命名/枚举口径、分页排序约定、统一错误码等
````

4.1 写 md 要点：

- 每页**先原型图、再接口清单**；写清**调用时机**（页面加载/点按钮/轮询/提交）——前端最关心。
- 原型图：**写稿时**用相对路径 `./<文档名>-assets/xxx.png`（便于编写），**定稿前由 4.2 脚本内嵌成 base64**（最终形态 `![标题](data:image/png;base64,...)`，md 单文件可传）；**禁止手贴 base64**。
- **接口结构直接 copy 第 7 节**：方法/URL/名称/新增·改造/入参 JSON/返回 JSON 原样从第 7 节复制到对应页下，不缩写、不另写；后端逻辑/重点难点仍只在第 7 节（本文不重复）。正因如此，**第 7 节一改就要整页重生成**，避免两份不一致。
- 页面顺序严格按原型走查顺序；跨页公共接口（鉴权、字典、上传）单列「公共接口」。
- 新增/改造统计与第 7 节保持一致。

4.2 图片内嵌 base64（让 md 单文件可传，**必做**）：

- **写稿时用相对路径**，定稿前用下面脚本把 `./<文档名>-assets/*` 一次性替换成 `![标题](data:image/png;base64,...)`。**禁止手贴 base64**——脚本直读磁盘文件，base64 不经过对话上下文（手贴几百 KB 的图会撑爆上下文）。

```bash
python - "<目录>/技术方案-原型接口.md" <<'PY'
import base64, re, sys, pathlib
p = pathlib.Path(sys.argv[1]); md = p.read_text(encoding="utf-8")
def repl(m):
    alt, src = m.groups(); f = p.parent / src[2:]
    if not f.exists(): return m.group(0)  # 缺图保留原样，事后按警告补
    mime = {"png":"image/png","jpg":"image/jpeg","jpeg":"image/jpeg",
            "gif":"image/gif","svg":"image/svg+xml"}.get(f.suffix[1:].lower(),"image/png")
    return "![%s](data:%s;base64,%s)" % (alt, mime, base64.b64encode(f.read_bytes()).decode())
md, n = re.subn(r"!\[([^\]]*)\]\((\./[^\s)]+)\)", repl, md)
p.write_text(md, encoding="utf-8"); print("inlined %d images" % n)
PY
```

- 内嵌后 md 不再依赖图片目录，**单文件即可传递**；pandoc 实测支持 data URI，转 docx 时照常嵌入。
- **每次重新生成 md 都要重跑本脚本**（重生成时先用相对路径写，再内嵌）。
- 图多/图大时 md 会变大（每 1 MB 图 ≈ 1.37 MB base64），必要时先压缩图片再内嵌。

4.3 生成 docx（4.2 内嵌完立刻转，pandoc 已装；**每次改完 md 都重转**）：

```bash
# 图已 base64 内嵌，pandoc 直接嵌入 docx；--resource-path 兜底处理可能残留的相对路径图
pandoc "<目录>/技术方案-原型接口.md" \
  -o "<目录>/技术方案-原型接口.docx" \
  --resource-path="<目录>" --toc --toc-depth=2
```

- 中文默认即可；要统一样式可加 `--reference-doc=模板.docx`（可选）。
- 转完检查：docx 里每页原型图都在；缺图 pandoc 会警告，按警告补图或标「[缺原型图，待补]」后重转。
- **md 是源、docx 是派生**：只改 md 再重转，不手改 docx。

完成后向用户汇报：技术方案路径、原型接口 `.md` 与 `.docx` 路径、待确认事项首条。

---

## 图约定（Mermaid + 新增/改造/现有 标注）

**所有图统一用 Mermaid**（GitHub/VS Code/Typora/GitLab 原生渲染，可 diff、可维护）。**每张图必须能看出哪些是新做、哪些是改造。** 用两道保险：

1. **标签内联标注**（所有图型通用）：在节点/步骤/实体名后直接追加 `(新增)` `(改造)`，如 `订单服务(改造)`、`退款审核(新增)`。
   > **Mermaid 必坑**：节点标签一旦含 `()`、空格、`:`、`/` 等特殊字符，**必须用双引号包住整个标签**，否则报 Parse error（`Expecting ... got 'PS'`，PS 即左括号 `(`）。写法：`O["订单服务(改造)"]:::mod`、`GW["API 网关"]:::ext`、用例圆角形 `UC(["发起退款(新增)"]):::new`。括号必须成对出现在引号内。
   > classDiagram 的关系标签（`A --> B : label`）不允许括号——新增/改造信息用 `%% 注释` 或图例说明，不要塞进 label。
2. **颜色区分**（flowchart / 架构图 / state 图支持 `classDef`）：

```mermaid
flowchart LR
  U["用户服务"]:::ext --> O["订单服务"]:::mod --> R["退款服务(新增)"]:::new
  classDef new fill:#d4edda,stroke:#28a745,stroke-width:2px,color:#155724
  classDef mod fill:#fff3cd,stroke:#ffc107,stroke-width:2px,color:#856404
  classDef ext fill:#f1f3f5,stroke:#6c757d,color:#495057
```

3. **图例**：每张图下方写一行 markdown 图例：`图例：🟢新增 / 🟡改造 / ⚪现有`。
4. **erDiagram / sequenceDiagram 不支持 classDef**：仅用「标签内联标注 + 图例」表达新旧；切勿依赖颜色。

---

## 枚举约定

- **接口 JSON 与数据库列都存数字**（如 `status: 1`），**文档注释 / 字段说明写对应中文**。
- DB 注释示例：`status tinyint DEFAULT 1 COMMENT '状态 1=启用 0=禁用'`。
- 代码侧给出枚举类（业务模式按项目既有写法，MyBatis Plus 等），值与中文一致。

---

## 接口 JSON 约定

JSON 无原生类型，**在每个字段后用行内注释写「类型 - 中文说明」**，枚举字段附数字含义：

```json
{
  "userId": 123,          // Long - 用户ID
  "orderNo": "OD20260806001", // String - 订单号
  "status": 1,            // Integer - 状态: 0=禁用 1=启用
  "items": [              // Array<Item> - 商品列表
    { "skuId": 88, "qty": 2 } // skuId=Long商品SKU qty=Integer数量
  ]
}
```

- 每个接口标注 **[新增]** 或 **[改造]**；改造的需说明改动点。
- 返回体沿用项目既有 `code/msg/data` 包装（业务模式，不裸返），不强制命名。

---

## 后端逻辑约定（接口必填，重点写重点难点）

每个 API 接口除「入参/返回」外，**必须写「后端逻辑」**，且要**把重点、难点写出来**，不能只列步骤：

- **后端逻辑**：按处理顺序列关键步骤（校验→鉴权→业务计算→持久化→外部调用→返回），每步点到为止。
- **重点难点**：单列一节，挑出真正有技术含量或风险处并给出对策，典型如：
  - 并发/竞态（超卖、超退、超领）→ 分布式锁、乐观锁版本号、DB 唯一约束兜底
  - 幂等 → 唯一键/防重令牌/状态机
  - 事务与一致性 → 本地事务边界、跨服务最终一致（事务消息/本地消息表/对账）
  - 性能瓶颈 → N+1、热点行、慢查询、批量、缓存、限流
  - 资金/库存等强一致 → 对账、冲正、补偿
  - 高性能路径 → 零分配、线程模型、背压、引用计数（ByteBuf 释放）

过细的实现（伪代码级别）只在难点处展开，避免把方案写成代码。

---

## 输出模板（12 节）

文件头：

````markdown
# 技术方案 - <项目/模块名>: <主题>

- 日期: <YYYY-MM-DD>
- 作者: <agent/owner>
- 关联产品文档: <目录>/<文档名>.md
- 状态: 草稿 / 评审中 / 已定稿

> 领域/模块边界：<一句话说明本方案覆盖哪些领域/模块，以及与其它模块的边界>

## 目录
1. 系统总体架构
2. 关键流程
3. 领域模型实体
4. 用例图
5. 数据库表设计
6. 枚举字典
7. API 接口设计
8. 现有系统梳理（新项目略）
9. 外部集成设计
10. 待确认事项
11. 已确认事项
12. 测试用例
````

### 1. 系统总体架构（含图）

- 用 flowchart 画分层架构（接入层 / 网关 / 业务服务 / 领域 / 数据 / 外部依赖）。
- 标注新增/改造节点；图例与颜色见「图约定」。
- 附文字：各层职责、本方案涉及的服务、部署与线程模型要点（高性能项目注明 EventLoop/线程模型/堆外内存监控指标）。

```mermaid
flowchart TB
  subgraph 接入["接入层"]
    WEB["Web 前端"]:::ext
    APP["APP"]:::ext
  end
  GW["API 网关"]:::ext
  OSVC["订单服务(改造)"]:::mod
  RSVC["退款服务(新增)"]:::new
  DB[("订单库")]:::ext
  WEB --> GW --> OSVC --> RSVC
  OSVC --> DB
  classDef new fill:#d4edda,stroke:#28a745,stroke-width:2px,color:#155724
  classDef mod fill:#fff3cd,stroke:#ffc107,stroke-width:2px,color:#856404
  classDef ext fill:#f1f3e5,stroke:#6c757d,color:#495057
```

图例：🟢新增 / 🟡改造 / ⚪现有

### 2. 关键流程图（含图）

- 每个核心业务流程一张图（sequenceDiagram 或 flowchart），覆盖正向 + 异常/回退。
- 标注新增/改造步骤（标签内联 `(新增)`/`(改造)` + 图例）。

```mermaid
sequenceDiagram
  participant U as 用户
  participant GW as 网关(现有)
  participant O as 订单服务(改造)
  participant R as 退款服务(新增)
  U->>GW: 发起退款
  GW->>O: 校验订单(改造)
  O->>R: 创建退款(新增)
  R-->>O: 退款单号
  O-->>U: 退款受理成功
  Note over R: 失败时回滚并补偿(新增)
```

图例：标签含 `(新增)` 为新增步骤，`(改造)` 为改造步骤。

### 3. 领域模型实体（含图）

- 用 classDiagram 画领域实体、属性、关系（聚合/组合/继承）。
- 新增实体 `(新增)`、改造实体 `(改造)`；属性级改动在注释里说明。

```mermaid
classDiagram
  class Order {
    +Long id
    +String orderNo
    +Integer status
  }
  class RefundOrder {
    +Long id
    +Long orderId
    +Integer refundStatus
  }
  %% RefundOrder 为新增实体（classDiagram 标签勿含括号，新增/改造用注释或图例）
  Order "1" o-- "0..*" RefundOrder : 发起
```

图例：`(新增)`/`(改造)` 标注于实体名后。

### 4. 用例图

- Mermaid 无原生用例图，用 flowchart 近似：主参与者用圆角节点连用例，`Actor -- UC`。
- 标注新增用例。

```mermaid
flowchart LR
  C((买家)):::ext
  CS((客服)):::ext
  UC1(["发起退款(新增)"]):::new
  UC2(["审核退款(新增)"]):::new
  UC3(["查看订单"]):::ext
  C --> UC1 --> UC2
  CS --> UC2
  C --> UC3
  classDef new fill:#d4edda,stroke:#28a745,color:#155724
  classDef ext fill:#f1f3f5,stroke:#6c757d,color:#495057
```

图例：🟢新增 / ⚪现有

### 5. 数据库表设计（含图：表关系 + 索引）

- 先用 erDiagram 画表关系（标注新表 `(新增)`、改表 `(改造)` + 图例）。
- 再用 markdown 表格给每张表的 DDL：字段 | 类型 | 非空 | 默认 | 注释；并单列「索引」：名称 | 字段 | 类型(主键/唯一/普通) | 用途。
- 索引/类型以项目实际 DB 版本为准，不写死版本号；高性能路径注明覆盖索引、避免回表。

```mermaid
erDiagram
  ORDER ||--o{ REFUND_ORDER : "1对多(新增)"
  ORDER {
    bigint id PK
    varchar order_no "唯一"
    tinyint status "1=启用 0=禁用"
  }
  REFUND_ORDER {
    bigint id PK
    bigint order_id FK
    tinyint refund_status "0=待审核 1=通过 2=拒绝"
  }
```

图例：表名含 `(新增)` 为新表，`(改造)` 为新增字段/索引的既有表。

DDL 示例：

| 字段 | 类型 | 非空 | 默认 | 注释 |
| --- | --- | --- | --- | --- |
| id | bigint | Y | - | 主键 |
| order_no | varchar(32) | Y | - | 订单号 |
| status | tinyint | Y | 1 | 状态 1=启用 0=禁用 |

索引：

| 名称 | 字段 | 类型 | 用途 |
| --- | --- | --- | --- |
| uk_order_no | order_no | 唯一 | 订单号唯一约束 |
| idx_user_created | user_id, created_at | 普通 | 按用户+时间查询 |

### 6. 枚举字典

- 表格列出每个枚举：枚举名 | 值(数字) | 中文 | 使用处(接口字段/DB列)。
- 遵循「枚举约定」：接口与 DB 均存数字，注释写中文。

| 枚举 | 值 | 中文 | 使用处 |
| --- | --- | --- | --- |
| RefundStatus | 0 | 待审核 | RefundOrder.refund_status / 接口 status |
| RefundStatus | 1 | 通过 | 同上 |
| RefundStatus | 2 | 拒绝 | 同上 |

代码示例（业务模式，沿用项目既有写法）：

```java
/** 退款状态：接口与DB均存数字，注释写中文 */
public enum RefundStatus {
    PENDING(0, "待审核"), APPROVED(1, "通过"), REJECTED(2, "拒绝");
    public final int code; public final String label;
    RefundStatus(int code, String label) { this.code = code; this.label = label; }
}
```

### 7. API 接口设计（按业务领域/模块分段，每个接口含后端逻辑 + 重点难点）

- 按领域或模块分二级标题（`### 7.x <模块>`）。
- 每个接口给：名称、方法、URL、**[新增]/[改造]**、入参 JSON（字段类型+注释，见「接口 JSON 约定」）、返回 JSON、**后端逻辑 + 重点难点**（见「后端逻辑约定」）。

````markdown
### 7.1 退款模块

#### 7.1.1 创建退款 [新增]
- 方法: `POST`
- URL: `/api/refund`
- 入参:
```json
{
  "orderNo": "OD20260806001", // String - 订单号
  "amount": 100.00,           // BigDecimal - 退款金额
  "reason": "商品瑕疵",        // String - 退款原因
  "channel": 1                // Integer - 渠道: 1=APP 2=Web
}
```
- 返回:
```json
{
  "code": 0, "msg": "ok",
  "data": { "refundNo": "RF20260806001", "status": 0 } // status见枚举RefundStatus
}
```
- 后端逻辑:
  1. 校验：orderNo 存在且为当前用户所有；订单状态允许退款；金额 > 0
  2. 计算可退：实付 − 已退合计 − 冻结中退款
  3. 退款单落库（status=待审核），发审核 MQ
  4. 返回退款单号
- 重点难点:
  - **并发防超退**：多请求同时退款 → 可退余额竞态。对策：`order_no` 维度分布式锁 + DB 乐观锁（版本号）；最终由 `uk_order_no` + 金额校验兜底
  - **幂等**：同一 orderNo+amount 视为同一笔 → 防重令牌（Redis）+ 退款单唯一键
  - **跨服务一致**：退款服务与订单服务跨库 → 本地消息表 + 对账兜底，不跨库大事务
````

### 8. 现有系统梳理（新项目略）

- 全新项目：标注「全新项目，本节略」。
- 改造型项目：列出受影响的现有模块/服务/表/接口，说明现状与本次改动面（对接第 1、7、9 节）。

### 9. 外部集成设计

- 列出依赖的其他微服务 / 中间件 / 组件：名称 | 调用方式(Feign/RPC/MQ/Redis/HTTP) | 契约(方法/Topic/Key) | 是否新增/改造 | 备注(超时/重试/幂等/背压)。
- 高性能项目：标注 DNS 解析方式、连接池、线程模型、背压与限流。

### 10. 待确认事项（写代码前需明确）

- 编号列出未决问题：影响面、可选方案、建议倾向、期望确认人/时间。

### 11. 已确认事项

- 「待确认」中已确认的条目**转移**到此：决策结论 + 原因 + 确认人/时间。原「待确认」对应条目标注已迁出或删除，避免两处并存。

### 12. 测试用例（测试与验证）

- **先用思维脑图给出测试覆盖结构**（按 正向 / 边界 / 异常并发 / 非功能，或按模块分组），一眼看全覆盖面与缺口。脑图节点文字不含括号（mindmap 对括号敏感，见「图约定」）：

```mermaid
mindmap
  root((退款测试))
    正向流程
      正常退款
      全额退款
      部分退款
    边界场景
      金额等于可退上限
      金额为零
      订单临界状态
    异常与并发
      重复退款
      并发超退
      权限不足
      跨库一致性
    非功能
      性能压测
      幂等重放
      对账补偿
```

- 再用表格细化：用例编号 | 场景 | 前置数据 | 操作 | 预期结果 | 类型(单测/集成/接口)。
- 覆盖正向 + 边界 + 异常（权限、幂等、并发、回滚补偿），并覆盖第 7 节各接口的「重点难点」对应场景；脑图分支与表格用例一一对应，脑图加分支就补表格用例。

| 编号 | 场景 | 前置 | 操作 | 预期 | 类型 |
| --- | --- | --- | --- | --- | --- |
| T01 | 正常退款 | 订单已支付 | POST /api/refund | code=0, status=0 | 接口 |
| T02 | 重复退款 | 同一订单 | 两次发起 | 第二次拒绝 | 集成 |
| T03 | 并发超退 | 余额仅够一笔 | 并发两笔 | 仅一笔成功 | 集成 |

---

## 质量与完成规则

- **领域/模块划分清晰**：方案整体按业务领域或模块分块，明确边界；第 7 节 API 同步按模块分段。
- **接口含后端逻辑与重点难点**：每个 API 必有「后端逻辑」步骤 + 单列「重点难点」与对策，不能只给入参出参。
- **API 改动同步原型接口视图（md + docx）**：每次新增/改动第 7 节接口，本体更新后先出 `技术方案-原型接口.md`（= 第 7 节接口按页面重新分组；每页原型图（**4.2 脚本内嵌 base64，md 单文件可传**） + 该页接口，**入参/返回 JSON 直接 copy 自第 7 节** + 调用时机 + 新增/改造统计），再用 pandoc 转出 `技术方案-原型接口.docx`（单文件传递）。md 是源、docx 是派生，勿手改 docx。
- **测试含脑图**：第 12 节先用 mindmap 给出覆盖结构，再细化表格，两者一一对应。
- **图能区分新旧**：每张图都体现新增/改造（标签 + 图例，架构图加颜色）。
- **枚举与 DB 一致**：接口与 DB 均存数字，注释写中文，值与「枚举字典」一致。
- **闭环**：「待确认」与「已确认」一一对应，已确认的及时迁移。
- **证据优先**：声明「完成」前给出产物路径与（如已运行）转换/校验命令的实际输出；未做转换校验时如实写「未验证」。
- **遵循 AGENTS**：高性能项目关注零分配/引用计数/线程模型/监控指标；业务项目逻辑下沉 Service、包装返回、入参校验按项目实际依赖（javax/jakarta）。
- 不擅自提交/删除/覆盖正式文件；`.ai/tmp/` 临时产物用完可清理。

## 触发示例

- `生成技术方案` / `$tech-design 根据这份 PRD 写技术方案`
- `把 docs/prd/退款需求.docx 转成 md 并生成技术方案`
- `tech design for the order-refund module, mark new vs modified, include backend logic`
- `根据产品文档 + 我说的这些点，生成技术方案 md`
