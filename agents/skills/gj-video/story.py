#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
gj-video story — 分镜表(JSON) → 成片：逐分镜图生视频（已有分镜自动复用）→ 拼接 → 烧字幕 → 配音 → 输出 mp4。
由 video.py 的 story 子命令调用（video.py story 分镜表.json），不单独运行。

分镜表格式（路径相对分镜表所在目录）：
{
  "title": "片名（输出文件名）", "title_text": "左上角小标题，留空不显示",
  "out": "输出目录（默认 分镜表旁的 out-片名）", "size": "1024x768（默认自动）",
  "font": "Microsoft YaHei", "voice": "默认音色", "lead": 0.45, "hold": 0.8,
  "model": "默认模型", "resolution": "768P", "voice_volume": 1.6,
  "music": {"file": "bgm.mp3", "volume": 0.12},
  "shots": [
    {"image": "a.jpg", "crop": "宽:高:x:y（可选）", "prompt": "…",
     "model": "…", "models": ["A", "B"], "pick": "A", "pad_to": 8,
     "lines": [{"who": "标签", "text": "台词", "voice": "zh-CN-XiaoyiNeural", "rate": "+8%", "pitch": "+25Hz",
                "at": 0.45, "gain": 1.0, "caption": true, "narration": false}],
     "captions": [{"text": "纯字幕", "start": 1.0, "end": 4.0, "narration": true}]},
    {"video": "已有片段.mp4", "lines": ["只有台词也行"]}
  ]
}
复用：已生成的分镜记在 <out>/story_manifest.json，规格不变就不再生成（不扣费）；改字幕、配音、pick 后重跑只重新合成。
配音：edge-tts（查找顺序见 tts_cmd）；找不到或 --no-voice 时只出字幕版。
"""
import argparse
import hashlib
import io
import json
import os
import re
import shutil
import subprocess
import sys
import threading
import time
import unicodedata

TTS_VENV = "edge-tts-venv"
MAX_SIDE = 2048          # 首帧长边上限：768P/1080P 输出用不上更大的图，也避免请求体过大
ASS_NAME = "story_subs.ass"
MANIFEST = "story_manifest.json"
DEFAULT_CANVAS = (1024, 768)   # 各分镜方向不一致时的画布（4:3）
_lock = threading.Lock()
_sha = {}


def log(msg=""):
    with _lock:
        print(msg, flush=True)


# ---------------------------------------------------------------- 配音工具查找

def tools_roots():
    """工具根目录：环境变量 ~~（进程 → Windows 用户级）→ 回退 D:\\home。"""
    roots = []
    v = os.environ.get("~~")
    if v:
        roots.append(v)
    if os.name == "nt":
        try:
            import winreg
            with winreg.OpenKey(winreg.HKEY_CURRENT_USER, "Environment") as k:
                v = winreg.QueryValueEx(k, "~~")[0]
            if v and v not in roots:
                roots.append(v)
        except OSError:
            pass
    fallback = "D:" + os.sep + "home"
    if fallback not in roots:
        roots.append(fallback)
    return roots


def tts_cmd():
    """返回 edge-tts 的命令前缀，找不到返回 None。顺序：GJ_VIDEO_TTS_PYTHON → PATH → 工具根目录下的长期 venv → 当前 Python。"""
    py = os.environ.get("GJ_VIDEO_TTS_PYTHON")
    if py:
        if os.path.isfile(py):
            return [py, "-m", "edge_tts"]
        log(f"[提示] GJ_VIDEO_TTS_PYTHON={py} 不存在，改用其它方式找 edge-tts")
    exe = shutil.which("edge-tts")
    if exe:
        return [exe]
    for root in tools_roots():
        venv = os.path.join(root, ".app", TTS_VENV)
        for cmd in (([os.path.join(venv, "Scripts", "edge-tts.exe")],) if os.name == "nt" else
                    ([os.path.join(venv, "bin", "edge-tts")],)):
            if os.path.isfile(cmd[0]):
                return cmd
        pyx = os.path.join(venv, *(("Scripts", "python.exe") if os.name == "nt" else ("bin", "python")))
        if os.path.isfile(pyx):
            return [pyx, "-m", "edge_tts"]
    try:
        if subprocess.run([sys.executable, "-c", "import edge_tts"], capture_output=True, timeout=30).returncode == 0:
            return [sys.executable, "-m", "edge_tts"]
    except Exception:
        pass
    return None


def list_voices(cmd, prefix):
    r = subprocess.run(cmd + ["--list-voices"], capture_output=True, timeout=120)
    rows = [ln for ln in r.stdout.decode("utf-8", "replace").splitlines() if ln.startswith(prefix)]
    print(f"可用音色（{prefix} 开头，共 {len(rows)} 个）：")
    print("\n".join(rows) if rows else "(无)")
    return 0


def sha1_file(path):
    if path not in _sha:
        h = hashlib.sha1()
        with open(path, "rb") as f:
            for chunk in iter(lambda: f.read(1 << 20), b""):
                h.update(chunk)
        _sha[path] = h.hexdigest()
    return _sha[path]


def synth(cmd, text, voice, rate, pitch, vdir):
    """合成一句 → 去首尾静音的 48k 立体声 wav（按 台词+音色+语速+音高 缓存）。"""
    key = hashlib.sha1(json.dumps([text, voice, rate, pitch], ensure_ascii=False).encode("utf-8")).hexdigest()[:16]
    wav = os.path.join(vdir, key + ".wav")
    if os.path.isfile(wav) and os.path.getsize(wav) > 1000:
        return wav
    mp3 = os.path.join(vdir, key + ".mp3")
    last = ""
    for attempt in range(4):
        try:
            # 负数语速/音高必须写成 --rate=-4%：分开传会被 argparse 当成选项
            r = subprocess.run(cmd + ["--voice", voice, f"--rate={rate}", f"--pitch={pitch}", "--text", text,
                                      "--write-media", mp3, "--no-progress"], capture_output=True, timeout=120)
            if r.returncode == 0 and os.path.isfile(mp3) and os.path.getsize(mp3) > 1000:
                break
            last = (r.stderr or b"")[-300:].decode("utf-8", "replace")
        except Exception as e:
            last = repr(e)
        time.sleep(2 + attempt * 2)
    else:
        raise RuntimeError(f"配音合成失败（已重试 4 次）: {text!r} | {last}")
    subprocess.run(["ffmpeg", "-y", "-v", "error", "-i", mp3, "-ar", "48000", "-ac", "2", "-af",
                    "silenceremove=start_periods=1:start_threshold=-45dB,areverse,"
                    "silenceremove=start_periods=1:start_threshold=-45dB,areverse", wav],
                   capture_output=True, text=True, encoding="utf-8", errors="replace")
    os.remove(mp3)
    if r.returncode != 0 or not os.path.isfile(wav):
        raise RuntimeError(f"配音转码失败: {text!r} | {(r.stderr or '').strip()[-200:]}")
    return wav


def media_duration(path):
    r = subprocess.run(["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", path],
                       capture_output=True, text=True, timeout=60)
    return float(r.stdout.strip())


# ---------------------------------------------------------------- 分镜表

def _path(base, p):
    p = str(p).strip()
    return p if os.path.isabs(p) else os.path.join(base, p)


def _lines(raw, lead, where, V):
    out = []
    for ln in raw or []:
        if isinstance(ln, str):
            ln = {"text": ln}
        if not isinstance(ln, dict) or not str(ln.get("text", "")).strip():
            continue
        rate, pitch = str(ln.get("rate") or "+0%"), str(ln.get("pitch") or "+0Hz")
        if not re.fullmatch(r"[+-]\d+%", rate):
            V.die(f"{where} 的 rate 要写成 +8% / -4%，当前 {rate!r}（音高是 pitch，单位 Hz）")
        if not re.fullmatch(r"[+-]\d+Hz", pitch):
            V.die(f"{where} 的 pitch 要写成 +25Hz / -10Hz，当前 {pitch!r}（语速是 rate，单位 %）")
        out.append({"text": str(ln["text"]).strip(), "who": str(ln.get("who") or "").strip(),
                    "voice": str(ln.get("voice") or "").strip(), "rate": rate, "pitch": pitch,
                    "at": float(ln["at"]) if ln.get("at") is not None else lead,
                    "gain": float(ln.get("gain", 1.0)), "caption": bool(ln.get("caption", True)),
                    "narration": bool(ln.get("narration", False))})
    return out


def load_story(path, V):
    if not os.path.isfile(path):
        V.die(f"分镜表不存在: {path}")
    sp = os.path.abspath(path)
    try:
        st = json.load(io.open(sp, encoding="utf-8-sig"))
    except Exception as e:
        V.die(f"分镜表不是合法 JSON: {e!r}")
    base = os.path.dirname(sp)
    if not isinstance(st, dict) or not isinstance(st.get("shots"), list) or not st["shots"]:
        V.die('分镜表需要 {"shots": [...]}，至少一个分镜')
    title = V.safe_tag(st.get("title") or os.path.splitext(os.path.basename(sp))[0])
    out = _path(base, st.get("out") or "out-" + title)
    lead, hold = float(st.get("lead", 0.45)), float(st.get("hold", 0.8))
    model = st.get("model") or V.DEFAULT_MODEL
    resolution = st.get("resolution") or "768P"
    shots = []
    for i, s in enumerate(st["shots"], 1):
        if not isinstance(s, dict):
            V.die(f"分镜 {i} 不是对象")
        sh = {"num": i, "crop": str(s.get("crop") or "").strip(), "prompt": str(s.get("prompt") or "").strip(),
              "model": s.get("model"), "models": s.get("models"), "pick": s.get("pick"), "mode": s.get("mode"),
              "resolution": s.get("resolution"), "duration": s.get("duration"), "set": s.get("set") or [],
              "pad_to": float(s.get("pad_to") or 0)}
        where = f"分镜 {i}"
        if s.get("video"):
            sh["video"] = _path(base, s["video"])
            if not os.path.isfile(sh["video"]):
                V.die(f"{where} 的 video 不存在: {sh['video']}")
        elif s.get("image"):
            sh["image"] = _path(base, s["image"])
            if not os.path.isfile(sh["image"]):
                V.die(f"{where} 的 image 不存在: {sh['image']}")
            if not sh["prompt"]:
                V.die(f"{where} 有 image 但没有 prompt（提示词不能为空）")
            if sh["crop"]:   # crop 的格式和范围在加载时就校验，--dry-run 就能发现，不用等到扣费生成
                m = re.fullmatch(r"(\d+):(\d+):(\d+):(\d+)", sh["crop"])
                iw, ih = V.image_size(sh["image"]) or (0, 0)
                if not m:
                    V.die(f"{where} 的 crop 要写成 宽:高:x:y，当前 {sh['crop']!r}")
                w, h, x, y = [int(v) for v in m.groups()]
                if w <= 0 or h <= 0 or x < 0 or y < 0 or x + w > iw or y + h > ih:
                    V.die(f"{where} 的 crop {sh['crop']} 超出图片范围 {iw}x{ih}")
                if max(w, h) * 2 > min(w, h) * 5:
                    V.die(f"{where} 的 crop {sh['crop']} 宽高比超出 2:5 ~ 5:2（Hailuo 限制）")
            sh["models"] = list(dict.fromkeys(s.get("models") or [s.get("model") or model]))
        else:
            V.die(f"{where} 需要 image（+prompt）或 video 二选一")
        if sh["pick"] and sh["pick"] not in (sh.get("models") or []):
            V.die(f"{where} 的 pick={sh['pick']} 不在它的候选模型里")
        sh["lines"] = _lines(s.get("lines"), lead, where, V)
        caps = []
        for c in s.get("captions") or []:
            if isinstance(c, dict) and str(c.get("text", "")).strip() and c.get("start") is not None and c.get("end") is not None:
                caps.append({"text": str(c["text"]).strip(), "who": str(c.get("who") or "").strip(),
                             "start": float(c["start"]), "end": float(c["end"]),
                             "narration": bool(c.get("narration", False))})
        sh["captions"] = caps
        shots.append(sh)
    music = st.get("music") or None
    if music:
        music = {"file": _path(base, music.get("file")), "volume": float(music.get("volume", 0.12))}
        if not os.path.isfile(music["file"]):
            V.die(f"背景音乐不存在: {music['file']}")
    story = {"title": title, "title_text": str(st.get("title_text", "")).strip(), "out": out, "shots": shots,
             "size": str(st.get("size") or "auto").lower(), "lead": lead, "hold": hold, "model": model,
             "resolution": resolution, "font": st.get("font"), "voice": st.get("voice") or "zh-CN-XiaoxiaoNeural",
             "voice_volume": float(st.get("voice_volume", 1.6)), "music": music}
    for k, d in (("shots_dir", "shots"), ("frames_dir", "frames"), ("voice_dir", "voice")):
        story[k] = os.path.join(out, d)
    story["voice_wav"] = os.path.join(story["voice_dir"], "voice.wav")
    story["manifest"] = os.path.join(out, MANIFEST)
    return story


def spec_hash(st, sh, model):
    key = {"image": sha1_file(sh["image"]), "crop": sh["crop"], "prompt": sh["prompt"], "model": model,
           "resolution": sh["resolution"] or st["resolution"], "duration": sh["duration"], "set": sh["set"]}
    return hashlib.sha1(json.dumps(key, ensure_ascii=False, sort_keys=True).encode("utf-8")).hexdigest()[:16]


def short(model):
    return str(model).replace("MiniMax-", "")


def load_manifest(path):
    if os.path.isfile(path):
        try:
            m = json.load(io.open(path, encoding="utf-8"))
            if isinstance(m, dict) and isinstance(m.get("shots"), dict):
                return m
        except Exception:
            pass
    return {"version": 1, "shots": {}}


def save_manifest(st, man):
    io.open(st["manifest"], "w", encoding="utf-8").write(json.dumps(man, ensure_ascii=False, indent=2))


def variant(st, man, sh, model):
    ent = man["shots"].get(str(sh["num"]))
    if not ent or ent.get("spec") != spec_hash(st, sh, model):
        return None
    v = (ent.get("variants") or {}).get(model)
    if not v or not v.get("file") or not os.path.isfile(os.path.join(st["out"], v["file"])):
        return None
    return v


def prep_frame(st, sh, V):
    """分镜首帧：有 crop 就按 ffmpeg crop 语法裁（宽:高:x:y），再交给 prepare_image 处理尺寸下限/上限。"""
    img, crop = sh["image"], sh["crop"]
    if not crop:
        return V.prepare_image(img)
    if not re.fullmatch(r"\d+:\d+:\d+:\d+", crop):
        V.die(f"分镜 {sh['num']} 的 crop 要写成 宽:高:x:y，当前 {crop!r}")
    w, h, x, y = [int(v) for v in crop.split(":")]
    iw, ih = V.image_size(img) or (0, 0)
    if w <= 0 or h <= 0 or x < 0 or y < 0 or x + w > iw or y + h > ih:
        V.die(f"分镜 {sh['num']} 的 crop {crop} 超出图片范围 {iw}x{ih}")
    k = min(1.0, MAX_SIDE / float(max(w, h)))
    tw, th = int(round(w * k / 2)) * 2, int(round(h * k / 2)) * 2
    os.makedirs(st["frames_dir"], exist_ok=True)
    out = os.path.join(st["frames_dir"], f"{sh['num']:02d}.jpg")
    V.ff("-i", img, "-vf", f"crop={w}:{h}:{x}:{y},scale={tw}:{th}:flags=lanczos", "-frames:v", "1", "-q:v", "2", out,
         timeout=180)
    if not os.path.isfile(out):
        V.die(f"分镜 {sh['num']} 裁剪首帧失败: {crop}")
    return V.prepare_image(out)


# ---------------------------------------------------------------- 生成

def generate(st, targets, args, V, man):
    base, tok = V.load_cfg()
    jobs = []
    for sh, model, h in targets:   # 校验和首帧准备放在主线程，错误直接报出来，不会先扣费
        tag = f"{sh['num']:02d}-{short(model)}"
        frame = prep_frame(st, sh, V)
        ns = argparse.Namespace(model=None, mode=sh["mode"], image=frame, prompt=sh["prompt"], prompt_file=None,
                                resolution=sh["resolution"] or st["resolution"], duration=sh["duration"],
                                set=list(sh["set"]), out=st["shots_dir"], route=args.route, tag=tag, source=None,
                                poll=args.poll, timeout=args.timeout)
        jobs.append((sh, model, h, V.make_job(ns, model)))
    print(f"[计费] 生成 {len(jobs)} 支，每支 {V.QUOTA}（中转按 {args.route or V.ROUTES[0]} 记账）；"
          f"首帧图和提示词会经公司中转上传到 MiniMax。", flush=True)
    results, ths = [], []

    def worker(job):
        sh, model, h, j = job
        r = V.run_one(j, base, tok)
        if r.get("ok"):
            with _lock:
                if man["shots"].get(str(sh["num"]), {}).get("spec") != h:
                    man["shots"][str(sh["num"])] = {"spec": h, "variants": {}}
                man["shots"][str(sh["num"])]["variants"][model] = {
                    "file": os.path.relpath(r["video"], st["out"]).replace(os.sep, "/"),
                    "task_id": r.get("task_id"), "generated_at": time.strftime("%Y-%m-%d %H:%M:%S"),
                    "prompt": sh["prompt"], "metrics": {k: v for k, v in (r.get("metrics") or {}).items() if k != "sheet"}}
                save_manifest(st, man)
        results.append((sh["num"], model, r))

    for job in jobs:
        th = threading.Thread(target=worker, args=(job,), daemon=True)
        th.start()
        ths.append(th)
        time.sleep(1.5)   # 错开建任务，避免撞中转限流
    for th in ths:
        th.join()
    bad = [(n, m, r.get("msg")) for n, m, r in results if not r.get("ok")]
    if bad:
        for n, m, msg in bad:
            print(f"[分镜 {n} / {m}] 未出片: {msg}")
    return bad


# ---------------------------------------------------------------- 合成

def ass_time(t):
    """秒 → ASS 时间 H:MM:SS.cc。先四舍五入到厘秒再拆时分秒，否则 59.999 会格式化成非法的 0:00:60.00。"""
    cs = int(round(max(0.0, float(t)) * 100))
    return f"{cs // 360000}:{cs % 360000 // 6000:02d}:{cs % 6000 / 100.0:05.2f}"


def ass_text(s):
    return str(s).replace("\\", "＼").replace("{", "｛").replace("}", "｝").replace("\n", "\\N")


AMBER = chr(123) + chr(92) + "c&H003CC8FF&" + chr(125)      # 角色标签用琥珀色
WHITE = chr(123) + chr(92) + "c&H00FFFFFF&" + chr(125)


def line_text(who, text):
    return f"{AMBER}{ass_text(who)}：{WHITE}{ass_text(text)}" if who else ass_text(text)


PUNCT = "，。！？；：、…—,.!?;: "


def _cells(s):
    return sum(2 if unicodedata.east_asian_width(ch) in "WF" else 1 for ch in s)


def split_text(text, first_cells, max_cells):
    """把台词按显示宽度切成几段（中文 2 格、ASCII 1 格）。

    一段放得下就不切；放不下时在已放下的部分里找最靠后的标点断开（至少占 40% 宽），找不到才硬切。
    返回 [(片段, 格数)]。
    """
    limit, pieces, rest = max(6, first_cells), [], text
    while rest:
        w, cut = 0, None
        for i, ch in enumerate(rest):
            cw = 2 if unicodedata.east_asian_width(ch) in "WF" else 1
            if w + cw > limit:      # 这个字放不下了
                cut = i
                break
            w += cw
        if cut is None:
            if rest.strip():
                pieces.append((rest, w))
            break
        j = max((i for i in range(cut) if rest[i] in PUNCT and _cells(rest[:i + 1]) >= limit * 0.4), default=None)
        if j is not None:
            cut = j + 1
        while cut < len(rest) and rest[cut] == rest[cut - 1] and rest[cut - 1] in "…—":   # 连写的省略号/破折号不拆开
            cut += 1
        pieces.append((rest[:cut], _cells(rest[:cut])))
        rest, limit = rest[cut:], max_cells
    return pieces or [(text, 1)]


def write_ass(st, events, W, H, font):
    k = H / 768.0
    n = lambda v: int(round(v * k))   # noqa: E731
    hdr = f"""[Script Info]
ScriptType: v4.00+
PlayResX: {W}
PlayResY: {H}
WrapStyle: 2
ScaledBorderAndShadow: yes

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Dialog,{font},{n(54)},&H00FFFFFF,&H00FFFFFF,&H00141414,&H80000000,-1,0,0,0,100,100,0,0,1,{3 * k:.1f},{1.5 * k:.1f},2,{n(60)},{n(60)},{n(38)},1
Style: Narr,{font},{n(44)},&H0066E5FF,&H0066E5FF,&H00141414,&H80000000,-1,0,0,0,100,100,0,0,1,{2.5 * k:.1f},{k:.1f},2,{n(60)},{n(60)},{n(40)},1
Style: Title,{font},{n(34)},&H00FFFFFF,&H00FFFFFF,&H66000000,&H66000000,-1,0,0,0,100,100,0,0,3,{9 * k:.1f},0,7,{n(36)},{n(36)},{n(30)},1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
"""
    body = "".join(f"Dialogue: 0,{ass_time(a)},{ass_time(b)},{style},,0,0,0,,{text}\r\n" for a, b, style, text in events)
    path = os.path.join(st["out"], ASS_NAME)
    io.open(path, "w", encoding="utf-8", newline="").write(hdr.replace("\n", "\r\n") + body)
    return path


def video_chain(i, info, W, H, final):
    """单分镜 → 画布：定帧补足到 final 秒；方向与画布一致就直接缩放，不一致就模糊背景居中。

    setsar=1 必须放在缩放之后：1366 宽的片段缩到 1364 会得到 683:682 的采样比，和 1:1 的片段 concat 会直接失败。
    """
    w, h = info["width"], info["height"]
    pad = final - info["duration"]
    pre = f"[{i}:v]fps=24"
    if pad > 0.02:
        pre += f",tpad=stop_mode=clone:stop_duration={pad + 0.5:.3f}"
    pre += f",trim=duration={final:.3f},setpts=PTS-STARTPTS"
    if abs(w / h - W / H) <= 0.012 * (W / H):
        return [f"{pre},scale={W}:{H}:flags=lanczos,setsar=1[v{i}]"]
    return [f"{pre},split[a{i}][b{i}]",
            f"[a{i}]scale={W}:{H}:force_original_aspect_ratio=increase,crop={W}:{H},setsar=1,gblur=sigma=28,"
            f"eq=brightness=-0.06:saturation=1.1[bg{i}]",
            f"[b{i}]scale={W}:{H}:force_original_aspect_ratio=decrease:flags=lanczos,setsar=1[fg{i}]",
            f"[bg{i}][fg{i}]overlay=(W-w)/2:(H-h)/2:shortest=1[v{i}]"]


def build_voice(st, items, T):
    """items: [(wav, 起始秒, 增益)] → 一条与成片等长的旁白轨。"""
    cmd = ["ffmpeg", "-y", "-v", "error", "-f", "lavfi", "-t", f"{T:.3f}", "-i", "anullsrc=r=48000:cl=stereo"]
    for wav, _, _ in items:
        cmd += ["-i", wav]
    parts, labels = [], []
    for i, (wav, start, gain) in enumerate(items, start=1):
        ms = int(round(start * 1000))
        parts.append(f"[{i}:a]volume={gain},adelay={ms}|{ms}[a{i}]")
        labels.append(f"[a{i}]")
    parts.append(f"[0:a]{''.join(labels)}amix=inputs={len(items) + 1}:normalize=0:duration=first,"
                 f"alimiter=limit=0.95,volume={st['voice_volume']}[vo]")
    cmd += ["-filter_complex", ";".join(parts), "-map", "[vo]", "-c:a", "pcm_s16le", st["voice_wav"]]
    r = subprocess.run(cmd, capture_output=True, text=True, encoding="utf-8", errors="replace")
    if r.returncode != 0:
        raise RuntimeError("旁白轨混音失败: " + " ".join((r.stderr or "").strip().splitlines()[-3:]))


def pick_file(st, man, sh, V):
    if sh.get("video"):
        return sh["video"]
    model = sh["pick"] or sh["models"][0]
    v = variant(st, man, sh, model)
    if not v:
        V.die(f"分镜 {sh['num']} 还没有 {model} 的成片，先去掉 --assemble-only 跑一次")
    return os.path.join(st["out"], v["file"])


def assemble(st, man, args, V):
    has_lines = any(sh["lines"] for sh in st["shots"])
    tts = None
    if has_lines and not args.no_voice:
        tts = tts_cmd()
        if not tts:
            print("[提示] 没找到 edge-tts，只出字幕版；安装方法见 SKILL.md", file=sys.stderr, flush=True)
    if tts:
        os.makedirs(st["voice_dir"], exist_ok=True)   # 必须先建目录，否则 edge-tts 写文件失败
    picks = []
    for sh in st["shots"]:
        p = pick_file(st, man, sh, V)
        info = V.probe_video(p)
        if not info.get("width"):
            V.die(f"分镜 {sh['num']} 的视频读不出规格: {p}")
        picks.append((sh, p, info))
    if re.fullmatch(r"\d+x\d+", st["size"]):
        W, H = [int(v) for v in st["size"].split("x")]
    else:
        # 各分镜方向一致（宽高比相差不到 0.5%）就用第一支的尺寸；方向不一致才落到 4:3 默认画布
        ratios = [i["width"] / float(i["height"]) for _, _, i in picks]
        same = max(ratios) - min(ratios) <= 0.005 * sum(ratios) / len(ratios)
        W, H = (picks[0][2]["width"], picks[0][2]["height"]) if same else DEFAULT_CANVAS
        if W % 2 or H % 2:
            W, H = DEFAULT_CANVAS
    font = st["font"] or ("Microsoft YaHei" if os.path.isfile(
        os.path.join(os.environ.get("WINDIR", "C:/Windows"), "Fonts", "msyh.ttc")) else "sans-serif")
    # 一行字幕最多占画面 90% 宽：字号是 54×(H/768) 像素，一个全宽汉字约等于 2 格 → 每格 27×(H/768) 像素
    max_cells = max(12, int(W * 0.90 / (27.0 * (H / 768.0))))

    events, items, segs, rows = [], [], [], []
    t0 = 0.0
    for sh, p, info in picks:
        final, need, wavs = info["duration"], sh["pad_to"], []
        for ln in sh["lines"]:
            if tts:
                wav = synth(tts, ln["text"], ln["voice"] or st["voice"], ln["rate"], ln["pitch"], st["voice_dir"])
                ln["_d"] = media_duration(wav)
                wavs.append((wav, ln["at"], ln["gain"]))
                need = max(need, ln["at"] + ln["_d"] + 0.35)   # 台词没说完就定帧补足
            else:
                ln["_d"] = max(1.2, len(ln["text"]) / 4.2)     # 没有配音时按字数估字幕停留时长
        final = max(final, need)
        prev_at = None
        for k, ln in enumerate(sh["lines"]):
            chorus = prev_at is not None and abs(ln["at"] - prev_at) < 0.01   # 齐声的几轨只出一条字幕
            prev_at = ln["at"]
            if not ln["caption"] or chorus:
                continue
            nxt = final   # 不压到下一句；齐声的几轨是同一时刻，要跳过它们再找"下一句"
            for later in sh["lines"][k + 1:]:
                if abs(later["at"] - ln["at"]) >= 0.01:
                    nxt = later["at"] - 0.05
                    break
            cap_end = t0 + min(final - 0.05, nxt)   # 绝对时间：a、b 都带了分镜起点 t0，上限也要带
            style = "Narr" if ln["narration"] else "Dialog"
            who_cells = V.dwidth(ln["who"] + "：") if ln["who"] else 0
            pieces = split_text(ln["text"], max_cells - who_cells, max_cells)
            total_cells = float(sum(w for _, w in pieces) or 1)
            acc = 0.0
            for j, (piece, pw) in enumerate(pieces):   # 长台词分成几段，按字数比例跟着语音走
                a = t0 + ln["at"] - 0.05 + acc
                acc += ln["_d"] * pw / total_cells
                b = t0 + ln["at"] + acc + (st["hold"] if j == len(pieces) - 1 else 0.0)
                events.append((a, min(b, cap_end), style,
                               line_text(ln["who"], piece) if j == 0 else ass_text(piece)))
        for c in sh["captions"]:
            cap_end = min(final, c["end"])
            span = max(0.3, cap_end - c["start"])
            pieces = split_text(c["text"], max_cells - (V.dwidth(c["who"] + "：") if c["who"] else 0), max_cells)
            total_cells, acc = float(sum(w for _, w in pieces) or 1), 0.0
            for j, (piece, pw) in enumerate(pieces):
                a = t0 + c["start"] + acc
                acc += span * pw / total_cells
                events.append((a, t0 + c["start"] + acc, "Narr" if c["narration"] else "Dialog",
                               line_text(c["who"], piece) if j == 0 else ass_text(piece)))
        items += [(wav, t0 + at, g) for wav, at, g in wavs]
        segs.append((p, info, final))
        rows.append((sh["num"], os.path.basename(p), info["width"], info["height"], info["duration"], final, len(sh["lines"])))
        t0 += final
    T = t0
    events = [(a, min(max(b, a + 0.3), T), s, t) for a, b, s, t in events]
    if st["title_text"] and not args.no_captions:
        events.insert(0, (0.1, T, "Title", ass_text(st["title_text"])))

    print(f"\n== 合成 ==  画布 {W}x{H}  总长 {T:.2f}s  字幕 {len(events)} 条  配音 {'edge-tts' if tts else '无（字幕版）'}")
    print(V.pad("#", 4) + V.pad("片段", 34) + V.pad("原规格", 12) + V.pad("原时长", 9) + V.pad("成片时长", 10) + "台词")
    for num, name, w, h, d0, d1, nl in rows:
        note = "（定帧补足）" if d1 - d0 > 0.02 else ""
        print(V.pad(num, 4) + V.pad(name, 34) + V.pad(f"{w}x{h}", 12) + V.pad(f"{d0:.2f}s", 9) +
              V.pad(f"{d1:.2f}s{note}", 10) + (f"{nl} 句" if nl else "-"))
    if tts:
        build_voice(st, items, T)

    cmd = ["ffmpeg", "-y", "-v", "warning"]
    for p, _, _ in segs:
        cmd += ["-i", p]
    n = len(segs)
    parts = []
    for i, (p, info, final) in enumerate(segs):
        parts += video_chain(i, info, W, H, final)
    parts.append("".join(f"[v{i}]" for i in range(n)) + f"concat=n={n}:v=1:a=0[vc]")
    parts.append(f"[vc]fade=t=in:st=0:d=0.4,fade=t=out:st={max(0.0, T - 0.6):.3f}:d=0.6[vt]")
    vlabel = "[vt]"
    if events and not args.no_captions:
        write_ass(st, events, W, H, font)
        parts.append(f"[vt]ass={ASS_NAME}[vsub]")
        vlabel = "[vsub]"
    maps = ["-map", vlabel]
    ai = mi = None
    if tts:
        ai = n
        cmd += ["-i", st["voice_wav"]]
    if st["music"]:
        mi = n + (1 if tts else 0)
        cmd += ["-stream_loop", "-1", "-i", st["music"]["file"]]
    if ai is not None and mi is not None:
        parts.append(f"[{mi}:a]volume={st['music']['volume']},atrim=0:{T:.3f},asetpts=PTS-STARTPTS[mus]")
        parts.append(f"[{ai}:a][mus]amix=inputs=2:duration=first:normalize=0[am]")
        src = "[am]"
    elif mi is not None:
        parts.append(f"[{mi}:a]volume={st['music']['volume']},atrim=0:{T:.3f},asetpts=PTS-STARTPTS[am]")
        src = "[am]"
    else:
        src = f"[{ai}:a]"
    if ai is not None or mi is not None:
        parts.append(f"{src}afade=t=out:st={max(0.0, T - 1.0):.3f}:d=1.0,atrim=0:{T:.3f}[aout]")
        maps += ["-map", "[aout]", "-c:a", "aac", "-b:a", "160k"]
    else:
        maps += ["-an"]
    out = V.unique_path(st["out"], st["title"], ".mp4")
    cmd += ["-filter_complex", ";".join(parts)] + maps + [
        "-c:v", "libx264", "-crf", "18", "-preset", "medium", "-pix_fmt", "yuv420p", "-t", f"{T:.3f}",
        "-movflags", "+faststart", out]
    try:
        r = subprocess.run(cmd, capture_output=True, text=True, encoding="utf-8", errors="replace", cwd=st["out"])
    except OSError as e:
        V.die(f"启动 ffmpeg 失败: {e!r}")
    if r.returncode != 0:   # cwd=输出目录：ass 滤镜里的相对路径不用转义盘符冒号
        log_path = os.path.join(st["out"], "ffmpeg_failed.log")
        io.open(log_path, "w", encoding="utf-8").write(
            "cwd: " + st["out"] + "\n\n" + subprocess.list2cmdline(cmd) + "\n\n--- stderr ---\n" + (r.stderr or ""))
        if (r.stderr or "").strip():
            print("\n".join((r.stderr or "").strip().splitlines()[-25:]), file=sys.stderr, flush=True)
        V.die(f"ffmpeg 合成失败（退出码 {r.returncode}），完整命令和报错在 {log_path}；"
              f"分镜成片都在 {st['shots_dir']}，不会丢")
    info = V.probe_video(out)
    if V.have_ff():
        sheet = V.contact_sheet(out, info, out[:-4] + "_sheet.jpg")
    print(f"\n[成片] {out}\n       {info.get('width')}x{info.get('height')}  {info.get('duration', 0):.2f}s  "
          f"{os.path.getsize(out) / 1048576:.2f}MB  抽帧图 {out[:-4] + '_sheet.jpg'}")
    print("       改台词/字幕/选片（pick）后重跑只重新合成，不会再扣费；要重出某个分镜用 --regen N")
    return 0


# ---------------------------------------------------------------- 入口

def run_story(args, V):
    if args.list_voices is not None:
        tts = tts_cmd()
        if not tts:
            V.die("没找到 edge-tts：在工具根目录的 .app/edge-tts-venv 装，或设 GJ_VIDEO_TTS_PYTHON 指向带 edge_tts 的 python")
        return list_voices(tts, args.list_voices)
    if not args.story:
        V.die("用法: video.py story 分镜表.json [--dry-run] [--regen N,N] [--assemble-only] [--no-voice] [--no-captions]")
    st = load_story(args.story, V)
    man = load_manifest(st["manifest"])
    regen = set()
    if args.regen:
        regen = set(range(1, len(st["shots"]) + 1)) if args.regen.strip() == "all" else \
            {int(v) for v in re.split(r"[,\s]+", args.regen.strip()) if v}
        bad = regen - set(range(1, len(st["shots"]) + 1))
        if bad:
            V.die(f"--regen 的分镜号不存在: {sorted(bad)}（共 {len(st['shots'])} 个分镜）")
    targets = []
    for sh in st["shots"]:
        if sh.get("video"):
            continue
        for m in sh["models"]:
            if sh["num"] in regen or not variant(st, man, sh, m):
                targets.append((sh, m, spec_hash(st, sh, m)))
    n_clips = sum(1 for sh in st["shots"] if sh.get("video"))
    n_reuse = sum(1 for sh in st["shots"] if not sh.get("video") for m in sh["models"]
                  if sh["num"] not in regen and (sh, m, spec_hash(st, sh, m)) not in targets)

    print(f"== 分镜表: {os.path.abspath(args.story)}")
    print(f"片名 {st['title']}  输出目录 {st['out']}  画布 {st['size']}  默认模型 {st['model']}  配音 {st['voice']}")
    tts = tts_cmd()
    print("配音工具: " + (" ".join(tts) if tts else "未找到 edge-tts（只出字幕版）"))
    print(V.pad("#", 4) + V.pad("来源", 46) + V.pad("模型", 20) + V.pad("状态", 10) + "台词")
    for sh in st["shots"]:
        if sh.get("video"):
            print(V.pad(sh["num"], 4) + V.pad(os.path.basename(sh["video"]), 46) + V.pad("(已有片段)", 20) +
                  V.pad("直接用", 10) + (f"{len(sh['lines'])} 句" if sh["lines"] else "-"))
            continue
        src = os.path.basename(sh["image"]) + (f" crop={sh['crop']}" if sh["crop"] else "")
        for m in sh["models"]:
            if sh["num"] in regen:
                state = "重新生成"
            elif variant(st, man, sh, m):
                state = "复用"
            else:
                state = "生成"
            print(V.pad(sh["num"], 4) + V.pad(src, 46) + V.pad(m, 20) + V.pad(state, 10) +
                  (f"{len(sh['lines'])} 句" if sh["lines"] else "-"))
    if args.dry_run:
        print(f"\n[dry-run] 将生成 {len(targets)} 支（每支 {V.QUOTA}），复用已有分镜 {n_reuse} 支、现成片段 {n_clips} 支；"
              f"未调用中转、未合成。")
        return 0
    os.makedirs(st["shots_dir"], exist_ok=True)
    bad = []
    if targets:
        if args.assemble_only:
            V.die(f"有 {len(targets)} 支分镜还没生成（见上表“生成”），--assemble-only 不会扣费生成；去掉它再跑")
        bad = generate(st, targets, args, V, man)
        man = load_manifest(st["manifest"])
    else:
        print("\n所有分镜都有现成成片，不调用中转，只重新合成。")
    missing = [sh for sh in st["shots"] if not sh.get("video")
               and not variant(st, man, sh, sh["pick"] or sh["models"][0])]
    if missing:
        for sh in missing:
            reason = next((m for n, _, m in bad if n == sh["num"]), None)
            hint = ""
            if reason and "text sensitive" in reason:
                hint = "\n       上游文本审核拒单：换掉提示词里的品牌名、卡通角色名、敏感词，改成描述性说法"
            elif reason and "sensitive" in reason:
                hint = "\n       上游认为首帧图敏感：换一张图，或用 crop 裁掉有问题的部分"
            print(f"[分镜 {sh['num']}] 没有可用的成片{('：' + reason) if reason else ''}{hint}", file=sys.stderr, flush=True)
        V.die(f"{len(missing)} 个分镜没出片，无法合成。改好分镜表后重跑：已出的分镜会复用，只补这几镜")
    try:
        return assemble(st, man, args, V)
    except (RuntimeError, subprocess.SubprocessError, OSError) as e:   # 配音/ffmpeg 的运行期错误：干净报错，不吐 traceback
        V.die(f"合成失败: {e!r}\n       已生成的分镜都记在 {st['manifest']}，修好后重跑不会重复扣费")
