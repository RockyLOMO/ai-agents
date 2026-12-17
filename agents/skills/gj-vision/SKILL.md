---
name: gj-vision
description: Recognize images and videos into text via company relay (new-api) + vision models — accuracy-first model selection (kimi-k3 default for both images and video per the 2026-11-23 benchmark, cross-vendor auto-fallback to glm-5.4 / minimax-m3), auto-checks /v1/models first. Use when the user asks to 识图/识视频/看图/读视频/图片提取文字/识别截图/视频内容识别/这张图说了什么/这段视频讲了什么, or provides an image or video file and wants its content described or text extracted — always for video, for verbatim transcription, for screenshots with small dense text or long numbers (order IDs, phone numbers), and in sessions whose main model cannot see images; a plain Read is enough only for a rough glance at what an image is (native vision of glm-5.4 misreads ~1/4 of order numbers and names in dense small-text screenshots). Also the designated fallback when ANY other vision path fails (MCP error 4xx/5xx, error body like code 1210 图片输入格式/解析错误, empty result, model says it can't see the image) — rerun the file via gj-vision and label the answer as vision-model fallback.
---

# gj-vision — 识图识视频（kimi-k3 图片+视频，走公司中转）

**选型标准（2026-11-15 用户拍板）：识别正确率优先，速度仅作参考。**

底层调公司中转（new-api，凭证自动读 `~/.claude/settings.json`，脚本不存密钥）把图片/视频识别成文字。
**每次运行先 GET `/v1/models` 自检**：所需模型不在列表则打印提示并 exit 2，**不发起识别**——把提示原文（含现有模型清单）转告用户即可。
注意：**在 /v1/models 列表 ≠ 能调用**（minimax-h3 / m3-highspeed / MiniMax-M3.1 仍在列表但调用即 unknown model 2013）；列表里有但调用即 400/2013 的按"模型已死"处理，不要重试。

## 何时必须用本 skill、何时直接 Read 就够

主模型是 glm-5.4 时，直接 Read 图片就能看到图（2026-11-23 验证），**但它的原生视觉在 12px 小字密集截图上约 1/4 的订单号、约 3 成的人名会读错**。所以：

| 场景 | 做法 |
|---|---|
| 视频 | **必须用本 skill**（glm 系收不到视频） |
| 逐字准确转写；含订单号/手机号/身份证等长数字；小字密集的后台截图、表格 | **用本 skill**（默认 kimi-k3：密集截图上订单号、手机号零出错） |
| 主模型看不见图的会话（glm-5.3 等） | **用本 skill**（读图已无自动钩子，Read 的图片对这类主模型不可见） |
| 只想知道"这是什么图"的粗略需求 | 直接 Read 即可（省 20~90 秒） |

## 路由矩阵（2026-11-23 质量 bench 定稿，勿凭感觉换模型）

| 输入 | 端点 | 默认模型 | 说明 |
|---|---|---|---|
| 图片 | `/v1/messages` | `kimi-k3` | 最准；带思考，单次约 20~90s |
| 视频 | `/v1/chat/completions` | `kimi-k3` | `video_url`+base64 原生逐帧理解 |
| 视频 `--frames N` | `/v1/messages` | `kimi-k3` | ffmpeg 抽 N 帧当多图；丢声音/动态细节 |
| 图片调用失败或空答案 | `/v1/messages` | `glm-5.4`（自动，免思考） | 跨厂商兜底；零限流、约 10s；准确率第二 |
| 视频调用失败或无正文 | `/v1/chat/completions` | `minimax-m3`（自动） | 最快最稳的视频模型 |

- **兜底是自动的**：主模型调用失败（kimi 通道 403 并发限流 / 超时 / 5xx）或正文为空时，脚本自动换兜底模型重试一次，结果 tag 标注来源（如 `[kimi-k3失败→glm-5.4(免思考)兜底, 2.8s]`）；两边都失败则两边原因都报。看到兜底 tag 时提醒用户：兜底模型在密集小字上不如 kimi-k3 准。
- 要快要稳：`--model glm-5.4`（约 10s，合成图准确率接近 kimi-k3，但密集截图的长数字/人名不可靠，见下）。

## 质量排名（2026-11-23 v3 bench）

测法：15 道合成题（日志/病历文字/易混码/手写/照片/低清/水印/表格/表单/宽屏截图/长截图/流程图/折线图/数图形/双图对比）+ 3 张 **Chrome 真实渲染截图**（文档页、后台页、1920×1080 密集页）+ 4 段合成视频；每题重复 2~5 轮；程序化打分，**漏读与编造同罚**；打分器经 61 项离线校准（满分答案必须 1.0、各类错误必须扣分）。

| 模型 | 合成 15 题 | 真实截图 3 题 | 视频 4 题 | 均耗时 | 备注 |
|---|---|---|---|---|---|
| **kimi-k3** | **98.1（全对 85%）** | **99.8（82%）** | **100%** | 28.8s | 三项均第一；约 17% 调用需 403 退避重试 |
| glm-5.4 | 97.7（81%） | 96.6（0%） | 收不到 | 13.0s | 零限流零失败；密集小字不可靠 |
| glm-5.3-flash | 96.6（75%） | 96.4（0%） | 收不到 | 15.9s | O/0、l/1 系统性混淆 |
| kimi-k2.7 | 94.2（63%） | 99.5（57%） | 100% | 21.7s | 吞相邻重复词 |
| kimi-for-coding | 93.6（63%） | 99.0（57%） | 100% | 27.9s | 同上，易混码弱 |
| Kimi-K2.6 | 93.2（60%） | 99.3（57%） | 100% | 22.6s | 同上，长截图不稳 |
| minimax-m3 | 92.8（53%） | 95.6（14%） | 75% | 4.1s | 数数/找细微差异/闪烁计数不行 |
| MiniMax-M3.1-Flash | 93.1（47%） | 89.4（0%） | 75% | 20.7s | 2026-11-26 新上当天补测；合成图与 minimax-m3 同档但图片慢 5 倍，密集截图会烧光额度 |

括号内为"严格全对率"（整题一个字不错的比例）。11-15 的旧结论（kimi-k2.7 等四模型并列满分）是因为那套题太简单且只跑一次，**已作废**。

**2026-11-26 复测**（中转新上 `MiniMax-M3.1-Flash`，按同一套题重跑 5 轮）：合成 93.1（全对 47%）、真实截图 89.4（全对 0%）、视频 75%，图片均耗时 20.7s（密集截图单次 50~80s、长截图最长 207s，思考常烧到 1.3~1.6 万 token）。**结论：路由矩阵不换**，默认和两级兜底都不用它。

- **密集截图会烧光额度**：R3 的 5 轮里有 1 轮把 16000 的输出额度全用在思考上，答案被截断（得分 0.01）；另外 4 轮 0.90~0.92，与 minimax-m3、glm-5.4 同一水平（kimi-k3 是 0.99）。没有逐字段统计它错在哪几列。
- **视频与 minimax-m3 同一个短板**：场景编码、运动、计数器全对，闪烁计数 5 轮全错；另有 1 次思考烧光 4000 额度、返回空正文。
- 唯一比 minimax-m3 强的是数图形（S7 5 轮全对，minimax-m3 只有 60），不值得为它忍受 5 倍耗时和截断风险。
- 同日对照 minimax-m3（合成 92.1 / 真实 96.2 / 视频 75%、4.3s）和 glm-5.4（合成 97.2 / 真实 96.1、8.3s），与 11-23 一致；kimi-k3 当天没重跑。

**密集真实截图（1920×1080、12px、30 行）上各字段的读错率**——最贴近实际使用的一组数：

| 模型 | 16 位订单号 | 11 位手机号 | 客户姓名 |
|---|---|---|---|
| kimi-k3 | **0%**（0/90） | **0%** | 2% |
| kimi-k2.7 / kimi-for-coding | 4% | 0% | 1~3% |
| Kimi-K2.6 | 8% | 0% | 1% |
| minimax-m3 | 17% | 4% | 43% |
| glm-5.4 | 22~26% | ~1% | 28~30% |

## 各模型的典型错误（结果里出现这些要警惕）

- **kimi-k3**：形近字 己/已、未/末（22px 下几乎必错："未梢"→"末梢"）；易混编码 O/0（"O0l1"→"00l1"）；偶发把整列时间的小时数 ±1、全角逗号写成半角。长数字、人名、药名最可靠。
- **glm-5.4**：密集小字下吞位/换位（`SO2026778486488766`→`…8786`）、人名药名读成另一个词（唐嘉豪→周燕姿、硝苯地平控释片→褪黑素平缓糖片）、"高济"→"高新"、"换时段"→"按时段"；合成长数字吞重复位（`2026666…`→`202666…`）。
- **kimi-k2.7 / kimi-for-coding / Kimi-K2.6**：相邻重复片段被吞（`.order.OrderSyncTask`→`.order.SyncTask`）；易混码差。
- **minimax-m3**：数数不准、双图对比漏细微差异（待发货→待收货）、视频闪烁次数读成 1。
- **共性**：形近字、易混码没有任何模型稳。**涉及这些字符的关键字段要抽查原图**；宁可让模型说"看不清"。

## 推理配置（改默认前先看，都有实测依据）

- **kimi-k3 不能关思考**：关闭后 98.4→95.2（数图形 100→47、易混码 88.5→77.8）。慢是准确率的代价。
- **glm-5.4 固定关思考**（脚本内 `NO_THINK_MODELS`）：准确率不变（96.5→96.5），耗时降到 2/3；开着思考时密集截图约 1/3 概率把额度全烧在思考上、返回空答案。
- `max_tokens=16000`：输出额度含思考过程，密集截图 kimi-k3 实测用到约 5900，旧值 8000 不够。
- **切块（tiling）救不了 glm-5.4 的密集小字**：1920×1080 竖切 4 段分别读，订单号读错 17/60→14/60（噪声内），耗时翻倍。不要做。
- kimi 通道 403 "concurrent request limit"：与中转上其他使用者共享，多路并发时约一半调用要重试。脚本退避 10/20/30s 后自动切兜底；**批量跑 kimi 时并发不要超过 2**。

## 失败兜底规则（任何视觉通道失败 → 本 skill 接管）

- **触发条件按"有没有拿到可用答案"判断，不按错误码匹配**：其他图像/视频识别路径（MCP 工具、别的模型直连、主模型原生 Read 等）返回——`MCP error` 前缀、HTTP 4xx/5xx、响应体带 `error.code`（如 1210 图片输入格式/解析错误）、答案为空、模型自认"看不到图/视频"——命中任一，且本地文件可读 → 用本 skill 重跑该文件。理由：错误码不是稳定契约，枚举必漏；且所有失败类型的处置动作相同。
- **兜底输出必须标注来源**：`主通道失败(错误原文摘要)，以下为 gj-vision(kimi-k3) 兜底结果`。兜底也失败 → 双通道失败如实都报，不得只报一边。
- **绝不兜底的情况**：主通道已成功但答案质量不满意（那是换模型重问，需用户拍板，不静默替换）；本地文件不存在/不可读（直接报输入错误）。

## 标准工作流
```text
1) 识图（默认 kimi-k3，最准）：
     python ~/.claude/skills/gj-vision/gj-vision.py 截图.png --ask "图里什么文字"
     python ~/.claude/skills/gj-vision/gj-vision.py 1.png 2.png            # 多文件（每文件独立作答）
     python ~/.claude/skills/gj-vision/gj-vision.py 截图.png --model glm-5.4   # 只要大概、要快（约 10s）
2) 识视频（默认 kimi-k3 原生视频理解）：
     python ~/.claude/skills/gj-vision/gj-vision.py clip.mp4 --ask "视频讲了什么"
3) 大视频/网关拒 base64 时改抽帧：
     python ~/.claude/skills/gj-vision/gj-vision.py clip.mp4 --frames 6
4) 结果存文件：加 --out result.md
```
提问建议：要精确字段时在 `--ask` 里指明"逐字""保持原样、不要根据常识补全或省略"，比默认的"描述内容与布局"更稳。

## 参数
| 参数 | 含义 |
|---|---|
| `files`（位置参数） | 图片（png/jpg/jpeg/gif/webp/bmp）或视频（mp4/m4v/webm/mov/mkv/avi），可混传多个 |
| `--ask TEXT` | 提示词；不传则按类型给默认（图=内容布局+逐字提取，视频=文字+画面变化+情节） |
| `--model M` | 图片/抽帧模型，默认 `kimi-k3`；自检对象 |
| `--video-model M` | 视频原生理解模型，默认 `kimi-k3`；有视频文件时一并自检 |
| `--frames N` | 视频改走 ffmpeg 抽 N 帧 → 多图发给 `--model` |
| `--out FILE` | 结果写入 markdown 文件（默认打印） |

## 坑与注意
- **exit 2 = 模型不在列表**：提示原文含当前全部模型，转告用户，不要重试（中转侧问题）。
- 结果行 tag 里的模型名就是实际出答案的模型；带"兜底"字样说明主模型当时失败。
- 视频走 base64 上传，>20MB 会打 warn 且可能被网关拒 → 改 `--frames 6` 抽帧。
- 视频正文为空时回退展示思考过程（`[无正文，仅思考过程]` 标记）。
- 上游错误会以 HTTP 200 + `base_resp.status_code≠0` 或直接 HTTP 400 + `unknown model` 返回（如 2013），脚本已识别并报错。
- **隐私**：文件经公司中转上传到上游模型厂商，医疗截图等敏感内容先问用户。
- 抽帧临时文件在 `%TEMP%\ai\<日期>\gj-vision\frames\`，不入项目目录。
- **改了 `gj-vision.py` 之后跑回归**：在脚本所在目录执行 `python tests/test_http_error_read.py`（不联网，退出码 0 为通过）。2026-12-11 加，起因是读错误响应体时断线，异常越过重试和兜底。

## 模型清单现状（2026-12-04 逐个发真实识图请求实测：/v1/models 14 个，能调用 10 个）

| 状态 | 模型 |
|---|---|
| 能调用且能看图（9 个） | kimi-k3、kimi-k2.7、kimi-for-coding、Kimi-K2.6、glm-5.4、glm-5.3-flash、minimax-m3、MiniMax-M3.1-Flash、minimax-m4 |
| 能调用但收不到图 | glm-5.3（自认"无法看到图片"） |
| 无权限 | glm-5.3-flashx（429 `[1311] 当前订阅套餐暂未开放`） |
| 已死（上游 2013 unknown model） | minimax-h3、minimax-m3-highspeed、MiniMax-M3.1 |
| 已下架（不在 /v1/models） | glm-5.2（12-04 起；/api/pricing 15 个里还挂着）、minimax-m2.5 系 4 个 |

- **能调用 ≠ 能看图**：glm-5.3 调得通但收不到图和视频；识图准确率差很多，选模型看「质量排名」，不要按列表挑。
- **`minimax-m4` 是 12-04 新上**：单题探测识图读对、原生视频读对（文字逐帧变化+方块运动），**但未跑 bench，准确率未知**——勿按"新=好"直接当默认；要定档位先按本 skill 末尾方法跑一轮。
- **判活要看响应体**：minimax 的死模型走 `/v1/chat/completions` 时返回 HTTP 200，错误藏在 `base_resp.status_code=2013`、`choices=null` 里；走 `/v1/messages` 时才是 HTTP 400。能调用的 10 个在 `/v1/messages` 上都通。
- 列表会变（`/api/pricing` 11-23 是 16 个、11-26 是 14 个、12-04 是 15 个）。再被问"现在有哪些模型能用"就重新实测：`GET /v1/models`，再对每个模型发一张小图看响应体，不要背这份清单。
- 2026-11-26 新上的 `MiniMax-M3.1-Flash` 已按同法跑过 bench，结论见「质量排名」。

相关：单图交互问答可用 `~/.claude/scripts/vision_qa.py`（默认 kimi-k3）。**读图没有自动钩子兜底**：原 glm-5.3 时代的视觉兜底钩子（Read 图片后自动调模型生成描述并注入上下文）已于 2026-11-26 移除——glm-5.4 能原生看图，钩子在此后 93 次读图里 0 次真正用到、9 次误触发白等 10~30s。会话主模型看不见图时（glm-5.3、glm-5.2），Read 的图片对主模型不可见，必须显式调用本 skill。模型列表再更新时按同法重测：生成带精确 GT 的测试集 → 离线校准打分器 → 每题多轮 → 区分合成图与真实渲染截图。
