from harness import check, eq, raises

import solution
from solution import TtlLruCache

import random
import sys
import threading
import time

WAIT = 5.0          # 等待同步原语的统一超时（秒）；超时即判失败，不会一直挂着


class _Boom(Exception):
    """用例里 loader 抛的异常类型。"""


def _fake_clock(start=100.0):
    """返回 (clock, advance)：clock 交给缓存读时间，advance(seconds) 推进时间。"""
    now = [float(start)]

    def clock():
        return now[0]

    def advance(seconds):
        now[0] += seconds

    return clock, advance


def _run_threads(n, body):
    """起 n 个线程各执行 body(tid)，全部结束后返回各线程抛出的异常列表。"""
    errors = []
    lock = threading.Lock()

    def safe(tid):
        try:
            body(tid)
        except BaseException as e:      # noqa
            with lock:
                errors.append((tid, e))

    threads = [threading.Thread(target=safe, args=(i,), daemon=True) for i in range(n)]
    for t in threads:
        t.start()
    for t in threads:
        t.join(WAIT)
    alive = [t.name for t in threads if t.is_alive()]
    check(not alive, "有 %d 个线程在 %.0f 秒内没有结束（死锁？）" % (len(alive), WAIT))
    return errors


def _wait_parked(threads, timeout=3.0):
    """等到 threads 里的线程都停在一个阻塞调用上（wait / acquire），或者已经结束。
    返回一直没停住的线程数（0 = 全部停住）。"""
    deadline = time.monotonic() + timeout
    while True:
        frames = sys._current_frames()
        pending = 0
        for t in threads:
            if not t.is_alive():
                continue
            frame = frames.get(t.ident)
            parked = frame is None
            while frame is not None:
                if frame.f_code.co_name in ("wait", "acquire"):
                    parked = True
                    break
                frame = frame.f_back
            pending += 0 if parked else 1
        if pending == 0 or time.monotonic() > deadline:
            return pending
        time.sleep(0.005)


class _SlowKey:
    """hash() 很慢的 key：把实现里「检查有没有人在加载 → 登记自己在加载」之间的窗口拉长。
    对互斥做得正确的实现，它只会让每个线程多花几十毫秒，不改变结果。"""

    def __init__(self, name, delay):
        self._name = name
        self._delay = delay

    def __hash__(self):
        time.sleep(self._delay)
        return hash(self._name)

    def __eq__(self, other):
        return isinstance(other, _SlowKey) and other._name == self._name


# ---------------------------------------------------------------- 基本行为


def test_basic_examples():
    clock, advance = _fake_clock()
    cache = TtlLruCache(2, 10, clock=clock)
    cache.put("a", 1)
    cache.put("b", 2, ttl=3)
    eq(cache.get("a"), 1, "get 命中")
    eq(cache.get("x"), None, "未命中返回 None")
    eq(cache.get("x", "缺省"), "缺省", "未命中返回 default")
    cache.put("c", 3, ttl=20)
    check("b" not in cache, "容量满时淘汰最久未使用的 b")
    check("a" in cache and "c" in cache, "a、c 应还在")
    eq(cache.get("b", "缺省"), "缺省", "被淘汰的 b")
    advance(3)
    check("a" in cache, "a 还没过期")
    eq(cache.get("c"), 3, "c 还在")
    advance(8)
    eq(cache.get("a"), None, "a 过期")
    eq(len(cache), 1, "过期的不算进 len")
    eq(cache.stats(), {"hits": 2, "misses": 4}, "命中 / 未命中次数")


def test_basic_lru_order():
    clock, advance = _fake_clock()
    cache = TtlLruCache(2, 10, clock=clock)
    cache.put("a", 1)
    cache.put("b", 2)
    cache.put("c", 3)
    check("a" not in cache, "没人访问过时淘汰最早写入的 a")
    check("b" in cache and "c" in cache, "b、c 应还在")

    cache = TtlLruCache(2, 10, clock=clock)
    cache.put("a", 1)
    cache.put("b", 2)
    eq(cache.get("a"), 1, "访问 a")
    cache.put("c", 3)
    check("b" not in cache, "get 过 a 之后，最久未使用的是 b")
    eq(cache.get("a"), 1, "a 应还在")
    eq(cache.get("c"), 3, "c 应还在")

    cache = TtlLruCache(2, 10, clock=clock)
    cache.put("a", 1)
    cache.put("b", 2)
    cache.put("a", 9)
    cache.put("c", 3)
    eq(cache.get("a"), 9, "再次 put 也算一次使用，被淘汰的应是 b")
    check("b" not in cache, "b 应被淘汰")

    cache = TtlLruCache(2, 10, clock=clock)
    cache.put("a", 1)
    cache.put("b", 2)
    eq(cache.get_or_load("c", lambda: 3), 3, "加载进来的新值是最新的")
    check("a" not in cache, "淘汰的应是最久未使用的 a")
    eq(cache.get("b"), 2, "b 应还在")
    eq(cache.get("c"), 3, "c 应还在")


def test_basic_put_overwrite():
    clock, advance = _fake_clock()
    cache = TtlLruCache(2, 10, clock=clock)
    cache.put("a", 1)
    cache.put("a", 2)
    eq(len(cache), 1, "同一个 key 覆盖后只占一个位置")
    eq(cache.get("a"), 2, "值被覆盖")

    cache.put("b", 1)
    cache.put("a", 3)
    eq(len(cache), 2, "覆盖不会引起淘汰")

    cache = TtlLruCache(4, 10, clock=clock)
    cache.put("k", 1, ttl=5)
    advance(4)
    cache.put("k", 2, ttl=5)
    advance(4)
    eq(cache.get("k"), 2, "再次 put 重新计时：t=108 时还在")
    advance(1)
    eq(cache.get("k"), None, "t=109 时过期")

    cache.put("j", 1, ttl=5)
    advance(4)
    cache.put("j", 2)
    advance(5)
    eq(cache.get("j"), 2, "不带 ttl 的 put 用 default_ttl 重新计时")
    advance(5)
    eq(cache.get("j"), None, "10 秒后过期")


def test_basic_get_default():
    clock, advance = _fake_clock()
    cache = TtlLruCache(2, 10, clock=clock)
    eq(cache.get("a"), None, "未命中默认返回 None")
    eq(cache.get("a", 0), 0, "未命中返回给定的 default")
    eq(cache.get("a", "x"), "x", "未命中返回给定的 default")
    cache.put("a", None)
    eq(cache.get("a", "x"), None, "存进去的就是 None 时返回 None，而不是 default")
    check("a" in cache, "值为 None 的条目也算存在")
    eq(len(cache), 1, "值为 None 的条目也计入 len")
    cache.put("b", 0, ttl=1)
    advance(1)
    eq(cache.get("b", "过期"), "过期", "已过期返回 default")


def test_basic_stats():
    clock, advance = _fake_clock()
    cache = TtlLruCache(2, 5, clock=clock)
    eq(cache.stats(), {"hits": 0, "misses": 0}, "初始统计")
    eq(cache.get("a"), None, "未命中")
    cache.put("a", 1)
    eq(cache.stats(), {"hits": 0, "misses": 1}, "put 不计入统计")
    eq(cache.get("a"), 1, "命中")
    check("a" in cache, "in")
    eq(len(cache), 1, "len")
    eq(cache.stats(), {"hits": 1, "misses": 1}, "in / len 不计入统计")
    eq(cache.get("b", 0), 0, "未命中")
    eq(cache.get_or_load("b", lambda: 2), 2, "加载")
    eq(cache.get_or_load("b", lambda: 99), 2, "命中")
    eq(cache.stats(), {"hits": 2, "misses": 3}, "get_or_load 命中 / 未命中各记一次")
    advance(5)
    eq(cache.get("a"), None, "过期算未命中")
    eq(cache.stats(), {"hits": 2, "misses": 4}, "访问已过期的条目记一次未命中")
    snapshot = cache.stats()
    snapshot["hits"] = 999
    eq(cache.stats(), {"hits": 2, "misses": 4}, "stats() 每次返回新的 dict，改它不影响缓存")


def test_basic_get_or_load_hit_and_miss():
    clock, advance = _fake_clock()
    cache = TtlLruCache(4, 5, clock=clock)
    calls = []

    def loader():
        calls.append(1)
        return "v1"

    eq(cache.get_or_load("k", loader), "v1", "未命中时返回 loader 的结果")
    eq(len(calls), 1, "loader 被调用一次")
    eq(cache.get("k"), "v1", "加载结果写入了缓存")
    eq(cache.get_or_load("k", lambda: "v2"), "v1", "已存在时不再调用 loader")
    eq(len(calls), 1, "命中时 loader 不应被调用")

    eq(cache.get_or_load("t", lambda: "short", ttl=2), "short", "get_or_load 可以指定 ttl")
    advance(2)
    eq(cache.get("t"), None, "ttl=2：2 秒后过期")

    eq(cache.get_or_load("d", lambda: "default-ttl"), "default-ttl", "不指定 ttl")
    advance(5)
    eq(cache.get("d"), None, "不指定 ttl 时用 default_ttl")
    eq(cache.get("k"), None, "最初的加载也用 default_ttl")


def test_basic_return_types():
    clock, advance = _fake_clock()
    cache = TtlLruCache(2, 5, clock=clock)
    cache.put("a", 1)
    check(type(len(cache)) is int, "len 必须返回 int")
    check(type(cache.stats()) is dict, "stats 必须返回 dict")
    check(set(cache.stats()) == {"hits", "misses"}, "stats 只有两个键")
    check(type(cache.stats()["hits"]) is int, "统计值必须是 int")
    check(("a" in cache) is True and ("b" in cache) is False, "in 的结果")
    eq(cache.put("b", 2), None, "put 没有返回值")
    eq(cache.get("a"), 1, "默认构造的 clock 不影响行为")


# ---------------------------------------------------------------- 过期与淘汰的边界


def test_edge_invalid_args():
    clock, advance = _fake_clock()
    raises(ValueError, TtlLruCache, 0, 10)
    raises(ValueError, TtlLruCache, -1, 10)
    raises(ValueError, TtlLruCache, 2, 0)
    raises(ValueError, TtlLruCache, 2, -1.5)
    cache = TtlLruCache(1, 10, clock=clock)
    raises(ValueError, cache.put, "a", 1, 0)
    raises(ValueError, cache.put, "a", 1, -3)
    check("a" not in cache, "ttl 不合法时不应写入")
    raises(ValueError, cache.get_or_load, "a", lambda: 1, 0)
    check("a" not in cache, "ttl 不合法时不应写入")
    cache.put("a", 7)
    raises(ValueError, cache.put, "a", 8, 0)
    eq(cache.get("a"), 7, "ttl 不合法时原有的值不能被改掉")


def test_edge_expiry_boundary():
    clock, advance = _fake_clock()
    cache = TtlLruCache(4, 10, clock=clock)
    cache.put("a", 1, ttl=5)
    advance(4.5)
    check("a" in cache, "过期前还算存在")
    eq(cache.get("a"), 1, "过期前还能读到")
    advance(0.5)
    eq(cache.get("a"), None, "到达过期时刻（put 之后正好 5 秒）就算过期")
    check("a" not in cache, "到达过期时刻 in 应为 False")
    eq(len(cache), 0, "到达过期时刻 len 不再计入")

    cache = TtlLruCache(4, 2.5, clock=clock)
    cache.put("b", 1)
    advance(2.5)
    eq(cache.get("b"), None, "default_ttl 的边界一样：2.5 秒整即过期")
    cache.put("c", 1)
    advance(2.4999)
    eq(cache.get("c"), 1, "差一点点才过期")


def test_edge_get_does_not_extend():
    clock, advance = _fake_clock()
    cache = TtlLruCache(4, 10, clock=clock)
    cache.put("a", 1, ttl=5)
    advance(4)
    eq(cache.get("a"), 1, "t=4 命中")
    eq(cache.get("a"), 1, "再命中")
    advance(1)
    eq(cache.get("a"), None, "get 不会延长过期时间：t=5 过期")

    calls = []
    cache.put("b", 1, ttl=5)
    advance(4)
    eq(cache.get_or_load("b", lambda: calls.append(1)), 1, "t=104 命中")
    eq(calls, [], "命中时没有调用 loader")
    advance(1)
    eq(cache.get_or_load("b", lambda: "new"), "new", "t=105 已过期，重新加载")


def test_edge_contains_len_ignore_expired():
    clock, advance = _fake_clock()
    cache = TtlLruCache(3, 100, clock=clock)
    cache.put("a", 1, ttl=1)
    cache.put("b", 2)
    cache.put("c", 3)
    eq(len(cache), 3, "都没过期")
    advance(2)
    eq(len(cache), 2, "过期的 a 不算进 len")
    check("a" not in cache, "过期的 a：in 为 False")
    check("b" in cache and "c" in cache, "b、c 还在")
    eq(cache.get("a", "没了"), "没了", "过期的 a 读不到")
    cache.put("d", 4)
    eq(len(cache), 3, "过期的 a 不占容量：放入 d 后仍是 3 个")
    check("b" in cache and "c" in cache and "d" in cache, "b、c、d 都在，没有被误淘汰")

    cache.put("e", 5)
    eq(len(cache), 3, "这次没有过期项，淘汰最久未使用的 b")
    check("b" not in cache and "c" in cache, "淘汰的是 b")


def test_edge_expired_evicted_first():
    clock, advance = _fake_clock()
    cache = TtlLruCache(2, 100, clock=clock)
    cache.put("b", 2)
    cache.put("a", 1, ttl=1)
    advance(2)
    cache.put("c", 3)
    check("b" in cache, "a 已过期：即使 b 才是最久未使用的，也应淘汰 a")
    check("a" not in cache, "a 应被淘汰")
    eq(cache.get("b"), 2, "b 还在")
    eq(cache.get("c"), 3, "c 刚写入")

    cache = TtlLruCache(2, 100, clock=clock)
    cache.put("x", 1, ttl=1)
    cache.put("y", 2, ttl=1)
    advance(2)
    cache.put("z", 3)
    eq(len(cache), 1, "两个都过期了，淘汰几个都无所谓，但 z 必须在里面")
    eq(cache.get("z"), 3, "z 在")
    cache.put("w", 4)
    eq(len(cache), 2, "再放一个也没有问题")
    eq(cache.get("w"), 4, "w 在")


def test_edge_recency_only_get_put():
    clock, advance = _fake_clock()
    cache = TtlLruCache(2, 100, clock=clock)
    cache.put("a", 1)
    cache.put("b", 2)
    check("a" in cache, "用 in 判断 a")
    eq(len(cache), 2, "len")
    eq(cache.get("zzz"), None, "未命中一次")
    cache.put("c", 3)
    check("a" not in cache, "in / len / 未命中都不算「使用」，被淘汰的仍应是 a")
    check("b" in cache, "b 应还在")


def test_edge_get_or_load_none_cached():
    clock, advance = _fake_clock()
    cache = TtlLruCache(2, 5, clock=clock)
    calls = []

    def loader():
        calls.append(1)
        return None

    eq(cache.get_or_load("n", loader), None, "loader 返回 None")
    check("n" in cache, "loader 返回 None 也要写入缓存")
    eq(len(cache), 1, "len")
    eq(cache.get_or_load("n", lambda: "other"), None, "已缓存，不会再调用第二个 loader")
    eq(len(calls), 1, "loader 只调用了一次")
    eq(cache.get("n", "缺省"), None, "读到的是缓存的 None，而不是缺省值")
    advance(5)
    eq(cache.get("n", "缺省"), "缺省", "过期后就读不到了")


def test_edge_loader_exception_not_cached():
    clock, advance = _fake_clock()
    cache = TtlLruCache(2, 5, clock=clock)
    calls = []

    def bad():
        calls.append(1)
        raise _Boom("load failed")

    err = raises(_Boom, cache.get_or_load, "k", bad)
    eq(str(err), "load failed", "异常信息原样传出")
    eq(len(calls), 1, "loader 调用了一次")
    check("k" not in cache, "loader 抛异常时不应写入缓存")
    eq(len(cache), 0, "len")
    eq(cache.stats(), {"hits": 0, "misses": 1}, "这次失败的调用记一次未命中")
    eq(cache.get("k", "缺省"), "缺省", "读不到")

    calls.clear()

    def good():
        calls.append(1)
        return "ok"

    eq(cache.get_or_load("k", good), "ok", "失败不影响下一次加载")
    eq(len(calls), 1, "第二次 loader 被调用")
    eq(cache.get("k"), "ok", "这次写入了缓存")


# ---------------------------------------------------------------- 随机对照


class _Model:
    """按题面定义写的朴素对照实现：每次操作都全量扫描，不关心性能。"""

    def __init__(self, capacity, default_ttl):
        self.cap = capacity
        self.default_ttl = default_ttl
        self.now = 100.0
        self.items = {}          # key -> [value, 过期时刻, 最近使用序号]
        self.seq = 0
        self.hits = 0
        self.misses = 0

    def _alive(self, key):
        item = self.items.get(key)
        if item is None or item[1] <= self.now:
            return None
        return item

    def get(self, key, default=None):
        item = self._alive(key)
        if item is None:
            self.misses += 1
            return default
        self.seq += 1
        item[2] = self.seq
        self.hits += 1
        return item[0]

    def put(self, key, value, ttl=None):
        self.seq += 1
        self.items[key] = [value, self.now + (self.default_ttl if ttl is None else ttl), self.seq]
        while True:
            expired = [k for k, it in self.items.items() if it[1] <= self.now]
            if expired:
                del self.items[min(expired, key=lambda k: self.items[k][2])]
            elif len(self.items) > self.cap:
                del self.items[min(self.items, key=lambda k: self.items[k][2])]
            else:
                return

    def contains(self, key):
        return self._alive(key) is not None

    def length(self):
        return sum(1 for it in self.items.values() if it[1] > self.now)

    def get_or_load(self, key, loader, ttl=None):
        if self._alive(key) is not None:
            return self.get(key)
        self.misses += 1
        value = loader()
        self.put(key, value, ttl)
        return value

    def stats(self):
        return {"hits": self.hits, "misses": self.misses}


def _random_ops(seed, n_ops):
    rng = random.Random(seed)
    keys = ["k%d" % i for i in range(5)] + [7, ("t", 1)]
    ops = []
    for _ in range(n_ops):
        r = rng.random()
        if r < 0.12:
            ops.append(("advance", rng.choice([0.5, 1.0, 2.0, 3.5])))
        elif r < 0.45:
            ops.append(("put", rng.choice(keys), rng.randrange(1000), rng.choice([None, 1, 2.5, 7])))
        elif r < 0.70:
            ops.append(("get", rng.choice(keys), rng.choice([None, "d", -1])))
        elif r < 0.80:
            ops.append(("contains", rng.choice(keys)))
        elif r < 0.88:
            ops.append(("len",))
        else:
            ops.append(("load", rng.choice(keys), rng.choice([None, 1, 4]), rng.random() < 0.3))
    return ops


def test_edge_random_against_model():
    clock, advance = _fake_clock()
    n = 0
    for seed in (20261126, 7, 99):
        for capacity, default_ttl in ((1, 5), (3, 2.5), (4, 1.0)):
            rng = random.Random(seed * 10 + capacity)
            cache = TtlLruCache(capacity, default_ttl, clock=clock)
            model = _Model(capacity, default_ttl)
            for step, op in enumerate(_random_ops(seed + capacity, 400)):
                kind = op[0]
                where = "seed=%d capacity=%d 第 %d 步 %r" % (seed, capacity, step, op)
                n += 1
                if kind == "advance":
                    advance(op[1])
                    model.now += op[1]
                    continue
                if kind == "load":
                    count = [0]

                    def loader(fail=op[3], count=count, tag=rng.randrange(1000000)):
                        count[0] += 1
                        if fail:
                            raise _Boom("x")
                        return ("L", tag)

                    def call(fn):
                        try:
                            return ("ok", fn(op[1], loader, op[2]))
                        except _Boom as e:
                            return ("err", e)

                    misses_before = model.misses
                    got, want = call(cache.get_or_load), call(model.get_or_load)
                    eq(got[0], want[0], where + "：是否抛异常应一致")
                    if got[0] == "err":
                        eq(str(got[1]), "x", where + "：异常原样传出")
                    else:
                        eq(got[1], want[1], where)
                    eq(count[0], 2 if model.misses > misses_before else 0, where + "：loader 的调用次数")
                else:
                    if kind == "put":
                        cache.put(op[1], op[2], op[3])
                        model.put(op[1], op[2], op[3])
                        continue
                    if kind == "get":
                        got, want = cache.get(op[1], op[2]), model.get(op[1], op[2])
                    elif kind == "contains":
                        got, want = op[1] in cache, model.contains(op[1])
                    else:
                        got, want = len(cache), model.length()
                    eq(got, want, where)
                eq(cache.stats(), model.stats(), where + "：stats")
    eq(n, 3 * 3 * 400, "随机操作的个数")


# ---------------------------------------------------------------- 并发


def _blocking_load(cache, key, result):
    """让 n 个线程同时 get_or_load(key)。loader 会一直阻塞，直到测试线程放行。
    返回 (loader 在放行前的调用次数, 各线程的 (结果 or 异常))。"""
    n = 8
    barrier = threading.Barrier(n)
    entered = threading.Event()
    release = threading.Event()
    lock = threading.Lock()
    before_release = []
    after_release = []

    def loader():
        with lock:
            (after_release if release.is_set() else before_release).append(threading.get_ident())
        entered.set()
        release.wait(WAIT + 3)
        if isinstance(result, BaseException):
            raise result
        return result

    outcomes = []

    def body(tid):
        barrier.wait(WAIT)
        try:
            outcomes.append(("ok", cache.get_or_load(key, loader)))
        except BaseException as e:      # noqa
            outcomes.append(("err", e))

    threads = [threading.Thread(target=body, args=(i,), daemon=True) for i in range(n)]
    for t in threads:
        t.start()
    try:
        check(entered.wait(WAIT), "loader 没有被调用")
        pending = _wait_parked(threads)
        check(pending == 0, "有 %d 个线程在 3 秒内没有停下来等待（死锁，或在用 sleep 轮询？）" % pending)
    finally:
        release.set()
    alive = []
    for t in threads:
        t.join(WAIT)
        if t.is_alive():
            alive.append(t.name)
    check(not alive, "放行之后仍有 %d 个线程没有结束（死锁？）" % len(alive))
    return len(before_release), len(after_release), outcomes


def test_edge_concurrent_get_or_load_single_flight():
    cache = TtlLruCache(4, 60, clock=lambda: 0.0)
    key = _SlowKey("k", 0.005)
    before, after, outcomes = _blocking_load(cache, key, ["loaded"])
    eq(len(outcomes), 8, "8 个线程都应有结果")
    errors = [o for o in outcomes if o[0] == "err"]
    check(not errors, "不应有异常：%r" % [repr(o[1]) for o in errors[:3]])
    eq(before, 1, "8 个线程同时为同一个 key 调用 get_or_load，放行前只应有一个线程在执行 loader")
    values = [o[1] for o in outcomes]
    check(all(v is values[0] for v in values), "所有线程应拿到同一个结果对象：%r" % (values,))
    eq(values[0], ["loaded"], "结果就是 loader 的返回值")
    eq(after, 0, "加载完成后不应再有线程去调用 loader")
    eq(cache.get_or_load(key, lambda: "again"), ["loaded"], "之后是命中")
    check(key in cache, "加载结果已写入缓存")


def test_edge_concurrent_get_or_load_exception():
    cache = TtlLruCache(4, 60, clock=lambda: 0.0)
    key = _SlowKey("k", 0.005)
    before, after, outcomes = _blocking_load(cache, key, _Boom("boom"))
    eq(len(outcomes), 8, "8 个线程都应有结果")
    ok = [o for o in outcomes if o[0] == "ok"]
    check(not ok, "loader 抛了异常，不应有线程拿到正常结果：%r" % (ok,))
    errors = [o[1] for o in outcomes if o[0] == "err"]
    check(all(type(e) is _Boom for e in errors), "每个线程都应拿到 _Boom：%r" % [repr(e) for e in errors[:3]])
    check(all(e is errors[0] for e in errors), "所有线程拿到的应是同一个异常对象")
    eq(str(errors[0]), "boom", "异常原样传出")
    eq(before, 1, "放行前只应有一个线程在执行 loader")
    check(key not in cache, "loader 抛异常时不应写入缓存")
    eq(len(cache), 0, "len 仍为 0")
    eq(cache.get_or_load(key, lambda: "ok"), "ok", "之后可以重新加载")
    eq(cache.get_or_load(key, lambda: "again"), "ok", "重新加载的结果已缓存")


def test_edge_concurrent_keys_independent():
    clock, advance = _fake_clock()
    cache = TtlLruCache(10, 60, clock=clock)
    entered = threading.Event()
    release = threading.Event()
    a_done = threading.Event()
    box = {}

    def slow_loader():
        entered.set()
        release.wait(WAIT + 3)
        return "A"

    def load_a():
        try:
            box["a"] = cache.get_or_load("a", slow_loader)
        except BaseException as e:      # noqa
            box["a_err"] = e
        finally:
            a_done.set()

    def other_work():
        cache.put("c", 3)
        box["c"] = cache.get("c")
        box["b"] = cache.get_or_load("b", lambda: "B")
        box["len"] = len(cache)
        box["has"] = "c" in cache

    def other():
        try:
            other_work()
        except BaseException as e:      # noqa
            box["other_err"] = e
        finally:
            b_done.set()

    b_done = threading.Event()
    ta = threading.Thread(target=load_a, daemon=True)
    ta.start()
    tb = threading.Thread(target=other, daemon=True)
    try:
        check(entered.wait(WAIT), "加载 a 的线程没有进入 loader")
        tb.start()
        check(b_done.wait(3), "a 的 loader 还没返回时，其它 key 的 get / put / get_or_load 被卡住了 3 秒以上："
                              "不同 key 之间不应互相阻塞（调用 loader 时不能持有全局锁）")
        check("other_err" not in box, "其它操作不应抛异常：%r" % box.get("other_err"))
        eq(box.get("b"), "B", "加载 a 期间，b 可以正常加载")
        eq(box.get("c"), 3, "加载 a 期间，普通 put / get 不受影响")
        eq(box.get("len"), 2, "加载 a 期间 len 应为 2（c 和 b；a 还没写入）且不被阻塞")
        eq(box.get("has"), True, "加载 a 期间 in 不被阻塞")
        check(not a_done.is_set(), "release 之前 a 的加载不应结束")
    finally:
        release.set()
    check(a_done.wait(WAIT), "放行后 a 的加载应结束")
    check("a_err" not in box, "加载 a 不应抛异常：%r" % box.get("a_err"))
    eq(box.get("a"), "A", "a 的加载结果")
    eq(cache.get("a"), "A", "a 已写入缓存")


def test_edge_concurrent_put_get_no_loss():
    threads_n, per_thread = 8, 100
    cache = TtlLruCache(threads_n * per_thread, 60, clock=lambda: 0.0)
    barrier = threading.Barrier(threads_n)

    def body(tid):
        barrier.wait(WAIT)
        for i in range(per_thread):
            key = (tid, i)
            cache.put(key, (tid, i))
            eq(cache.get(key), (tid, i), "线程 %d 刚写入的 %r 应能立刻读到" % (tid, key))

    errors = _run_threads(threads_n, body)
    check(not errors, "并发 put / get 不应抛异常：%r" % [repr(e) for _, e in errors[:3]])
    eq(len(cache), threads_n * per_thread, "容量足够时，并发写入的数据一条都不能丢")
    for tid in range(threads_n):
        for i in range(per_thread):
            eq(cache.get((tid, i)), (tid, i), "线程 %d 写入的 %r" % (tid, (tid, i)))


def test_edge_concurrent_mixed_capacity():
    threads_n, capacity, n_keys = 8, 8, 24
    keys = ["k%d" % i for i in range(n_keys)]
    now = [0.0]
    cache = TtlLruCache(capacity, 60, clock=lambda: now[0])
    barrier = threading.Barrier(threads_n)

    def body(tid):
        barrier.wait(WAIT)
        for i in range(300):
            key = keys[(tid * 7 + i) % n_keys]
            cache.put(key, (key, tid, i), ttl=3 + (i % 5))
            size = len(cache)
            check(0 <= size <= capacity, "len(cache) = %d，超过了容量 %d" % (size, capacity))
            value = cache.get(key)
            check(value is None or value[0] == key, "读到的值和 key 对不上：%r" % (value,))
            if tid == 0 and i % 10 == 9:
                now[0] += 1.5

    old = sys.getswitchinterval()
    sys.setswitchinterval(1e-6)       # 让线程频繁切换，尽量把竞态暴露出来
    try:
        errors = _run_threads(threads_n, body)
    finally:
        sys.setswitchinterval(old)
    check(not errors, "并发 put / get / len / in 不应抛异常：%r" % [repr(e) for _, e in errors[:3]])
    size = len(cache)
    check(0 <= size <= capacity, "结束后 len(cache) = %d，不应超过容量 %d" % (size, capacity))
    for key in keys:
        value = cache.get(key)
        check(value is None or (type(value) is tuple and value[0] == key), "key %r 读到的值不对：%r" % (key, value))


# ---------------------------------------------------------------- 性能


def test_perf_many_ops():
    now = [0.0]
    capacity = 2000
    cache = TtlLruCache(capacity, 5000.0, clock=lambda: now[0])
    rng = random.Random(20261126)
    keys = ["key-%d" % i for i in range(6000)]
    recent = []
    for i in range(200000):
        key = keys[rng.randrange(6000)]
        cache.put(key, i, ttl=(10.0 ** 9 if key[-1] in "02468" else 5000.0))
        now[0] += 1.0
        if i % 2 == 0:
            cache.get(keys[rng.randrange(6000)])
        recent.append(key)
        if len(recent) > 50:
            recent.pop(0)
    size = len(cache)
    check(size <= capacity, "len(cache) = %d，超过了容量 %d" % (size, capacity))
    check(size >= 50, "刚写入的条目不应被丢掉：len(cache) = %d" % size)
    for key in set(recent):
        check(cache.get(key) is not None, "最近写入的 %r 应该还在" % key)
