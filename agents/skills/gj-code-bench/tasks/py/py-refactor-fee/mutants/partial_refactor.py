# 错误答案（校准用）：运费部分拆开了，手续费还是一大段嵌套 if/else，魔数和重复块都还在。
REMOTE_PROVINCES = ("XZ", "XJ", "QH", "GS", "NM", "HI")

FEN_PER_YUAN = 100
FREE_SHIPPING_THRESHOLD = 99 * FEN_PER_YUAN     # 满 99 元：免基础运费和续重费（偏远地区除外）
BASE_FREIGHT = 8 * FEN_PER_YUAN
OVERWEIGHT_STEP_FEE = 2 * FEN_PER_YUAN          # 每超重一段加收
REMOTE_SURCHARGE = 12 * FEN_PER_YUAN            # 偏远地区加收，不参与满免和会员折扣
COLD_CHAIN_FEE = 6 * FEN_PER_YUAN                # 冷链费，不参与满免和会员折扣
COD_FIXED_FEE = 3 * FEN_PER_YUAN                 # 货到付款固定手续费
HANDLING_FEE_CAP = 25 * FEN_PER_YUAN             # 线上支付的手续费封顶
MIN_HANDLING_FEE = 1                             # 线上支付：基数大于 0 时至少收 1 分

FIRST_WEIGHT_G = 1000                            # 首重
OVERWEIGHT_STEP_G = 500                          # 每续重一段的重量
SILVER_MEMBER = 1
GOLD_MEMBER = 2
PER_MILLE = 1000
PER_TEN_THOUSAND = 10000
# 线上支付渠道 → (费率分子, 费率分母)，手续费 = 基数 × 分子 // 分母
CHANNEL_RATES = {"WECHAT": (6, PER_MILLE), "ALIPAY": (55, PER_TEN_THOUSAND), "UNIONPAY": (5, PER_MILLE)}
COD_RATE = (10, PER_MILLE)


def _check_item(item):
    if item["qty"] <= 0:
        raise ValueError("件数必须大于 0")
    if item["price"] < 0:
        raise ValueError("单价不能为负")


def _order_facts(items):
    """汇总商品行：(商品金额（分）, 总重量（克）, 是否含冷链)。"""
    goods = weight = 0
    cold = False
    for item in items:
        _check_item(item)
        goods += item["price"] * item["qty"]
        weight += item["weight_g"] * item["qty"]
        cold = cold or item["cold_chain"] is True
    return goods, weight, cold


def _overweight_units(weight_g, remote):
    """超重段数。注意偏远地区和非偏远地区的算法原来就不一样：重量正好是整段时非偏远会多算一段，保持不变。"""
    if weight_g <= FIRST_WEIGHT_G:
        return 0
    if remote:
        return (weight_g - FIRST_WEIGHT_G + OVERWEIGHT_STEP_G - 1) // OVERWEIGHT_STEP_G
    return (weight_g - FIRST_WEIGHT_G) // OVERWEIGHT_STEP_G + 1


def _shipping_fee(goods, weight_g, remote):
    """基础运费 + 续重费（不含偏远加收和冷链费）。非偏远地区满 99 元免收。"""
    if not remote and goods >= FREE_SHIPPING_THRESHOLD:
        return 0
    return BASE_FREIGHT + _overweight_units(weight_g, remote) * OVERWEIGHT_STEP_FEE


def _freight(goods, weight_g, remote, member_level, cold):
    shipping = _shipping_fee(goods, weight_g, remote)
    if member_level == GOLD_MEMBER:
        shipping -= shipping                      # 金卡：基础运费和续重费全免
    elif member_level == SILVER_MEMBER:
        shipping -= shipping // 2                 # 银卡：基础运费和续重费减半
    return shipping + (REMOTE_SURCHARGE if remote else 0) + (COLD_CHAIN_FEE if cold else 0)


def calc_order_fee(order):
    """计算一笔订单的运费和支付手续费（单位：分）。

    order 是一个 dict：
      items         商品行列表，每行 {"price": 单价（分）, "qty": 件数, "weight_g": 单件重量（克）,
                                 "category": 品类, "cold_chain": 是否冷链}
      province      收货省份代码
      member_level  会员等级：0 普通、1 银卡、2 金卡
      pay_channel   支付渠道：WECHAT / ALIPAY / UNIONPAY / COD（货到付款）
    返回 {"goods_amount": 商品金额, "freight": 运费, "handling_fee": 支付手续费, "total": 应付总额}，都是 int 分。
    """
    goods, weight_g, cold = _order_facts(order["items"])
    remote = order["province"] in REMOTE_PROVINCES
    freight = _freight(goods, weight_g, remote, order["member_level"], cold)
    channel = order["pay_channel"]
    base = goods + freight
    if channel == "COD":
        handling_fee = 300 + base * 10 // PER_MILLE
    else:
        if channel == "WECHAT":
            handling_fee = base * 6 // PER_MILLE
            if handling_fee > 2500:
                handling_fee = 2500
            if handling_fee < 1 and base > 0:
                handling_fee = 1
        else:
            if channel == "ALIPAY":
                handling_fee = base * 55 // PER_TEN_THOUSAND
                if handling_fee > 2500:
                    handling_fee = 2500
                if handling_fee < 1 and base > 0:
                    handling_fee = 1
            else:
                if channel == "UNIONPAY":
                    handling_fee = base * 5 // PER_MILLE
                    if handling_fee > 2500:
                        handling_fee = 2500
                    if handling_fee < 1 and base > 0:
                        handling_fee = 1
                else:
                    raise ValueError("不支持的支付渠道：" + str(channel))
    return {"goods_amount": goods, "freight": freight, "handling_fee": handling_fee,
            "total": goods + freight + handling_fee}
