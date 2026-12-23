---
name: gj-vision
description: Recognize images and videos into text via company relay (new-api) + vision models — accuracy-first model selection (kimi-k3.2-flash with high thinking default for both images and video per the 2026-12-22 user decision after kimi-k3 was delisted, cross-vendor auto-fallback to glm-5.4 / minimax-m3), auto-checks /v1/models and rejects silent model rerouting. Use when the user asks to 识图/识视频/看图/读视频/图片提取文字/识别截图/视频内容识别/这张图说了什么/这段视频讲了什么, or provides an image or video file and wants its content described or text extracted — always for video, for verbatim transcription, for screenshots with small dense text or long numbers (order IDs, phone numbers), and in sessions whose main model cannot see images; a plain Read is enough only for a rough glance at what an image is (native vision of glm-5.4 misreads ~1/4 of order numbers and names in dense small-text screenshots). Also the designated fallback when ANY other vision path fails (MCP error 4xx/5xx, error body like code 1210 图片输入格式/解析错误, empty result, model says it can't see the image) — rerun the file via gj-vision and label the answer as vision-model fallback.
---

# gj-vision — 识图识视频（kimi-k3.2-flash high 思考，图片+视频，走公司中转）

**选型标准（2026-11-15 用户拍板）：识别正确率优先，速度仅作参考。**
**当前默认（2026-12-22 用户拍板）：`kimi-k3.2-flash`，思考档位固定 `high`**（原默认 `kimi-k3` 已从 `/v1/models` 下架，且点名调用会被中转静默映射成 `glm-5.4`）。

底层调公司中转（new-api，凭证自动读 `~/.claude/settings.json`，脚本不存密钥）把图片/视频识别成文字。
**每次运行先 GET `/v1/models` 自检**：所需模型不在列表则打印提示并 exit 2，**不发起识别**——把提示原文（含现有模型清单）转告用户即可。
注意：**在 /v1/models 列表 ≠ 能调用**（`minimax-m3-highspeed` / `MiniMax-M3.1` 仍在列表但调用即 unknown model 2013）；列表里有但调用即 400/2013 的按"模型已死"处理，不要重试。
**不在列表也可能"能调"但货不对板**：`kimi-k3` 不在列表，点名调用却返回 HTTP 200，响应里 `model` 实际是 `glm-5.4`。脚本已加防护：响应里的 `model` 与请求模型不一致（忽略大小写）时按失败处理并自动转跨厂商兜底，绝不冒名标注。

## 何时必须用本 skill、何时直接 Read 就够

主模型是 glm-5.4 时，直接 Read 图片就能看到图（2026-11-23 验证），**但它的原生视觉在 12px 小字密集截图上约 1/4 的订单号、约 3 成的人名会读错**（2026-12-22 复测纯红色块也被它读成「紫色」）。所以：

| 场景 | 做法 |
|---|---|
| 视频 | **必须用本 skill**（glm 系收不到视频） |
| 逐字准确转写；含订单号/手机号/身份证等长数字；小字密集的后台截图、表格 | **用本 skill**（默认 `kimi-k3.2-flash` high 思考） |
| 主模型看不见图的会话 | **用本 skill**（读图无自动钩子，Read 的图片对看不见图的主模型不可见） |
| 只想知道"这是什么图"的粗略需求 | 直接 Read 即可 |

## 路由矩阵（2026-12-22 用户拍板定稿）

| 输入 | 端点 | 模型 | 思考配置（脚本自动加） | 说明 |
|---|---|---|---|---|
| 图片 / 抽帧 | `/v1/messages` | `kimi-k3.2-flash` | `output_config: {"effort": "high"}` | 默认；单次实测约 20s（30 行 12px 密集截图） |
| 视频原生理解 | `/v1/chat/completions` | `kimi-k3.2-flash` | `reasoning_effort: "high"` | `video_url`+base64；走 `/v1/chat/completions`，别改成 `/v1/messages` |
| 图片调用失败/空答案/被改路由 | `/v1/messages` | `glm-5.4`（自动兜底） | `thinking: {"type": "disabled"}` | 跨厂商兜底；密集小字准确率低于 kimi 系 |
| 视频调用失败/无正文/被改路由 | `/v1/chat/completions` | `minimax-m3`（自动兜底） | 默认 | glm 系收不到视频 |

- **兜底是自动的**：主模型失败（403 并发限流 / 超时 / 5xx / 上游 2013 / 响应 `model` 与请求不符）或正文为空时，脚本自动换兜底模型重试一次，tag 标注来源（如 `[kimi-k3.2-flash(high思考)失败→glm-5.4(免思考)兜底, 12.3s]`）；两边都失败则两边原因都报。
- 想临时换其它模型可传 `--model glm-5.4`、`--video-model minimax-m3` 等（`THINK_EFFORT_MODELS` 只作用于 `kimi-k3.2-flash`）。
- **不要再用 `kimi-k3` / `kimi-k2.7` / `kimi-for-coding` / `Kimi-K2.6`**：2026-12-22 均已不在 `/v1/models`（除 `kimi-k3` 被静默映射到 glm-5.4 外，其余直接 503 无可用渠道）。

## 思考档位参数（2026-12-22 实测，两端点参数名不同，别传错）

| 端点 | 有效参数 | 无效的传法 |
|---|---|---|
| `/v1/messages`（图片） | `output_config: {"effort": "low"\|"high"\|"max"}` | `reasoning_effort`（传了不报错但被忽略，退回默认档 high） |
| `/v1/chat/completions`（视频/文本） | `reasoning_effort: "low"\|"high"\|"max"` | — |

- 实测证据（同一道计算题）：`low` 档思考 85 tokens、答案错（`52`）；默认档（=high）思考 294 tokens、答案对（`157`）；`max` 档思考 428 tokens、答案对（`157`）。OpenAI 端点 `low/high/max` 推理 tokens 依次是 151 / 211 / 272，后两者答案对。
- **思考关不掉**：`kimi-k3.2-flash` 是常驻思考模型，没有 `off` 档，`effort` 只有 `low / high / max`。
- **为什么不用 `max`**：12-22 上午用户先要求 max，实测图片 `max` 能通（30 行密集截图 30/30 全对，但思考 token 在 4.8k~13.2k 之间波动、单次 24~72s），视频探针连续 300s 超时（注：同一段 4s testsrc 测试视频在默认档、high 档也全部 300s 504，说明这类超时与中端视频通道/视频内容有关，不能全算在 max 头上）。**用户随后拍板「不用再验证了，max 会超时的话就用 high 吧」**，故固定 `high` 并不再追加线上验证。若以后想改回 `max`，改脚本 `THINK_EFFORT_MODELS` 一处即可，同时把图片 `max_tokens` 适当调大（max 档思考可达 1.3 万+）。
- `MAX_TOKENS = 16000`（图片）：high 档 30 行密集截图实测总输出约 3900 tokens，余量充足。

## 历史质量排名（2026-11-23 v3 bench；kimi-k3 等已于 12-22 下架，仅供理解各厂模型水平）

> **`kimi-k3.2-flash` 未跑这套完整 bench**（12-22 用户指示不再验证）。现有实测：2026-12-22 用 Chrome 无头渲染的 1200×1100、12px、30 行订单表（含 16 位订单号、中文姓名、11 位手机号）测默认档（=high）：30 行全部读出，订单号/姓名/手机号 **0 错**，耗时 19.9s。不代表所有场景都与 kimi-k3 同水平；密集小字结果仍需留意兜底 tag。

测法：15 道合成题 + 3 张 **Chrome 真实渲染截图** + 4 段合成视频；每题重复 2~5 轮；程序化打分，**漏读与编造同罚**；打分器经 61 项离线校准。

| 模型 | 合成 15 题 | 真实截图 3 题 | 视频 4 题 | 现状 |
|---|---|---|---|---|
| kimi-k3 | 98.1（全对 85%） | 99.8（82%） | 100% | **12-22 已下架**（点名被映射到 glm-5.4） |
| glm-5.4 | 97.7（81%） | 96.6（0%） | 收不到 | 可用，现为**图片兜底**（固定免思考） |
| glm-5.3-flash | 96.6（75%） | 96.4（0%） | 收不到 | 可用，O/0、l/1 易混 |
| kimi-k2.7 | 94.2（63%） | 99.5（57%） | 100% | **12-22 已下架**（503） |
| kimi-for-coding / Kimi-K2.6 | 93.6 / 93.2 | 99.0 / 99.3 | 100% | **12-22 已下架**（503） |
| minimax-m3 | 92.8（53%） | 95.6（14%） | 75% | 可用，现为**视频兜底** |
| MiniMax-M3.1-Flash | 93.1（47%） | 89.4（0%） | 75% | 可用，未进路由 |

括号内为严格全对率。11-15 的旧结论（四模型并列满分）已作废。

历史模型典型错误（兜底结果里出现这些要警惕）：
- **glm-5.4（图片兜底）**：密集小字吞位/换位、人名药名读成另一个词（唐嘉豪→周燕姿、硝苯地平控释片→褪黑素平缓糖片）、"高济"→"高新"。看到兜底 tag 时提醒用户核对关键字段。
- **minimax-m3（视频兜底）**：数数不准、双图对比漏细微差异、视频闪烁计数常读成 1。
- **共性**：形近字（己/已、未/末）、易混码（O/0、l/1）任何模型都不稳，关键字段要抽查原图。

## 失败兜底规则（任何视觉通道失败 → 本 skill 接管）

- **触发条件按"有没有拿到可用答案"判断，不按错误码匹配**：其他图像/视频识别路径（MCP 工具、别的模型直连、主模型原生 Read 等）返回——`MCP error` 前缀、HTTP 4xx/5xx、响应体带 `error.code`（如 1210 图片输入格式/解析错误）、答案为空、模型自认"看不到图/视频"——命中任一，且本地文件可读 → 用本 skill 重跑该文件。
- **兜底输出必须标注来源**：`主通道失败(错误原文摘要)，以下为 gj-vision(kimi-k3.2-flash high思考) 兜底结果`。兜底也失败 → 双通道失败如实都报。
- **绝不兜底的情况**：主通道已成功但答案质量不满意（那是换模型重问，需用户拍板，不静默替换）；本地文件不存在/不可读（直接报输入错误）。

## 标准工作流
```text
1) 识图（默认 kimi-k3.2-flash，high 思考）：
     python ~/.claude/skills/gj-vision/gj-vision.py 截图.png --ask "图里什么文字"
     python ~/.claude/skills/gj-vision/gj-vision.py 1.png 2.png            # 多文件（每文件独立作答）
     python ~/.claude/skills/gj-vision/gj-vision.py 截图.png --model glm-5.4   # 只要大概、要快（免思考约 10s）
2) 识视频（默认 kimi-k3.2-flash，high 思考原生视频理解）：
     python ~/.claude/skills/gj-vision/gj-vision.py clip.mp4 --ask "视频讲了什么"
3) 大视频/网关拒 base64 或原生视频超时时改抽帧（走图片通道，更稳）：
     python ~/.claude/skills/gj-vision/gj-vision.py clip.mp4 --frames 6
4) 结果存文件：加 --out result.md
```
提问建议：要精确字段时在 `--ask` 里指明"逐字""保持原样、不要根据常识补全或省略"，比默认的"描述内容与布局"更稳。

## 参数
| 参数 | 含义 |
|---|---|
| `files`（位置参数） | 图片（png/jpg/jpeg/gif/webp/bmp）或视频（mp4/m4v/webm/mov/mkv/avi），可混传多个 |
| `--ask TEXT` | 提示词；不传则按类型给默认（图=内容布局+逐字提取，视频=文字+画面变化+情节） |
| `--model M` | 图片/抽帧模型，默认 `kimi-k3.2-flash`；自检对象 |
| `--video-model M` | 视频原生理解模型，默认 `kimi-k3.2-flash`；有视频文件时一并自检 |
| `--frames N` | 视频改走 ffmpeg 抽 N 帧 → 多图发给 `--model`（当原生视频超时/504 时的稳妥替代） |
| `--out FILE` | 结果写入 markdown 文件（默认打印） |

## 坑与注意
- **exit 2 = 模型不在列表**：提示原文含当前全部模型，转告用户，不要重试（中转侧问题）。**也不要图省事改成 `kimi-k3` 绕过自检**——它不在列表且点名会被静默路由到 glm-5.4（脚本已拦截这种改路由并走兜底）。
- 结果行 tag 里的模型名就是实际出答案的模型（`glm-5.4` 兜底时 tag 会带「兜底」）；`kimi-k3.2-flash` 的 tag 是 `kimi-k3.2-flash(high思考)`。
- **视频 300s 504 现象**：12-22 实测部分视频（如 ffmpeg `testsrc` 4s 片段）走 `/v1/chat/completions` 会在 300.3s 返回 HTTP 504 `openai_error`，与思考档位无关（默认档同样复现），而 1s 纯色小视频 2s 内就返回。遇到视频 504/超时，先用 `--frames 6` 抽帧跑，或用 `--video-model minimax-m3`（m3 在同批探针里 5s 内出结果）。注意脚本对 5xx/超时会按 `RETRY_WAITS` 退避重试再兜底，单次长超时可能要等几分钟才报兜底结果。
- 视频走 base64 上传，>20MB 会打 warn 且可能被网关拒 → 改 `--frames 6` 抽帧。
- 视频正文为空时回退展示思考过程（`[无正文，仅思考过程]` 标记）。
- minimax 的死模型（`MiniMax-M3.1`、`minimax-m3-highspeed`）走 `/v1/chat/completions` 返回 HTTP 200 + `base_resp.status_code=2013`，走 `/v1/messages` 才是 HTTP 400。
- kimi 通道 403 "concurrent request limit"：与中转上其他使用者共享；批量并发调用不要超过 2。
- **隐私**：文件经公司中转上传到上游模型厂商，医疗截图等敏感内容先问用户。
- 抽帧临时文件在 `%TEMP%\ai\<日期>\gj-vision\frames\`，不入项目目录。
- **改了 `gj-vision.py` 之后跑回归**：在脚本所在目录执行 `python tests/test_http_error_read.py`（不联网，退出码 0 为通过）。覆盖：错误响应体读取失败时的重试与兜底、默认模型 `high` 思考参数、glm-5.4 免思考、防静默改路由。

## 模型清单现状（2026-12-22 逐个发真实请求实测：`/v1/models` 9 个，能调用 6 个）

| 状态 | 模型 |
|---|---|
| 能调用且能看图（6 个） | **kimi-k3.2-flash**（图+视频通）、glm-5.4（图通、视频未通验证/历史收不到）、glm-5.3-flash（图通）、minimax-m3（图+视频通）、MiniMax-M3.1-Flash（图+视频通）、glm-5.3（能收到图但纯红答成"粉色"，不建议识图） |
| 无权限 | glm-5.3-flashx（429 `[1311] 当前订阅套餐暂未开放GLM-5.3-FlashX权限`） |
| 已死（上游 2013 unknown model，仍在列表） | MiniMax-M3.1（官方无此模型，已核对官网）、minimax-m3-highspeed |
| 已下架（12-22 不在 `/v1/models`） | **kimi-k3**（点名被静默映射到 glm-5.4）、kimi-k2.7、Kimi-K2.6、kimi-for-coding（点名 503 无可用渠道）；更早下架的 minimax-m4、minimax-h3（12-11 下架）、minimax-m2.5 系 |
| 只在 `/api/pricing` 里、不在 `/v1/models` | glm-5.2（点名时而 503 时而 429，视为不可用） |

- **端点差异注意**：glm-5.4 / glm-5.3 / glm-5.3-flash 在 12-22 探针中 `/v1/messages` 正常，但 `/v1/chat/completions` 返回 429 `[1308] 已达到 5 小时使用上限`（提示 19:16 恢复）——glm 兜底走的是 `/v1/messages`，不受影响；若手动用 chat/completions 调 glm 撞到 1308 属套餐限额，不是模型坏了。
- 列表变化频繁（11-26 14 个 → 12-04 14 个 → 12-11 13 个 → 12-20 12 个 → 12-22 9 个）。再被问"现在有哪些模型能用"就重新实测：`GET /v1/models` 后对每个模型发真实请求（文本+小图），并核对返回的 `model` 字段，不要背清单。

相关：单图交互问答可用 `~/.claude/scripts/vision_qa.py`（默认也已改为 `kimi-k3.2-flash` + `output_config.effort=high`）。**读图没有自动钩子兜底**（2026-11-26 已移除）。主模型看不见图时，Read 的图片对主模型不可见，必须显式调用本 skill。
