# 错误答案（校准用）：10 个缺陷都修了，但 active_bills 改成直接在传入的字典上删除（违反了「不修改传入的 index」）。
"""渠道对账：把平台订单和渠道账单逐笔比对，汇总差异。

订单、账单的每一行都是一个 dict：
    ref_no     渠道流水号（渠道那边可能带补位的 0）
    order_no   平台订单号
    amount     金额，单位元（str / int / float / Decimal 都有可能）
    status     状态：订单是 SUCCESS / FAILED；账单还有 VOID（作废）
    currency   币种
    paid_at    交易时间（datetime）
"""
from decimal import Decimal, ROUND_HALF_UP

# 差异类型
MISSING = "MISSING"      # 平台有、渠道没有
EXTRA = "EXTRA"          # 渠道有、平台没有
AMOUNT = "AMOUNT"        # 金额不一致
FIELD = "FIELD"          # 状态、币种等字段不一致
TIME = "TIME"            # 交易时间不在对账日内

# 逐笔比对时要检查的字段：字段名 → 中文名
FIELDS = {"status": "状态", "currency": "币种"}


def normalize_ref(ref):
    """去掉渠道流水号前面补位的 0，例如 '00012345' → '12345'。
    结果里不能再有前导 0；结尾的 0 是流水号的一部分，要保留。全是 0 或空串时返回 '0'。"""
    return ref.lstrip("0") or "0"


def to_cents(amount):
    """金额（元；可以是 str / int / float / Decimal）换算成 int 分，四舍五入到分。"""
    return int((Decimal(str(amount)) * 100).quantize(Decimal("1"), rounding=ROUND_HALF_UP))


def amounts_match(left, right):
    """两笔金额（元）是否相等：各自换算成分之后相等就算相等。"""
    return to_cents(left) == to_cents(right)


def format_amount(cents):
    """分 → 元的字符串，保留两位小数，例如 123456 → '1234.56'、5 → '0.05'、-150 → '-1.50'。"""
    sign = "-" if cents < 0 else ""
    return "%s%d.%02d" % (sign, *divmod(abs(cents), 100))


def in_window(paid_at, start_day, end_day):
    """交易时间是否落在对账日 [start_day, end_day] 内：首尾两天都算，按自然日比较。
    paid_at 是 datetime，start_day / end_day 是 date。"""
    return start_day <= paid_at.date() <= end_day


def total_cents(rows):
    """把多行金额（元）合计成 int 分。任何一行金额是负数都要抛 ValueError，不能悄悄算进去。"""
    total = 0
    for row in rows:
        cents = to_cents(row["amount"])
        if cents < 0:
            raise ValueError("金额不能为负数：%r" % row)
        total += cents
    return total


def index_by_ref(rows, index=None):
    if index is None:
        index = {}
    """按流水号给订单 / 账单建索引：{流水号: 行}。
    index 可以传入已有的索引，继续往里加；不传就新建一个。返回建好的索引。"""
    for row in rows:
        index[normalize_ref(row["ref_no"])] = row
    return index


def active_bills(index):
    """去掉作废的账单（status 为 VOID）：返回一个新字典，不修改传入的 index。"""
    for ref in list(index):
        if index[ref]["status"] == "VOID":
            del index[ref]
    return index


def make_field_checkers():
    """给 FIELDS 里的每个字段生成一个检查函数 f(order, bill) → str 或 None：
    两边这个字段不相等时返回 '<中文名> 不一致'（例如 '状态 不一致'），相等时返回 None。
    返回的列表与 FIELDS 的顺序一致。"""
    checkers = []
    for field, label in FIELDS.items():
        checkers.append(lambda order, bill, field=field, label=label: None if order.get(field) == bill.get(field)
                         else "%s 不一致" % label)
    return checkers


def sort_diffs(diffs):
    """把差异按 amount（分）从小到大排，返回新列表；amount 为 None 的排在最前面。"""
    return sorted(diffs, key=lambda d: (1, d["amount"]) if d["amount"] is not None else (0, 0))


def _diff(ref, order, kind, detail, amount):
    return {"ref": ref, "order_no": order["order_no"] if order else None, "type": kind, "amount": amount,
            "detail": detail}


def reconcile(orders, bills, start_day, end_day):
    """逐笔对账，返回 {"matched": 一致的笔数, "diffs": 差异列表（已按 sort_diffs 排好序）}。

    以流水号（normalize_ref 之后）配对，每一笔最多记一条差异，按下面的顺序判断：
    1. 账单里 status 为 VOID 的行先去掉（active_bills）；
    2. 平台有、渠道没有 → MISSING，detail 是 "渠道没有这笔账单"；
    3. 金额不一致（amounts_match）→ AMOUNT，detail 是 "金额不一致"；
    4. 按 make_field_checkers 的顺序检查字段，第一个不一致的记成 FIELD，detail 是那个检查函数的返回值；
    5. 交易时间不在 [start_day, end_day] 内（in_window）→ TIME，detail 是 "交易时间不在对账日内"；
    6. 以上都没问题算 matched。
    渠道有、平台没有的账单记成 EXTRA，detail 是 "平台没有这笔订单"。
    每条差异是 {"ref": 流水号, "order_no": 平台订单号, "type": 类型, "amount": 金额, "detail": 说明}：
    amount 是平台订单金额换算成的分，order_no 是平台订单号；EXTRA 没有平台订单，这两个都是 None。
    """
    orders_by_ref = index_by_ref(orders, {})
    bills_by_ref = active_bills(index_by_ref(bills, {}))
    checkers = make_field_checkers()
    diffs, matched, seen = [], 0, set()
    for ref, order in orders_by_ref.items():
        seen.add(ref)
        bill = bills_by_ref.get(ref)
        if bill is None:
            diffs.append(_diff(ref, order, MISSING, "渠道没有这笔账单", to_cents(order["amount"])))
            continue
        if not amounts_match(order["amount"], bill["amount"]):
            diffs.append(_diff(ref, order, AMOUNT, "金额不一致", to_cents(order["amount"])))
            continue
        for check in checkers:
            detail = check(order, bill)
            if detail:
                diffs.append(_diff(ref, order, FIELD, detail, to_cents(order["amount"])))
                break
        else:
            if not in_window(order["paid_at"], start_day, end_day):
                diffs.append(_diff(ref, order, TIME, "交易时间不在对账日内", to_cents(order["amount"])))
            else:
                matched += 1
    for ref, bill in bills_by_ref.items():
        if ref not in seen:
            diffs.append(_diff(ref, None, EXTRA, "平台没有这笔订单", None))
    return {"matched": matched, "diffs": sort_diffs(diffs)}
