#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""gj-vision.py — 识图/识视频：公司中转 new-api + 视觉模型，返回文字。正确率优先（2026-11-15 用户拍板标准）。
路由矩阵（2026-12-22 用户拍板：kimi-k3 已被中转下架，默认换 kimi-k3.2-flash，思考档位固定 high）：
  图片:            /v1/messages         + kimi-k3.2-flash（默认，output_config.effort=high）
  视频:            /v1/chat/completions + kimi-k3.2-flash（默认，reasoning_effort=high，video_url base64 原生理解）
  视频 --frames N: ffmpeg 抽 N 帧 → 多图走 kimi-k3.2-flash（丢声音/动态细节）
  自动兜底:        主模型调用失败（kimi 通道 403 并发限流/超时/5xx/被中转改路由到别的模型）或正文为空 →
                   图片换 glm-5.4、视频换 minimax-m3 各重试一次，tag 标注来源；都失败则两边原因都报
2026-11-23 v3 质量 bench 历史排名（kimi-k3 已于 2026-12-22 下架，下表仅供横向参考；kimi-k3.2-flash 未跑全套 bench，
2026-12-22 默认档冒烟实测：1200 宽 12px 30 行密集截图订单号/姓名/手机号 30/30 全对、约 20s）：
  1. kimi-k3        合成 98.1(85%)  真实截图 99.8(82%)  视频 100% —— 三项均第一（已下架，勿再选；点名会被中转映射成 glm-5.4）。
                    密集真实截图（1920×1080、12px、30 行）上 16 位订单号 90 次、手机号 90 次读取零出错，人名 2%。
                    短板不是准确率而是可用性：kimi 通道 403 并发限流（与中转其他使用者共享，单独跑约 17% 调用需退避重试，
                    耐心重试后无最终失败）；带思考单次 20~90s。关闭思考会掉到 95.2，不能关。
  2. glm-5.4        合成 97.7(81%)  真实截图 96.6(0%)；收不到视频。零限流、零失败，约 10s。
                    系统性弱点（开不开思考都一样，切块也救不了）：密集小字表格里约 1/4 的 16 位订单号、
                    约 3 成的人名读错（唐嘉豪→周燕姿、硝苯地平控释片→褪黑素平缓糖片）、「高济」→「高新」。
                    合成图上长数字含连续重复位时吞一位（2026666…→202666…）。关闭思考准确率不变、更快且不再出空答案。
  3. glm-5.3-flash  合成 96.6(75%)  真实截图 96.4(0%)；O/0、l/1 系统性混淆，氯/氨混淆。收不到视频
  4. kimi-k2.7      合成 94.2(63%)  真实截图 99.5(57%)  视频 100%；日志里相邻重复词被吞（OrderSyncTask→SyncTask）
  5. kimi-for-coding(93.6) / Kimi-K2.6(93.2)   同样吞相邻重复词，易混码弱，长截图不稳
  6. minimax-m3     合成 92.8(53%)  真实截图 95.6  视频 75%；数数、双图找细微差异、视频闪烁计数不行；最快（4s）
  7. MiniMax-M3.1-Flash  合成 93.1(47%)  真实截图 89.4(0%)  视频 75%——合成图与 minimax-m3 同一档，图片却慢 5 倍（均 21s，
                    长截图最长 207s）；密集截图 5 轮里有 1 轮思考烧光 16000 额度、答案被截断；闪烁计数同样读成 1。
                    2026-11-26 新上，当天按同法跑 5 轮，不进路由矩阵。
  2026-11-26 同日复测 minimax-m3（合成 92.1 / 视频 75%）和 glm-5.4（合成 97.2 / 真实截图 96.1），与 11-23 一致。
  所有模型共性弱点：形近字（己/已、未/末、换/按）、易混编码（O/0、l/1）——涉及这些字符的关键字段要人工抽查。
  已死: minimax-h3、minimax-m3-highspeed、MiniMax-M3.1 —— 仍在 /v1/models 列表但调用即 unknown model (2013)，在列表≠能用
  已下架: minimax-m2.5、m2.5-highspeed、m2.7、m2.7-highspeed（2026-11-26 不在列表）
  看不见图: glm-5.3、glm-5.2（2026-11-26 复测仍如此；注意 glm-5.3-flash / 5.4 能看图）；恒429: glm-5.3-flashx(套餐未开)
  模型清单（2026-12-22 实测，列表 9 个、能调用 6 个）见 SKILL.md「模型清单现状」。
模型自检：每次运行先 GET /v1/models，所需模型不在列表则提示并 exit 2，不发起识别。
凭证：自动读 ~/.claude/settings.json 的 ANTHROPIC_BASE_URL / ANTHROPIC_AUTH_TOKEN，脚本不存密钥。
用法:
  python gj-vision.py a.png b.jpg --ask "图里什么文字"
  python gj-vision.py clip.mp4 --ask "视频讲了什么"
  python gj-vision.py clip.mp4 --frames 6            # 抽 6 帧当多图
  python gj-vision.py a.png --model glm-5.4          # 要快要稳时用（密集小字准确率低于 kimi-k3.2-flash）
注意：文件会经公司中转上传到上游模型厂商，敏感内容（医疗截图等）慎用。
"""
import argparse, base64, datetime, glob, io, json, os, subprocess, sys, time, urllib.request, urllib.error

if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")

DEFAULT_MODEL = "kimi-k3.2-flash"         # 图片 / 抽帧（2026-12-22 用户拍板：原默认 kimi-k3 下架，换 kimi-k3.2-flash）
DEFAULT_VIDEO_MODEL = "kimi-k3.2-flash"   # 视频原生理解（2026-12-22 用户拍板）
FALLBACK_MODEL = "glm-5.4"        # 图片兜底：主模型调用失败或空答案时跨厂商重试（准确率第二，零限流，最快档）
FALLBACK_VIDEO_MODEL = "minimax-m3"  # 视频兜底（glm 系收不到视频；m3 视频多数题全对且最快最稳）
THINK_EFFORT_MODELS = {"kimi-k3.2-flash": "high"}  # 固定思考档位（2026-12-22 用户拍板：先试 max，因有超时顾虑改 high）。
                                         # 两端点参数名不同（12-22 实测）：/v1/messages 用 output_config.effort，
                                         # /v1/chat/completions 用 reasoning_effort；混传会被忽略退回默认档（默认即 high）。
                                         # 该模型思考关不掉，档位只有 low / high / max（low 档实测简单计算题答错）。
RETRY_WAITS = (10, 20, 30)        # 403/429/5xx/网络异常的退避重试；仍失败则交给跨厂商兜底
MAX_TOKENS = 16000                # 图片输出 token 上限（含思考过程；high 档 30 行密集截图实测总输出约 3900）
NO_THINK_MODELS = {"glm-5.4"}     # 这些模型显式关闭 thinking（2026-11-23 全量对照：准确率不变 96.5→96.5，耗时降到 2/3，
                                  # 且不会把额度全烧在思考上返回空答案；密集真实截图上开启时约 1/3 概率空答案）
IMG_EXT = {"png": "image/png", "jpg": "image/jpeg", "jpeg": "image/jpeg",
           "gif": "image/gif", "webp": "image/webp", "bmp": "image/bmp"}
VID_EXT = {"mp4": "video/mp4", "m4v": "video/mp4", "webm": "video/webm",
           "mov": "video/quicktime", "mkv": "video/x-matroska", "avi": "video/x-msvideo"}

def load_cfg():
    p = os.path.join(os.path.expanduser("~"), ".claude", "settings.json")
    env = json.load(io.open(p, encoding="utf-8"))["env"]
    return env["ANTHROPIC_BASE_URL"].rstrip("/"), env["ANTHROPIC_AUTH_TOKEN"]

def post_json(base, tok, path, payload, timeout=240):
    """POST JSON。403/429/5xx/网络异常按 RETRY_WAITS 退避重试，仍失败则抛 RuntimeError（由上层跨厂商兜底）；
    400 等参数类错误（如模型已下线）不重试。返回解析后的 dict。"""
    req = urllib.request.Request(base + path, data=json.dumps(payload).encode(), method="POST", headers={
        "Authorization": "Bearer " + tok, "x-api-key": tok,
        "anthropic-version": "2023-06-01", "content-type": "application/json"})
    last = None
    for i, wait in enumerate((0,) + RETRY_WAITS):
        if wait:
            time.sleep(wait)
        try:
            return json.load(urllib.request.urlopen(req, timeout=timeout))
        except urllib.error.HTTPError as e:
            try:
                detail = repr(e.read()[:200])
            except Exception as e2:  # 读错误响应体时也可能断线（WinError 10054）；不能让它越过重试和兜底
                detail = f"<错误响应体读取失败: {e2}>"
            last = f"HTTP {e.code}: {detail}"
            if e.code not in (403, 408, 429, 500, 502, 503, 504):
                break
        except Exception as e:
            last = str(e)
    raise RuntimeError(last)

def list_models(base, tok):
    req = urllib.request.Request(base + "/v1/models", headers={"Authorization": "Bearer " + tok})
    return sorted(m.get("id", "") for m in json.load(urllib.request.urlopen(req, timeout=30)).get("data", []))

def check_models(models, required):
    missing = [m for m in sorted(required) if m not in models]
    if missing:
        print(f"[模型不可用] {', '.join(missing)} 不在中转 /v1/models 当前列表（共 {len(models)} 个）：")
        print("  " + "\n  ".join(models))
        print("可能原因：中转侧通道/分组调整或模型名变更。请确认模型名或联系中转管理员后再试。")
        sys.exit(2)

def model_tag(model):
    """结果里标注实际用的模型与思考档位，便于对照来源。"""
    if model in NO_THINK_MODELS:
        return f"{model}(免思考)"
    if model in THINK_EFFORT_MODELS:
        return f"{model}({THINK_EFFORT_MODELS[model]}思考)"
    return model


def check_actual_model(r, model):
    """防静默换模型：中转已把下线的 kimi-k3 映射成 glm-5.4（12-22 实证），返回的 model 与请求不符时按失败处理并交上层兜底。
    只比对忽略大小写后的模型名（如 minimax-m3 会回显 MiniMax-M3）。"""
    actual = str(r.get("model") or "")
    if actual and actual.lower() != model.lower():
        raise RuntimeError(f"模型被中转改路由：请求 {model}，实际返回 {actual}")
    return r


def ask_images(base, tok, imgs, prompt, model):
    """imgs: [(b64, media_type)]，一次 /v1/messages 多图。返回 (正文, 响应)。
    max_tokens 见 MAX_TOKENS：输出额度含思考过程，额度不够时正文会被 thinking 挤空（返回空答案）。"""
    content = [{"type": "image", "source": {"type": "base64", "media_type": mt, "data": b64}}
               for b64, mt in imgs] + [{"type": "text", "text": prompt}]
    payload = {"model": model, "max_tokens": MAX_TOKENS, "messages": [{"role": "user", "content": content}]}
    if model in NO_THINK_MODELS:
        payload["thinking"] = {"type": "disabled"}
    elif model in THINK_EFFORT_MODELS:
        payload["output_config"] = {"effort": THINK_EFFORT_MODELS[model]}
    r = post_json(base, tok, "/v1/messages", payload)
    check_actual_model(r, model)
    ans = "".join(c.get("text", "") for c in r.get("content") or [] if c.get("type") == "text").strip()
    return ans, r

def ask_images_fb(base, tok, imgs, prompt, model):
    """图片识别 + 自动兜底。主模型「调用失败」（kimi 通道 403 并发限流/超时/5xx）或「正文为空」（thinking 烧尽）
    时，切 FALLBACK_MODEL 重试一次并在 tag 标注；都失败则两边原因都报。返回 (ans, tag)。"""
    why = ""
    try:
        ans, r = ask_images(base, tok, imgs, prompt, model)
        if ans:
            return ans, model_tag(model)
        u = r.get("usage") or {}
        why = f"空答案(stop={r.get('stop_reason')},out={u.get('output_tokens')}tokens)"
    except RuntimeError as e:
        why = str(e)[:200]
    if model == FALLBACK_MODEL:
        raise RuntimeError(f"{model} {why}")
    try:
        ans2, r2 = ask_images(base, tok, imgs, prompt, FALLBACK_MODEL)
    except RuntimeError as e2:
        raise RuntimeError(f"{model} 失败[{why}]；兜底 {FALLBACK_MODEL} 也失败[{str(e2)[:200]}]")
    if ans2:
        kind = "空答案" if why.startswith("空答案") else "失败"
        return ans2, f"{model_tag(model)}{kind}→{model_tag(FALLBACK_MODEL)}兜底"
    u2 = r2.get("usage") or {}
    raise RuntimeError(f"{model} {why}；兜底 {FALLBACK_MODEL} 也空答案(stop={r2.get('stop_reason')},out={u2.get('output_tokens')}tokens)")

def ask_video(base, tok, b64, mime, prompt, model):
    """video_url base64 data URI 走 /v1/chat/completions；thinking 模型 max_tokens 给足。
    正文为空时返回以 NO_TEXT 开头的标记串（只拿到思考过程）。返回 (ans, 响应)。"""
    NO_TEXT = "[无正文，仅思考过程]"
    content = [{"type": "video_url", "video_url": {"url": f"data:{mime};base64,{b64}"}},
               {"type": "text", "text": prompt}]
    payload = {"model": model, "max_tokens": 4000, "messages": [{"role": "user", "content": content}]}
    if model in THINK_EFFORT_MODELS:
        payload["reasoning_effort"] = THINK_EFFORT_MODELS[model]
    r = post_json(base, tok, "/v1/chat/completions", payload)
    check_actual_model(r, model)
    br = r.get("base_resp") or {}
    if br.get("status_code") not in (0, None):
        raise RuntimeError(f"上游错误 {br.get('status_code')}: {br.get('status_msg')}")
    if isinstance(r.get("error"), dict):
        raise RuntimeError("api-error: " + json.dumps(r["error"], ensure_ascii=False)[:200])
    msg = ((r.get("choices") or [{}])[0].get("message") or {})
    ans = (msg.get("content") or "").strip()
    if not ans:  # thinking 烧光 token / 未出正文，兜底给思考过程
        ans = NO_TEXT + "\n" + (msg.get("reasoning_content") or "").strip()
    return ans, r

def ask_video_fb(base, tok, b64, mime, prompt, model):
    """视频识别 + 自动兜底：主模型调用失败或无正文时切 FALLBACK_VIDEO_MODEL 重试一次。返回 (ans, tag)。"""
    NO_TEXT = "[无正文，仅思考过程]"
    why = ""
    try:
        ans, _ = ask_video(base, tok, b64, mime, prompt, model)
        if not ans.startswith(NO_TEXT):
            return ans, model_tag(model)
        why = "无正文"
    except RuntimeError as e:
        why = str(e)[:200]
    if model == FALLBACK_VIDEO_MODEL:      # 已经是兜底模型，没有下一级
        if why == "无正文":
            return ans, model_tag(model)   # 保留仅含思考过程的结果，交给调用方判断
        raise RuntimeError(f"{model} {why}")
    try:
        ans2, _ = ask_video(base, tok, b64, mime, prompt, FALLBACK_VIDEO_MODEL)
    except RuntimeError as e2:
        raise RuntimeError(f"{model} 失败[{why}]；兜底 {FALLBACK_VIDEO_MODEL} 也失败[{str(e2)[:200]}]")
    if ans2.startswith(NO_TEXT):
        raise RuntimeError(f"{model} {why}；兜底 {FALLBACK_VIDEO_MODEL} 也无正文")
    kind = "无正文" if why == "无正文" else "失败"
    return ans2, f"{model_tag(model)}{kind}→{model_tag(FALLBACK_VIDEO_MODEL)}兜底"

def extract_frames(video, n, outdir):
    """ffmpeg 均匀抽 n 帧（按时长算 fps），返回 jpg 路径列表。"""
    os.makedirs(outdir, exist_ok=True)
    try:
        dur = float(subprocess.check_output(
            ["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", video]).strip() or 0)
    except Exception:
        dur = 0.0
    fps = max(n / dur, 0.1) if dur > 0 else 1.0
    pat = os.path.join(outdir, "frame_%03d.jpg")  # %03d 是 ffmpeg 模板，实际文件是展开后的数字
    subprocess.run(["ffmpeg", "-y", "-loglevel", "error", "-i", video,
                    "-vf", f"fps={fps:.4f}", "-frames:v", str(n), "-q:v", "3", pat], check=True)
    return sorted(glob.glob(os.path.join(outdir, "frame_*.jpg")))[:n]

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("files", nargs="+")
    ap.add_argument("--ask", default=None, help="默认按文件类型给描述/提取提示词")
    ap.add_argument("--model", default=DEFAULT_MODEL, help=f"图片模型，默认 {DEFAULT_MODEL}（skill 默认自检它）")
    ap.add_argument("--video-model", default=DEFAULT_VIDEO_MODEL, help=f"视频原生理解模型，默认 {DEFAULT_VIDEO_MODEL}")
    ap.add_argument("--frames", type=int, metavar="N", help=f"视频改走抽 N 帧多图（用 --model，默认 {DEFAULT_MODEL}）")
    ap.add_argument("--out", help="结果写入文件(默认打印)")
    a = ap.parse_args()

    base, tok = load_cfg()
    models = list_models(base, tok)
    videos = [f for f in a.files if os.path.splitext(f)[1].lower().lstrip(".") in VID_EXT]
    check_models(models, {a.model} | ({a.video_model} if videos and not a.frames else set()))

    parts = []
    for path in a.files:
        ext = os.path.splitext(path)[1].lower().lstrip(".")
        is_video = ext in VID_EXT
        if not is_video and ext not in IMG_EXT:
            print(f"[skip] 不支持的格式: {path}（图片 {'/'.join(IMG_EXT)}；视频 {'/'.join(VID_EXT)}）", file=sys.stderr)
            continue
        raw = open(path, "rb").read()
        t0 = time.time()
        try:
            if is_video and not a.frames:
                if len(raw) > 20 * 1024 * 1024:
                    print(f"[warn] {path} 较大({len(raw)/1048576:.1f}MB)，base64 上传可能被网关拒；"
                          f"失败可改 --frames N 抽帧走 {a.model}", file=sys.stderr)
                ask = a.ask or "详细描述这段视频的内容：出现的文字、画面变化、大致情节。"
                ans, tag = ask_video_fb(base, tok, base64.b64encode(raw).decode(), VID_EXT[ext], ask, a.video_model)
            elif is_video:
                day = datetime.date.today().strftime("%Y%m%d")
                outdir = os.path.join(os.environ.get("TEMP") or "/tmp", "ai", day, "gj-vision",
                                      "frames", os.path.basename(path) + f"-{os.getpid()}")
                frs = extract_frames(path, a.frames, outdir)
                if not frs:
                    raise RuntimeError("抽帧失败，ffmpeg 未产出帧")
                ask = a.ask or "详细描述这段视频的内容：出现的文字、画面变化、大致情节。"
                ans, tag2 = ask_images_fb(base, tok,
                                 [(base64.b64encode(open(f, "rb").read()).decode(), "image/jpeg") for f in frs],
                                 f"以下是从视频按时间顺序抽取的 {len(frs)} 帧。{ask}", a.model)
                tag = f"{tag2}, {len(frs)}帧"
            else:
                ask = a.ask or "详细描述这张图片的内容与布局，文字内容逐字提取。"
                ans, tag = ask_images_fb(base, tok,
                                 [(base64.b64encode(raw).decode(), IMG_EXT[ext])], ask, a.model)
            block = f"### {path} [{tag}, {time.time()-t0:.1f}s]\n{ans}\n"
        except Exception as e:
            block = f"### {path} [FAILED, {time.time()-t0:.1f}s]\n{e}\n"
        parts.append(block)
        print(block)
    if a.out:
        io.open(a.out, "w", encoding="utf-8").write("".join(parts))

if __name__ == "__main__":
    main()
