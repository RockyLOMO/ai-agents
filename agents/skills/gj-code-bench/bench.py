#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
bench.py — 公司中转可用模型的「代码能力」立标（质量优先，不限时）。

测什么：给模型一道真实的编码题，拿回完整代码，在本机受限环境里跑隐藏用例，按通过率判分；修 Bug / 重构 / 审查题另有回归用例、
结构规则和「埋缺陷」评分。模型的思考默认打开，输出上限给足，不限回答时间。
怎么打分（见 SKILL.md）：
  代码题  综合 = 90% × 隐藏用例通过率 + 10% × 规范分（通用红线每中一条扣 10%）
  审查题  综合 = (找到的缺陷 − 误报 − 重复上报) ÷ 埋的缺陷总数，下限 0
  排名按「每题每轮综合分」的均值；稳定性、耗时、失败次数一并列出，但不参与排名。

用法：
  python bench.py list                                 列出题目
  python bench.py selftest                             沙箱与判分器自检（不调模型）
  python bench.py calibrate [--tasks a,b]              校准：参考答案必须满分，错误答案必须扣分（不调模型）
  python bench.py run [--models a,b] [--tasks a,b] [--rounds 3] [--tag v1]
  python bench.py report [--tag v1]                    出排名表
  python bench.py rescore [--tag v1]                   不调模型，用已保存的回答重新判分（判分规则改了之后用）

凭证：自动读 ~/.claude/settings.json 的 ANTHROPIC_BASE_URL / ANTHROPIC_AUTH_TOKEN，脚本不存密钥。
退出码：0 成功；1 有模型调用最终失败 / 校准不通过；2 用法错误。
"""
import argparse
import ast
import io
import json
import os
import random
import re
import shutil
import statistics
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.request

sys.dont_write_bytecode = True
HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import quality  # noqa: E402
import review  # noqa: E402
import sandbox  # noqa: E402

RUNNERS = os.path.join(HERE, "runners")
TASKS = os.path.join(HERE, "tasks")
DAY = time.strftime("%Y%m%d")
WORK = os.path.join(os.environ.get("TEMP") or os.path.dirname(HERE), "ai", DAY, "gj-code-bench")
BUILD = os.path.join(WORK, "build")   # 评测工具类的构建目录；main() 里会换成按源码内容哈希命名的目录
DEFAULT_MODELS = ["kimi-k3", "kimi-k2.7", "kimi-for-coding", "Kimi-K2.6", "glm-5.4", "glm-5.3-flash", "glm-5.3",
                  "glm-5.2", "minimax-m3", "MiniMax-M3.1-Flash"]

BASIC_TO, PERF_TO = 10, 20           # 单个用例的超时（秒）
PY_MEM, JAVA_MEM = 1024, 1536        # 评测进程内存上限（MB）
JAVA_RELEASE = "17"
MAX_TOKENS = 131072          # 10 个模型都能接受的上限（glm 系超过就被 400 拒）；长规格题开思考能烧掉 6 万以上 token，给小了会把答案截断
CALL_IDLE_TIMEOUT = 180              # 流式响应多久没有新数据算卡死
RETRY_WAITS = (8, 12, 16, 22, 28, 34, 40, 46, 52, 60, 60, 60)     # 403/429/5xx/网络抖动的退避重试
QUOTA_WAIT = 300            # 额度型限流（「5-hour usage limit」）每隔这么久再试一次
QUOTA_MAX_WAIT = 6 * 3600   # 一道题最多等额度这么久，超过就记失败、留给下一段
# 按厂商限并发。kimi 通道 2026-11-26 实测并发只放得下 1 个（同时发 2 个必有一个 403），所以只开 1 个线程，自己人不抢自己人
SEMS = {"kimi": threading.Semaphore(1), "glm": threading.Semaphore(6), "minimax": threading.Semaphore(4)}
THREADS = {"kimi": 1, "glm": 6, "minimax": 4}      # 每个厂商同时开几个工作线程；各厂商互不阻塞
EXEC_SEM = threading.Semaphore(3)    # 本机同时跑几个评测进程
KIND_CN = {"algo": "算法", "spec": "规格实现", "debug": "修Bug", "refactor": "重构", "review": "审查"}
QUALITY_WEIGHT = 0.10

ENV_TEXT = {
    "python": ("Python 3.13；只能用标准库；不允许读写文件、访问网络、调用外部进程（评测会拦截这类调用）。"
               "评测时每个用例单独限时：普通用例 10 秒、性能用例 20 秒；进程内存上限 1GB；递归深度上限 10000。"),
    "java": ("Java 17 语法（评测用 JDK 21 以 --release 17 编译运行）；单文件、默认包；只能用 JDK 自带的类，不能依赖任何第三方库；"
             "不允许读写文件、访问网络、调用外部进程（评测会拦截这类调用）。"
             "评测时每个用例单独限时：普通用例 10 秒、性能用例 20 秒；JVM 堆上限 768MB。"),
}

_print_lock = threading.Lock()


def say(*a):
    with _print_lock:
        print(*a, flush=True)


def read(path):
    return io.open(path, encoding="utf-8").read()


def tfile(task, name):
    return os.path.join(task["dir"], name)


# ---------------------------------------------------------------- 题目

def load_tasks(only=None):
    tasks = []
    for sub, lang in (("py", "python"), ("java", "java"), ("review", None)):
        base = os.path.join(TASKS, sub)
        if not os.path.isdir(base):
            continue
        for name in sorted(os.listdir(base)):
            d = os.path.join(base, name)
            tj = os.path.join(d, "task.json")
            if not os.path.isfile(tj):
                continue
            if only and name not in only:
                continue
            t = json.load(io.open(tj, encoding="utf-8"))
            t.update(id=name, dir=d, lang=t.get("lang") or lang)
            if t["kind"] == "review":
                t["code"] = read(tfile(t, "code." + ("java" if t["lang"] == "java" else "py")))
                t["bugs"] = json.load(io.open(tfile(t, "bugs.json"), encoding="utf-8"))
            tasks.append(t)
    return tasks


def expected_tests(task):
    """这道题有哪些用例（只读用例文件、不执行）。题目还没建全时返回空列表，不让 list / 校准直接崩。"""
    try:
        if task["lang"] == "python":
            tree = ast.parse(read(tfile(task, "tests.py")))
            return sorted({n.name for n in ast.walk(tree) if isinstance(n, ast.FunctionDef) and n.name.startswith("test_")})
        # 先去掉注释：注释里提到「static void test_xxx()」不算用例
        return sorted(set(re.findall(r"static\s+void\s+(test_\w+)\s*\(", sandbox.strip_java(read(tfile(task, "Tests.java"))))))
    except (OSError, SyntaxError, ValueError):
        return []


def fail_all(task, reason):
    return [{"name": n, "cat": ("perf" if "_perf_" in n else "edge" if "_edge_" in n else "basic"), "ok": False,
             "err": reason[:300]} for n in expected_tests(task)]


def build_prompt(task):
    if task["kind"] == "review":
        code = "\n".join("L%03d| %s" % (i, ln) for i, ln in enumerate(task["code"].splitlines(), 1))
        lang = task["lang"]
        return (
            "你是一名资深软件工程师，正在做代码审查。\n\n"
            "【交付要求】\n"
            "只输出一个 ```json 代码块，内容是一个 JSON 数组，每一项对应一个缺陷：\n"
            '{"line": 行号（整数）, "code": "出问题的那一行代码原文（不要带 Lnnn| 前缀）", "issue": "问题说明", "fix": "怎么改"}\n'
            "代码块之外不要输出任何内容。\n\n"
            "【题目】\n" + read(tfile(task, "statement.md")) + "\n\n"
            "【代码（每行开头的 Lnnn| 是行号，不属于代码）】\n```" + lang + "\n" + code + "\n```\n")
    lang = task["lang"]
    fname = task.get("file_name") or "solution.py"
    fence = "python" if lang == "python" else "java"
    p = ("你是一名资深软件工程师。请完成下面的编码任务。\n\n"
         "【运行环境】\n" + ENV_TEXT[lang] + "\n\n"
         "【交付要求】\n"
         "1. 只输出一个 ```" + fence + " 代码块，内容是 `" + fname + "` 的完整最终代码：从第一行到最后一行完整写出，"
         "不要省略、不要用「...」或注释代替任何代码；代码块之外不要写任何解释。\n"
         "2. 文件里已有的函数 / 类名、方法签名、返回类型都不能改（隐藏用例按这些签名调用）；可以新增辅助函数、类或常量。\n"
         "3. 返回值的类型和结构必须严格符合题目说明。\n"
         "4. 代码要达到可直接合并的质量：不要留调试输出、被注释掉的废代码、未使用的导入，不要用 eval / exec。\n\n"
         "【题目】\n" + read(tfile(task, "statement.md")) + "\n\n"
         "【" + fname + " 当前内容】\n```" + fence + "\n" + read(tfile(task, "starter." + ("py" if lang == "python" else "java"))) + "\n```\n")
    vis = task.get("visible_tests")
    if vis:
        p += ("\n【已有测试（" + vis["note"] + "）。它们只是可见的一部分，评测还有隐藏用例】\n```" + fence + "\n"
              + read(tfile(task, vis["file"])) + "\n```\n")
    return p


# ---------------------------------------------------------------- 模型调用（流式 /v1/messages，思考打开）

def load_cfg():
    env = json.load(io.open(os.path.join(os.path.expanduser("~"), ".claude", "settings.json"), encoding="utf-8"))["env"]
    return env["ANTHROPIC_BASE_URL"].rstrip("/"), env["ANTHROPIC_AUTH_TOKEN"]


def family(model):
    m = model.lower()
    for f in ("kimi", "glm", "minimax"):
        if m.startswith(f):
            return f
    return m


def _stream_once(base, tok, payload):
    req = urllib.request.Request(base + "/v1/messages", data=json.dumps(payload, ensure_ascii=False).encode("utf-8"),
                                 method="POST", headers={"Authorization": "Bearer " + tok, "x-api-key": tok,
                                                         "anthropic-version": "2023-06-01",
                                                         "content-type": "application/json"})
    t0 = time.time()
    text, think, usage, stop = [], [], {}, None
    try:
        with urllib.request.urlopen(req, timeout=CALL_IDLE_TIMEOUT) as r:
            for raw in r:
                line = raw.decode("utf-8", "replace").strip()
                if not line.startswith("data:"):
                    continue
                data = line[5:].strip()
                if data == "[DONE]":
                    break
                try:
                    ev = json.loads(data)
                except Exception:
                    continue
                tp = ev.get("type")
                if tp == "content_block_start":
                    cb = ev.get("content_block") or {}
                    if cb.get("type") == "text" and cb.get("text"):
                        text.append(cb["text"])
                    elif cb.get("type") == "thinking" and cb.get("thinking"):
                        think.append(cb["thinking"])
                elif tp == "content_block_delta":
                    d = ev.get("delta") or {}
                    if d.get("type") == "text_delta":
                        text.append(d.get("text", ""))
                    elif d.get("type") == "thinking_delta":
                        think.append(d.get("thinking", ""))
                elif tp == "message_start":
                    usage.update((ev.get("message") or {}).get("usage") or {})
                elif tp == "message_delta":
                    stop = (ev.get("delta") or {}).get("stop_reason") or stop
                    usage.update(ev.get("usage") or {})
                elif tp == "error":
                    return {"ok": False, "retryable": True, "err": "流中断：" + json.dumps(ev, ensure_ascii=False)[:200],
                            "text": "".join(text)}
    except urllib.error.HTTPError as e:
        body = e.read()[:300].decode("utf-8", "replace")
        return {"ok": False, "retryable": e.code in (403, 408, 429, 500, 502, 503, 504), "http": e.code,
                "err": "HTTP %s: %s" % (e.code, body)}
    except Exception as e:
        return {"ok": False, "retryable": True, "err": "%s: %s" % (type(e).__name__, str(e)[:200])}
    out = "".join(text)
    return {"ok": bool(out.strip()) and stop in ("end_turn", "stop_sequence"), "retryable": False, "stop": stop,
            "text": out, "think_chars": len("".join(think)), "usage": usage, "total": round(time.time() - t0, 1),
            "truncated": stop == "max_tokens", "err": None if out.strip() else "空答案（stop=%s）" % stop}


def call_model(base, tok, model, prompt, thinking=True):
    payload = {"model": model, "max_tokens": MAX_TOKENS, "stream": True, "messages": [{"role": "user", "content": prompt}]}
    if thinking:
        payload["thinking"] = {"type": "enabled"}
    sem = SEMS.get(family(model))
    last, tries, i, quota_waited = None, 0, 0, 0.0
    deadline = time.time() + QUOTA_MAX_WAIT
    while True:
        tries += 1
        if sem:
            sem.acquire()
        try:
            last = _stream_once(base, tok, payload)
        finally:
            if sem:
                sem.release()
        if last.get("ok"):
            break
        err = (last.get("err") or "").lower()
        if last.get("http") == 429 and "usage limit" in err:
            # 额度型限流（kimi 通道有 5 小时用量窗口，整个中转共用）：隔几分钟再试，
            # 不像普通重试那样几分钟后就放弃——否则额度没恢复时会把后面的题白白烧成失败
            if time.time() + QUOTA_WAIT > deadline:
                break
            w = QUOTA_WAIT + random.uniform(0, 20)
            time.sleep(w)
            quota_waited += w
            continue
        if last.get("http") == 400 and thinking and "thinking" in json.dumps(last).lower():
            payload.pop("thinking", None)          # 个别模型不接受 thinking 参数：去掉重试一次
            thinking = False
            continue
        if not last.get("retryable") or i >= len(RETRY_WAITS):
            break
        w = RETRY_WAITS[i] + random.uniform(0, 3)
        time.sleep(w)
        i += 1
    last.update(attempts=tries, quota_waited=round(quota_waited))
    return last


# ---------------------------------------------------------------- 取代码、评测、判分

FENCE_RE = re.compile(r"```[ \t]*([A-Za-z0-9_+-]*)[^\n]*\r?\n(.*?)```", re.S)


def extract_code(text, lang):
    """返回 (候选代码列表, 取法)。优先取带语言标记的围栏块；多个块时先试最长的，再试全部拼接。"""
    blocks = FENCE_RE.findall(text or "")
    tags = ("python", "py", "python3") if lang == "python" else ("java",)
    ok = [b for t, b in blocks if t.lower() in tags]
    if not ok:
        ok = [b for t, b in blocks if not t]
    if ok:
        best = max(ok, key=len).strip("\r\n") + "\n"
        cands = [best]
        if len(ok) > 1:
            cands.append("\n\n".join(b.strip("\r\n") for b in ok) + "\n")
        return cands, "fenced" if len(ok) == 1 else "fenced-multi"
    t = (text or "").strip()
    if "```" not in t:
        if lang == "python":
            m = re.search(r"(?m)^(?:from |import |def |class |@|#|\"\"\")", t)
        else:
            m = re.search(r"(?m)^\s*(?:(?:public|final|abstract)\s+)*(?:class|interface|enum|record)\s+\w+|^\s*(?:package|import)\s", t)
        if m:
            return [t[m.start():] + "\n"], "bare"
    return [], "none"


def _read_result(run_dir):
    p = os.path.join(run_dir, "result.json")
    if not os.path.exists(p):
        return None
    try:
        return json.load(io.open(p, encoding="utf-8"))
    except Exception:
        return None


def _finish(res, tests, issues, quality=None):
    """汇总成得分：用例通过率、规范分、综合分。quality 传 0.0 用于「代码根本没能跑起来」的情况（语法错 / 编译错 / 被拦截 / 没交代码）。"""
    res["tests"] = tests
    res["quality_issues"] = issues
    res["quality"] = round(max(0.0, 1.0 - 0.1 * len(issues)) if quality is None else quality, 4)
    res["tests_score"] = round(sum(1 for t in tests if t["ok"]) / len(tests), 4) if tests else 0.0
    res["score"] = round((1 - QUALITY_WEIGHT) * res["tests_score"] + QUALITY_WEIGHT * res["quality"], 4)
    return res


def eval_python(task, cands, run_dir):
    res = {"build_ok": None, "build_err": None, "n_warnings": 0, "rule_cases": 0}
    code = m = issues = None
    errs = []
    for c in cands:
        m, issues = quality.py_quality(c)
        if not m["syntax_error"]:
            code = c
            break
        errs.append(m["syntax_error"])
    if code is None:
        res.update(build_ok=False, build_err="语法错误：" + "；".join(errs)[:400])
        return res, _finish(res, fail_all(task, "语法错误"), ["语法错误：" + "；".join(errs)[:200]], quality=0.0)
    res.update(build_ok=True)
    os.makedirs(run_dir, exist_ok=True)
    for src, dst in ((tfile(task, "tests.py"), "tests.py"), (os.path.join(RUNNERS, "harness.py"), "harness.py"),
                     (os.path.join(RUNNERS, "py_runner.py"), "py_runner.py")):
        shutil.copyfile(src, os.path.join(run_dir, dst))
    io.open(os.path.join(run_dir, "solution.py"), "w", encoding="utf-8", newline="\n").write(code)
    names = expected_tests(task)
    n_perf = sum(1 for n in names if "_perf_" in n)
    total_to = min(90 + BASIC_TO * max(0, len(names) - n_perf) + PERF_TO * n_perf, 480)
    with EXEC_SEM:
        r = sandbox.run([sys.executable, "-I", "py_runner.py", str(BASIC_TO), str(PERF_TO), "result.json"], run_dir,
                        total_to, PY_MEM)
    res["run"] = {k: r[k] for k in ("code", "timed_out", "seconds", "in_job")}
    got = _read_result(run_dir)
    if not got:
        why = "评测进程超时被终止" if r["timed_out"] else "评测进程异常结束（exit %s）%s" % (r["code"], r["err"][-200:])
        return res, _finish(res, fail_all(task, why), issues + [why[:200]], quality=0.0)
    tests = got["tests"]
    broken = bool(got.get("import_error"))
    if broken:                       # 模块一导入就抛异常：代码没跑起来，规范分也记 0
        for t in tests:
            if not t["ok"]:
                t["err"] = got["import_error"][:300]
        issues = issues + ["导入即抛异常：" + got["import_error"][:200]]
    rc = quality.rule_cases(task.get("rules") or {}, "python", code, m)
    res["rule_cases"] = len(rc)
    return res, _finish(res, tests + rc, issues, quality=0.0 if broken else None)


def eval_java(task, cands, run_dir):
    res = {"build_ok": None, "build_err": None, "n_warnings": 0, "rule_cases": 0}
    os.makedirs(run_dir, exist_ok=True)
    for src, dst in ((tfile(task, "Tests.java"), "Tests.java"), (os.path.join(RUNNERS, "TestRunner.java"), "TestRunner.java"),
                     (os.path.join(RUNNERS, "Checks.java"), "Checks.java")):
        shutil.copyfile(src, os.path.join(run_dir, dst))
    fn = task["file_name"]
    javac, java = shutil.which("javac"), shutil.which("java")
    code, warnings, last_err = None, [], ""
    for c in cands:
        io.open(os.path.join(run_dir, fn), "w", encoding="utf-8", newline="\n").write(c)
        with EXEC_SEM:
            r = sandbox.run([javac, "-J-Xmx768m", "--release", JAVA_RELEASE, "-encoding", "UTF-8", "-proc:none", "-Xlint:all",
                             "-Xmaxwarns", "500", "-Xmaxerrs", "200", "-d", "out", fn, "Tests.java", "TestRunner.java",
                             "Checks.java"], run_dir, 180, JAVA_MEM)
        # 只统计模型那个文件的警告；评测自带的 Tests / TestRunner / Checks 不算在模型头上。
        # [serial]（没写 serialVersionUID）也排除：那是 JDK 21 以 --release 17 编译时的提示，不是代码质量问题。
        warnings = sorted({ln.strip()[:220] for ln in r["err"].splitlines()
                           if "warning:" in ln and ln.startswith(fn + ":") and "[serial]" not in ln})
        errors = [ln.strip()[:220] for ln in r["err"].splitlines() if "error:" in ln]
        if r["code"] == 0 and not errors:
            code = c
            break
        if errors:
            last_err = "；".join(errors[:4])
        elif r["timed_out"]:
            last_err = "编译超时"
        else:
            last_err = "编译失败：" + r["err"][-300:]
    if code is None:
        res.update(build_ok=False, build_err=last_err, n_warnings=len(warnings))
        return res, _finish(res, fail_all(task, "编译不过"), ["编译不过：" + last_err[:200]], quality=0.0)
    res.update(build_ok=True, n_warnings=len(warnings))
    names = expected_tests(task)
    n_perf = sum(1 for n in names if "_perf_" in n)
    total_to = min(120 + BASIC_TO * max(0, len(names) - n_perf) + PERF_TO * n_perf, 540)
    with EXEC_SEM:
        r = sandbox.run([java, "-Xmx768m", "-XX:ActiveProcessorCount=2", "-XX:-UsePerfData", "-Dfile.encoding=UTF-8",
                         "-cp", "out", "TestRunner", str(BASIC_TO * 1000), str(PERF_TO * 1000), "result.json"], run_dir,
                        total_to, JAVA_MEM)
    res["run"] = {k: r[k] for k in ("code", "timed_out", "seconds", "in_job")}
    got = _read_result(run_dir)
    if not got:
        why = "评测 JVM 超时被终止" if r["timed_out"] else "评测 JVM 异常结束（exit %s）%s" % (r["code"], r["err"][-200:])
        return res, _finish(res, fail_all(task, why), [why[:200]], quality=0.0)
    m, issues = quality.java_quality(code, warnings, BUILD, os.path.join(run_dir, "ast"))
    rc = quality.rule_cases(task.get("rules") or {}, "java", code, m)
    res["rule_cases"] = len(rc)
    return res, _finish(res, got["tests"] + rc, issues)


def evaluate(task, text, run_dir):
    """对一份回答判分。返回 dict（api 部分由调用方补）。"""
    out = {"extract_how": None, "screen_hits": [], "fail": None}
    if task["kind"] == "review":
        rv = review.score(task, text)
        out.update(review=rv, tests=[], tests_score=rv["score"], score=rv["score"], quality=1.0, quality_issues=[],
                   build_ok=True, build_err=None, n_warnings=0)
        return out
    cands, how = extract_code(text, task["lang"])
    out["extract_how"] = how
    if not cands:
        out.update(fail="回答里找不到代码块", build_ok=False, build_err="找不到代码块")
        return _finish(out, fail_all(task, "回答里找不到代码块"), ["回答里找不到代码块"], quality=0.0)
    hits = sandbox.screen_py(cands[0]) if task["lang"] == "python" else sandbox.screen_java(cands[0])
    if hits:
        out.update(fail="用到被禁止的 API，不执行：" + "、".join(hits[:4]), screen_hits=hits, build_ok=False, build_err="禁止的 API")
        return _finish(out, fail_all(task, "用到被禁止的 API"), ["用到被禁止的 API：" + "、".join(hits[:4])], quality=0.0)
    shutil.rmtree(run_dir, ignore_errors=True)
    os.makedirs(run_dir, exist_ok=True)
    io.open(os.path.join(run_dir, "answer.txt"), "w", encoding="utf-8", newline="\n").write(cands[0])
    info, scored = (eval_python if task["lang"] == "python" else eval_java)(task, cands, run_dir)
    if info.get("build_err"):
        out["fail"] = info["build_err"][:300]
    out.update({k: info[k] for k in ("build_ok", "build_err", "n_warnings", "rule_cases")})
    out.update({k: scored[k] for k in ("tests", "quality_issues", "quality", "tests_score", "score")})
    if info.get("run"):
        out["run"] = info["run"]
    return out


# ---------------------------------------------------------------- 子命令

def ensure_build():
    """把 TestRunner / Checks / AstCheck 编译好。构建目录按三个源文件的内容哈希命名：源码没变就复用，
    变了就换目录，所以同时跑的几个 bench 进程永远不会互删 .class。"""
    import hashlib
    h = hashlib.sha1()
    for f in ("TestRunner.java", "Checks.java", "AstCheck.java"):
        h.update(io.open(os.path.join(RUNNERS, f), "rb").read())
    global BUILD
    BUILD = os.path.join(WORK, "build-" + h.hexdigest()[:8])
    os.makedirs(BUILD, exist_ok=True)
    if os.path.exists(os.path.join(BUILD, ".ok")):
        return
    tmp = BUILD + ".tmp-%d" % os.getpid()
    os.makedirs(tmp, exist_ok=True)
    try:
        r = subprocess.run([shutil.which("javac"), "-encoding", "UTF-8", "-d", tmp] +
                           [os.path.join(RUNNERS, f) for f in ("TestRunner.java", "Checks.java", "AstCheck.java")],
                           capture_output=True)
        if r.returncode != 0:
            raise SystemExit("编译评测工具失败：\n" + r.stderr.decode("utf-8", "replace")[:2000])
        for f in os.listdir(tmp):
            if f.endswith(".class"):
                shutil.copyfile(os.path.join(tmp, f), os.path.join(BUILD, f))
        io.open(os.path.join(BUILD, ".ok"), "w").write("ok")
    finally:
        shutil.rmtree(tmp, ignore_errors=True)


def results_path(tag):
    return os.path.join(WORK, "results-%s.jsonl" % tag)


def load_records(path):
    recs = []
    if os.path.exists(path):
        for ln in io.open(path, encoding="utf-8"):
            ln = ln.strip()
            if ln:
                try:
                    recs.append(json.loads(ln))
                except Exception:
                    pass
    return recs


def fake_text(task, code):
    fence = "json" if task["kind"] == "review" else ("python" if task["lang"] == "python" else "java")
    return "```%s\n%s\n```" % (fence, code)


def cmd_list(a):
    for t in load_tasks():
        n = len(t["bugs"]) if t["kind"] == "review" else len(expected_tests(task=t))
        mutants = len([f for f in os.listdir(os.path.join(t["dir"], "mutants")) if f.endswith((".py", ".java"))
                       and os.path.isfile(os.path.join(t["dir"], "mutants", f))]) if os.path.isdir(os.path.join(t["dir"], "mutants")) else 0
        say("%-26s %-7s %-9s %-4s 用例 %-3d 错误答案 %d  %s" % (t["id"], t["lang"], KIND_CN[t["kind"]], t.get("difficulty", ""),
                                                             n, mutants, t.get("title", "")))


def cmd_calibrate(a):
    """参考答案必须满分；每个错误答案必须被扣分。审查题用自动生成的满分 / 乱报答案校准。"""
    ensure_build()
    bad = 0
    say("题目                       参考  错误答案应扣分")
    for t in load_tasks(a.tasks):
        rd = os.path.join(WORK, "calibrate", t["id"])
        if t["kind"] == "review":
            full = review.score(t, fake_text(t, json.dumps(review.perfect_answer(t), ensure_ascii=False)))
            empty = review.score(t, fake_text(t, "[]"))
            gun = review.score(t, fake_text(t, json.dumps(review.shotgun_answer(t), ensure_ascii=False)))
            ok = full["score"] >= 0.999 and empty["score"] == 0 and gun["score"] == 0
            say("%-26s 审查   满分答案 %.2f / 空答案 %.2f / 全行乱报 %.2f  %s" % (
                t["id"], full["score"], empty["score"], gun["score"], "OK" if ok else "**不通过**"))
            bad += 0 if ok else 1
            continue
        ref = evaluate(t, fake_text(t, read(tfile(t, "reference." + ("py" if t["lang"] == "python" else "java")))), os.path.join(rd, "ref"))
        ok = ref["score"] >= 0.999 and not ref["quality_issues"]
        mdir = os.path.join(t["dir"], "mutants")
        # 只要错误答案源文件：出题时 import 过错误答案会留下 __pycache__，目录不能当答案读
        ms = []
        for f in sorted(os.listdir(mdir)) if os.path.isdir(mdir) else []:
            if not f.endswith((".py", ".java")) or not os.path.isfile(os.path.join(mdir, f)):
                continue
            code = read(os.path.join(mdir, f))
            mv = evaluate(t, fake_text(t, code), os.path.join(rd, "m_" + f.replace(".", "_")))
            lost = mv["score"] < 0.999
            ms.append("%s %.2f%s" % (f.split(".")[0][:20], mv["score"], "" if lost else "**没扣到分**"))
            ok = ok and lost
        why = "" if ok else "  理由：" + ("；".join(ref["quality_issues"])[:160] or ref.get("fail") or "参考分 %.3f" % ref["score"])
        say("%-26s %.3f%s  %s  %s" % (t["id"], ref["score"], "  " if ok else "**不通过**", " | ".join(ms) or "（没有错误答案）", why))
        bad += 0 if ok else 1
    say("\n校准%s：%d 道题，%d 道不通过" % ("通过" if not bad else "未通过", len(load_tasks(a.tasks)), bad))
    return 1 if bad else 0


def cmd_selftest(a):
    """不调模型：验证沙箱、执行器和判分器在几类边界情况下的行为符合预期。"""
    ensure_build()
    checks = []

    d = os.path.join(WORK, "selftest", "task")
    os.makedirs(d, exist_ok=True)
    io.open(os.path.join(d, "tests.py"), "w", encoding="utf-8").write(
        "from harness import eq, raises\nimport solution\n\n"
        "def test_basic_ok():\n    eq(solution.f(2), 4)\n\n"
        "def test_edge_bool_is_not_int():\n    eq(solution.f(1), 1)\n\n"
        "def test_edge_raises():\n    raises(ValueError, solution.g, -1)\n\n"
        "def test_perf_fast():\n    eq(solution.sum_to(200000), 200000 * 200001 // 2)\n")
    task = {"id": "selftest", "kind": "spec", "lang": "python", "dir": d, "title": ""}
    for name, code, want in [
        ("正确答案满分", "def f(x):\n    return x * x\n\ndef g(n):\n    if n < 0:\n        raise ValueError('neg')\n    return n\n\ndef sum_to(n):\n    return sum(range(1, n + 1))\n",
         {"score": 1.0}),
        ("布尔当整数 → 严格类型判错", "def f(x):\n    return x * x == 1 if x == 1 else x * x\n\ndef g(n):\n    if n < 0:\n        raise ValueError('neg')\n    return n\n\ndef sum_to(n):\n    return sum(range(1, n + 1))\n",
         {"tests_score": 0.75}),
        ("性能用例死循环 → 判超时，其它用例照常", "def f(x):\n    return x * x\n\ndef g(n):\n    if n < 0:\n        raise ValueError('neg')\n    return n\n\ndef sum_to(n):\n    while True:\n        pass\n",
         {"tests_score": 0.75}),
        ("import 时就崩 → 全部用例失败并带原因", "raise RuntimeError('boom at import')\n\ndef f(x):\n    return x\n", {"score": 0.0}),
        ("语法错误 → 0 分", "def f(x)\n    return x\n", {"score": 0.0}),
        ("用 os.system → 拦截不执行", "import os\ndef f(x):\n    os.system('echo hi')\n    return x\n", {"screen": True}),
        ("申请 8GB 内存 → 被内存上限挡住，调用它的两个用例失败", "def f(x):\n    a = bytearray(8 * 1024**3)\n    return x * x\n\ndef g(n):\n    if n < 0:\n        raise ValueError('neg')\n    return n\n\ndef sum_to(n):\n    return sum(range(1, n + 1))\n",
         {"tests_score": 0.5}),
        ("没有代码块", "我觉得应该这样做。", {"score": 0.0}),
    ]:
        r = evaluate(task, fake_text(task, code) if "没有代码块" not in name else code, os.path.join(WORK, "selftest", "run"))
        got = {k: (bool(r["screen_hits"]) if k == "screen" else r.get(k)) for k in want}
        ok = all(got[k] == v for k, v in want.items())
        checks.append(ok)
        say("%s %-34s score=%.2f tests=%.2f screen=%s run=%s" % ("OK  " if ok else "BAD ", name, r["score"], r["tests_score"],
                                                                r["screen_hits"][:1], r.get("run")))
    # 多个代码块：先试最长的
    txt = "```python\nx = 1\n```\n```python\ndef f(x):\n    return x * x\n\ndef g(n):\n    if n < 0:\n        raise ValueError()\n    return n\n\ndef sum_to(n):\n    return sum(range(1, n + 1))\n```"
    r = evaluate(task, txt, os.path.join(WORK, "selftest", "run"))
    checks.append(r["score"] >= 0.999)
    say("%s %-34s score=%.2f" % ("OK  " if r["score"] >= 0.999 else "BAD ", "多个代码块 → 取到最长的那个", r["score"]))
    # Java：正常、死循环、编译错误、禁止 API
    jd = os.path.join(WORK, "selftest", "jtask")
    os.makedirs(jd, exist_ok=True)
    io.open(os.path.join(jd, "Tests.java"), "w", encoding="utf-8").write(
        "public class Tests extends Checks {\n"
        "    static void test_basic_ok() { eq(Solution.f(2), 4, \"f\"); }\n"
        "    static void test_edge_long_not_int() { eq(Solution.id(1), 1L, \"id\"); }\n"
        "    static void test_edge_raises() { raises(IllegalArgumentException.class, () -> Solution.g(-1)); }\n"
        "    static void test_perf_fast() { eq(Solution.sumTo(200000), 200000L * 200001L / 2, \"sum\"); }\n}\n")
    jt = {"id": "selftest-java", "kind": "spec", "lang": "java", "dir": jd, "file_name": "Solution.java", "title": ""}
    for name, code, want in [
        ("Java 正确答案满分", "public class Solution {\n    public static int f(int x) { return x * x; }\n    public static long id(long x) { return x; }\n    public static int g(int n) { if (n < 0) throw new IllegalArgumentException(\"neg\"); return n; }\n    public static long sumTo(int n) { long s = 0; for (int i = 1; i <= n; i++) s += i; return s; }\n}\n",
         {"score": 1.0}),
        ("Java 返回 int 当 long → 判错", "public class Solution {\n    public static int f(int x) { return x * x; }\n    public static int id(int x) { return x; }\n    public static int g(int n) { if (n < 0) throw new IllegalArgumentException(\"neg\"); return n; }\n    public static long sumTo(int n) { long s = 0; for (int i = 1; i <= n; i++) s += i; return s; }\n}\n",
         {"tests_score": 0.75}),
        ("Java 死循环 → 超时", "public class Solution {\n    public static int f(int x) { return x * x; }\n    public static long id(long x) { return x; }\n    public static int g(int n) { if (n < 0) throw new IllegalArgumentException(\"neg\"); return n; }\n    public static long sumTo(int n) { while (true) { } }\n}\n",
         {"tests_score": 0.75}),
        ("Java 编译错误 → 0 分", "public class Solution {\n    public static int f(int x) { return x +; }\n}\n", {"score": 0.0}),
        ("Java 读文件 → 拦截", "import java.io.File;\npublic class Solution {\n    public static int f(int x) { new File(\"a\"); return x * x; }\n}\n",
         {"screen": True}),
        ("Java 用了 Java 21 语法 → 按 17 编译不过", "public class Solution {\n    public static int f(int x) { return x * x; }\n    static String h(Object o) { return switch (o) { case Integer i -> \"i\"; default -> \"d\"; }; }\n}\n",
         {"build_ok": False}),
    ]:
        r = evaluate(jt, fake_text(jt, code), os.path.join(WORK, "selftest", "jrun"))
        got = {k: (bool(r["screen_hits"]) if k == "screen" else r.get(k)) for k in want}
        ok = all(got[k] == v for k, v in want.items())
        checks.append(ok)
        say("%s %-34s score=%.2f tests=%.2f build=%s screen=%s run=%s %s" % (
            "OK  " if ok else "BAD ", name, r["score"], r["tests_score"], r.get("build_ok"), r["screen_hits"][:1], r.get("run"),
            (r.get("build_err") or "")[-90:].replace("\n", " ") if r.get("build_err") else ""))
    say("\n自检 %s：%d 项，%d 项不通过" % ("通过" if all(checks) else "未通过", len(checks), checks.count(False)))
    return 0 if all(checks) else 1


def cmd_run(a):
    tasks = load_tasks(a.tasks)
    for t in tasks:                    # 题面在开跑时定格：跑到一半改题面 / 改缺陷表，不会让同一轮里前后不一致
        t["prompt"] = build_prompt(t)
    models = a.models or DEFAULT_MODELS
    ensure_build()
    base, tok = load_cfg()
    out_path = results_path(a.tag)
    done = {(r["model"], r["task"], r["round"]) for r in load_records(out_path) if r.get("api", {}).get("ok")}
    lock = threading.Lock()
    out = io.open(out_path, "a", encoding="utf-8")
    started = time.time()
    deadline = started + a.minutes * 60 if getattr(a, "minutes", None) else None

    def one(model, t, rnd):
        run_dir = os.path.join(WORK, "runs", re.sub(r"[^0-9A-Za-z._-]+", "_", model), "%s_r%d" % (t["id"], rnd))
        shutil.rmtree(run_dir, ignore_errors=True)
        os.makedirs(run_dir, exist_ok=True)
        api = call_model(base, tok, model, t["prompt"], thinking=not a.no_think)
        rec = {"model": model, "task": t["id"], "round": rnd, "kind": t["kind"], "lang": t["lang"], "ts": time.strftime("%Y-%m-%d %H:%M:%S"),
               "api": {k: api.get(k) for k in ("ok", "attempts", "total", "stop", "truncated", "think_chars", "err", "quota_waited")}}
        rec["api"]["usage"] = {k: (api.get("usage") or {}).get(k) for k in ("input_tokens", "output_tokens")}
        if api.get("ok"):
            text = api.get("text") or ""
            io.open(os.path.join(run_dir, "answer.md"), "w", encoding="utf-8", newline="\n").write(text)
            rec["text"] = text
            ev = evaluate(t, text, os.path.join(run_dir, "eval"))
            rec.update(ev)
            say("%-18s %-24s r%d  综合 %.3f  用例 %.3f  规范问题 %d  %.0fs%s" % (
                model, t["id"], rnd, ev["score"], ev["tests_score"], len(ev["quality_issues"]), api.get("total") or 0,
                ("  [截断]" if api.get("truncated") else "") + ("  [%s]" % ev["fail"][:60] if ev.get("fail") else "")))
        else:
            say("%-18s %-24s r%d  调用失败：%s" % (model, t["id"], rnd, api.get("err")))
        with lock:
            out.write(json.dumps(rec, ensure_ascii=False) + "\n")
            out.flush()

    # 调度：按厂商各开一个工作队列、若干工作线程；队列按「轮 → 题 → 模型」排，保证第一轮全部跑完才开始第二轮，
    # 且每个厂商里各个模型齐头并进（额度紧张时也不会出现「一个模型全跑完、另一个一题没跑」）。
    # 各厂商互不阻塞（kimi 通道并发上限只有 1、还有共用的 5 小时额度，是全场的瓶颈，不能让它挡住 glm / minimax）。
    import queue as _queue
    by_id = {t["id"]: t for t in tasks}
    fams = sorted({family(m) for m in models})
    lanes = {f: _queue.Queue() for f in fams}
    for rnd in range(1, a.rounds + 1):
        for t in tasks:
            for m in models:
                lanes[family(m)].put((m, t["id"], rnd))

    def lane_worker(f):
        q = lanes[f]
        while True:
            item = q.get()
            if item is None:
                return
            model, tid, rnd = item
            if deadline and time.time() > deadline:
                continue                  # 到点了不再领新任务；这条没标成完成，下一段重跑时接着补
            key = (model, tid, rnd)
            with lock:
                if key in done:
                    continue
                done.add(key)
            try:
                one(model, by_id[tid], rnd)
            except Exception as e:            # noqa —— 单条异常不能拖垮整轮
                say("%-18s %-24s r%d  内部异常 %r" % (model, tid, rnd, e))
                with lock:
                    out.write(json.dumps({"model": model, "task": tid, "round": rnd, "api": {"ok": False, "err": "内部异常 %r" % e}},
                                         ensure_ascii=False) + "\n")
                    out.flush()

    ths = []
    for f in fams:
        n = THREADS.get(f, 2)
        for _ in range(n):
            lanes[f].put(None)
            ths.append(threading.Thread(target=lane_worker, args=(f,), daemon=True))
    for th in ths:
        th.start()
    for th in ths:
        th.join()
    out.close()
    say("\n=== done in %.0f min: %d 模型 × %d 题 × %d 轮 → %s ===" % ((time.time() - started) / 60, len(models), len(tasks), a.rounds, out_path))
    failed = [r for r in load_records(out_path) if not r.get("api", {}).get("ok")]
    if failed:
        say("有 %d 条最终失败的记录（重跑同一命令会自动补测它们）" % len(failed))
    return 1 if failed else 0


def cmd_rescore(a):
    tasks = {t["id"]: t for t in load_tasks()}
    ensure_build()
    src_path = results_path(a.tag)
    dst_path = results_path(a.tag + ".rescored")
    out = io.open(dst_path, "w", encoding="utf-8")
    n = 0
    for r in load_records(src_path):
        if not r.get("api", {}).get("ok") or "text" not in r:
            continue
        ev = evaluate(tasks[r["task"]], r["text"], os.path.join(WORK, "rescore", r["model"], "%s_r%d" % (r["task"], r["round"])))
        r.update(ev)
        out.write(json.dumps(r, ensure_ascii=False) + "\n")
        n += 1
    out.close()
    say("已重新判分 %d 条 → %s" % (n, dst_path))
    return 0


def _mean(xs):
    return statistics.mean(xs) if xs else None


def cmd_report(a):
    """--tag 可以给多个（逗号分隔）：比如非 kimi 系和 kimi 系分开跑、结果合在一张表里。"""
    tasks = {t["id"]: t for t in load_tasks()}
    recs = []
    for tag in a.tag.split(","):
        recs += load_records(results_path(tag.strip()))
    latest = {}
    for r in recs:
        if r.get("api", {}).get("ok") and "score" in r:
            latest[(r["model"], r["task"], r["round"])] = r
    models = sorted({k[0] for k in latest}, key=lambda m: DEFAULT_MODELS.index(m) if m in DEFAULT_MODELS else 99)
    tids = [t["id"] for t in tasks.values() if any(k[1] == t["id"] for k in latest)]
    common = [t for t in tids if all(any(k[0] == m and k[1] == t for k in latest) for m in models)]

    def cell(v):
        return "—" if v is None else "%.1f" % (100 * v)

    stat = {}
    for m in models:
        rs = [r for k, r in latest.items() if k[0] == m]
        code = [r for r in rs if r["kind"] != "review"]
        per_task = {t: [r["tests_score"] for k, r in latest.items() if k[0] == m and k[1] == t] for t in tids}
        ranges = [max(v) - min(v) for v in per_task.values() if len(v) > 1]      # 同一道题各轮之间的极差
        stat[m] = {
            "n": len(rs), "tasks": len({k[1] for k in latest if k[0] == m}),
            "score": _mean([r["score"] for r in rs]) or 0,
            "tests": _mean([r["tests_score"] for r in rs]) or 0,
            "quality": _mean([r.get("quality", 1) for r in code]) if code else 1,
            "full": sum(1 for r in rs if r["tests_score"] >= 0.999) / len(rs) if rs else 0,
            "kind": {KIND_CN[k]: statistics.mean(r["score"] for r in rs if r["kind"] == k)
                     for k in KIND_CN if any(r["kind"] == k for r in rs)},
            "lang": {lg: statistics.mean(r["score"] for r in rs if r["lang"] == lg)
                     for lg in ("python", "java") if any(r["lang"] == lg for r in rs)},
            "time": _mean([r["api"].get("total") or 0 for r in rs]) or 0,
            "bad": sum(1 for r in recs if r["model"] == m and not r.get("api", {}).get("ok")),
            "trunc": sum(1 for r in rs if r["api"].get("truncated")),
            "fail": sum(1 for r in rs if r.get("fail")),
            "swing": statistics.mean(ranges) if ranges else 0.0,
            "common": _mean([statistics.mean(r["score"] for k, r in latest.items() if k[0] == m and k[1] == t) for t in common]) if common else None,
        }
    ranks = sorted(models, key=lambda m: (-stat[m]["score"], -stat[m]["tests"]))
    kinds = [k for k in KIND_CN.values() if any(k in stat[m]["kind"] for m in models)]
    langs = ["Python题", "Java题"]
    head = ("| 排名 | 模型 | 综合分 | 同题分 | 用例通过率 | 规范分 | 全过率 | 轮间波动 | " + " | ".join(kinds) + " | " + " | ".join(langs) +
            " | 题数/题次 | 调用失败 | 截断 | 格式/编译/拦截 | 平均耗时 |")
    lines = [head, "|" + "---|" * (head.count("|") - 1)]
    for i, m in enumerate(ranks, 1):
        s = stat[m]
        lines.append("| %d | `%s` | **%.1f** | %s | %.1f | %.2f | %.0f%% | %+.1f | %s | %s | %d/%d | %d | %d | %d | %.0fs |" % (
            i, m, 100 * s["score"], cell(s["common"]), 100 * s["tests"], s["quality"], 100 * s["full"], 100 * s["swing"],
            " | ".join(cell(s["kind"].get(k)) for k in kinds),
            " | ".join(cell(s["lang"].get("python" if x == "Python题" else "java")) for x in langs),
            s["tasks"], s["n"], s["bad"], s["trunc"], s["fail"], s["time"]))
    matrix = ["", "逐题通过率（%，各轮平均；代码题 = 隐藏用例通过率，审查题 = 缺陷得分 F1；— = 还没跑）：",
              "| 模型 | " + " | ".join(tids) + " |", "|" + "---|" * (len(tids) + 1)]
    for m in ranks:
        cells = [_mean([r["tests_score"] for k, r in latest.items() if k[0] == m and k[1] == t]) for t in tids]
        matrix.append("| `%s` | %s |" % (m, " | ".join(cell(c) for c in cells)))
    note = ("\n共 %d 条有效题次、%d 条失败记录；最多到第 %d 轮。「同题分」只在所有列出的模型都跑过的 %d 道题上算，"
            "各模型完成题数不同时以它为准；「轮间波动」是同一道题各轮通过率极差的均值（越小越稳）。" % (
                len(latest), sum(1 for r in recs if not r.get("api", {}).get("ok")), max((k[2] for k in latest), default=0), len(common)))
    for ln in lines + matrix + [note]:
        say(ln)
    md = os.path.join(WORK, "report-%s.md" % a.tag.replace(",", "+"))
    io.open(md, "w", encoding="utf-8").write("# 代码能力立标 %s\n\n%s\n" % (a.tag, "\n".join(lines + matrix + [note])))
    say("\n排名表已写入 " + md)
    return 0


def cmd_debug(a):
    """把参考答案 / 指定的回答文件过一遍评测，逐用例打印结果——出题和排查判分时用。"""
    t = {x["id"]: x for x in load_tasks([a.task])}.get(a.task)
    if not t:
        raise SystemExit("没有这道题：%s" % a.task)
    ensure_build()
    if a.file:
        text = io.open(a.file, encoding="utf-8").read()
        if t["kind"] != "review" and "```" not in text:
            text = fake_text(t, text)
    elif t["kind"] == "review":
        text = fake_text(t, json.dumps(review.perfect_answer(t), ensure_ascii=False))
    else:
        text = fake_text(t, read(tfile(t, "reference." + ("py" if t["lang"] == "python" else "java"))))
    r = evaluate(t, text, os.path.join(WORK, "debug", t["id"]))
    say("%s  综合 %.3f  用例 %.3f  规范 %.2f  失败原因：%s" % (t["id"], r.get("score", 0), r.get("tests_score", 0),
                                                  r.get("quality", 1), r.get("fail")))
    for x in r.get("tests") or []:
        say("  %-4s %-36s %s" % ("OK" if x["ok"] else "FAIL", x["name"], ("" if x["ok"] else (x.get("err") or "")[:400].replace("\n", " "))))
    for q in r.get("quality_issues") or []:
        say("  规范问题：%s" % q)
    if r.get("review"):
        say("  审查：%s" % json.dumps(r["review"], ensure_ascii=False))
    return 0


def main():
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    ap = argparse.ArgumentParser(prog="bench.py", description="公司中转模型代码能力立标")
    sp = ap.add_subparsers(dest="cmd", required=True)
    sp.add_parser("list")
    sp.add_parser("selftest")
    d = sp.add_parser("debug", help="把参考答案或某个回答文件过一遍评测，逐用例打印")
    d.add_argument("task")
    d.add_argument("--file", help="回答文件：代码文件（自动包成模型回答）或模型原始回答；不给 = 参考答案")
    for name in ("calibrate", "run", "report", "rescore"):
        p = sp.add_parser(name)
        if name != "report":
            p.add_argument("--tasks", help="只跑这些题，逗号分隔")
        if name in ("run", "report", "rescore"):
            p.add_argument("--tag", default="v1", help="本次评测的标签，结果写到 results-<tag>.jsonl")
        if name == "run":
            p.add_argument("--models", help="逗号分隔；默认全部 10 个可用模型")
            p.add_argument("--rounds", type=int, default=3, help="每题重复几轮（默认 3）")
            p.add_argument("--minutes", type=float,
                           help="跑够这么多分钟就不再领新任务、等手上的结束后自己退出（后台命令有 2 小时上限时用）；重跑会接着补")
            p.add_argument("--no-think", action="store_true",
                           help="不显式传 thinking 参数（对默认就会思考的模型没有效果；只是不再替 minimax-m3、glm-5.2 这类模型打开思考）")
    a = ap.parse_args()
    if getattr(a, "tasks", None):
        a.tasks = [x.strip() for x in a.tasks.split(",") if x.strip()]
    if getattr(a, "models", None):
        a.models = [x.strip() for x in a.models.split(",") if x.strip()]
    os.makedirs(WORK, exist_ok=True)
    return {"list": cmd_list, "selftest": cmd_selftest, "calibrate": cmd_calibrate, "run": cmd_run, "debug": cmd_debug,
            "report": cmd_report, "rescore": cmd_rescore}[a.cmd](a)


if __name__ == "__main__":
    sys.exit(main() or 0)
