#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
gj-video — 公司中转(new-api)生成视频：图生视频 / 文生视频 / 主体参考（上游 MiniMax Hailuo）

链路：POST {ANTHROPIC_BASE_URL}/v1/video/generations
        中转按「路由名」(minimax-m3 等能到 MiniMax 渠道的对话名，见 ROUTES) 选到 MiniMax 渠道；
        真实模型名、首帧图、分辨率等全部放在 metadata(JSON 字符串) 里透传给 Hailuo。
      GET  /v1/video/generations/{task_id}   轮询；data.status=SUCCESS 后从 data.result_url 下载（临时链接）。

子命令：
  gen      生成一支（默认子命令，可省略）  video.py gen --image a.jpg --model MiniMax-Hailuo-2.3 --prompt "…"
  compare  多模型同图并发 + 同屏对比视频    video.py compare --image a.jpg --models MiniMax-Hailuo-2.3,I2V-01
  status   查询/下载已有任务                video.py status --task task_xxx --out DIR
  analyze  量测已有 mp4                     video.py analyze --dir DIR --source a.jpg
  models   模型清单；--probe 零成本复测     video.py models --probe
  story    分镜表 JSON → 成片               video.py story 分镜表.json（逐分镜生成/复用 → 拼接 → 字幕 → 配音，
                                            实现在同目录 story.py；--list-voices 列出可用音色）

凭证：自动读 ~/.claude/settings.json 的 ANTHROPIC_BASE_URL / ANTHROPIC_AUTH_TOKEN（同 gj-vision），脚本不存密钥。
退出码：0 成功；1 生成失败/网络异常；2 用法错误、模型名无效、中转无渠道（未扣费）。
"""
import argparse
import base64
import hashlib
import io
import json
import os
import re
import shutil
import struct
import subprocess
import sys
import tempfile
import threading
import time
import unicodedata
import urllib.error
import urllib.request

ENDPOINT = "/v1/video/generations"
# 建任务用的「路由名」依次尝试：中转按它选到 MiniMax 渠道，真实模型在 metadata 里（只认 MiniMax 渠道的名字，
# kimi-k3 / glm-5.4 报 invalid api platform）。2026-11-26 零成本复测：下面 5 个都能到 Hailuo——注意 minimax-h3 /
# minimax-m3-highspeed / MiniMax-M3.1 当对话模型已死（2013），当视频路由仍然通；minimax-m2.7、minimax-m2.7-highspeed
# 已从中转下架（503 无可用渠道），已从列表移除。对话也正常的两个名字排前面。
ROUTES = ["minimax-m3", "MiniMax-M3.1-Flash", "minimax-h3", "minimax-m3-highspeed", "MiniMax-M3.1"]
DEFAULT_MODEL = "MiniMax-Hailuo-2.3"
DEFAULT_PROMPT = "让画面自然地动起来：保持人物、场景和构图不变，动作轻微真实，镜头稳定。"
QUOTA = "5000 quota/支"   # 中转按路由名记账（2026-11-23 实测）
PSNR_OK = 25.0            # 首帧与原图 PSNR 低于此值 = 没吃到首帧（实测：真图生视频 31~38dB，文生视频 9~15dB）
MIN_SHORT_SIDE = 300      # Hailuo 首帧下限：短边 ≥300px（2026-11-24 实测 270px 被上游拒单）
MIN_SHORT_SIDE_FLOOR = 150  # 短边低于此值不自动放大（放大也是糊的），直接报错
MAX_SIDE = 2048          # 首帧长边超过此值先缩小再上传（768P/1080P 成片用不上更大的图）

# 2026-11-23 在公司 MiniMax 账号上逐个探测确认有效，2026-11-26 复测仍有效并补入 2.3-Fast。
# mode: i2v=首帧图生视频 s2v=主体参考 t2v=仅文生视频
# res 非空 = 必须带 resolution（Hailuo-02/2.3/2.3-Fast）；res 为 None 的 i2v 模型固定 720P/6s、不能只给文字。
# i2v_only = 只能图生，不给图直接拦下（上游报 does not support Text-to-Video mode）。
MODELS = {
    "MiniMax-Hailuo-2.3": {"mode": "i2v", "res": ["768P", "1080P"], "note": "图生/文生；必须带 resolution"},
    "MiniMax-Hailuo-2.3-Fast": {"mode": "i2v", "res": ["768P", "1080P"], "i2v_only": True,
                                "note": "仅图生；2.3 的提速版；必须带 resolution"},
    "MiniMax-Hailuo-02": {"mode": "i2v", "res": ["512P", "768P", "1080P"], "note": "图生/文生；必须带 resolution"},
    "I2V-01": {"mode": "i2v", "res": None, "note": "图生；固定 720P/6s"},
    "I2V-01-Director": {"mode": "i2v", "res": None, "note": "图生；运镜指令"},
    "I2V-01-live": {"mode": "i2v", "res": None, "note": "图生；侧重表情动作"},
    "video-01-live2d": {"mode": "i2v", "res": None, "note": "I2V-01-live 的别名"},
    "S2V-01": {"mode": "s2v", "res": None, "note": "主体参考：保留人物、重绘场景"},
    "T2V-01": {"mode": "t2v", "res": None, "note": "仅文生"},
    "T2V-01-Director": {"mode": "t2v", "res": None, "note": "仅文生；运镜指令"},
    "video-01": {"mode": "t2v", "res": None, "note": "仅文生（老模型）"},
}
DATA_URI_RE = re.compile(r"data:image/[a-z]+;base64,[A-Za-z0-9+/=]{60,}")
_print_lock = threading.Lock()


def fix_console():
    for s in (sys.stdout, sys.stderr):
        enc = getattr(s, "encoding", "") or ""
        if enc.lower().replace("-", "") != "utf8":
            try:
                s.reconfigure(encoding="utf-8", errors="replace")
            except Exception:
                pass


def say(tag, text=""):
    with _print_lock:
        print(f"[{tag}] {text}" if text else f"[{tag}]", flush=True)


def die(msg, code=2):
    try:
        sys.stdout.flush()
    except Exception:
        pass
    print(f"[错误] {msg}", file=sys.stderr, flush=True)
    sys.exit(code)


def load_cfg():
    """中转地址与密钥：先读 ~/.claude/settings.json，读不到再用同名环境变量。"""
    base = tok = None
    p = os.path.join(os.path.expanduser("~"), ".claude", "settings.json")
    if os.path.isfile(p):
        try:
            env = json.load(io.open(p, encoding="utf-8")).get("env", {})
            base, tok = env.get("ANTHROPIC_BASE_URL"), env.get("ANTHROPIC_AUTH_TOKEN")
        except Exception as e:
            print(f"[提示] 读 {p} 失败: {e!r}", file=sys.stderr)
    base = base or os.environ.get("ANTHROPIC_BASE_URL")
    tok = tok or os.environ.get("ANTHROPIC_AUTH_TOKEN")
    if not (base and tok):
        die("缺少 ANTHROPIC_BASE_URL / ANTHROPIC_AUTH_TOKEN（~/.claude/settings.json 的 env），与 gj-vision 同一套凭证")
    return base.rstrip("/"), tok


def http(base, tok, path, payload=None, timeout=120):
    headers = {"Authorization": "Bearer " + tok, "x-api-key": tok, "anthropic-version": "2023-06-01",
               "content-type": "application/json"}
    data = json.dumps(payload, ensure_ascii=False).encode("utf-8") if payload is not None else None
    req = urllib.request.Request(base + path, data=data, method="POST" if data else "GET", headers=headers)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return r.status, r.read().decode("utf-8", "replace")
    except urllib.error.HTTPError as e:
        return e.code, e.read().decode("utf-8", "replace")
    except Exception as e:
        return -1, json.dumps({"error": {"message": f"网络异常: {e!r}"}}, ensure_ascii=False)


def redact(s):
    return DATA_URI_RE.sub("<data-uri>", s)


def extract_msg(body):
    try:
        j = json.loads(body)
    except Exception:
        return body or ""
    if isinstance(j, dict):
        e = j.get("error")
        if isinstance(e, dict) and e.get("message"):
            return str(e["message"])
        if j.get("message"):
            return str(j["message"])
    return body or ""


def data_uri(path):
    """图片 → data URI（Hailuo 收 base64）。返回 (uri, 字节数)。路径须先经过 prepare_image。"""
    blob = open(path, "rb").read()
    ext = os.path.splitext(path)[1].lower()
    return "data:%s;base64,%s" % ("image/png" if ext == ".png" else "image/jpeg",
                                  base64.b64encode(blob).decode()), len(blob)


_SOF = {0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf}


def image_size(path):
    """读 jpg/png 的像素尺寸（纯标准库）。读不出返回 None。"""
    try:
        with open(path, "rb") as f:
            head = f.read(26)
            if head[:8] == b"\x89PNG\r\n\x1a\n" and head[12:16] == b"IHDR":
                w, h = struct.unpack(">II", head[16:24])
                return w, h
            if head[:2] == b"\xff\xd8":   # JPEG：逐段扫到第一个 SOF 段
                f.seek(2)
                while True:
                    b = f.read(1)
                    if not b:
                        return None
                    if b != b"\xff":
                        continue
                    m = f.read(1)
                    while m == b"\xff":   # 填充字节
                        m = f.read(1)
                    if not m:
                        return None
                    if m[0] in _SOF:
                        f.read(3)         # 段长度 2 字节 + 精度 1 字节
                        h, w = struct.unpack(">HH", f.read(4))
                        return w, h
                    if m[0] in (0xd8, 0xd9, 0x01) or 0xd0 <= m[0] <= 0xd7:   # 无长度字段的标记
                        continue
                    n = struct.unpack(">H", f.read(2))[0]
                    if n < 2:
                        return None
                    f.seek(n - 2, 1)
    except Exception:
        return None


def _scaled_copy(path, tw, th, prefix):
    """把图片 lanczos 缩放到 tw×th，写到临时目录；文件名带内容哈希，同名不同内容的图不会互相覆盖。返回路径，失败返回 None。"""
    if not have_ff():
        return None
    h = hashlib.sha1()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    out = os.path.join(tmp_dir(), f"{prefix}_{os.path.splitext(os.path.basename(path))[0]}_{tw}x{th}_{h.hexdigest()[:8]}.jpg")
    ff("-i", path, "-vf", f"scale={tw}:{th}:flags=lanczos", "-q:v", "2", out, timeout=180)
    return out if os.path.isfile(out) else None


def prepare_image(path):
    """按 Hailuo 对图片的限制做校验；短边不足 300px 时自动放大、长边超过 2048px 时缩小（都写临时文件，不动原图）。

    Hailuo 限制（2026-11-24 实测：短边 270px 的裁剪图被上游拒单，任务 FAILURE）：短边 >=300px、长边 <=6000px、
    宽高比在 2:5 ~ 5:2 之间、jpg/png、<=20MB。
    """
    if not os.path.isfile(path):
        die(f"图片不存在: {path}")
    ext = os.path.splitext(path)[1].lower()
    if ext not in (".jpg", ".jpeg", ".png"):
        die(f"图片只支持 jpg/png（Hailuo 限制），当前是 {ext}；先用 ffmpeg 转成 jpg 再传")
    if os.path.getsize(path) > 20 * 1024 * 1024:
        die("图片超过 20MB（Hailuo 限制）")
    size = image_size(path)
    if size:
        w, h = size
        short, long_ = min(w, h), max(w, h)
        if long_ > 6000:
            die(f"图片长边 {long_}px 超过 6000px（Hailuo 限制）")
        if long_ * 2 > short * 5:
            die(f"图片宽高比 {w}:{h} 超出 2:5 ~ 5:2（Hailuo 限制），先裁剪或补边")
        if short < MIN_SHORT_SIDE:
            if short < MIN_SHORT_SIDE_FLOOR:
                die(f"图片短边只有 {short}px，太小（Hailuo 要求 ≥{MIN_SHORT_SIDE}px），请换大图")
            k = 720.0 / short
            tw, th = int(round(w * k / 2)) * 2, int(round(h * k / 2)) * 2
            out = _scaled_copy(path, tw, th, "up")
            if not out:
                die(f"图片短边 {short}px < {MIN_SHORT_SIDE}px（Hailuo 要求），自动放大需要 ffmpeg；请先自行放大")
            print(f"[提示] 图片短边只有 {short}px（Hailuo 要求 ≥{MIN_SHORT_SIDE}px），已自动放大到 {tw}x{th}"
                  f"（临时文件，原图不动）", file=sys.stderr, flush=True)
            return out
        if long_ > MAX_SIDE:   # 大图先缩小：768P/1080P 成片用不上更大的首帧，也免得请求体动辄几 MB
            k = MAX_SIDE / float(long_)
            tw, th = int(round(w * k / 2)) * 2, int(round(h * k / 2)) * 2
            out = _scaled_copy(path, tw, th, "down")
            if out:
                print(f"[提示] 图片长边 {long_}px，已缩小到 {tw}x{th} 再上传（临时文件，原图不动）",
                      file=sys.stderr, flush=True)
                return out
    return path


# ---------------------------------------------------------------- 请求 / 任务

def build_request(j):
    """组装中转请求体。真实模型与首帧都在 metadata 里（顶层 image 会被中转丢弃，见 SKILL.md）。"""
    meta = {"model": j["model"]}
    if j["mode"] == "i2v" and j["image"]:
        uri, n = data_uri(j["image"])
        meta["first_frame_image"] = uri
    elif j["mode"] == "s2v":
        uri, n = data_uri(j["image"])
        meta["subject_reference"] = [{"type": "character", "image": [uri]}]
    else:
        n = 0
    if j["send_res"]:
        meta["resolution"] = j["resolution"] or "768P"
        meta["duration"] = j["duration"]
    if "director" in j["model"].lower():
        meta["prompt_optimizer"] = False   # Director 模型靠提示词里的运镜指令，优化器会把它改写掉
    meta.update(j["extra"])
    payload = {"model": j["route"], "prompt": j["prompt"], "metadata": json.dumps(meta, ensure_ascii=False)}
    shown = dict(payload, metadata=redact(payload["metadata"]),
                 image=f"<{n} bytes data URI，放在 metadata 里>" if n else "(无)")
    return payload, shown


def create(base, tok, payload, routes):
    """建任务。路由名失效（503 无可用渠道）时自动换下一个 minimax-* 名。返回 (code, body, 实际路由名)。"""
    code, body = None, ""
    for r in routes:
        code, body = http(base, tok, ENDPOINT, dict(payload, model=r))
        if code == 200 or not (code in (500, 503) and ("无可用渠道" in body or "model_not_found" in body)):
            return code, body, r
    return code, body, routes[0]


def classify_create(code, body):
    """把建任务的响应归类：ok(带 task_id) / invalid_model / no_channel / error。"""
    try:
        j = json.loads(body)
    except Exception:
        j = {}
    task_id = j.get("task_id") or j.get("id") if isinstance(j, dict) else None
    if code == 200 and task_id:
        return "ok", str(task_id)
    msg = redact(extract_msg(body)) or f"HTTP {code}"
    if "无可用渠道" in msg or "model_not_found" in msg:
        return "no_channel", msg
    if "incorrect model param input" in msg or "unknown model" in msg.lower():
        return "invalid_model", msg
    return "error", msg


def poll(base, tok, task_id, interval, timeout, tag):
    """轮询到结束。返回 (success|failed|timeout|error, data字典)。"""
    t0, last, errs = time.time(), None, 0
    while True:
        code, body = http(base, tok, ENDPOINT + "/" + task_id, timeout=60)
        try:
            st = json.loads(body)
        except Exception:
            st = {}
        d = st.get("data") if isinstance(st.get("data"), dict) else {}
        status = d.get("status") or (st.get("status") if isinstance(st, dict) else None)
        if code != 200 or not status:
            errs += 1
            if errs >= 5:
                return "error", {"msg": redact(body)[:300]}
        else:
            errs = 0
            key = (status, d.get("progress"), d.get("fail_reason"))
            if key != last:
                dd = d.get("data") if isinstance(d.get("data"), dict) else {}
                size = f" {dd.get('video_width')}x{dd.get('video_height')}" if dd.get("video_width") else ""
                say(tag, f"{time.time()-t0:4.0f}s {status} {d.get('progress') or ''}{size}")
                last = key
            if status == "SUCCESS":
                return "success", d
            if status in ("FAILURE", "FAIL", "ERROR") or d.get("fail_reason"):
                return "failed", d
        if time.time() - t0 > timeout:
            return "timeout", d
        time.sleep(interval)


def download(url, path):
    req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0"})
    with urllib.request.urlopen(req, timeout=300) as r:
        blob = r.read()
    open(path, "wb").write(blob)
    return len(blob)


def find_result_url(d):
    if d.get("result_url"):
        return d["result_url"]
    urls = []

    def walk(o):
        if isinstance(o, dict):
            for v in o.values():
                walk(v)
        elif isinstance(o, list):
            for v in o:
                walk(v)
        elif isinstance(o, str) and re.match(r"^https?://.*\.(mp4|mov|webm)", o):
            urls.append(o)

    walk(d)
    return urls[0] if urls else None


# ---------------------------------------------------------------- ffmpeg 量测

def have_ff():
    return bool(shutil.which("ffmpeg") and shutil.which("ffprobe"))


def ff(*args, timeout=600):
    return subprocess.run(["ffmpeg", "-v", "info", "-y", *args], capture_output=True, text=True,
                          encoding="utf-8", errors="replace", timeout=timeout).stderr or ""


def tmp_dir():
    r"""草稿目录（首帧截图、滤镜脚本）：%TEMP%\ai\日期\gj-video\tmp，不进项目。"""
    d = os.path.join(os.environ.get("TEMP") or os.environ.get("TMPDIR") or os.getcwd(), "ai",
                     time.strftime("%Y%m%d"), "gj-video", "tmp")
    os.makedirs(d, exist_ok=True)
    return d


def probe_video(video):
    o = subprocess.run(["ffprobe", "-v", "error", "-show_entries",
                        "stream=codec_type,width,height,r_frame_rate,nb_frames,duration", "-show_entries",
                        "format=duration,size", "-of", "json", video],
                       capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=60)
    pr = json.loads(o.stdout or "{}")
    vs = [s for s in pr.get("streams", []) if s.get("codec_type") == "video"]
    if not vs:
        return {}
    v = vs[0]
    num, den = (v.get("r_frame_rate") or "0/1").split("/")
    fps = float(num) / float(den or 1)
    dur = float(pr.get("format", {}).get("duration") or v.get("duration") or 0)
    return {"width": v["width"], "height": v["height"], "fps": fps, "duration": dur,
            "frames": int(v.get("nb_frames") or 0) or int(dur * fps), "size": int(pr.get("format", {}).get("size") or 0)}


def psnr(image, reference, w, h):
    """image 与 reference（缩放到 w×h）的 PSNR，单位 dB。失败返回 None。"""
    err = ff("-i", image, "-i", reference, "-filter_complex",
             f"[1:v]scale={w}:{h},format=yuv420p[ref];[0:v]format=yuv420p[top];[top][ref]psnr", "-f", "null", "-")
    m = re.search(r"average:([\d.]+|inf)", err)
    return float(m.group(1)) if m else None


def motion_mean(video):
    """相邻帧亮度差均值：越大动作/镜头运动越多（实测 近静止≈0.6~1，明显动作≈3~6）。"""
    err = ff("-i", video, "-vf", "scale=192:-2,tblend=all_mode=difference,signalstats,"
             "metadata=print:key=lavfi.signalstats.YAVG", "-f", "null", "-")
    y = [float(x) for x in re.findall(r"YAVG=([\d.]+)", err)]
    return round(sum(y) / len(y), 2) if y else None


def contact_sheet(video, info, out):
    """抽 12 帧拼成一张缩略图（4×3），给看不了视频的模型用 Read 看。"""
    step = max(1, round(info.get("frames", 12) / 12))
    err = ff("-i", video, "-vf", f"select='not(mod(n\\,{step}))',scale=360:-2,tile=4x3",
             "-fps_mode", "passthrough", "-frames:v", "1", "-q:v", "3", out, timeout=180)
    return out if os.path.isfile(out) else None


def analyze(video, stem, source=None, verify_first_frame=False, tag="分析"):
    """量测一支视频：规格、抽帧图、运动量、首帧与原图 PSNR。返回 dict。"""
    m = {}
    if not have_ff():
        say(tag, "[提示] 未找到 ffmpeg/ffprobe，跳过量测与抽帧")
        return m
    try:
        m.update(probe_video(video))
        m["sheet"] = contact_sheet(video, m, stem + "_sheet.jpg")
        m["motion"] = motion_mean(video)
        if source and verify_first_frame:
            f0 = os.path.join(tmp_dir(), re.sub(r"[^A-Za-z0-9._-]+", "_", os.path.basename(stem)) + "_frame0.jpg")
            ff("-i", video, "-frames:v", "1", "-q:v", "2", f0, timeout=120)
            m["frame0_psnr"] = psnr(f0, source, m["width"], m["height"])
    except Exception as e:
        say(tag, f"[提示] 量测失败（不影响视频文件）: {e!r}")
    return m


def grid(videos, out, font=None):
    """多支视频拼成带模型名标签的同屏对比视频（每格 640×360）。videos: [(标签, 路径)]。"""
    n = len(videos)
    cols = n if n <= 3 else (2 if n == 4 else (3 if n <= 9 else 4))
    chains = []
    for i, (label, path) in enumerate(videos):
        safe = re.sub(r"[^A-Za-z0-9._ -]+", "_", str(label))
        draw = ""
        if font:
            esc = str(font).replace("\\", "/").replace(":", "\\:").replace("'", "")
            draw = f",drawtext=fontfile='{esc}':text='{safe}':x=14:y=12:fontsize=28:fontcolor=white:" \
                   f"box=1:boxcolor=black@0.65:boxborderw=8"
        chains.append(f"[{i}:v]scale=640:360:force_original_aspect_ratio=decrease,"
                      f"pad=640:360:(ow-iw)/2:(oh-ih)/2,fps=24,setsar=1{draw}[s{i}];")
    layout = "|".join(f"{(i % cols) * 640}_{(i // cols) * 360}" for i in range(n))
    ins = "".join(f"[s{i}]" for i in range(n))
    chains.append(f"{ins}xstack=inputs={n}:layout={layout}:shortest=1[v]")
    fd, script = tempfile.mkstemp(prefix="grid-", suffix=".filter", dir=tmp_dir())   # 并发 compare 也互不覆盖
    with io.open(fd, "w", encoding="utf-8") as f:
        f.write("\n".join(chains))
    args = []
    for _, path in videos:
        args += ["-i", path]
    args += ["-filter_complex_script", script, "-map", "[v]", "-an", "-c:v", "libx264", "-crf", "20",
             "-pix_fmt", "yuv420p", out]
    try:
        ff(*args, timeout=900)
    finally:
        os.remove(script)
    return out if os.path.isfile(out) else None


# ---------------------------------------------------------------- 任务编排

def default_out(image):
    r"""默认输出目录：有图=图片所在目录下的 out/；纯文生视频=%TEMP%\ai\日期\gj-video\out。"""
    if image:
        return os.path.join(os.path.dirname(os.path.abspath(image)), "out")
    return os.path.join(tmp_dir(), "..", "out")


def unique_path(out_dir, tag, ext):
    os.makedirs(out_dir, exist_ok=True)
    p = os.path.join(out_dir, tag + ext)
    if not os.path.exists(p):
        return p
    for suf in [time.strftime("%H%M%S")] + [time.strftime("%H%M%S") + f"-{i}" for i in range(2, 100)]:
        q = os.path.join(out_dir, f"{tag}-{suf}{ext}")
        if not os.path.exists(q):
            return q
    die(f"无法为 {tag} 找到不重名的输出文件: {out_dir}")


def safe_tag(s):
    s = "".join(c if (c.isalnum() or c in "._- ") else "_" for c in str(s)).strip()
    return s or "video"


def make_job(args, model):
    """按模型表校验参数并生成任务描述；用法错误直接退出（不会发请求、不扣费）。"""
    spec = MODELS.get(model)
    has_image = bool(args.image)
    mode = args.mode or (spec["mode"] if spec else ("i2v" if has_image else "t2v"))
    if mode == "t2v" and has_image:
        die(f"{model} 只支持文生视频，用不了图片；要图生视频请用 MiniMax-Hailuo-2.3 / MiniMax-Hailuo-02 / I2V-01")
    if mode == "s2v" and not has_image:
        die(f"{model} 是主体参考模式，必须给 --image")
    if mode == "i2v" and not has_image:
        if spec and (not spec.get("res") or spec.get("i2v_only")):
            die(f"{model} 必须给 --image（首帧图），它只支持图生视频；纯文生视频请用 MiniMax-Hailuo-02 / MiniMax-Hailuo-2.3 / T2V-01")
        mode = "t2v"   # Hailuo-02/2.3 不给图 = 文生视频
    resolution = getattr(args, "resolution", None)
    duration = getattr(args, "duration", None)
    send_res = False
    if spec and spec.get("res"):
        resolution = resolution or "768P"
        if resolution not in spec["res"]:
            die(f"{model} 的 resolution 只支持 {'/'.join(spec['res'])}，当前 {resolution}")
        send_res = True
    elif spec:
        if resolution or duration:
            print(f"[提示] {model} 固定规格，忽略 --resolution / --duration", file=sys.stderr)
    elif resolution or duration:   # 模型表里没有的名字：按用户给的发
        send_res = True
    prompt = args.prompt
    if getattr(args, "prompt_file", None):
        prompt = io.open(args.prompt_file, encoding="utf-8-sig").read().strip()
    prompt = (prompt or "").strip() or DEFAULT_PROMPT
    image = prepare_image(args.image) if args.image else None   # 主线程里先校验/放大，避免到工作线程才报错
    extra = {}
    for kv in getattr(args, "set", None) or []:
        k, _, v = kv.partition("=")
        if not k:
            die(f"--set 格式应为 key=json，当前 {kv!r}")
        extra[k.strip()] = json.loads(v)
    out = getattr(args, "out", None) or default_out(args.image)
    return {"model": model, "mode": mode, "image": image, "prompt": prompt, "resolution": resolution,
            "duration": duration or 6, "send_res": send_res, "extra": extra, "out": out,
            "route": getattr(args, "route", None) or ROUTES[0],
            "routes": [args.route] if getattr(args, "route", None) else ROUTES,
            "tag": safe_tag(getattr(args, "tag", None) or model),
            "source": getattr(args, "source", None) or args.image,
            "verify": mode == "i2v" and has_image,
            "poll": getattr(args, "poll", 6), "timeout": getattr(args, "timeout", 900)}


def run_one(j, base, tok):
    """建任务 → 轮询 → 下载 → 量测。返回结果 dict（ok / kind / video / metrics / msg）。"""
    tag = j["tag"]
    res = {"tag": tag, "model": j["model"], "ok": False}
    try:
        payload, shown = build_request(j)
        say(tag, "请求 " + json.dumps(shown, ensure_ascii=False)[:700])
        code, body, route = create(base, tok, payload, j["routes"])
        kind, info = classify_create(code, body)
        if kind != "ok":
            res.update(kind=kind, msg=f"创建失败 HTTP {code}: {info}")
            say(tag, res["msg"])
            if kind == "invalid_model":
                say(tag, "模型名上游不认；清单见 video.py models，复测用 models --probe")
            return res
        res["task_id"] = info
        say(tag, f"已创建 task_id={info}（{QUOTA}，路由 {route}）")
        if j.get("no_poll"):
            res.update(kind="created")
            say(tag, f"只建任务不等待；取片：video.py status --task {info} --tag {tag} --out \"{j['out']}\"")
            return res
        st, d = poll(base, tok, info, j["poll"], j["timeout"], tag)
        res["kind"] = st
        if st != "success":
            res["msg"] = f"{st}: {d.get('fail_reason') or d.get('msg') or ''}".strip()
            say(tag, f"未出片（{res['msg']}）")
            if st in ("timeout", "error"):   # 任务可能还在跑，可续取；failed 是上游已拒单，重试无意义
                say(tag, f"稍后重试取片：video.py status --task {info} --tag {tag} --out \"{j['out']}\"")
            elif "minimum pixel" in res["msg"]:
                say(tag, "首帧图太小：Hailuo 要求短边 ≥300px（脚本已自动放大，仍报此错请检查图片）")
            return res
        url = find_result_url(d)
        if not url:
            res.update(kind="error", msg="任务成功但响应里没有 result_url")
            say(tag, res["msg"])
            return res
        video = unique_path(j["out"], tag, ".mp4")
        n = download(url, video)
        res["video"] = video
        say(tag, f"下载 {n} bytes -> {video}")
        m = analyze(video, video[:-4], j["source"], j["verify"], tag)
        gen_s = (d.get("finish_time") or 0) - (d.get("start_time") or 0)
        m["gen_s"] = gen_s if gen_s > 0 else None
        res["metrics"] = m
        res["ok"] = True
        say(tag, "完成 " + fmt_metrics(m))
        if j["verify"]:
            p = m.get("frame0_psnr")
            if p is not None and p < PSNR_OK:
                say(tag, f"⚠ 首帧 PSNR {p:.1f}dB，与原图不符：疑似没吃到首帧（跑成了文生视频），不要当图生视频结果用")
        if m.get("sheet"):
            say(tag, f"看效果：Read 抽帧图 {m['sheet']}；要识别视频内容用 gj-vision")
    except SystemExit as e:   # 工作线程里的 die() 不会结束进程，这里转成结果带回
        res.update(kind="error", msg=f"SystemExit({e.code})")
        say(tag, res["msg"])
    except Exception as e:
        res.update(kind="error", msg=repr(e))
        say(tag, f"异常 {e!r}")
    return res


def fmt_metrics(m):
    if not m.get("width"):
        return ""
    parts = [f"{m['width']}x{m['height']}", f"{m['duration']:.2f}s", f"{m['fps']:.0f}fps", f"{m['size'] / 1048576:.2f}MB"]
    if m.get("gen_s"):
        parts.append(f"生成 {m['gen_s']}s")
    if m.get("frame0_psnr") is not None:
        p = m["frame0_psnr"]
        parts.append(f"首帧 PSNR {p:.1f}dB " + ("✓与原图一致" if p >= PSNR_OK else "⚠与原图不符"))
    if m.get("motion") is not None:
        parts.append(f"运动量 {m['motion']}")
    return " | ".join(parts)


def dwidth(s):
    return sum(2 if unicodedata.east_asian_width(c) in "WF" else 1 for c in str(s))


def pad(s, w):
    s = str(s)
    return s + " " * max(0, w - dwidth(s))


def print_table(results):
    head = ["模型", "结果", "分辨率", "时长", "生成耗时", "首帧PSNR", "运动量"]
    rows = []
    for r in results:
        m = r.get("metrics") or {}
        rows.append([r["model"], "✓" if r["ok"] else f"✗ {r.get('kind') or ''}".strip(),
                     f"{m.get('width')}x{m.get('height')}" if m.get("width") else "-",
                     f"{m['duration']:.1f}s" if m.get("duration") else "-",
                     f"{m['gen_s']}s" if m.get("gen_s") else "-",
                     (f"{m['frame0_psnr']:.1f}dB" + ("" if m["frame0_psnr"] >= PSNR_OK else " ⚠"))
                     if m.get("frame0_psnr") is not None else "-",
                     str(m["motion"]) if m.get("motion") is not None else "-"])
    ws = [max(dwidth(x) for x in col) for col in zip(head, *rows)] if rows else [dwidth(h) for h in head]
    print("  ".join(pad(h, w) for h, w in zip(head, ws)))
    for row in rows:
        print("  ".join(pad(x, w) for x, w in zip(row, ws)))


def default_font():
    for f in (os.environ.get("WINDIR", "C:/Windows") + "/Fonts/arial.ttf",
              os.environ.get("WINDIR", "C:/Windows") + "/Fonts/msyh.ttc", "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf"):
        if os.path.isfile(f):
            return f
    return None


def billing_notice(args, n):
    print(f"[计费] 共 {n} 支，每支 {QUOTA}（中转按 {getattr(args, 'route', None) or ROUTES[0]} 记账）；"
          f"{'图片、' if getattr(args, 'image', None) else ''}提示词会经公司中转上传到 MiniMax。", flush=True)


# ---------------------------------------------------------------- 子命令

def cmd_gen(args):
    j = make_job(args, args.model or DEFAULT_MODEL)
    j["no_poll"] = args.no_poll
    if args.dry_run:
        _, shown = build_request(j)
        print(json.dumps(shown, ensure_ascii=False, indent=2))
        print(f"[dry-run] 未调用中转。输出目录: {j['out']}  文件名: {j['tag']}.mp4")
        return 0
    billing_notice(args, 1)
    base, tok = load_cfg()
    r = run_one(j, base, tok)
    return 0 if r["ok"] or r.get("kind") == "created" else (2 if r.get("kind") in ("invalid_model", "no_channel") else 1)


def cmd_compare(args):
    out = getattr(args, "out", None) or default_out(args.image)
    os.makedirs(out, exist_ok=True)   # 全部失败时也要先建目录，否则写 _metrics.json 会崩（2026-11-24 实测）
    if args.grid_only:
        files = [f for f in sorted(os.listdir(out)) if f.lower().endswith(".mp4") and not f.startswith("对比-")]
        if args.models:
            want = [m.strip() for m in args.models.split(",") if m.strip()]
            files = [f for f in files if f[:-4] in want]
        if len(files) < 2:
            die(f"--grid-only 需要 {out} 下至少 2 支 mp4（文件名即模型名，排除 对比-*），当前 {len(files)} 支")
        g = grid([(f[:-4], os.path.join(out, f)) for f in files], unique_path(out, f"对比-{len(files)}模型同屏", ".mp4"),
                 args.font or default_font())
        print(f"[同屏对比] {g}" if g else "[错误] 同屏视频合成失败")
        return 0 if g else 1
    names = [m.strip() for m in (args.models or "").split(",") if m.strip()]
    if not names:
        die("compare 必须显式给 --models（逗号分隔，每个模型各出一支、各计 5000 quota），例如 "
            "--models MiniMax-Hailuo-2.3,MiniMax-Hailuo-02,I2V-01")
    if len(names) != len(set(names)):
        die(f"--models 有重复: {names}")
    jobs = [make_job(args, m) for m in names]
    if args.dry_run:
        for j in jobs:
            _, shown = build_request(j)
            print(f"[{j['tag']}] " + json.dumps(shown, ensure_ascii=False)[:700])
        print(f"[dry-run] 未调用中转。输出目录: {out}")
        return 0
    billing_notice(args, len(jobs))
    base, tok = load_cfg()
    results, ths = [], []
    for j in jobs:
        th = threading.Thread(target=lambda j=j: results.append(run_one(j, base, tok)), daemon=True)
        th.start()
        ths.append(th)
        time.sleep(1.5)   # 错开建任务，避免撞中转限流
    for th in ths:
        th.join()
    order = {n: i for i, n in enumerate(names)}
    results.sort(key=lambda r: order.get(r["model"], 99))
    print("\n== 结果 ==")
    print_table(results)
    try:
        io.open(os.path.join(out, "_metrics.json"), "w", encoding="utf-8").write(
            json.dumps([{k: v for k, v in r.items() if k != "video"} for r in results], ensure_ascii=False, indent=2))
    except OSError as e:   # 指标文件写不进去不该掩盖已经生成的结果
        print(f"[提示] 写 _metrics.json 失败: {e!r}", file=sys.stderr)
    ok = [r for r in results if r["ok"]]
    if len(ok) >= 2:
        g = grid([(r["tag"], r["video"]) for r in ok], unique_path(out, f"对比-{len(ok)}模型同屏", ".mp4"),
                 args.font or default_font())
        print(f"\n[同屏对比] {g}" if g else "\n[提示] 同屏视频合成失败，单支视频不受影响")
    return 0 if len(ok) == len(results) else 1


def cmd_status(args):
    base, tok = load_cfg()
    st, d = poll(base, tok, args.task, args.poll, args.timeout, "status")
    if st != "success":
        print(f"[{st}] {d.get('fail_reason') or d.get('msg') or ''}")
        return 1
    url = find_result_url(d)
    if not url:
        die("任务成功但响应里没有 result_url")
    video = unique_path(args.out, safe_tag(args.tag or args.task), ".mp4")
    print(f"[status] 下载 {download(url, video)} bytes -> {video}")
    m = analyze(video, video[:-4], args.source, bool(args.source and args.verify_first_frame), "status")
    print("[status] " + fmt_metrics(m))
    return 0


def cmd_analyze(args):
    files = [f for f in sorted(os.listdir(args.dir))
             if f.lower().endswith(".mp4") and not f.startswith("对比-")] if os.path.isdir(args.dir) else []
    if args.files:
        want = [os.path.basename(f.strip()) for f in args.files.split(",") if f.strip()]
        files = [f for f in files if f in want]
    if not files:
        die(f"{args.dir} 下没有可量测的 mp4")
    if not have_ff():
        die("未找到 ffmpeg/ffprobe")
    rows = {}
    for f in files:
        p = os.path.join(args.dir, f)
        m = analyze(p, p[:-4], args.source, bool(args.source and args.verify_first_frame), f[:-4])
        rows[f[:-4]] = m
        print(f"{f[:-4]}  " + fmt_metrics(m), flush=True)
        if args.source and args.verify_first_frame and m.get("frame0_psnr") is not None and m["frame0_psnr"] < PSNR_OK:
            print(f"  ⚠ 首帧 PSNR {m['frame0_psnr']:.1f}dB，与原图不符")
    io.open(os.path.join(args.dir, "_metrics.json"), "w", encoding="utf-8").write(json.dumps(rows, ensure_ascii=False, indent=2))
    return 0


def cmd_models(args):
    extra = [m.strip() for m in (args.extra or "").split(",") if m.strip()]
    if args.probe and extra and not args.allow_job:
        die("探测未知模型名时，纯文生视频模型会忽略非法参数直接建任务（扣 5000 quota/支）；确认接受请加 --allow-job")
    print(f"可用模型（2026-11-23 在公司 MiniMax 账号实测、2026-11-26 复测；默认 {DEFAULT_MODEL}）。模式：i2v=首帧图生视频 s2v=主体参考 t2v=仅文生视频")
    print(pad("模型", 24) + pad("模式", 6) + pad("resolution", 22) + "说明")
    for name, s in MODELS.items():
        print(pad(name, 24) + pad(s["mode"], 6) + pad("/".join(s["res"]) if s["res"] else "固定 720P", 22) + s["note"])
    print("中转 /v1/models 里的对话/视觉模型都不能出视频；上述模型靠 metadata 透传，不需要出现在中转模型列表里。")
    if not args.probe:
        return 0
    names = [n for n, s in MODELS.items() if s["mode"] != "t2v"]
    skipped = [n for n, s in MODELS.items() if s["mode"] == "t2v"]
    print(f"\n零成本复测（不带图 + 非法 resolution，上游只报错不建任务）：{', '.join(names + extra)}")
    print("跳过（探测即建任务扣费）：" + ", ".join(skipped))
    base, tok = load_cfg()
    for name in names + extra:
        payload = {"model": ROUTES[0], "prompt": "probe", "metadata": json.dumps({"model": name, "resolution": "1P"})}
        code, body = http(base, tok, ENDPOINT, payload)
        msg = redact(extract_msg(body))
        try:
            task_id = json.loads(body).get("task_id")
        except Exception:
            task_id = None
        if code == 200 and task_id:
            verdict = f"有效·纯文生视频（已建任务 {task_id}，已扣费）"
        elif "无可用渠道" in msg or "model_not_found" in msg:
            verdict = f"中转路由不通: {msg[:80]}"
        elif "incorrect model param input" in msg or "unknown model" in msg.lower():
            verdict = "无效"
        elif "first_frame_image is required" in msg:
            verdict = "有效·首帧图生视频"
        elif "not support Text-to-Video" in msg:
            verdict = "有效·仅图生视频（必须给首帧图）"
        elif "subject_reference" in msg:
            verdict = "有效·主体参考"
        elif "resolution" in msg:
            verdict = "有效·需带 resolution（图生/文生）"
        else:
            verdict = f"未识别 HTTP {code}: {msg[:120]}"
        print(f"  {pad(name, 24)} {verdict}", flush=True)
        time.sleep(0.5)
    return 0


def cmd_story(args):
    sys.dont_write_bytecode = True   # 不在 skill 目录里留 __pycache__
    try:
        from story import run_story   # 同目录的 story.py
    except ImportError as e:
        die(f"加载 story.py 失败（它必须和 video.py 在同一目录）: {e!r}")
    return run_story(args, sys.modules[__name__])


def main():
    fix_console()
    subs = ["gen", "compare", "status", "analyze", "models", "story"]
    argv = sys.argv[1:]
    if argv and argv[0] in subs:
        sub, rest = argv[0], argv[1:]
    elif argv and argv[0] != "-h" and not argv[0].startswith("--help"):
        sub, rest = "gen", argv
    else:
        sub, rest = "gen", ["-h"]
    ap = argparse.ArgumentParser(prog="video.py", description="公司中转生成视频（MiniMax Hailuo）")
    sp = ap.add_subparsers(dest="sub", required=True)

    def common(p, with_model=True):
        if with_model:
            p.add_argument("--model", help=f"Hailuo 模型名（默认 {DEFAULT_MODEL}；清单见 models 子命令）")
        p.add_argument("--mode", choices=["i2v", "t2v", "s2v"],
                       help="强制模式：i2v=首帧图生视频 s2v=主体参考 t2v=纯文生（默认按模型表）")
        p.add_argument("--image", help="图片路径：i2v=首帧，s2v=主体参考图（jpg/png，≤20MB，短边≥300px，不足会自动放大）")
        p.add_argument("--prompt", help="提示词；不给则用通用默认提示词")
        p.add_argument("--prompt-file", help="从 UTF-8 文件读提示词（长中文提示词更稳）")
        p.add_argument("--resolution", help="分辨率：Hailuo-02 可 512P/768P/1080P，Hailuo-2.3 / 2.3-Fast 可 768P/1080P；默认 768P")
        p.add_argument("--duration", type=int, help="时长秒数，默认 6（只对 Hailuo-02/2.3/2.3-Fast 生效）")
        p.add_argument("--set", action="append", default=[], metavar="K=JSON", help="额外 metadata 字段（可重复）")
        p.add_argument("--out", help="输出目录（默认：图片所在目录下的 out/；无图片则 %%TEMP%%\\ai\\日期\\gj-video）")
        p.add_argument("--route", help="中转路由名，默认 minimax-m3（失效时自动换其它能到 MiniMax 渠道的名字）")
        p.add_argument("--dry-run", action="store_true", help="只打印将发送的请求与输出路径，不调用中转")

    g = sp.add_parser("gen", help="生成一支视频")
    common(g)
    g.add_argument("--tag", help="输出文件名（不含扩展名），默认=模型名；重名自动加时间后缀")
    g.add_argument("--poll", type=int, default=6, help="轮询间隔秒")
    g.add_argument("--timeout", type=int, default=900, help="等待出片的超时秒")
    g.add_argument("--no-poll", action="store_true", help="只建任务不等待，稍后用 status 取片")

    c = sp.add_parser("compare", help="多模型同图并发 + 同屏对比视频")
    common(c, with_model=False)
    c.add_argument("--models", help="逗号分隔的模型名，每个各出一支；--grid-only 时用来筛选已有文件")
    c.add_argument("--font", help="同屏视频标签字体文件（默认自动找系统字体）")
    c.add_argument("--poll", type=int, default=6)
    c.add_argument("--timeout", type=int, default=900)
    c.add_argument("--grid-only", action="store_true", help="不生成，只用 --out 下已有 mp4 合成同屏对比视频")

    s = sp.add_parser("status", help="查询/下载已有任务")
    s.add_argument("--task", required=True, help="任务 ID（task_xxx）")
    s.add_argument("--tag", help="输出文件名，默认=任务 ID")
    s.add_argument("--out", default=".", help="输出目录")
    s.add_argument("--source", help="原图路径，给出则计算首帧 PSNR")
    s.add_argument("--verify-first-frame", action="store_true", help="首帧 PSNR 偏低时告警（图生视频任务用）")
    s.add_argument("--poll", type=int, default=6)
    s.add_argument("--timeout", type=int, default=900)

    a = sp.add_parser("analyze", help="量测已有 mp4（规格/抽帧/运动量/首帧 PSNR）")
    a.add_argument("--dir", required=True, help="视频所在目录")
    a.add_argument("--files", help="只量测这些文件（逗号分隔）")
    a.add_argument("--source", help="原图路径，给出则计算首帧 PSNR")
    a.add_argument("--verify-first-frame", action="store_true", help="首帧 PSNR 偏低时告警（图生视频用）")

    m = sp.add_parser("models", help="模型清单；--probe 零成本复测")
    m.add_argument("--probe", action="store_true", help="向上游复测模型名是否有效（不建任务、不扣费）")
    m.add_argument("--extra", help="额外要探测的模型名（逗号分隔）")
    m.add_argument("--allow-job", action="store_true", help="接受 --extra 里的纯文生视频模型被直接建任务扣费")

    t = sp.add_parser("story", help="分镜表 JSON → 成片：逐分镜生成（自动复用）→ 拼接 → 字幕 → 配音")
    t.add_argument("story", nargs="?", help="分镜表 JSON 路径（格式见 story.py 开头的注释或 SKILL.md）")
    t.add_argument("--dry-run", action="store_true", help="只打印计划：哪些分镜要生成、哪些复用")
    t.add_argument("--regen", nargs="?", const="all", default=None, metavar="N,N|all",
                   help="强制重新生成这些分镜（默认规格没变就复用，不重复扣费）")
    t.add_argument("--assemble-only", action="store_true", help="只重新拼接/字幕/配音，绝不生成；缺分镜就报错")
    t.add_argument("--no-voice", action="store_true", help="不配音，只出字幕")
    t.add_argument("--no-captions", action="store_true", help="不烧字幕")
    t.add_argument("--list-voices", nargs="?", const="zh-", default=None, metavar="前缀",
                   help="列出 edge-tts 可用音色后退出（默认只看 zh-）")
    t.add_argument("--route", help="中转路由名，默认 minimax-m3（失效时自动换其它能到 MiniMax 渠道的名字）")
    t.add_argument("--poll", type=int, default=6)
    t.add_argument("--timeout", type=int, default=900)

    args = ap.parse_args([sub] + rest)
    args.sub = sub
    if args.sub == "compare" and not hasattr(args, "tag"):
        args.tag = None
    if args.sub in ("gen", "compare"):
        args.source = None
    return {"gen": cmd_gen, "compare": cmd_compare, "status": cmd_status, "analyze": cmd_analyze,
            "models": cmd_models, "story": cmd_story}[sub](args)


if __name__ == "__main__":
    try:
        sys.exit(main() or 0)
    except KeyboardInterrupt:
        print("\n[中断]", file=sys.stderr)
        sys.exit(130)
