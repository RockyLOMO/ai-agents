REMOTE_PROVINCES = ["XZ", "XJ", "QH", "GS", "NM", "HI"]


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
