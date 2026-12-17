---
name: gj-video
description: Generate short videos via company relay (new-api) → MiniMax Hailuo — image-to-video (first frame), text-to-video, subject-reference; polls, downloads, verifies the first frame, compares models, and `story` turns a shot list (JSON) into a finished multi-shot video with burned-in captions and edge-tts voiceover. Use when the user asks to 生成视频/创建视频/做个视频/图生视频/文生视频/让照片动起来/把这张图做成视频/把照片做成短视频/带字幕配音的视频/多分镜视频/哪个模型能出视频/视频模型对比, or provides an image or a folder of photos and wants a short video made from it. 视频内容识别（看视频讲了什么）走 gj-vision，不是本 skill.
---

# gj-video — 生成视频（公司中转 → MiniMax Hailuo）

一条命令把图片/提示词变成 6 秒短视频并下载到本地；`story` 把分镜表变成带字幕和配音的成片。链路：`POST {ANTHROPIC_BASE_URL}/v1/video/generations`，凭证自动读 `~/.claude/settings.json`（同 gj-vision，脚本不存密钥）。

**中转 `/v1/models` 里的对话/视觉模型都不能出视频**（2026-11-26 列表 14 个、能调用 10 个，逐个实测情况见 gj-vision 的 SKILL.md「模型清单现状」；新上的 MiniMax-M3.1-Flash 直接当视频模型名传，上游报 incorrect model）。能出视频的只有中转背后的 MiniMax Hailuo 渠道，这些模型名**没在中转登记**，靠 `metadata` 透传（见「关键坑」）。其他厂商（Sora / Veo / Kling / Seedance / Wan / CogVideoX / Vidu）在中转上无渠道。

## 选型

默认 `MiniMax-Hailuo-2.3`（最贴提示词，见「效果实测」）。要快就用 `MiniMax-Hailuo-2.3-Fast`：只能图生，同图同时出片耗时约为 2.3 的一半到六成。

| 模型 | 模式 | 规格参数 | 说明 |
|---|---|---|---|
| `MiniMax-Hailuo-2.3` | 图生 / 文生 | `768P` `1080P` | 默认；约 105s |
| `MiniMax-Hailuo-2.3-Fast` | 仅图生 | `768P` `1080P` | 2.3 的提速版；2026-11-26 两轮同图同时出片 60~75s（2.3 用了 105~150s） |
| `MiniMax-Hailuo-02` | 图生 / 文生 | `512P` `768P` `1080P` | 动作最大，容易改表情、变脸 |
| `I2V-01` | 图生 | 固定 720P/6s | 稳，基本是慢推近 |
| `I2V-01-Director` | 图生 | 固定 720P/6s | 运镜指令 |
| `I2V-01-live` | 图生 | 固定 720P/6s | 偏表情动作，实测接近静止 |
| `S2V-01` | 主体参考 | 固定 720P/6s | 保留人物、重绘场景，不保留原构图 |
| `T2V-01`、`T2V-01-Director`、`video-01` | 仅文生 | 固定 720P/6s | 老模型，实测质量差 |

- **指定人物做指定动作**（谁皱眉、谁指屏幕、谁竖拇指）用 `MiniMax-Hailuo-2.3`，贴提示词；**全员欢呼、大笑庆祝**的收尾镜头 `MiniMax-Hailuo-02` 更放得开。2026-11-24 合影实测：同一句"女同事皱眉指向屏幕、旁边人转头看她"，2.3 照做，02 变成全员笑场比 OK 手势。
- 图生视频只有画面没有声音，也做不了精确口型；要台词就用 `story` 配字幕和配音。

## 标准工作流

```bash
# 图生视频（默认 MiniMax-Hailuo-2.3，768P，6 秒；gen 可省略，输出到图片旁的 out/）
python ~/.claude/skills/gj-video/video.py --image a.jpg --prompt "…"

# 换模型 / 分辨率
python ~/.claude/skills/gj-video/video.py --image a.jpg --model MiniMax-Hailuo-02 --resolution 1080P

# 要快：图生用 2.3-Fast（只能图生，耗时约为 2.3 的一半；必须给 --image）
python ~/.claude/skills/gj-video/video.py --image a.jpg --model MiniMax-Hailuo-2.3-Fast --prompt "…"

# 多模型同图对比：并发各出一支 + 同屏对比视频 + 指标表
python ~/.claude/skills/gj-video/video.py compare --image a.jpg --models MiniMax-Hailuo-2.3,MiniMax-Hailuo-02,I2V-01

# 文生视频（不给 --image；只有 Hailuo-02/2.3 和 T2V 系支持）
python ~/.claude/skills/gj-video/video.py --model T2V-01 --prompt "…"

# 模型清单；--probe 向上游复测模型名（不建任务、不扣费）
python ~/.claude/skills/gj-video/video.py models [--probe]

# 多分镜成片：先 --dry-run 看哪些镜要生成、哪些复用，再正式跑
python ~/.claude/skills/gj-video/video.py story 分镜表.json --dry-run
python ~/.claude/skills/gj-video/video.py story 分镜表.json
```

出片后脚本打印规格、首帧 PSNR、运动量，并在视频旁生成 `<名字>_sheet.jpg`（12 帧抽帧图）。**主模型看不了视频：用 Read 看抽帧图**判断内容；要看动态细节再用 gj-vision 识别视频。

出片前先 `--dry-run` 可以看将要发送的请求和输出路径，不调用中转。

## 参数

| 参数 | 含义 | 默认 |
|---|---|---|
| `--model M` | Hailuo 模型名 | `MiniMax-Hailuo-2.3` |
| `--image PATH` | 首帧图（i2v）/ 主体参考图（s2v），jpg/png，≤20MB；短边 ≥300px（不足自动放大），长边 >2048px 自动缩小 | 图生/主体参考必填 |
| `--prompt TEXT` / `--prompt-file FILE` | 提示词，不能为空 | 通用"让画面自然动起来"提示词 |
| `--resolution` | 仅 Hailuo-02/2.3/2.3-Fast | `768P` |
| `--duration N` | 秒数，仅 Hailuo-02/2.3/2.3-Fast | `6` |
| `--mode i2v/t2v/s2v` | 强制模式 | 按模型表 |
| `--out DIR` | 输出目录 | 图片旁 `out/`；无图则 `%TEMP%\ai\日期\gj-video\out` |
| `--tag NAME` | 输出文件名（gen） | 模型名；重名自动加时间后缀，不覆盖 |
| `--set K=JSON` | 额外 `metadata` 字段，可重复 | - |
| `--dry-run` / `--no-poll` | 只打印请求 / 只建任务不等待 | 关 |
| `--poll` / `--timeout` | 轮询间隔 / 等待超时（秒） | 6 / 900 |
| `--route NAME` | 中转路由名 | `minimax-m3`，失效自动换下一个能到 MiniMax 渠道的名字（名单见「关键坑」） |

| 子命令 | 专有参数 |
|---|---|
| `compare` | `--models A,B,C`（必填，每支各计费）、`--grid-only`（只用 `--out` 下已有 mp4 合成同屏视频）、`--font` |
| `story` | `分镜表.json`；`--dry-run`、`--regen N,N\|all`、`--assemble-only`、`--no-voice`、`--no-captions`、`--list-voices [前缀]` |
| `status` | `--task ID`（必填）、`--tag`、`--out`、`--source 原图`、`--verify-first-frame` |
| `analyze` | `--dir DIR`（必填）、`--files a.mp4,b.mp4`、`--source 原图`、`--verify-first-frame` |
| `models` | `--probe`、`--extra 名1,名2`、`--allow-job` |

退出码：0 成功；1 生成失败/网络异常；2 用法错误、模型名无效、中转无渠道（这几种不发任务或上游拒单，不扣费）。

## 多分镜成片：story

逐镜生成 → 按实际时长排时间轴 → edge-tts 配音 → 烧字幕 → 输出 `<out>/<title>.mp4` 和 `<title>_sheet.jpg`。分镜表是 JSON，路径相对分镜表所在目录：

```json
{
  "title": "片名", "title_text": "左上角小标题",
  "shots": [
    {"image": "a.jpg", "prompt": "…", "lines": [{"who": "测试", "text": "台词", "voice": "zh-CN-XiaoyiNeural", "rate": "+8%", "pitch": "+25Hz"}]},
    {"image": "合影.jpg", "crop": "480:270:196:190", "prompt": "…"},
    {"image": "b.jpg", "prompt": "…", "models": ["MiniMax-Hailuo-2.3", "MiniMax-Hailuo-02"], "pick": "MiniMax-Hailuo-02"},
    {"video": "已有片段.mp4", "captions": [{"text": "纯字幕", "start": 1, "end": 4}]}
  ]
}
```

`lines` 每句是一条配音加一条字幕；`at` 相同的几句是齐声。`captions` 是没有配音的字幕。两者都可省略。

| 层级 | 字段 | 含义 | 默认 |
|---|---|---|---|
| 分镜表 | `out` | 输出目录 | 分镜表旁 `out-片名/` |
| | `size` | 画布 `宽x高` | 各分镜方向一致取第一支尺寸，否则 1024x768 |
| | `model` / `resolution` | 默认模型 / 分辨率 | Hailuo-2.3 / `768P` |
| | `voice` / `lead` / `hold` | 默认音色 / 每镜开头留白秒 / 字幕多停秒 | Xiaoxiao / 0.45 / 0.8 |
| | `title_text` / `font` | 左上角小标题（留空不显示）/ 字体 | 空 / Microsoft YaHei |
| | `music` | `{"file": "bgm.mp3", "volume": 0.12}`，循环到片长 | 无 |
| 分镜 | `crop` | `宽:高:x:y`，从合影里裁出这一镜的首帧 | 不裁 |
| | `models` / `pick` | 候选模型（各出一支、各计费）/ 成片用哪个 | 第一个 |
| | `pad_to` | 这一镜至少多少秒，不够就定帧补足 | 不补 |
| | `lines` / `captions` | 台词 / 纯字幕 | 无 |
| 台词 | `voice` / `rate` / `pitch` / `at` / `gain` | 音色 / 语速 / 音高 / 镜内起始秒 / 音量 | 继承分镜表 / `+0%` / `+0Hz` / `lead` / 1.0 |
| | `who` / `narration` / `caption` | 角色标签 / 旁白样式 / 是否出字幕 | 空 / 关 / 开 |

**复用规则（关系到费用）**

- 已生成的分镜记在 `<out>/story_manifest.json`。规格（首帧内容、crop、提示词、模型、分辨率、时长）没变就不再生成；改台词、字幕、`pick` 后重跑只重新合成，不扣费。
- `--regen N,N|all` 强制重出指定分镜；`--assemble-only` 只合成、绝不生成，缺分镜就报错。
- 每支分镜 5000 quota。先 `--dry-run` 看每镜是"生成"还是"复用"再跑。

**画布**：方向与画布不一致的分镜用模糊背景居中；横竖混排的相册会落到 4:3。要手机竖屏就显式设 `size`（如 `768x1364`），横图会上下大面积模糊。

**字幕**：一行超过画面 90% 宽会自动分段，跟着语音逐段显示；角色标签是琥珀色。台词说不完时分镜定帧补足。

**配音**：edge-tts（微软 Edge 在线朗读，台词文本会发到微软）。

- `story --list-voices zh-CN` 列音色。常用：Xiaoxiao（女·温暖）、Xiaoyi（女·活泼）、Yunxi（男·阳光）、Yunjian（男·激昂）、Yunyang（男·播音）。
- 找不到 edge-tts 或加 `--no-voice` 时只出字幕版；`--no-captions` 不烧字幕。
- edge-tts 装在工具根目录的 `.app\edge-tts-venv`（已登记 installed-tools.json，没进 PATH）。换机器用 `uv venv --python 3.13` 加 `uv pip install edge-tts` 重建，或设 `GJ_VIDEO_TTS_PYTHON` 指向带 edge_tts 的 python。
- **中转的 TTS 用不了**：`/v1/audio/speech` 能路由到 MiniMax TTS，但返回 `1008 insufficient balance`。

**做相册、合影视频的路子**：每张照片一镜 → 每镜写提示词（只写动作和镜头）→ `--dry-run` → 跑 → Read 各镜的 `shots/*_sheet.jpg` → 不满意的镜改提示词或 `pick` 后重跑，只补改动的镜。

## 效果实测

2026-11-23，同一张 1440×810 婴儿照片、同一提示词（熟睡、呼吸起伏、浅笑、镜头缓推）、6 秒，每个模型 1 支，单次结果仅供选型参考：

| 模型 | 首帧 PSNR | 运动量 | 表现 |
|---|---|---|---|
| `MiniMax-Hailuo-2.3` | 38.2 | 3.08 | 全程熟睡、笑意渐浓、缓推近；左边缘 1~3s 有一小块白色瑕疵 |
| `MiniMax-Hailuo-02` | 38.2 | 3.75 | 后半段睁眼、咧嘴笑、脸型变化，偏离"熟睡" |
| `I2V-01` | 32.8 | 0.60 | 稳定缓推近，始终熟睡，几乎没表情 |
| `I2V-01-Director` | 32.8 | 1.02 | 镜头缓慢右移，始终熟睡 |
| `I2V-01-live` | 31.3 | 0.79 | 接近静止 |
| `S2V-01` | 11.0（新场景） | 5.97 | 换了枕头和衣服，只剩"相似的宝宝"，头部摆动明显 |

- **让照片自然动起来、要贴提示词** → `MiniMax-Hailuo-2.3`；**绝不能让人物变表情** → `I2V-01`。
- 文生视频：Hailuo-02 画面正常；T2V-01 脸部扭曲，T2V-01-Director 满屏乱码纹理，video-01 左图右乱码文字。文生优先 Hailuo-02（Hailuo-2.3 文生未实测）。
- 运动量是相邻帧亮度差均值：近静止约 0.6~1，明显动作约 3~6。

2026-11-26 补测 `MiniMax-Hailuo-2.3-Fast`：两张首帧各测一轮，同一首帧、同一提示词、768P/6s，两个模型同时提交：

| 首帧 / 提示词 | `MiniMax-Hailuo-2.3` | `MiniMax-Hailuo-2.3-Fast` |
|---|---|---|
| 婴儿照片，熟睡浅笑、镜头缓推 | 150s，PSNR 38.6，运动量 1.45 | 75s，38.7，2.26 |
| 渐变色块，缓慢流动、镜头推近 | 105s，PSNR 43.7，运动量 0.36 | 60s，44.6，0.47 |

每格 1 支，抽帧图上看不出差别。只能说明"快 1.75~2 倍、这两张图上质量没掉"，不能说明多人指定动作场景下也和 2.3 一样贴提示词，所以默认仍是 2.3。

## 关键坑（必读）

- **首帧必须放 `metadata.first_frame_image`**：放顶层 `image` / `images` / `first_frame_image` 都会被中转**静默丢弃**，Hailuo-02 照样返回 SUCCESS，实际跑成文生视频（画面与原图无关）。脚本已放在 metadata 里；出片后看**首帧 PSNR**（≥25dB 才算吃到首帧，实测真图生 31~38dB、文生 9~15dB），低于 25dB 脚本会告警。
- **模型名不能直接传**：`--model MiniMax-Hailuo-02` 直接当中转模型名会 503「无可用渠道」。脚本用 `minimax-m3` 等对话名做路由，真实模型写在 `metadata.model`。
- **路由名单（脚本里的 `ROUTES`，2026-11-26 零成本复测）**：`minimax-m3`、`MiniMax-M3.1-Flash`、`minimax-h3`、`minimax-m3-highspeed`、`MiniMax-M3.1` 都能到 Hailuo；`minimax-m2.7` 系已从中转下架（503 无可用渠道）；`kimi-k3` / `glm-5.4` 报 `invalid api platform`，当不了路由。minimax-h3、minimax-m3-highspeed、MiniMax-M3.1 当对话模型已死（2013），当视频路由照样通。`--route MiniMax-M3.1-Flash` 实测出片正常（首帧 PSNR 38.7）。
- **Hailuo-02 / 2.3 / 2.3-Fast 必须带 `resolution`**（中转默认值上游不认，400）；脚本默认补 `768P`。
- **SUCCESS ≠ 出片成功**：`data.status=SUCCESS` 只表示任务完成，内容对不对要看首帧 PSNR 和抽帧图。
- **首帧尺寸有硬限制**：Hailuo 要求短边 ≥300px、长边 ≤6000px、宽高比在 2:5~5:2。脚本发请求前校验：短边不足自动 lanczos 放大到 720p，长边超过 2048px 自动缩小（都写临时文件，原图不动），短边 <150px 或比例不合规直接报错。2026-11-24 实测短边 270px 的裁剪图被上游拒单，任务 `FAILURE`，中转记录里仍挂着 5000 quota（是否实际扣除未知）。
- **提示词会被上游文本审核**：品牌名、卡通角色名会被拒（2026-11-25 实测"米奇/米妮"报 `input text sensitive`），改用描述性说法。被拒的分镜改好提示词后重跑，只会补这一镜。
- **`FAILURE` 是终态**：上游拒单（尺寸、参数、审核）不会自己变好，改完参数重新生成；只有超时或网络中断才需要 `status --task` 续取。
- **`result_url` 是临时 OSS 链接**，脚本拿到立即下载。
- **计费与隐私**：每支在中转记 5000 quota（按路由名记账，Hailuo 模型未登记定价）；图片和提示词会经公司中转上传到 MiniMax，敏感图片（病历、证件等）先问用户。
- **`compare` 必须显式 `--models`**：每多一个模型就多一支视频的费用，不给默认值。`story` 里写 `models` 多候选同理，每个候选各计一支。
- **`models --probe` 的原理是让上游报错**：不带图 + 非法 `resolution`，不建任务。但纯文生模型（T2V-01 系）会忽略非法参数直接建任务，所以默认跳过它们；`--extra` 探测未知名字要加 `--allow-job` 才会执行。
- **Director 模型**脚本自动带 `prompt_optimizer=false`（否则运镜指令会被改写）。实测自然语言"镜头缓慢轻推近"在 I2V-01-Director 上执行成了右移；需要精确运镜时用方括号指令。官方文档写明 `MiniMax-Hailuo-2.3` / `2.3-Fast` / `02` / `I2V-01-Director` 支持 15 个指令：`[Truck left]` `[Truck right]` `[Pan left]` `[Pan right]` `[Push in]` `[Pull out]` `[Pedestal up]` `[Pedestal down]` `[Tilt up]` `[Tilt down]` `[Zoom in]` `[Zoom out]` `[Shake]` `[Tracking shot]` `[Static shot]`；一个方括号里用逗号并列表示同时做（建议不超过 3 个），多个方括号按出现顺序先后执行，显式指令比自然语言准。各指令的实际效果本 skill 未逐条验证。
- 用法错误（T2V 模型给了图、I2V 没给图、分辨率不合法、分镜表字段写错）在发请求前就拦下，不扣费；先 `--dry-run` 可以确认请求内容。
- Git Bash 的 MSYS 路径转换不影响本脚本（没有以 `/` 开头的参数）。

## 未实测

- `duration` 取 10（Hailuo-02 文档支持）、`--set` 透传其它上游参数。
- `I2V-01-live` 的别名 `video-01-live2d` 只确认了名字有效，没出片。
- `MiniMax-Hailuo-2.3-Fast` 在多人合影、指定人物做指定动作时是否和 2.3 一样贴提示词（只测了单人熟睡浅笑这一张）；它和 2.3 的 10 秒档（仅 768P）。
- `--set fast_pretreatment=true`（官方：开着 prompt_optimizer 时缩短优化耗时，仅 2.3 / 2.3-Fast / 02 可用）。
- `music` 背景音乐只用测试音验证过混音和循环，没配过真实音乐。

## 目录内容

- `video.py` — 自包含脚本（仅标准库 + ffmpeg/ffprobe 做量测与同屏合成；缺 ffmpeg 只影响量测，不影响生成下载），无 cookie、无状态
- `story.py` — `story` 子命令的实现，由 `video.py` 导入，两个文件必须放在同一目录
- 用户级 skill：主本 `~/.agents/skills/gj-video/`，镜像 `~/.claude/skills/gj-video/`，两份保持完全一致；要改先改主本，再原样复制过去。
