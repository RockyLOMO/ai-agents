# -*- coding: utf-8 -*-
"""Python 任务执行器。以 `python -I py_runner.py <普通用例超时秒> <性能用例超时秒> <结果json>` 运行，工作目录就是运行目录。

约定：
  - 运行目录里有 solution.py（模型代码）、tests.py（隐藏用例）、harness.py（断言辅助）；
  - 用例是 tests.py 里名字以 test_ 开头的函数，类别取名字第二段：test_basic_* / test_edge_* / test_perf_*；
  - 每个用例在守护线程里跑，超时判失败，后面的用例照常执行；
  - 结果写进 json 文件（不走 stdout，所以模型代码里的 print 不会破坏结果），最后 os._exit 结束进程。"""
import importlib
import io
import json
import os
import sys
import threading
import time

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
sys.dont_write_bytecode = True
sys.setrecursionlimit(10000)          # 题面会写明：评测环境递归深度上限 10000

ORDER = {"basic": 0, "edge": 1, "perf": 2}


def main():
    basic_to, perf_to, out_path = float(sys.argv[1]), float(sys.argv[2]), sys.argv[3]
    res = {"import_error": None, "tests": []}
    tests = None
    try:
        importlib.import_module("solution")
    except BaseException as e:         # noqa —— 含 SystemExit / KeyboardInterrupt
        res["import_error"] = "%s: %s" % (type(e).__name__, str(e)[:500])
    try:
        tests = importlib.import_module("tests")
    except BaseException as e:         # noqa
        res["import_error"] = (res["import_error"] + "；" if res["import_error"] else "") + "tests: %s: %s" % (type(e).__name__, str(e)[:500])
    if tests is not None:
        names = [n for n in dir(tests) if n.startswith("test_") and callable(getattr(tests, n))]
        names.sort(key=lambda n: (ORDER.get(n.split("_")[1], 0), n))
        for name in names:
            cat = n_cat(name)
            box = {}

            def go(fn=getattr(tests, name)):
                try:
                    fn()
                    box["ok"] = True
                except BaseException as e:      # noqa
                    box["ok"] = False
                    box["err"] = "%s: %s" % (type(e).__name__, str(e)[:600])

            t = threading.Thread(target=go, daemon=True, name=name)
            limit = perf_to if cat == "perf" else basic_to
            t0 = time.time()
            t.start()
            t.join(limit)
            r = {"name": name, "cat": cat, "ok": bool(box.get("ok")), "sec": round(time.time() - t0, 2)}
            if t.is_alive():
                r.update(ok=False, timeout=True, err="超时（上限 %gs）" % limit)
            elif not r["ok"]:
                r["err"] = box.get("err", "未知错误")
            res["tests"].append(r)
    io.open(out_path, "w", encoding="utf-8").write(json.dumps(res, ensure_ascii=False))
    for s in (sys.stdout, sys.stderr):
        try:
            s.flush()
        except Exception:
            pass
    os._exit(0)


def n_cat(name):
    parts = name.split("_")
    return parts[1] if len(parts) > 2 and parts[1] in ("edge", "perf") else "basic"


if __name__ == "__main__":
    main()
