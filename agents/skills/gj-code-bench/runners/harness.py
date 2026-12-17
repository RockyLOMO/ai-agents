# -*- coding: utf-8 -*-
"""隐藏用例的断言辅助（随每个 Python 任务的运行目录一起下发，tests.py 里 `from harness import check, eq, ...`）。

eq 是「严格相等」：每一层的类型都必须一致（1 不等于 1.0 或 True，list 不等于 tuple），
所以题面必须把返回结构写清楚；写用例时也只能断言题面明确写出的行为。"""


def same(a, b):
    """递归的严格相等：类型相同 + 值相同。"""
    if type(a) is not type(b):
        return False
    if isinstance(a, dict):
        if len(a) != len(b):
            return False
        used = set()
        for k, v in a.items():
            hit = False
            for k2, v2 in b.items():
                if id(k2) in used or not same(k, k2):
                    continue
                if same(v, v2):
                    used.add(id(k2))
                    hit = True
                    break
            if not hit:
                return False
        return True
    if isinstance(a, (list, tuple)):
        return len(a) == len(b) and all(same(x, y) for x, y in zip(a, b))
    if isinstance(a, (set, frozenset)):
        if len(a) != len(b):
            return False
        rest = list(b)
        for x in a:
            for y in rest:
                if same(x, y):
                    rest.remove(y)
                    break
            else:
                return False
        return True
    try:
        return bool(a == b)
    except Exception:
        return a is b


def _r(v):
    return "%r（%s）" % (v, type(v).__name__)


def eq(actual, expected, msg=""):
    if not same(actual, expected):
        raise AssertionError("%s期望 %s，实际 %s" % (msg + "：" if msg else "", _r(expected), _r(actual)))


def check(cond, msg=""):
    if not cond:
        raise AssertionError(msg or "断言失败")


def close(actual, expected, tol=1e-9, msg=""):
    check(isinstance(actual, (int, float)) and not isinstance(actual, bool) and abs(actual - expected) <= tol,
          "%s期望约 %r（误差 %g），实际 %s" % (msg + "：" if msg else "", expected, tol, _r(actual)))


def raises(exc_type, fn, *args, **kwargs):
    """断言 fn(*args, **kwargs) 抛出 exc_type（或其子类），返回异常对象。"""
    try:
        fn(*args, **kwargs)
    except exc_type as e:
        if type(e) is exc_type or issubclass(type(e), exc_type):
            return e
        raise
    except BaseException as e:        # noqa
        raise AssertionError("期望抛 %s，实际抛 %s: %s" % (exc_type.__name__, type(e).__name__, e))
    raise AssertionError("期望抛 %s，实际没有抛" % exc_type.__name__)


def not_raises(fn, *args, **kwargs):
    try:
        return fn(*args, **kwargs)
    except BaseException as e:        # noqa
        raise AssertionError("不应抛异常，实际抛 %s: %s" % (type(e).__name__, e))
