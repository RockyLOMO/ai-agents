from harness import check, eq

import solution

from bisect import bisect_left
from datetime import date, timedelta
from itertools import combinations
import random

f = solution.longest_streak


def test_basic_examples():
    eq(f(["2026-01-01", "2026-01-02", "2026-01-03"], 0), 3, "已经连续 3 天")
    eq(f(["2026-01-01", "2026-01-04"], 1), 2, "只能补 1 天")
    eq(f(["2026-01-01", "2026-01-04"], 2), 4, "补 2 天连成 4 天")
    eq(f(["2026-01-01", "2026-01-01", "2026-01-02"], 0), 2, "重复日期只算一天")
    eq(f(["2026-01-05", "2026-01-10"], 2), 3, "从 01-05 往后补 2 天")
    eq(f(["2026-01-01", "2026-01-03", "2026-01-05", "2026-01-07"], 2), 5, "补前面的缺口更划算")


def test_basic_empty_and_single():
    eq(f([], 0), 0, "空列表")
    eq(f([], 5), 0, "空列表 + 能补签也是 0")
    eq(f(["2026-05-05"], 0), 1, "单日")
    eq(f(["2026-05-05"], 3), 1, "单日：不能往外补")


def test_basic_extend_into_gap():
    eq(f(["2026-01-05", "2026-01-10"], 4), 6, "补 4 天正好接到 01-10，连成 6 天")
    eq(f(["2026-01-01", "2026-01-10"], 3), 4, "从 01-01 往后补到 01-04，或从 01-10 往前补到 01-07，都是 4 天")
    eq(f(["2026-01-01", "2026-01-04", "2026-01-07"], 1), 2, "只补得起 1 天：单独一天往一边延 1 天，共 2 天")
    eq(f(["2026-01-01", "2026-01-04", "2026-01-07"], 2), 4, "补 2 天把 01-01 和 01-04 连起来，共 4 天")
    eq(f(["2026-01-01", "2026-01-04", "2026-01-07"], 3), 5, "补 2 天连起前两段，再往后延 1 天，共 5 天")
    eq(f(["2026-01-01", "2026-01-04", "2026-01-07"], 4), 7, "全部补齐，共 7 天")


def test_basic_returns_int():
    check(type(f(["2026-01-01", "2026-01-03"], 1)) is int, "返回值必须是 int")
    check(type(f([], 0)) is int, "空列表也必须返回 int")


def test_edge_unsorted_and_duplicates():
    eq(f(["2026-01-03", "2026-01-01", "2026-01-02"], 0), 3, "乱序输入")
    eq(f(["2026-01-01"] * 5 + ["2026-01-03"], 1), 3, "大量重复")
    eq(f(["2026-02-05", "2026-02-01", "2026-02-01", "2026-02-02"], 1), 3, "乱序 + 重复：只能补 1 天，所以是 02-01 ~ 02-03")


def test_edge_cannot_patch_outside_range():
    eq(f(["2026-01-01", "2026-01-03"], 5), 3, "缺口只有 1 天，多的补签天数用不上")
    eq(f(["2026-06-10", "2026-06-20"], 100), 11, "不能越过 06-10 往前补，也不能越过 06-20 往后补")
    eq(f(["2026-01-05", "2026-01-06"], 3), 2, "两天本来就相邻，无处可补")


def test_edge_month_and_year_boundaries():
    eq(f(["2025-12-31", "2026-01-01"], 0), 2, "跨年相邻")
    eq(f(["2025-12-30", "2026-01-01"], 1), 3, "跨年补 12-31")
    eq(f(["2024-02-28", "2024-03-01"], 1), 3, "闰年：02-29 可以补")
    eq(f(["2023-02-28", "2023-03-01"], 1), 2, "平年：02-28 和 03-01 本来就相邻，无处可补")
    eq(f(["2024-01-31", "2024-02-01"], 0), 2, "大小月交界")
    eq(f(["2026-04-30", "2026-05-02"], 1), 3, "补 05-01")


def test_edge_m_zero_with_gaps():
    eq(f(["2026-01-01", "2026-01-03", "2026-01-05", "2026-01-07"], 0), 1, "m=0 且全不连续")
    eq(f(["2026-01-01", "2026-01-02", "2026-01-10", "2026-01-11", "2026-01-12"], 0), 3, "m=0 取最长一段")


def test_edge_many_gaps_bridging():
    eq(f(["2026-01-01", "2026-01-03", "2026-01-05", "2026-01-07", "2026-01-09"], 3), 7, "4 个缺口只补得起 3 个：最多连起 7 天")
    eq(f(["2026-01-01", "2026-01-03", "2026-01-05", "2026-01-07", "2026-01-09"], 4), 9, "4 个缺口全补上：9 天")


def _brute(dates, m):
    """按题面定义直接枚举：挑不超过 m 个缺失日期补上，数最长连续段。"""
    ds = sorted({date.fromisoformat(s) for s in dates})
    lo, hi = ds[0].toordinal(), ds[-1].toordinal()
    signed = {d.toordinal() for d in ds}
    missing = [t for t in range(lo, hi + 1) if t not in signed]
    best = 0
    for k in range(0, min(m, len(missing)) + 1):
        for extra in combinations(missing, k):
            s = signed | set(extra)
            cur = 0
            for t in range(lo, hi + 1):
                cur = cur + 1 if t in s else 0
                best = max(best, cur)
    return best


def _small_instances():
    rng = random.Random(20261126)
    base = date(2026, 3, 1)
    for _ in range(120):
        span = rng.randint(1, 13)
        n = rng.randint(1, span)
        days = rng.sample(range(span), n)
        m = rng.randint(0, 4)
        yield [(base + timedelta(days=d)).isoformat() for d in days], m


def test_edge_matches_bruteforce_small():
    for dates, m in _small_instances():
        want = _brute(dates, m)
        got = f(dates, m)
        eq(got, want, "小规模随机用例应与按定义枚举的结果一致：%r m=%d" % (dates, m))


def _expected(days, m):
    """独立于参考答案的第二种写法：把「窗口内缺失天数」写成 e[j]-e[i]，对每个右端二分找最左的可行左端。"""
    ds = sorted(set(days))
    n = len(ds)
    e = [d.toordinal() - k for k, d in enumerate(ds)]
    best = 0
    for j in range(n):
        i = bisect_left(e, e[j] - m)
        span = ds[j].toordinal() - ds[i].toordinal() + 1
        left = ds[i].toordinal() - ds[i - 1].toordinal() - 1 if i > 0 else 0
        right = ds[j + 1].toordinal() - ds[j].toordinal() - 1 if j + 1 < n else 0
        best = max(best, span + min(m - (e[j] - e[i]), left + right))
    return best


def test_edge_second_implementation_agrees_with_bruteforce():
    for dates, m in _small_instances():
        eq(_expected([date.fromisoformat(s) for s in dates], m), _brute(dates, m), "性能用例所用的对照算法本身要正确")


def test_perf_random_large():
    rng = random.Random(20261126)
    base = date(2000, 1, 1)
    days = [base + timedelta(days=rng.randrange(200000)) for _ in range(200000)]
    strings = [d.isoformat() for d in days]
    m = 30000
    eq(f(strings, m), _expected(days, m), "20 万个随机日期、允许补 3 万天")


def test_perf_long_consecutive_run():
    base = date(2000, 1, 1)
    strings = [(base + timedelta(days=i)).isoformat() for i in range(200000)]
    eq(f(strings, 0), 200000, "20 万个连续日期、不补签")
    eq(f(list(reversed(strings)), 10), 200000, "倒序输入也一样")
