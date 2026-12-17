# -*- coding: utf-8 -*-
"""gj-vision.py 的回归：HTTPError 的错误响应体读不出来时，post_json 不能让异常越过重试和跨厂商兜底。

用法（在 gj-vision.py 所在目录）: python tests/test_http_error_read.py [gj-vision.py 路径]
    不给路径就用上一级目录里的 gj-vision.py；退出码 0 = 全部通过。
不发网络请求：urlopen 和 sleep 都换成假的；本文件不往 Skill 目录写 __pycache__。
2026-12-11 加：起因是读错误响应体时断线（WinError 10054），异常穿出 post_json，兜底模型一次都没被调用。"""
import importlib.util, io, json, pathlib, sys, urllib.error

sys.dont_write_bytecode = True
script = sys.argv[1] if len(sys.argv) > 1 else pathlib.Path(__file__).resolve().parent.parent / "gj-vision.py"
spec = importlib.util.spec_from_file_location("gjv", script)
gjv = importlib.util.module_from_spec(spec)
spec.loader.exec_module(gjv)

RESET = "[WinError 10054] An existing connection was forcibly closed by the remote host"
IMG_OK = {"content": [{"type": "text", "text": "回答"}]}
VID_OK = {"choices": [{"message": {"content": "回答"}}]}


class Unreadable(urllib.error.HTTPError):
    """状态码是错误，而且读响应体时断线。"""
    def __init__(self, url, code):
        super().__init__(url, code, "x", {}, io.BytesIO(b""))

    def read(self, *a, **k):
        # 第 4 个参数是 winerror：系统真实抛出时文字是 [WinError 10054]，这里保持一致
        raise ConnectionResetError(10054, "An existing connection was forcibly closed by the remote host", None, 10054)


class Readable(urllib.error.HTTPError):
    """状态码是错误，响应体读得出来。"""
    def __init__(self, url, code):
        super().__init__(url, code, "x", {}, io.BytesIO(b'{"error":"busy"}'))


def install(fail, ok_body):
    """fail: {模型: (状态码, 响应体读得出来吗)}；不在 fail 里的模型返回 ok_body。返回调用记录。"""
    calls = []

    def fake_urlopen(req, timeout=None):
        model = json.loads(req.data)["model"]
        calls.append(model)
        if model not in fail:
            return io.BytesIO(json.dumps(ok_body).encode())
        code, readable = fail[model]
        raise (Readable if readable else Unreadable)(req.full_url, code)

    gjv.urllib.request.urlopen = fake_urlopen
    gjv.time.sleep = lambda s: None
    return calls


results = []


def run(name, ok, detail=""):
    results.append(ok)
    print(("PASS " if ok else "FAIL ") + name + (f"　{detail}" if detail else ""))


def escaped(e, calls):
    return f"异常穿出：{type(e).__name__}: {e}；调用 {calls}"


n_retry = 1 + len(gjv.RETRY_WAITS)
FB, VFB = gjv.FALLBACK_MODEL, gjv.FALLBACK_VIDEO_MODEL

# 1 这次的缺陷：主模型 403 且响应体读不出来 → 试满重试次数后换兜底，拿到兜底模型的回答
calls = install({"kimi-k3": (403, False)}, IMG_OK)
name = "图片：错误响应体读不出来时换兜底"
try:
    ans, tag = gjv.ask_images_fb("http://relay", "tok", [], "q", "kimi-k3")
    run(name, tag == f"kimi-k3失败→{gjv.model_tag(FB)}兜底" and ans == "回答"
        and calls.count("kimi-k3") == n_retry and calls.count(FB) == 1, f"得到 {ans!r} / {tag!r}；调用 {calls}")
except Exception as e:
    run(name, False, escaped(e, calls))

# 2 录屏同理
calls = install({"kimi-k3": (403, False)}, VID_OK)
name = "录屏：错误响应体读不出来时换兜底"
try:
    ans, tag = gjv.ask_video_fb("http://relay", "tok", "", "video/mp4", "q", "kimi-k3")
    run(name, tag == f"kimi-k3失败→{VFB}兜底" and ans == "回答"
        and calls.count("kimi-k3") == n_retry and calls.count(VFB) == 1, f"得到 {ans!r} / {tag!r}；调用 {calls}")
except Exception as e:
    run(name, False, escaped(e, calls))

# 3 不可重试的状态码（400）：读不出响应体也要带着状态码报 RuntimeError，只试一次
calls = install({"kimi-k3": (400, False)}, IMG_OK)
name = "400：带着状态码报 RuntimeError，只试一次"
try:
    gjv.post_json("http://relay", "tok", "/v1/messages", {"model": "kimi-k3"})
    run(name, False, "没有抛异常")
except RuntimeError as e:
    run(name, str(e).startswith("HTTP 400:") and RESET in str(e) and len(calls) == 1, f"{e}；调用 {calls}")
except Exception as e:
    run(name, False, escaped(e, calls))

# 4 回归：响应体读得出来时，报错文字和以前一样
calls = install({"kimi-k3": (403, True), FB: (403, True)}, IMG_OK)
name = "回归：响应体读得出来时的报错文字"
try:
    gjv.ask_images_fb("http://relay", "tok", [], "q", "kimi-k3")
    run(name, False, "没有抛异常")
except RuntimeError as e:
    body = "HTTP 403: b'{\"error\":\"busy\"}'"
    want = f"kimi-k3 失败[{body}]；兜底 {FB} 也失败[{body}]"
    run(name, str(e) == want and len(calls) == 2 * n_retry, f"{e}；调用 {len(calls)} 次")

# 5 回归：正常成功
calls = install({}, IMG_OK)
ans, tag = gjv.ask_images_fb("http://relay", "tok", [], "q", "kimi-k3")
run("回归：成功路径", ans == "回答" and tag == "kimi-k3" and calls == ["kimi-k3"], f"{ans!r} / {tag!r}")

print(f"{sum(results)}/{len(results)} 通过（{script}）")
sys.exit(0 if all(results) else 1)
