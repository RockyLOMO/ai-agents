import random

from harness import check, eq, raises

import solution

# ---------------------------------------------------------------- 重构前的原始实现（原样抄自 starter.py，只给函数名加了下划线前缀），作为回归对照

REMOTE_PROVINCES = ["XZ", "XJ", "QH", "GS", "NM", "HI"]


def _calc_order_fee_original(order):
    """计算一笔订单的运费和支付手续费（单位：分）。

    order 是一个 dict：
      items         商品行列表，每行 {"price": 单价（分）, "qty": 件数, "weight_g": 单件重量（克）,
                                 "category": 品类, "cold_chain": 是否冷链}
      province      收货省份代码
      member_level  会员等级：0 普通、1 银卡、2 金卡
      pay_channel   支付渠道：WECHAT / ALIPAY / UNIONPAY / COD（货到付款）
    返回 {"goods_amount": 商品金额, "freight": 运费, "handling_fee": 支付手续费, "total": 应付总额}，都是 int 分。
    """
    goods = 0
    weight = 0
    cold = 0
    for it in order["items"]:
        if it["qty"] <= 0:
            raise ValueError("件数必须大于 0")
        if it["price"] < 0:
            raise ValueError("单价不能为负")
        goods = goods + it["price"] * it["qty"]
        weight = weight + it["weight_g"] * it["qty"]
        if it["cold_chain"] == True:
            cold = 1
    remote = 0
    if order["province"] in REMOTE_PROVINCES:
        remote = 1
    level = order["member_level"]

    # ---------------- 运费 ----------------
    if remote == 1:
        freight = 800
        if weight > 1000:
            freight = freight + ((weight - 1000 + 499) // 500) * 200
        freight = freight + 1200
        if cold == 1:
            freight = freight + 600
        if level == 2:
            # 金卡：免基础运费和续重费
            freight = freight - 800
            if weight > 1000:
                freight = freight - ((weight - 1000 + 499) // 500) * 200
        else:
            if level == 1:
                # 银卡：基础运费和续重费减半
                base = 800
                if weight > 1000:
                    base = base + ((weight - 1000 + 499) // 500) * 200
                freight = freight - (base // 2)
    else:
        if goods >= 9900:
            freight = 0
        else:
            freight = 800
            if weight > 1000:
                freight = freight + ((weight - 1000) // 500 + 1) * 200
        if cold == 1:
            freight = freight + 600
        if level == 2:
            if goods < 9900:
                freight = freight - 800
                if weight > 1000:
                    freight = freight - ((weight - 1000) // 500 + 1) * 200
        else:
            if level == 1 and goods < 9900:
                base = 800
                if weight > 1000:
                    base = base + ((weight - 1000) // 500 + 1) * 200
                freight = freight - (base // 2)

    # ---------------- 手续费 ----------------
    channel = order["pay_channel"]
    if channel == "COD":
        handling = 300 + (goods + freight) * 10 // 1000
    else:
        if channel == "WECHAT":
            handling = (goods + freight) * 6 // 1000
            if handling > 2500:
                handling = 2500
            if handling < 1 and goods + freight > 0:
                handling = 1
        else:
            if channel == "ALIPAY":
                handling = (goods + freight) * 55 // 10000
                if handling > 2500:
                    handling = 2500
                if handling < 1 and goods + freight > 0:
                    handling = 1
            else:
                if channel == "UNIONPAY":
                    handling = (goods + freight) * 5 // 1000
                    if handling > 2500:
                        handling = 2500
                    if handling < 1 and goods + freight > 0:
                        handling = 1
                else:
                    raise ValueError("不支持的支付渠道：" + str(channel))
    total = goods + freight + handling
    result = {}
    result["goods_amount"] = goods
    result["freight"] = freight
    result["handling_fee"] = handling
    result["total"] = total
    return result

# ---------------------------------------------------------------- 造订单的小工具

PROVINCES = ["GD", "BJ", "SH", "XZ", "XJ", "QH", "GS", "NM", "HI"]
CHANNELS = ["WECHAT", "ALIPAY", "UNIONPAY", "COD"]


def _item(price, qty=1, weight_g=500, cold_chain=False, category="DRUG"):
    return {"price": price, "qty": qty, "weight_g": weight_g, "category": category, "cold_chain": cold_chain}


def _order(items, province="GD", member_level=0, pay_channel="WECHAT"):
    return {"items": items, "province": province, "member_level": member_level, "pay_channel": pay_channel}


def _same(order, label):
    """重构后的结果必须与重构前的原始实现完全一致（类型也要一致）。"""
    want = _calc_order_fee_original(order)
    got = solution.calc_order_fee(order)
    eq(got, want, label)
    check(type(got) is dict and sorted(got) == ["freight", "goods_amount", "handling_fee", "total"], "返回固定 4 个键的 dict")
    check(all(type(v) is int for v in got.values()), "每个值都是 int（不能是 float / bool）")


def _both_raise(order, label):
    raises(ValueError, _calc_order_fee_original, order)
    raises(ValueError, solution.calc_order_fee, order)


# ---------------------------------------------------------------- 手写的典型用例（期望值由原始实现跑出来）

def test_basic_examples():
    basic = _order([_item(2990, 2, 600), _item(1500, 1, 200)])
    eq(solution.calc_order_fee(basic), {"goods_amount": 7480, "freight": 1000, "handling_fee": 50, "total": 8530},
       "普通会员、广东、微信：74.8 元不满 99 元，运费 8 元 + 续重 1 段 2 元；手续费 8480 × 6‰")
    eq(solution.calc_order_fee(_order([_item(4999, 2, 1000)])),
       {"goods_amount": 9998, "freight": 0, "handling_fee": 59, "total": 10057}, "满 99 元免运费（超重也不加钱）")
    eq(solution.calc_order_fee(_order([_item(2990, 2, 600), _item(1500, 1, 200)], province="XZ")),
       {"goods_amount": 7480, "freight": 2200, "handling_fee": 58, "total": 9738}, "偏远地区：8 元 + 续重 2 元 + 加收 12 元")
    eq(solution.calc_order_fee(_order([_item(2990, 2, 600, cold_chain=True), _item(1500, 1, 200)])),
       {"goods_amount": 7480, "freight": 1600, "handling_fee": 54, "total": 9134}, "冷链费 6 元")
    eq(solution.calc_order_fee(_order([_item(2990, 2, 600), _item(1500, 1, 200)], member_level=1)),
       {"goods_amount": 7480, "freight": 500, "handling_fee": 47, "total": 8027}, "银卡：运费减半")
    eq(solution.calc_order_fee(_order([_item(2990, 2, 600), _item(1500, 1, 200)], member_level=2)),
       {"goods_amount": 7480, "freight": 0, "handling_fee": 44, "total": 7524}, "金卡：免运费")


def test_basic_overweight_fee():
    weights = [0, 500, 999, 1000, 1001, 1499, 1500, 1501, 1999, 2000, 2001, 2499, 2500, 3000, 3499, 4000, 5000]
    for province in ("GD", "XZ"):
        for weight in weights:
            for level in (0, 1, 2):
                order = _order([_item(3000, 1, weight)], province=province, member_level=level)
                _same(order, "单件重量 %d 克，%s，会员等级 %d" % (weight, province, level))
    # 两处原始实现本来就不一样：重量正好是整段（1500、2000 …）时，非偏远地区比偏远地区多算一段续重
    eq(solution.calc_order_fee(_order([_item(3000, 1, 1500)]))["freight"], 1200, "非偏远：1500 克算 2 段续重")
    eq(solution.calc_order_fee(_order([_item(3000, 1, 1500)], province="XZ"))["freight"], 2200, "偏远：1500 克算 1 段续重，再加 12 元")
    eq(solution.calc_order_fee(_order([_item(3000, 1, 1501)]))["freight"], 1200, "非偏远：1501 克算 2 段续重")
    eq(solution.calc_order_fee(_order([_item(3000, 1, 1501)], province="XZ"))["freight"], 2400, "偏远：1501 克算 2 段续重")
    eq(solution.calc_order_fee(_order([_item(3000, 1, 1000)]))["freight"], 800, "正好 1000 克不算超重")
    eq(solution.calc_order_fee(_order([_item(3000, 1, 1000, cold_chain=True), _item(1, 2, 1)]))["freight"], 1600,
       "总重量 1002 克超重：非偏远 1 段，加冷链费")


def test_basic_member_levels():
    orders = [_order([_item(3000, 1, 1500)]),                                   # 不满 99 元
              _order([_item(4999, 2, 1500)]),                                   # 满 99 元且超重
              _order([_item(3000, 1, 1500, cold_chain=True)]),
              _order([_item(3000, 1, 1500)], province="NM"),
              _order([_item(3000, 1, 1500, cold_chain=True)], province="HI"),
              _order([_item(4999, 2, 1500, cold_chain=True)], province="QH")]
    for order in orders:
        for level in (0, 1, 2):
            order["member_level"] = level
            _same(order, "会员等级 %d：%r" % (level, order))
    eq(solution.calc_order_fee(_order([_item(3000, 1, 1500, cold_chain=True)], province="XZ", member_level=2))["freight"], 1800,
       "金卡 + 偏远 + 冷链：只剩偏远加收 12 元和冷链费 6 元")
    eq(solution.calc_order_fee(_order([_item(4999, 2, 1500, cold_chain=True)], member_level=1))["freight"], 600,
       "银卡 + 已满免：只剩冷链费")
    eq(solution.calc_order_fee(_order([_item(3000, 1, 1500)], member_level=1))["freight"], 600, "银卡：(8 元 + 2 段 × 2 元) 减半 = 6 元")
    eq(solution.calc_order_fee(_order([_item(3000, 1, 1500)], province="NM", member_level=1))["freight"], 1700,
       "银卡 + 偏远：偏远 1500 克只算 1 段，(8 元 + 2 元) 减半 = 5 元，再加偏远加收 12 元")


def test_basic_handling_fee_channels():
    small = _order([_item(3000, 1, 500)], pay_channel="WECHAT")
    for channel, fee in [("WECHAT", 22), ("ALIPAY", 20), ("UNIONPAY", 19), ("COD", 338)]:
        small["pay_channel"] = channel
        got = solution.calc_order_fee(small)
        eq(got["handling_fee"], fee, "%s：基数 3800" % channel)
        _same(small, channel)
    big = _order([_item(499999, 2, 500)], pay_channel="ALIPAY")                  # 商品 999998 分，满免
    for channel in ("WECHAT", "ALIPAY", "UNIONPAY"):
        big["pay_channel"] = channel
        eq(solution.calc_order_fee(big)["handling_fee"], 2500, "%s：手续费封顶 25 元" % channel)
    big["pay_channel"] = "COD"
    eq(solution.calc_order_fee(big)["handling_fee"], 300 + 999998 * 10 // 1000, "货到付款不封顶：固定 3 元 + 1‰")
    eq(solution.calc_order_fee(_order([_item(100, 1, 500)], member_level=2))["handling_fee"], 1, "金卡免运费后基数只有 100 分：至少收 1 分")
    eq(solution.calc_order_fee(_order([_item(0, 1, 500)], member_level=2))["handling_fee"], 0, "基数为 0 时不收最低手续费")
    eq(solution.calc_order_fee(_order([_item(9900, 1, 500)]))["handling_fee"], 59, "刚好满免：基数 9900 × 6‰")


def test_edge_free_shipping_boundary():
    for goods in (9898, 9899, 9900, 9901, 9902):
        for level in (0, 1, 2):
            for weight in (1000, 1500, 2500):
                for cold in (False, True):
                    order = _order([_item(goods // 2, 1, weight), _item(goods - goods // 2, 1, 0, cold_chain=cold)],
                                   member_level=level)
                    _same(order, "商品金额 %d，重量 %d，会员 %d，冷链 %s" % (goods, weight, level, cold))
    eq(solution.calc_order_fee(_order([_item(9899, 1, 500)]))["freight"], 800, "差 1 分不免运费")
    eq(solution.calc_order_fee(_order([_item(9900, 1, 500)]))["freight"], 0, "刚好满 99 元")
    eq(solution.calc_order_fee(_order([_item(9899, 1, 500)], province="GS"))["freight"], 2000, "偏远地区不满 99 元：8 元 + 12 元")
    eq(solution.calc_order_fee(_order([_item(9900, 1, 500)], province="GS"))["freight"], 2000, "偏远地区满 99 元也不免")
    eq(solution.calc_order_fee(_order([_item(4950, 2, 500)]))["freight"], 0, "两行合计刚好 99 元也算满")


def test_edge_validation():
    for bad in [_order([_item(100, 0)]), _order([_item(100, -1)]), _order([_item(-1, 1)]),
                _order([_item(100), _item(200, 2), _item(300, 0)]), _order([_item(100)], pay_channel="PAYPAL"),
                _order([_item(100)], pay_channel="wechat"), _order([], pay_channel="")]:
        _both_raise(bad, repr(bad))
    _same(_order([]), "没有商品行也算得出来：照样收 8 元运费")
    _same(_order([_item(0, 3, 0)]), "赠品")


def test_edge_multi_item_matrix():
    item_sets = [[_item(1000, 3, 334), _item(2000, 1, 3)], [_item(500, 2, 250)] * 3, [_item(9900, 1, 1000), _item(0, 10, 50)],
                 [_item(3300, 3, 500, cold_chain=True), _item(0, 1, 0)], [_item(1, 1, 1001)], [_item(1, 2, 500)],
                 [_item(1, 1, 250), _item(1, 1, 250, cold_chain=True)], [_item(4950, 2, 1000)], [_item(3300, 1, 500)] * 3]
    for items in item_sets:
        for province in ("GD", "XJ"):
            for level in (0, 1, 2):
                for channel in CHANNELS:
                    order = _order(items, province=province, member_level=level, pay_channel=channel)
                    _same(order, repr(order))


def _rand_order(rng, big):
    prices = [0, 1, 50, 99, 100, 333, 1000, 3299, 3300, 3301, 4949, 4950, 4951, 5000, 9899, 9900, 9901]
    if big:
        prices += [rng.randint(10 ** 5, 10 ** 7) for _ in range(8)]
    tiny = (not big) and rng.random() < 0.15          # 小额订单：金卡免运费后基数很小，会触发「至少 1 分」
    if tiny:
        prices = [0, 1, 5, 10, 33, 50, 60, 80, 100]
    weights = [0, 1, 250, 333, 499, 500, 501, 999, 1000, 1001, 1499, 1500, 1501, 1999, 2000, 2001, 2499, 2500, 3000, 3500]
    n = rng.randint(0, 4)
    items = [_item(rng.choice(prices), rng.randint(1, 3), rng.choice(weights), rng.random() < 0.3,
                   rng.choice(["DRUG", "DEVICE", "FOOD"])) for _ in range(n)]
    level = 2 if tiny and rng.random() < 0.6 else rng.randint(0, 2)
    province = "GD" if level == 2 and rng.random() < 0.7 else rng.choice(PROVINCES)
    return _order(items, province, level, rng.choice(CHANNELS))


def _features(order):
    """这份订单触发了哪些分支（用来确认随机数据覆盖到位）。"""
    goods = sum(it["price"] * it["qty"] for it in order["items"])
    weight = sum(it["weight_g"] * it["qty"] for it in order["items"])
    remote = order["province"] in REMOTE_PROVINCES
    want = _calc_order_fee_original(order)
    return {"不满99": goods < 9900, "满99免运费": goods >= 9900 and not remote, "偏远": remote, "超重": weight > 1000,
            "整段超重": weight > 1000 and (weight - 1000) % 500 == 0,
            "银卡": order["member_level"] == 1, "金卡": order["member_level"] == 2,
            "冷链": any(it["cold_chain"] for it in order["items"]), "货到付款": order["pay_channel"] == "COD",
            "手续费封顶": order["pay_channel"] != "COD" and want["handling_fee"] == 2500,
            "最低手续费": order["pay_channel"] != "COD" and want["handling_fee"] == 1 and goods + want["freight"] > 0}


def test_edge_random_regression():
    """固定种子的随机订单（取值故意往边界上靠）：结果必须与原始实现逐项相同。"""
    rng = random.Random(20261126)
    hits = {}
    for i in range(1000):
        order = _rand_order(rng, big=(i % 5 == 4))
        _same(order, repr(order))
        for name, on in _features(order).items():
            hits[name] = hits.get(name, 0) + on
    check(hits and all(count >= 15 for count in hits.values()), "随机数据要把每个分支都覆盖到：%r" % hits)
