import math
import random
from fractions import Fraction

from harness import check, eq, not_raises, raises

import solution

_CATS = ("A", "B", "C")


def _api():
    return solution.OrderLine, solution.Promotion, solution.Coupon


def _lines(L, rows):
    """rows: [(unit_price, quantity, in_promotion, category), ...]"""
    return [L("L%d" % i, price, qty, in_promo, category)
            for i, (price, qty, in_promo, category) in enumerate(rows)]


# ---------------------------------------------------------------- 独立对照：用 Fraction 精确算一遍

def _spread(amount, keys, weights):
    """按比例分摊规则：amount 按 weights[key] 分给 keys。Fraction 取 floor 当基础值，余数给权重大的行（同权重按下标）。"""
    total_weight = sum(weights[k] for k in keys)
    shares = {k: math.floor(Fraction(amount * weights[k], total_weight)) for k in keys}
    for k in sorted(keys, key=lambda k: (-weights[k], k))[:amount - sum(shares.values())]:
        shares[k] += 1
    return shares


def _oracle(lines, promotion, coupon, info=None):
    """按题面规则独立算一遍：返回每行实付；输入不合法或券不可用时抛 ValueError。
    info 传字典时记下活动优惠总额 promo、券实际扣减总额 coupon、被上限截掉的行数 capped。"""
    if not lines:
        raise ValueError("订单行为空")
    for ln in lines:
        if ln.unit_price < 0 or ln.quantity <= 0:
            raise ValueError("行金额不合法")
    if promotion is not None:
        if promotion.threshold <= 0 or promotion.discount <= 0 or promotion.max_times <= 0:
            raise ValueError("活动参数不合法")
        if promotion.discount > promotion.threshold:
            raise ValueError("减免大于门槛")
    if coupon is not None and (coupon.threshold < 0 or coupon.amount <= 0):
        raise ValueError("券参数不合法")
    amounts = {i: ln.unit_price * ln.quantity for i, ln in enumerate(lines)}
    balance = dict(amounts)
    promo_total = coupon_total = capped = 0
    if promotion is not None:
        rows = [i for i, ln in enumerate(lines) if ln.in_promotion]
        times = min(sum(amounts[i] for i in rows) // promotion.threshold, promotion.max_times)
        promo_total = times * promotion.discount
        if promo_total:
            for i, share in _spread(promo_total, rows, amounts).items():
                balance[i] -= share
    if coupon is not None:
        if sum(balance.values()) < coupon.threshold:
            raise ValueError("不满足券门槛")
        rows = [i for i, ln in enumerate(lines) if coupon.categories is None or ln.category in coupon.categories]
        if not any(balance[i] > 0 for i in rows):
            raise ValueError("券不适用")
        coupon_total = min(coupon.amount, sum(balance[i] for i in rows))
        alive = [i for i in rows if balance[i] > 0]
        share = _spread(coupon_total, alive, amounts)                 # 第一步：按行金额比例
        over = [i for i in alive if share[i] > balance[i]]
        capped = len(over)
        extra = sum(share[i] - balance[i] for i in over)
        for i in over:
            share[i] = balance[i]
        queue = sorted((i for i in alive if i not in over), key=lambda i: (-(balance[i] - share[i]), i))
        pos = 0
        while extra > 0 and pos < len(queue):                         # 第二步：多出来的按剩余空间从大到小补
            i = queue[pos]
            add = min(extra, balance[i] - share[i])
            share[i] += add
            extra -= add
            pos += 1
        assert extra == 0, "对照算法自己没把 E 补完"
        for i in alive:
            balance[i] -= share[i]
    if info is not None:
        info.update(promo=promo_total, coupon=coupon_total, capped=capped)
    return [balance[i] for i in range(len(lines))]


def _rand_case(rng, L, P, C, big):
    n = rng.randint(1, 7)
    lines = []
    for i in range(n):
        if big:
            price, qty = rng.randint(0, 10 ** 12), rng.randint(1, 10 ** 4)
        else:
            price = rng.choice([0, 1, 50, 99, 100, 123, 333, 1000, 2500, 9999])
            qty = rng.randint(1, 5)
        lines.append(L("L%d" % i, price, qty, rng.random() < 0.7, rng.choice(_CATS)))
    promotion = None
    if rng.random() < 0.75:
        threshold = rng.randint(1, 10 ** 15) if big else rng.choice([100, 300, 500, 1000, 2500, 9999])
        # 一半概率减得狠（discount = threshold），让参与行被减到很少甚至 0
        discount = threshold if rng.random() < 0.5 else rng.randint(1, threshold)
        promotion = P(threshold, discount, rng.randint(1, 4))
    coupon = None
    if rng.random() < 0.85:
        # 门槛经常正好卡在「活动后的应付总额」上；面额经常很大，逼出「单行超限、转移」
        after = sum(_oracle(lines, promotion, None))
        threshold = rng.choice([0, 0, after, max(after - 1, 0), after + 1]
                               + ([100, 1000, 10 ** 6, 10 ** 16] if big else [100, 1000, 5000]))
        if big:
            amount = rng.choice([1, 7, 333, 10 ** 5, 10 ** 15, after // 2, after * 2 // 3, after, after, after + 1])
        else:
            amount = rng.choice([1, 7, 50, 100, 333, 999, 100000, after // 3, after // 2, after * 2 // 3, after, after, after + 1])
        scope = rng.choice([None, None, ("A",), ("A", "B"), ("B",), ("C",), ("Z",), ()])
        coupon = C(threshold, amount, scope)
    return lines, promotion, coupon


def _expect(rng, L, P, C, big, count, label):
    """随机实例：要么两边都抛 ValueError，要么结果与 Fraction 对照完全一致，并满足守恒 / 非负 / 范围外的行不动。"""
    valid = capped = 0
    for _ in range(count):
        lines, promotion, coupon = _rand_case(rng, L, P, C, big)
        info = {}
        try:
            want = _oracle(lines, promotion, coupon, info)
        except ValueError:
            raises(ValueError, solution.allocate_payment, lines, promotion, coupon)
            continue
        valid += 1
        capped += info["capped"] > 0
        got = solution.allocate_payment(lines, promotion, coupon)
        eq(got, want, "%s：与 Fraction 对照不一致 lines=%r promotion=%r coupon=%r" % (
            label, [(l.unit_price, l.quantity, l.in_promotion, l.category) for l in lines], promotion, coupon))
        amounts = [l.unit_price * l.quantity for l in lines]
        check(len(got) == len(lines) and all(type(x) is int for x in got), "返回 list[int]，长度等于行数")
        check(all(0 <= g <= a for g, a in zip(got, amounts)), "每一行实付都要在 0 到行金额之间")
        eq(sum(got), sum(amounts) - info["promo"] - info["coupon"], "合计 = 行金额之和 - 活动优惠 - 券扣减")
        in_coupon = info["coupon"] > 0
        untouched = [i for i, l in enumerate(lines)
                     if not (info["promo"] > 0 and l.in_promotion)
                     and not (in_coupon and (coupon.categories is None or l.category in coupon.categories))]
        check(all(got[i] == amounts[i] for i in untouched), "不在任何优惠范围内的行，实付必须等于行金额")
    check(valid >= count // 3, "%s：合法实例太少（%d/%d），随机数据需要调整" % (label, valid, count))
    check(capped >= (50 if count >= 400 else 15), "%s：出现「单行超限、转移」的实例太少（%d），随机数据需要调整" % (label, capped))


# ---------------------------------------------------------------- 题面示例

def test_basic_examples():
    L, P, C = _api()
    eq(solution.allocate_payment(_lines(L, [(1999, 2, True, "A")]), None, None), [3998], "没有优惠")
    trio = _lines(L, [(2500, 1, True, "A"), (1200, 1, False, "B"), (800, 1, True, "A")])
    eq(solution.allocate_payment(trio, P(1000, 200, 2), None), [2196, 1200, 704], "门槛只看参与的行，封顶 2 次")
    eq(solution.allocate_payment(_lines(L, [(1000, 1, True, "A")] * 3), P(500, 1, 5), None), [998, 998, 999],
       "余数 2，金额相同按下标给前两行")
    eq(solution.allocate_payment(_lines(L, [(2, 1, True, "A"), (3, 1, True, "B"), (5, 1, True, "C")]), P(10, 2, 1), None),
       [2, 3, 3], "余数按行金额大小给（给第三行），不是按小数部分大小给（那样会给第二行）")
    eq(solution.allocate_payment(_lines(L, [(3000, 1, False, "A"), (1200, 1, True, "B"), (800, 1, True, "C")]),
                                 P(1000, 100, 5), None), [3000, 1080, 720], "不参与的行不计门槛")
    eq(solution.allocate_payment(_lines(L, [(6000, 1, True, "A"), (4000, 1, True, "B"), (2000, 1, True, "A")]),
                                 None, C(0, 1000, ("A",))), [5250, 4000, 1750], "品类券按行金额 3 : 1 分给 A 品类的两行")
    eq(solution.allocate_payment(_lines(L, [(3333, 1, True, "A"), (3333, 1, True, "B"), (3334, 1, True, "A")]),
                                 P(1000, 100, 10), C(9000, 100, ("A",))), [2951, 3000, 2949], "活动 + 刚好达到门槛的品类券")
    eq(solution.allocate_payment(_lines(L, [(1000, 1, True, "A"), (1000, 1, False, "B"), (300, 1, True, "C")]),
                                 P(500, 100, 10), C(0, 1, None)), [845, 1000, 254], "券的权重是行金额，不是剩余金额")
    eq(solution.allocate_payment(_lines(L, [(1000, 1, True, "A"), (1000, 1, True, "A"), (1000, 1, False, "B")]),
                                 P(2000, 2000, 10), C(0, 300, None)), [0, 0, 700], "被活动减到 0 的行不参与券分摊")
    eq(solution.allocate_payment(_lines(L, [(1000, 1, True, "A"), (1000, 1, False, "B"), (1000, 1, False, "C")]),
                                 P(1000, 900, 1), C(0, 1500, None)), [0, 100, 500],
       "第一行超限只扣 100，多出的 400 按下标先补给第二行")
    eq(solution.allocate_payment(_lines(L, [(1000, 1, True, "A"), (600, 1, False, "B"), (1500, 1, False, "C")]),
                                 P(1000, 900, 1), C(0, 1500, None)), [0, 310, 390],
       "多出的 384 先补给剩余空间大的第三行")
    eq(solution.allocate_payment(_lines(L, [(1000, 1, True, "A"), (3000, 1, False, "B"), (1500, 1, False, "C")]),
                                 P(1000, 900, 1), C(0, 4550, None)), [0, 0, 50],
       "多出的 727：第二行补满 518，剩下的 209 再补给第三行")
    raises(ValueError, solution.allocate_payment, _lines(L, [(3000, 1, True, "A")]), P(1000, 500, 5), C(2000, 100, None))
    raises(ValueError, solution.allocate_payment, _lines(L, [(1000, 1, True, "A"), (1000, 1, True, "B")]), None, C(0, 500, ("C",)))


def test_basic_no_promotion_no_coupon():
    L, P, C = _api()
    eq(solution.allocate_payment(_lines(L, [(123, 1, False, "A")]), None, None), [123], "单行原价")
    eq(solution.allocate_payment(_lines(L, [(0, 5, True, "A"), (2500, 3, False, "B"), (199, 2, True, "C")]), None, None),
       [0, 7500, 398], "行金额 = 单价 × 数量；是否参与活动不影响")


def test_basic_promotion_only():
    L, P, C = _api()
    trio = _lines(L, [(2500, 1, True, "A"), (1200, 1, False, "B"), (800, 1, True, "A")])
    eq(solution.allocate_payment(trio, P(1000, 200, 5), None), [2045, 1200, 655], "满 3 次，余数给金额最大的第一行")
    eq(solution.allocate_payment(trio, P(600, 100, 3), None), [2272, 1200, 728], "满 5 次封顶 3 次")
    eq(solution.allocate_payment(_lines(L, [(100, 1, True, "A"), (200, 1, True, "B"), (300, 1, True, "C"), (400, 1, True, "D")]),
                                 P(1000, 333, 1), None), [67, 134, 200, 266],
       "余数 2：先给金额最大的第四行，再给第三行")
    eq(solution.allocate_payment(_lines(L, [(12345, 1, False, "A"), (54321, 1, True, "B"), (999, 2, True, "C")]),
                                 P(10000, 1999, 3), None), [12345, 48536, 1786],
       "只有后两行参与：门槛 56319，满 5 次封顶 3 次，共减 5997；54321 分摊 5785、1998 分摊 212")


def test_basic_coupon_only():
    L, P, C = _api()
    trio = _lines(L, [(6000, 1, False, "A"), (4000, 1, False, "B"), (2000, 1, False, "A")])
    eq(solution.allocate_payment(trio, None, C(0, 1000, ("A",))), [5250, 4000, 1750], "品类券")
    eq(solution.allocate_payment(trio, None, C(0, 1000, None)), [5499, 3667, 1834],
       "全场券：基础值 500 / 333 / 166，余数 1 给金额最大的第一行")
    eq(solution.allocate_payment(_lines(L, [(3000, 1, False, "A")]), None, C(3000, 1, None)), [2999], "刚好达到门槛")
    eq(solution.allocate_payment(_lines(L, [(7, 1, False, "A"), (11, 1, False, "A"), (13, 1, False, "A")]), None, C(0, 10, None)),
       [5, 8, 8], "基础值 2 / 3 / 4，余数 1 给金额最大的第三行")
    eq(solution.allocate_payment(_lines(L, [(1, 1, False, "A")] * 3), None, C(0, 2, None)), [0, 0, 1], "余数 2 按下标给前两行")
    eq(solution.allocate_payment(_lines(L, [(9999999999999999, 1, False, "A")] * 3), None, C(0, 2, None)),
       [9999999999999998, 9999999999999998, 9999999999999999], "超过 2^53 的金额同样按下标给前两行")
    eq(solution.allocate_payment(_lines(L, [(0, 2, True, "A"), (100, 1, True, "A")]), None, C(0, 50, None)), [0, 50],
       "单价 0 的行分不到券")


def test_basic_promotion_and_coupon():
    L, P, C = _api()
    trio = _lines(L, [(2500, 1, True, "A"), (1200, 1, False, "B"), (800, 1, True, "A")])
    eq(solution.allocate_payment(trio, P(1000, 200, 2), C(3000, 333, None)), [2010, 1112, 645],
       "活动后 2196 / 1200 / 704；券 333 按行金额 2500 : 1200 : 800 分成 185 + 88 + 59，余数 1 给第一行")
    eq(solution.allocate_payment(_lines(L, [(100, 1, True, "A"), (200, 1, True, "B"), (300, 1, True, "C"), (400, 1, True, "D")]),
                                 P(1000, 333, 1), C(0, 111, ("A", "C"))), [40, 134, 116, 266],
       "活动后 67 / 134 / 200 / 266；券 111 按行金额 100 : 300 分给第一、三行：27 + 84")
    eq(solution.allocate_payment(_lines(L, [(12345, 1, False, "A"), (54321, 1, True, "B"), (999, 2, True, "C")]),
                                 P(10000, 1999, 3), C(50000, 40000, ("B", "C"))), [12345, 9955, 367],
       "活动后 12345 / 48536 / 1786；券 40000 只分给 B、C 两行")


def test_basic_returns_list_of_int():
    L, P, C = _api()
    got = solution.allocate_payment(_lines(L, [(100, 1, True, "A"), (200, 2, False, "B")]), P(50, 10, 3), C(0, 7, None))
    check(type(got) is list, "返回值必须是 list")
    check(all(type(x) is int for x in got), "每个实付金额必须是 int（不能是 float / bool）")
    eq(got, [79, 394], "只有第一行参与活动：100 分满 2 次，减 20；券 7 分按行金额 100 : 400 分摊成 1 + 6")


def test_edge_promotion_threshold_counts_participating_lines_only():
    L, P, C = _api()
    eq(solution.allocate_payment(_lines(L, [(3000, 1, False, "A"), (800, 1, True, "B")]), P(1000, 100, 5), None),
       [3000, 800], "不参与的 3000 不能算进门槛：参与的只有 800，一次都不满")
    eq(solution.allocate_payment(_lines(L, [(3000, 1, False, "A"), (1200, 1, True, "B"), (800, 1, True, "C")]),
                                 P(1000, 100, 5), None), [3000, 1080, 720], "参与的 2000 分满 2 次；按 3:2 分摊正好整除")
    eq(solution.allocate_payment(_lines(L, [(500, 1, False, "A"), (300, 1, False, "B")]), P(100, 50, 3), None), [500, 300],
       "没有行参与活动：优惠为 0")


def test_edge_promotion_cap_and_exact_threshold():
    L, P, C = _api()
    trio = _lines(L, [(1000, 1, True, "A")] * 3)
    eq(solution.allocate_payment(trio, P(500, 1, 2), None), [999, 999, 1000], "3000 分够满 6 次，封顶 2 次：只减 2，余数按下标给第一行")
    eq(solution.allocate_payment(trio, P(500, 1, 5), None), [998, 998, 999], "封顶 5 次：减 5")
    eq(solution.allocate_payment(trio, P(1000, 1000, 10), None), [0, 0, 0], "每满 1000 减 1000：参与行全部免单")
    eq(solution.allocate_payment(_lines(L, [(999, 1, True, "A")]), P(1000, 100, 1), None), [999], "差 1 分不够满一次")
    eq(solution.allocate_payment(_lines(L, [(2500, 1, True, "A"), (1200, 1, False, "B"), (800, 1, True, "A")]),
                                 P(3300, 3300, 100), None), [0, 1200, 0], "门槛 3300 = 参与行金额之和，恰好满一次")


def test_edge_promotion_remainder_order():
    L, P, C = _api()
    eq(solution.allocate_payment(_lines(L, [(500, 1, True, "A"), (200, 1, True, "A"), (200, 1, True, "A"), (100, 1, True, "A")]),
                                 P(1000, 1, 1), None), [499, 200, 200, 100], "余数给行金额最大的行")
    eq(solution.allocate_payment(_lines(L, [(100, 1, True, "A"), (900, 1, True, "A")]), P(1000, 1, 1), None), [100, 899],
       "余数给金额大的第二行")
    eq(solution.allocate_payment(_lines(L, [(100, 1, True, "A"), (300, 1, True, "B"), (300, 1, True, "C"), (300, 1, True, "D"),
                                            (200, 1, True, "E")]), P(600, 1, 2), None), [100, 299, 299, 300, 200],
       "余数 2 落在三个金额相同的行里：按下标给第 2、3 行")
    eq(solution.allocate_payment(_lines(L, [(0, 3, True, "A"), (700, 1, True, "B"), (300, 1, True, "C")]), P(500, 100, 5), None),
       [0, 560, 240], "行金额为 0 的行分不到优惠：200 分按 7 : 3 分给 700 和 300")


def test_edge_coupon_threshold_uses_post_promotion_total():
    L, P, C = _api()
    raises(ValueError, solution.allocate_payment, _lines(L, [(3000, 1, True, "A")]), P(1000, 500, 5), C(2000, 100, None))
    eq(solution.allocate_payment(_lines(L, [(3000, 1, True, "A")]), P(1000, 500, 5), C(1500, 100, None)), [1400],
       "原价 3000，活动后 1500 刚好达到门槛")
    trio = _lines(L, [(2500, 1, True, "A"), (1200, 1, False, "B"), (800, 1, True, "A")])
    raises(ValueError, solution.allocate_payment, trio, P(1000, 200, 2), C(4101, 100, None))
    eq(solution.allocate_payment(trio, P(1000, 200, 2), C(4100, 4100, None)), [0, 0, 0],
       "活动后应付 4100（含不参与活动的 1200），刚好达到门槛；面额 4100 把订单扣到 0")


def test_edge_coupon_scope_and_not_applicable():
    L, P, C = _api()
    trio = _lines(L, [(6000, 1, True, "A"), (4000, 1, True, "B"), (2000, 1, True, "A")])
    eq(solution.allocate_payment(trio, None, C(0, 1000, ("A", "A"))), [5250, 4000, 1750], "品类重复出现没有影响")
    raises(ValueError, solution.allocate_payment, trio, None, C(0, 1000, ("Z",)))
    raises(ValueError, solution.allocate_payment, trio, None, C(0, 1000, ()))
    raises(ValueError, solution.allocate_payment, _lines(L, [(1000, 1, True, "A")] * 3), P(1000, 1000, 10), C(0, 500, ("A",)))
    with_promo = _lines(L, [(2500, 1, True, "A"), (1200, 1, False, "B"), (800, 1, True, "A")])
    eq(solution.allocate_payment(with_promo, P(1000, 200, 2), C(3000, 333, ("B", "A"))), [2010, 1112, 645],
       "品类元组的顺序没有影响")
    eq(solution.allocate_payment(with_promo, P(1000, 200, 2), C(3000, 100, ("B",))), [2196, 1100, 704],
       "券只适用于 B：不参与活动的那一行单独承担")


def test_edge_coupon_weights_are_line_amounts():
    L, P, C = _api()
    eq(solution.allocate_payment(_lines(L, [(1000, 1, True, "A"), (1000, 1, False, "B"), (300, 1, True, "C")]),
                                 P(500, 100, 10), C(0, 1, None)), [845, 1000, 254],
       "活动后剩余 846 / 1000 / 254，但券的权重是行金额 1000 / 1000 / 300：余数 1 在两个 1000 之间按下标给第一行")
    eq(solution.allocate_payment(_lines(L, [(1000, 1, True, "A"), (1000, 1, False, "B"), (300, 1, True, "C")]),
                                 P(500, 100, 10), C(0, 300, None)), [715, 870, 215],
       "券 300 按行金额 1000 : 1000 : 300 分成 131 + 130 + 39（按剩余金额分会是 123 + 145 + 32）")
    eq(solution.allocate_payment(_lines(L, [(300, 1, True, "A"), (700, 1, True, "B"), (1000, 1, False, "C")]),
                                 P(1000, 500, 1), C(0, 300, None)), [105, 245, 850],
       "活动后剩余 150 / 350 / 1000；券 300 的权重是行金额 300 : 700 : 1000（45 + 105 + 150），不是剩余金额（30 + 70 + 200）")
    eq(solution.allocate_payment(_lines(L, [(300, 1, True, "A"), (700, 1, False, "B")]), P(300, 300, 5), C(0, 300, None)),
       [0, 400], "第一行已被活动减到 0，不参与券分摊：300 全给第二行")
    eq(solution.allocate_payment(_lines(L, [(1000, 1, False, "A"), (1001, 1, False, "B"), (10, 1, True, "C")]),
                                 P(10, 10, 1), C(0, 100, None)), [951, 950, 0],
       "第三行被活动减到 0，不参与券分摊：100 分只在权重 1000 : 1001 之间分（49 + 51），不是 1000 : 1001 : 10（49 + 49）")


def test_edge_coupon_cap_and_transfer():
    L, P, C = _api()
    eq(solution.allocate_payment(_lines(L, [(1000, 1, True, "A"), (1000, 1, False, "B"), (1000, 1, False, "C")]),
                                 P(1000, 900, 1), C(0, 1500, None)), [0, 100, 500], "多出的部分在两个剩余空间相同的行之间按下标先给第二行")
    eq(solution.allocate_payment(_lines(L, [(1000, 1, True, "A"), (1000, 1, False, "B"), (1000, 1, False, "C")]),
                                 P(1000, 900, 1), C(0, 1500, ("A", "B"))), [0, 0, 1000],
       "券只适用于前两行：C = min(1500, 1100) = 1100；第一步各 550，第一行超限只扣 100，多出的 450 全给第二行")
    eq(solution.allocate_payment(_lines(L, [(1000, 1, True, "A"), (1000, 1, True, "A"), (2000, 1, False, "C")]),
                                 P(500, 450, 4), C(0, 2000, None)), [0, 0, 200],
       "活动减 1800 后剩余 100 / 100 / 2000；第一步 500 / 500 / 1000，前两行都超限；多出的 800 全给第三行")
    eq(solution.allocate_payment(_lines(L, [(1000, 1, True, "A"), (1000, 1, True, "A"), (1000, 1, False, "B")]),
                                 P(2000, 2000, 10), C(0, 1, None)), [0, 0, 999], "前两行剩余 0：1 分直接给第三行，不能出现负数")
    eq(solution.allocate_payment(_lines(L, [(1000, 1, True, "A"), (1000, 1, True, "A"), (1000, 1, False, "B")]),
                                 P(2000, 2000, 10), C(0, 5000, None)), [0, 0, 0], "面额 5000 超过剩余金额之和 1000：只扣到 0")
    eq(solution.allocate_payment(_lines(L, [(700, 1, True, "A"), (300, 1, True, "A")]), P(1000, 900, 1), C(0, 300, None)),
       [0, 0], "活动减 900 后剩余 100 / 0；券 300 的 C = 100，全给第一行")
    eq(solution.allocate_payment(_lines(L, [(999, 1, True, "A"), (1, 1, True, "A")]), P(500, 250, 5), C(0, 600, None)),
       [0, 0], "第一步 500 / 0：第一行超限只扣 499，多出的 1 分给第二行")
    eq(solution.allocate_payment(_lines(L, [(2 ** 53, 1, True, "A"), (2 ** 53, 1, False, "B")]), P(2 ** 54, 2 ** 53, 1),
                                 C(0, 2 ** 54, None)), [0, 0], "大金额：活动后 2^53 / 2^53，券 2^54 正好扣完")


def test_edge_invalid_inputs():
    L, P, C = _api()
    raises(ValueError, solution.allocate_payment, [], None, None)
    raises(ValueError, solution.allocate_payment, _lines(L, [(-1, 1, True, "A")]), None, None)
    raises(ValueError, solution.allocate_payment, _lines(L, [(100, 0, True, "A")]), None, None)
    raises(ValueError, solution.allocate_payment, _lines(L, [(100, -3, True, "A")]), None, None)
    one = _lines(L, [(100, 1, True, "A")])
    raises(ValueError, solution.allocate_payment, one, P(0, 0, 1), None)
    raises(ValueError, solution.allocate_payment, one, P(1000, 0, 1), None)
    raises(ValueError, solution.allocate_payment, one, P(1000, 100, 0), None)
    raises(ValueError, solution.allocate_payment, one, P(1000, 1001, 1), None)
    raises(ValueError, solution.allocate_payment, _lines(L, [(100, 1, False, "A")]), P(0, 10, 1), None)
    raises(ValueError, solution.allocate_payment, one, None, C(-1, 100, None))
    raises(ValueError, solution.allocate_payment, one, None, C(0, 0, None))
    not_raises(solution.allocate_payment, _lines(L, [(500, 1, False, "A")]), P(100, 100, 1), C(0, 1, None))


def test_edge_large_amounts_integer_only():
    L, P, C = _api()
    big = _lines(L, [(123456789012345, 1000, True, "A"), (987654321098765, 100, True, "B"), (5555555555555555, 1, False, "C")])
    eq(solution.allocate_payment(big, P(10 ** 15, 333333333333333, 3), C(10 ** 16, 7777777777777777, None)),
       [118685635765088912, 94948509477289904, 5365853657620463], "行金额超过 2^53：全程整数")
    eq(solution.allocate_payment(big, P(10 ** 15, 333333333333333, 3), C(10 ** 16, 7777777777777777, ("B",))),
       [122901233459039446, 90543209885404278, 5555555555555555], "同上，券只适用于 B")
    eq(solution.allocate_payment(_lines(L, [(1, 1, True, "A"), (2 ** 52, 1, True, "A")]),
                                 P(2 ** 52 + 1, 2 ** 52, 1), None), [1, 0], "2^52 的优惠：基础值 0 和 2^52 - 1，余数给第二行")
    two = _lines(L, [(2 ** 53, 1, True, "A"), (2 ** 53, 1, True, "B")])
    eq(solution.allocate_payment(two, P(2 ** 54, 2 ** 54 - 1, 1), None), [0, 1],
       "减 2^54 - 1：每行基础值 2^53 - 1（经过 float 会变成 2^53），余数 1 给第一行")


def test_edge_random_matches_fraction_oracle():
    L, P, C = _api()
    _expect(random.Random(20261126), L, P, C, False, 1000, "小金额随机")


def test_edge_random_large_matches_fraction_oracle():
    L, P, C = _api()
    _expect(random.Random(20261127), L, P, C, True, 300, "超大金额随机")


def test_perf_many_lines_equal_amounts():
    L, P, C = _api()
    n = 20000
    lines = [L("L%d" % i, 100, 1, True, "A") for i in range(n)]
    eq(solution.allocate_payment(lines, P(1000000, 999999, 1), None), [50] * (n - 1) + [51],
       "20000 行各 100 分：每行基础值 49，余数 19999 按下标发给前 19999 行")


def test_perf_many_lines_with_coupon():
    L, P, C = _api()
    n = 20000
    lines = [L("L%d" % i, 100, 1, True, "A") for i in range(n)]
    got = solution.allocate_payment(lines, P(1000000, 999999, 1), C(0, 123457, None))
    eq(got, [43] * 3457 + [44] * (n - 3457 - 1) + [45],
       "活动后前 19999 行各 50、最后一行 51；券 123457：每行基础值 6，余数 3457 按下标给前 3457 行")
    eq(sum(got), 20000 * 100 - 999999 - 123457, "合计守恒")


def test_perf_many_lines_with_transfer():
    L, P, C = _api()
    n = 20000
    lines = [L("L%d" % i, 100, 1, i % 2 == 0, "A") for i in range(n)]
    got = solution.allocate_payment(lines, P(100, 100, 5000), C(0, 1200000, None))
    eq(got, [0 if (i % 2 == 0 or i < 5001) else 40 for i in range(n)],
       "偶数行参与活动（封顶 5000 次，各减 50），奇数行不参与；券 1200000：第一步每行 60，偶数行超限只扣 50；"
       "多出的 100000 在 10000 个奇数行（剩余空间各 40）里按下标补给前 2500 行")
    eq(sum(got), 300000, "合计守恒")
