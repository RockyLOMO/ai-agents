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


def allocate_payment(lines: list[OrderLine], promotion: Promotion | None,
                     coupon: Coupon | None) -> list[int]:
    """订单优惠分摊：先算「每满减」活动优惠，再用优惠券，返回每一行的实付金额（分）。

    算法、余数规则、单行封顶与转移、异常和参数校验见题面「计算规则」。
    """
    raise NotImplementedError("TODO")
