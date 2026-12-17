# 错误答案（校准用）：券按活动后的剩余金额分摊、不做单行封顶（常见的简化做法），和题面的「按行金额、封顶、转移」不同。
from dataclasses import dataclass


@dataclass(frozen=True)
class OrderLine:
    """订单里的一行。金额单位都是分。"""

    line_id: str
    unit_price: int        # 单价（分），可以是 0（赠品）
    quantity: int          # 数量，必须大于 0
    in_promotion: bool     # 是否参与「每满减」活动
    category: str          # 品类编码


@dataclass(frozen=True)
class Promotion:
    """「每满 threshold 减 discount」活动，最多减 max_times 次。"""

    threshold: int         # 每满多少（分）
    discount: int          # 每满一次减多少（分），不超过 threshold
    max_times: int         # 封顶次数


@dataclass(frozen=True)
class Coupon:
    """优惠券。"""

    threshold: int         # 使用门槛（分），0 表示无门槛
    amount: int            # 面额（分）
    categories: tuple[str, ...] | None   # 适用品类；None 表示全部品类可用


def _validate(lines, promotion, coupon):
    if not lines:
        raise ValueError("订单行不能为空")
    for line in lines:
        if line.unit_price < 0:
            raise ValueError("单价不能为负：%s" % line.line_id)
        if line.quantity <= 0:
            raise ValueError("数量必须大于 0：%s" % line.line_id)
    if promotion is not None:
        if promotion.threshold <= 0 or promotion.discount <= 0 or promotion.max_times <= 0:
            raise ValueError("活动参数必须大于 0")
        if promotion.discount > promotion.threshold:
            raise ValueError("活动减免金额不能大于门槛")
    if coupon is not None and (coupon.threshold < 0 or coupon.amount <= 0):
        raise ValueError("优惠券参数不合法")


def _apportion(total, weights):
    """把 total（> 0）按权重分摊：基础值向下取整，余数按权重从大到小每行 +1（权重相同按下标）。"""
    weight_sum = sum(weights)
    shares = [total * weight // weight_sum for weight in weights]
    remainder = total - sum(shares)
    by_weight = sorted(range(len(weights)), key=lambda i: (-weights[i], i))
    for i in by_weight[:remainder]:
        shares[i] += 1
    return shares


def _allocate_coupon(pay, amounts, rows, budget):
    """把 budget（券的实际扣减总额）分摊给 rows（权重是行金额）。
    分摊额超过剩余金额的行只扣到剩余金额；多出来的金额按剩余空间从大到小补给其它行（相同按下标）。"""
    rows = [i for i in rows if pay[i] > 0]
    shares = dict(zip(rows, _apportion(budget, [amounts[i] for i in rows])))
    excess = 0
    for i in rows:
        if shares[i] > pay[i]:
            excess += shares[i] - pay[i]
            shares[i] = pay[i]
    by_room = sorted(rows, key=lambda i: (shares[i] - pay[i], i))
    for i in by_room:
        top_up = min(excess, pay[i] - shares[i])
        shares[i] += top_up
        excess -= top_up
    for i in rows:
        pay[i] -= shares[i]


def allocate_payment(lines: list[OrderLine], promotion: Promotion | None,
                     coupon: Coupon | None) -> list[int]:
    """订单优惠分摊：先算「每满减」活动优惠，再用优惠券，返回每一行的实付金额（分）。"""
    _validate(lines, promotion, coupon)
    amounts = [line.unit_price * line.quantity for line in lines]
    pay = list(amounts)

    if promotion is not None:
        promo_rows = [i for i, line in enumerate(lines) if line.in_promotion]
        threshold_base = sum(amounts[i] for i in promo_rows)
        times = min(threshold_base // promotion.threshold, promotion.max_times)
        if times:
            for i, share in zip(promo_rows, _apportion(times * promotion.discount, [amounts[i] for i in promo_rows])):
                pay[i] -= share

    if coupon is not None:
        if sum(pay) < coupon.threshold:
            raise ValueError("订单金额不满足优惠券门槛")
        coupon_rows = [i for i, line in enumerate(lines)
                       if coupon.categories is None or line.category in coupon.categories]
        if not any(pay[i] for i in coupon_rows):
            raise ValueError("优惠券不适用于订单里的任何一行")
        deduct = min(coupon.amount, sum(pay[i] for i in coupon_rows))
        for i, share in zip(coupon_rows, _apportion(deduct, [pay[i] for i in coupon_rows])):
            pay[i] -= share

    return pay
