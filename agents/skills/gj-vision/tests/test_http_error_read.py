# -*- coding: utf-8 -*-
"""gj-vision.py 的离线回归（不联网，sleep 与 urlopen 全部打桩）：
1) HTTPError 的错误响应体读不出来时，post_json 不能让异常越过重试和跨厂商兜底（2026-12-11 缺陷）。
2) 默认模型 kimi-k3.2-flash 的思考档位参数（2026-12-22 起固定 high）：/v1/messages 用 output_config.effort，
   /v1/chat/completions 用 reasoning_effort；glm-5.4 仍免思考。
3) 中转把请求模型静默改路由成别的模型时（如 kimi-k3→glm-5.4），按失败处理并触发兜底，不冒名标注。

用法（在 gj-vision.py 所在目录）: python tests/test_http_error_read.py [gj-vision.py 路径]
退出码 0 = 全部通过；不往 Skill 目录写 __pycache__。"""
import importlib.util, io, json, pathlib, sys, urllib.error

sys.dont_write_bytecode = True
script = sys.argv[1] if len(sys.argv) > 1 else pathlib.Path(__file__).resolve().parent.parent / "gj-vision.py"
spec = importlib.util.spec_from_file_location("gjv", script)
gjv = importlib.util.module_from_spec(spec)
spec.loader.exec_module(gjv)

RESET = "[WinError 10054] An existing connection was forcibly closed by the remote host"
DM = gjv.DEFAULT_MODEL


def img_ok(model=DM):
    return {"model": model, "content": [{"type": "text", "text": "回答"}]}


def vid_ok(model=DM):
    return {"model": model, "choices": [{"message": {"content": "回答"}}]}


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


def install(fail, ok_body, reroute=None, record=None):
    """fail: {模型: (状态码, 响应体读得出来吗)}；reroute: {请求模型: 实际返回的 model 名}；
    不在 fail 里的模型返回 ok_body（dict 或可调用 (model)->dict）。record 传入列表时记录每次请求体。"""
    calls = []

    def fake_urlopen(req, timeout=None):
        body = json.loads(req.data)
        model = body["model"]
        calls.append(model)
        if record is not None:
            record.append((req.full_url, body))
        if model in fail:
            code, readable = fail[model]
            raise (Readable if readable else Unreadable)(req.full_url, code)
        r = ok_body(model) if callable(ok_body) else json.loads(json.dumps(ok_body))
        if reroute and model in reroute:
            r["model"] = reroute[model]
        return io.BytesIO(json.dumps(r).encode())

    gjv.urllib.request.urlopen = fake_urlopen
    gjv.time.sleep = lambda s: None
    return calls


results = []


def run(name, ok, detail=""):
    results.append(bool(ok))
    print(("PASS " if ok else "FAIL ") + name + (f"　{detail}" if detail else ""))


def escaped(e, calls):
    return f"异常穿出：{type(e).__name__}: {e}；调用 {calls}"


n_retry = 1 + len(gjv.RETRY_WAITS)
FB, VFB = gjv.FALLBACK_MODEL, gjv.FALLBACK_VIDEO_MODEL

# 1 图片：错误响应体读不出来时换兜底（用默认模型）
calls = install({DM: (403, False)}, lambda m: img_ok(m))
try:
    ans, tag = gjv.ask_images_fb("http://relay", "tok", [], "q", DM)
    run("图片：错误响应体读不出来时换兜底",
        tag == f"{gjv.model_tag(DM)}失败→{gjv.model_tag(FB)}兜底" and ans == "回答"
        and calls.count(DM) == n_retry and calls.count(FB) == 1, f"得到 {ans!r} / {tag!r}；调用 {calls}")
except Exception as e:
    run("图片：错误响应体读不出来时换兜底", False, escaped(e, calls))

# 2 视频：错误响应体读不出来时换兜底（用默认视频模型）
DV = gjv.DEFAULT_VIDEO_MODEL
calls = install({DV: (403, False)}, lambda m: vid_ok(m))
try:
    ans, tag = gjv.ask_video_fb("http://relay", "tok", "", "video/mp4", "q", DV)
    run("视频：错误响应体读不出来时换兜底",
        tag == f"{gjv.model_tag(DV)}失败→{gjv.model_tag(VFB)}兜底" and ans == "回答"
        and calls.count(DV) == n_retry and calls.count(VFB) == 1, f"得到 {ans!r} / {tag!r}；调用 {calls}")
except Exception as e:
    run("视频：错误响应体读不出来时换兜底", False, escaped(e, calls))

# 3 不可重试的状态码（400）：读不出响应体也要带着状态码报 RuntimeError，只试一次
calls = install({DM: (400, False)}, img_ok())
try:
    gjv.post_json("http://relay", "tok", "/v1/messages", {"model": DM})
    run("400：带着状态码报 RuntimeError，只试一次", False, "没有抛异常")
except RuntimeError as e:
    run("400：带着状态码报 RuntimeError，只试一次", str(e).startswith("HTTP 400:") and RESET in str(e) and len(calls) == 1,
        f"{e}；调用 {calls}")
except Exception as e:
    run("400：带着状态码报 RuntimeError，只试一次", False, escaped(e, calls))

# 4 回归：响应体读得出来时，报错文字格式不变（含默认模型的 tag）
calls = install({DM: (403, True), FB: (403, True)}, img_ok())
try:
    gjv.ask_images_fb("http://relay", "tok", [], "q", DM)
    run("回归：响应体读得出来时的报错文字", False, "没有抛异常")
except RuntimeError as e:
    body = "HTTP 403: b'{\"error\":\"busy\"}'"
    want = f"{DM} 失败[{body}]；兜底 {FB} 也失败[{body}]"
    run("回归：响应体读得出来时的报错文字", str(e) == want and len(calls) == 2 * n_retry, f"{e}；调用 {len(calls)} 次")

# 5 回归：正常成功
calls = install({}, lambda m: img_ok(m))
ans, tag = gjv.ask_images_fb("http://relay", "tok", [], "q", DM)
run("回归：默认模型成功路径与 tag", ans == "回答" and tag == gjv.model_tag(DM) and calls == [DM], f"{ans!r} / {tag!r}")

# 6 思考档位参数：kimi-k3.2-flash 在图片与视频端点分别用对参数名和 high 档
rec = []
install({}, lambda m: img_ok(m), record=rec)
gjv.ask_images("http://relay", "tok", [], "q", DM)
install({}, lambda m: vid_ok(m), record=rec)
gjv.ask_video("http://relay", "tok", "AAAA", "video/mp4", "q", DV)
img_body = rec[0][1]
vid_body = rec[1][1]
exp_effort = gjv.THINK_EFFORT_MODELS[DM]
run("思考档位：默认模型固定 high，图片用 output_config、视频用 reasoning_effort",
    DM == "kimi-k3.2-flash" and DV == "kimi-k3.2-flash" and exp_effort == "high"
    and img_body.get("output_config") == {"effort": "high"} and "reasoning_effort" not in img_body
    and vid_body.get("reasoning_effort") == "high" and "output_config" not in vid_body
    and gjv.model_tag(DM) == "kimi-k3.2-flash(high思考)",
    f"img={img_body.get('output_config')} vid={vid_body.get('reasoning_effort')} tag={gjv.model_tag(DM)}")

# 7 glm-5.4 兜底模型仍然免思考、且不带 output_config
rec = []
install({}, lambda m: img_ok(m), record=rec)
gjv.ask_images("http://relay", "tok", [], "q", "glm-5.4")
b = rec[0][1]
run("思考档位：glm-5.4 仍免思考",
    b.get("thinking") == {"type": "disabled"} and "output_config" not in b and gjv.model_tag("glm-5.4") == "glm-5.4(免思考)",
    f"{b.get('thinking')} / {gjv.model_tag('glm-5.4')}")

# 8 静默改路由防护：中转返回的 model 与请求不一致时，图片和视频都触发兜底，不冒名标注
calls = install({}, lambda m: img_ok(m), reroute={DM: "glm-5.4"})
ans, tag = gjv.ask_images_fb("http://relay", "tok", [], "q", DM)
run("防静默换模型：图片被改路由到 glm-5.4 时走兜底（不冒名）",
    ans == "回答" and "兜底" in tag and calls[-1] == FB, f"{tag}；调用 {calls}")

calls = install({}, lambda m: vid_ok(m), reroute={DV: "minimax-m3"})
ans, tag = gjv.ask_video_fb("http://relay", "tok", "", "video/mp4", "q", DV)
run("防静默换模型：视频被改路由时走兜底（不冒名）",
    ans == "回答" and "兜底" in tag and calls[-1] == VFB, f"{tag}；调用 {calls}")

# 9 大小写差异不算改路由（minimax-m3 回显 MiniMax-M3）
calls = install({}, lambda m: vid_ok(m), reroute={"minimax-m3": "MiniMax-M3"})
ans, tag = gjv.ask_video_fb("http://relay", "tok", "", "video/mp4", "q", "minimax-m3")
run("防静默换模型：大小写差异不误判", ans == "回答" and "兜底" not in tag and calls == ["minimax-m3"], f"{tag}；调用 {calls}")

print(f"{sum(results)}/{len(results)} 通过（{script}）")
sys.exit(0 if all(results) else 1)
