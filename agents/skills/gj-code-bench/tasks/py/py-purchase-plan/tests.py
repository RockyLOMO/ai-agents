from harness import check, eq

import solution
import random

f = solution.min_cost

# 每个元组：(price, lo, hi, demand, 期望值, 说明)。期望值都由「按定义枚举」的 _brute 算出。
EXAMPLES = [
    ([5, 3], [10, 20], [20, 50], 25, 75, "示例 1：只能从第二家买 25 件"),
    ([5, 3], [10, 20], [20, 50], 15, 75, "示例 2：只有第一家能供 15 件"),
    ([5, 3], [10, 20], [20, 50], 5, -1, "示例 3：两家的起订量都超过 5"),
    ([4, 4, 4], [0, 0, 0], [3, 3, 3], 7, 28, "示例 4：lo = 0，数量随便分"),
    ([1, 10], [2, 0], [2, 5], 4, 22, "示例 5：第一家固定买 2 件，剩下 2 件从第二家拿"),
    ([0, 7], [3, 1], [3, 6], 9, 42, "示例 6：免费的那家固定 3 件，再买 6 件"),
    ([6, 2, 2], [0, 3, 3], [10, 4, 4], 6, 12, "示例 7：后两家各买 3 件比从第一家全拿便宜"),
    ([2, 8], [0, 3], [60, 60], 60, 120, "示例 8：两家的上限都等于需求量，全从便宜的那家拿"),
]

ZERO_LOWER_BOUND = [
    ([4, 4, 4], [0, 0, 0], [3, 3, 3], 9, 36, "lo = 0：三家各拿满 3 件"),
    ([4, 4, 4], [0, 0, 0], [3, 3, 3], 10, -1, "lo = 0 也受上限约束：三家最多 9 件"),
    ([4, 4, 4], [0, 0, 0], [3, 3, 3], 1, 4, "只买 1 件"),
    ([3, 1], [0, 0], [1, 4], 4, 4, "便宜的那家拿满 4 件"),
    ([1, 100], [0, 3], [0, 9], 6, 600, "hi = 0 的供应商等于不存在"),
    ([5, 1], [0, 0], [2, 2], 4, 12, "两家都得买：2 + 2"),
    ([2, 9], [0, 2], [7, 3], 6, 12, "第一家 lo = 0 又足够便宜，全从它拿"),
]

FIXED_LOTS = [
    ([1, 1], [3, 3], [3, 3], 6, 6, "固定包装：两箱各 3 件"),
    ([1, 1], [3, 3], [3, 3], 5, -1, "固定包装凑不出 5 件"),
    ([7, 2, 9], [2, 4, 3], [2, 4, 3], 7, 35, "4 件装 + 3 件装正好 7 件，不用拿 2 件装"),
    ([7, 2, 9], [2, 4, 3], [2, 4, 3], 9, 49, "9 件只能三箱全拿"),
    ([7, 2, 9], [2, 4, 3], [2, 4, 3], 8, -1, "2 / 4 / 3 三种箱型凑不出 8 件"),
    ([5, 5, 5], [2, 2, 2], [2, 2, 2], 6, 30, "三箱全拿"),
    ([5, 5, 5], [2, 2, 2], [2, 2, 2], 7, -1, "全是 2 件装，凑不出 7 件"),
]

SINGLE_SUPPLIER = [
    ([7], [5], [20], 12, 84, "唯一的供应商在区间内随便买"),
    ([7], [5], [20], 25, -1, "超过上限"),
    ([7], [5], [20], 3, -1, "低于起订量"),
    ([7], [5000], [5000], 5000, 35000, "lo = hi = demand"),
    ([0], [0], [60], 60, 0, "单价为 0"),
    ([3], [0], [60], 1, 3, "lo = 0、hi = demand"),
]

ZERO_PRICE = [
    ([0, 0], [1, 2], [3, 5], 7, 0, "单价全为 0：只要凑得出来成本就是 0"),
    ([0, 5], [4, 1], [4, 1], 5, 5, "免费的那家必须买满 4 件"),
    ([0, 0], [2, 2], [2, 2], 3, -1, "单价为 0 也得恰好凑出"),
    ([0, 3], [2, 1], [2, 9], 10, 24, "免费的那家最多 2 件"),
]

NO_SOLUTION = [
    ([1, 1], [3, 3], [3, 3], 4, -1, "两箱 3 件装凑不出 4"),
    ([2, 3], [1, 1], [4, 5], 10, -1, "上限之和 9 < 10"),
    ([5, 5], [7, 8], [9, 9], 6, -1, "起订量都超过 6"),
    ([2, 4], [3, 5], [6, 5], 7, -1, "7 - 5 = 2 低于第一家的起订量"),
    ([1], [4], [4], 3, -1, "唯一的供应商起订量 4"),
    ([3, 3], [4, 6], [4, 6], 9, -1, "4 件装和 6 件装凑不出 9 件"),
]

BOUNDS_BEYOND_DEMAND = [
    ([9, 1], [0, 0], [40, 40], 40, 40, "上限等于需求：全从便宜的那家拿"),
    ([2, 8], [0, 3], [40, 40], 40, 80, "两家都能单独供满"),
    ([10, 1], [0, 3], [40, 4], 10, 64, "第二家最多 4 件，其余从第一家拿"),
    ([4, 4], [1, 1], [40, 40], 39, 156, "两家同价，从哪一家拿都一样"),
    ([6, 2], [3, 0], [40, 4], 10, 44, "便宜的那家只能补 4 件"),
    ([9, 1], [0, 0], [5000, 5000], 40, 40, "上限远大于需求：全从便宜的那家拿 40 件"),
    ([4, 4], [1, 1], [5000, 5000], 39, 156, "上限远大于需求：39 件从任意一家拿"),
    ([10, 1], [0, 3], [5000, 20], 10, 10, "第二家上限 20 超过需求量：10 件全从便宜的这家拿"),
    ([6, 2], [3, 0], [5000, 4], 10, 44, "便宜的那家上限只有 4 件，其余 6 件从第一家拿"),
    ([5, 1], [60, 0], [5000, 5000], 40, 40, "第一家的起订量超过需求量，只能从第二家买"),
    ([5, 1], [60, 2], [5000, 2], 3, -1, "第一家起订量超过需求、第二家是固定 2 件装：凑不出 3 件"),
]

MUST_BE_EXACT = [
    ([1, 1], [3, 3], [3, 3], 4, -1, "买两箱是 6 件，多了；恰好 4 件凑不出来"),
    ([2, 1], [5, 2], [5, 2], 3, -1, "2 件不够、5 件太多，2 + 5 = 7 也不行"),
    ([3, 3], [2, 4], [5, 5], 7, 21, "恰好 7 件只有 2 + 5 这一种分法"),
    ([1, 5], [0, 6], [4, 6], 4, 4, "第二家买 6 件会超量，只能从第一家拿 4 件"),
    ([8, 2], [3, 5], [3, 9], 4, -1, "3 件不够、5 件又超，恰好 4 件凑不出来"),
]

LOWER_BOUND_MATTERS = [
    ([6, 2, 2], [0, 3, 3], [10, 4, 4], 6, 12, "后两家至少各 3 件"),
    ([1, 10], [0, 3], [0, 5], 2, -1, "第二家不能只买 2 件"),
    ([5, 1], [2, 4], [3, 6], 7, 15, "第二家最多 6 件，不够 7 件的那部分只能从第一家买"),
    ([3, 1], [2, 4], [3, 6], 7, 11, "第二家至少 4 件：2 + 5 比 3 + 4 便宜"),
    ([9, 1, 1], [0, 4, 4], [10, 4, 4], 8, 8, "后两家各买 4 件正好"),
    ([4, 1], [0, 3], [9, 8], 10, 16, "第二家最多 8 件，剩下 2 件从第一家拿"),
    ([1, 2], [0, 2], [3, 5], 4, 6, "第二家要么不买、要么至少 2 件：只能 2 + 2"),
]


ALL_CASES = EXAMPLES + ZERO_LOWER_BOUND + FIXED_LOTS + SINGLE_SUPPLIER + ZERO_PRICE + NO_SOLUTION + BOUNDS_BEYOND_DEMAND + MUST_BE_EXACT + LOWER_BOUND_MATTERS


def _check(cases):
    for price, lo, hi, demand, want, why in cases:
        eq(f(list(price), list(lo), list(hi), demand), want, why)


def test_basic_examples():
    _check(EXAMPLES)


def test_basic_zero_lower_bound():
    _check(ZERO_LOWER_BOUND)


def test_basic_fixed_lots():
    _check(FIXED_LOTS)


def test_basic_single_supplier():
    _check(SINGLE_SUPPLIER)


def test_basic_zero_price():
    _check(ZERO_PRICE)


def test_basic_no_solution():
    _check(NO_SOLUTION)


def test_basic_returns_int():
    check(type(f([5, 3], [10, 20], [20, 50], 25)) is int, "有解时必须返回 int")
    check(type(f([5, 3], [10, 20], [20, 50], 5)) is int, "无解返回的 -1 也必须是 int")
    check(type(f([0, 2], [1, 1], [4, 5], 9)) is int, "成本为 0 时也必须是 int，不能是 float")


def test_edge_bounds_beyond_demand():
    _check(BOUNDS_BEYOND_DEMAND)


def test_edge_must_be_exactly():
    _check(MUST_BE_EXACT)


def test_edge_lower_bound_matters():
    _check(LOWER_BOUND_MATTERS)


def test_edge_answer_exceeds_int32():
    eq(f([10 ** 6], [5000], [5000], 5000), 5000000000, "5000 件 × 10^6 元 = 5 × 10^9，超过 32 位有符号整数的上限")
    eq(f([10 ** 6, 10 ** 6, 10 ** 6], [1000, 2000, 2000], [1000, 2000, 2000], 5000), 5000000000, "三家都必须买满")


def _brute(price, lo, hi, demand):
    """按题面定义直接枚举：递归决定每家供应商买 0 件还是区间内的某个数量，穷举所有组合，取恰好凑够的最低成本。"""
    n = len(price)
    reach = [0] * (n + 1)                 # reach[i]：第 i 家及之后的供应商最多能提供多少件
    for i in range(n - 1, -1, -1):
        reach[i] = reach[i + 1] + hi[i]
    best = [None]

    def buy(i, left, cost):
        if best[0] is not None and cost >= best[0]:
            return                       # 单价都不为负，继续买只会更贵
        if left == 0:                    # 剩下的供应商只能都不买，这就是一个完整方案
            best[0] = cost
            return
        if i == n or reach[i] < left:
            return
        buy(i + 1, left, cost)           # 不从第 i 家买
        for q in range(lo[i], min(hi[i], left) + 1):
            buy(i + 1, left - q, cost + price[i] * q)

    buy(0, demand, 0)
    return -1 if best[0] is None else best[0]


def test_edge_handwritten_cases_agree_with_bruteforce():
    """手写用例（含题面示例）必须落在题面给的取值范围内，期望值也要和按定义枚举对得上，防止手算出错。"""
    for price, lo, hi, demand, want, why in ALL_CASES:
        check(1 <= len(price) == len(lo) == len(hi) and demand >= 1, "手写用例的入参结构不对：%r" % ((price, lo, hi, demand),))
        check(all(0 <= p <= 10 ** 6 for p in price) and all(0 <= l <= h <= 5000 for l, h in zip(lo, hi)),
              "手写用例超出题面的取值范围：%r" % ((price, lo, hi, demand),))
        eq(_brute(price, lo, hi, demand), want, "手写期望值与按定义枚举不一致：%r" % ((price, lo, hi, demand),))


def _small_instances(seed, count, kind):
    """固定种子的小实例（n ≤ 7、demand ≤ 14），四种分布各有侧重。"""
    rng = random.Random(seed)
    for _ in range(count):
        n = rng.randint(1, 7)
        demand = rng.randint(1, 14)
        price, lo, hi = [], [], []
        for _ in range(n):
            if kind == "general":
                low = rng.randint(0, demand + 3)                 # 起订量、上限都可能超过 demand
                high = rng.randint(low, demand + 4)
            elif kind == "zero_lo":
                low = 0 if rng.random() < 0.65 else rng.randint(1, min(demand, 5))
                high = rng.randint(low, min(demand, 5))
            elif kind == "fixed_lot":
                if rng.random() < 0.5:
                    low = rng.randint(1, demand)
                    high = low
                else:
                    low = rng.randint(0, demand)
                    high = rng.randint(low, demand)
            else:                        # large_min_qty：起订量超过需求的一半，两家一起买就会超量，只能靠一家供满
                low = rng.randint(demand // 2 + 1, demand)
                high = rng.randint(low, demand)
            price.append(rng.randint(0, 9))
            lo.append(low)
            hi.append(high)
        yield price, lo, hi, demand


def _against_bruteforce(seed, count, kind):
    for price, lo, hi, demand in _small_instances(seed, count, kind):
        want = _brute(price, lo, hi, demand)
        got = f(list(price), list(lo), list(hi), demand)
        eq(got, want, "小规模随机实例（%s）应与按定义枚举的结果一致：%r" % (kind, (price, lo, hi, demand)))


def test_edge_matches_bruteforce_general():
    _against_bruteforce(20261126, 400, "general")


def test_edge_matches_bruteforce_zero_lo():
    _against_bruteforce(20261127, 300, "zero_lo")


def test_edge_matches_bruteforce_fixed_lots():
    _against_bruteforce(20261128, 300, "fixed_lot")


def test_edge_matches_bruteforce_large_min_qty():
    _against_bruteforce(20261129, 300, "large_min_qty")


def _expected(price, lo, hi, demand):
    """独立于参考答案的第二种算法，用来给性能用例算期望值：同样按供应商逐个 DP，
    但每个供应商的转移不用单调队列，而是用 ST 表（稀疏表）做静态区间最小值查询：
    令 g[k] = dp[k] - price * k，则买 j 件的最优转移 = price * j + min(g[j - hi .. j - lo])。"""
    inf = float("inf")
    dp = [0] + [inf] * demand
    for p, l, h in zip(price, lo, hi):
        g = [v - p * k for k, v in enumerate(dp)]
        table = [g]                       # table[e][i] = min(g[i .. i + 2^e - 1])
        levels = min((h - l + 1).bit_length(), (demand + 1).bit_length())   # 窗口再长也不超过数组长度
        while len(table) < levels:
            prev = table[-1]
            half = 1 << (len(table) - 1)
            table.append(list(map(min, prev, prev[half:])))
        nxt = dp[:]
        for j in range(l, demand + 1):
            start = j - h if j > h else 0  # 候选区间 [j - h, j - l]，左端不小于 0
            end = j - l
            e = (end - start + 1).bit_length() - 1
            row = table[e]
            m = min(row[start], row[end + 1 - (1 << e)])
            if m < inf and m + p * j < nxt[j]:
                nxt[j] = m + p * j
        dp = nxt
    return dp[demand] if dp[demand] < inf else -1


def test_edge_second_algorithm_agrees_with_bruteforce():
    for kind, seed in (("general", 1), ("zero_lo", 2), ("fixed_lot", 3), ("large_min_qty", 4)):
        for price, lo, hi, demand in _small_instances(seed, 80, kind):
            eq(_expected(price, lo, hi, demand), _brute(price, lo, hi, demand),
               "性能用例所用的对照算法本身要正确：%r" % ((price, lo, hi, demand),))


def _big_instance(seed, mode):
    """n = 200、demand = 5000 的实例。wide / big 的采购区间都很宽（朴素三重循环要枚举约 2.5 × 10^9 个组合）。"""
    rng = random.Random(seed)
    price, lo, hi = [], [], []
    for i in range(200):
        if mode == "wide":
            low, high = rng.randint(0, 60), rng.randint(4940, 5000)
        elif mode == "big":
            low, high = rng.randint(0, 50), rng.randint(4950, 5000)
        else:                             # fixed：每家都是固定包装，其中一部分是 1 件装保证凑得出来
            low = high = 1 if i % 10 == 0 else rng.randint(2, 300)
        price.append(rng.randint(999_000, 10 ** 6) if mode == "big" else rng.randint(0, 10 ** 6))
        lo.append(low)
        hi.append(high)
    return price, lo, hi, 5000


def test_perf_random_large():
    price, lo, hi, demand = _big_instance(20261126, "wide")
    eq(f(list(price), list(lo), list(hi), demand), _expected(price, lo, hi, demand), "200 个供应商、需求 5000 件，采购区间很宽")


def test_perf_all_fixed_lots():
    price, lo, hi, demand = _big_instance(20261127, "fixed")
    eq(f(list(price), list(lo), list(hi), demand), _expected(price, lo, hi, demand), "200 个供应商都是固定包装（lo == hi）")


def test_perf_big_answer():
    price, lo, hi, demand = _big_instance(20261128, "big")
    want = _expected(price, lo, hi, demand)
    check(want > 2 ** 31, "这个实例的答案应当超过 32 位有符号整数的上限")
    eq(f(list(price), list(lo), list(hi), demand), want, "单价接近 10^6、需求 5000 件：答案约 5 × 10^9")
