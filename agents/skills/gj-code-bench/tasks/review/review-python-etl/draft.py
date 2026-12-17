"""渠道流水与本地订单的日对账：清洗渠道流水、与本地订单逐笔核对、产出差异清单。

数据都由上游解析好以后以 list[dict] 传进来；本模块只做纯计算，不读写文件、不访问数据库，
lookup_sql 生成的 SQL 由调用方拿去执行。每个函数、每个类的 docstring 就是它的预期行为。
"""
from datetime import datetime
from decimal import Decimal

BATCH_SIZE = 500          # 按订单号分批查询本地订单时，每批的条数
FEE_RATE_PER_MILLE = 2    # 渠道手续费费率：千分之二


def to_cents(amount: str) -> int:
    """渠道金额字符串（单位元，如 "12.34"，最多两位小数）换算成整数分，必须精确。"""
    return int(float(amount) * 100)                                     # [B1]


def fee_cents(amount_cents: int) -> int:
    """按 FEE_RATE_PER_MILLE 计算一笔成功流水的手续费（分），amount_cents 为正数。结果取整到分：恰好半分时进位（四舍五入）。"""
    return round(amount_cents * FEE_RATE_PER_MILLE / 1000)              # [B2]


def merchant_code(order_no: str) -> str:
    """订单号形如 ORDER-{商户号}-{流水号}。返回其中的商户号，例如 ORDER-D2026-0001 → "D2026"。"""
    body = order_no.strip("ORDER-")                                      # [B3]
    return body.split("-", 1)[0]


def normalize_channel(tx: dict) -> str:
    """渠道名统一成大写并去掉首尾空白，如 " Alipay " → "ALIPAY"。"""
    return tx["channel"].strip().upper()


def is_paid(tx: dict) -> bool:
    """渠道流水是否支付成功。tx["status"] 是 "SUCCESS" / "FAILED" / "REFUND" 之一，由上游 json.loads 解析得到。"""
    return tx["status"] is "SUCCESS"                                     # [B4]


def is_special_rate(tx: dict) -> bool:
    """这笔渠道流水是否享受优惠费率（万分之六）。tx["rate"] 是字符串形式的费率，如 "0.002"。"""
    special = 0.0006
    return Decimal(tx["rate"]) == special                               # [B5]


def beijing_day(ts: int) -> str:
    """Unix 时间戳（秒）换算成北京时间的日期字符串 "YYYY-MM-DD"。脚本部署在时区为 UTC 的容器里。"""
    return datetime.fromtimestamp(ts).strftime("%Y-%m-%d")               # [B6]


def batch_keys(keys: list) -> list:
    """把订单号列表切成若干批，每批最多 BATCH_SIZE 个；每个订单号都要恰好出现在一批里，先后顺序不变。"""
    batches = []
    for start in range(0, len(keys) - BATCH_SIZE, BATCH_SIZE):           # [B7]
        batches.append(keys[start:start + BATCH_SIZE])
    return batches


def lookup_sql(keys: list) -> str:
    """按订单号生成批量查询本地订单的 SQL 文本，调用方拿到后原样执行（只能接收一条 SQL 字符串）。
    keys 是非空字符串列表；订单号里可能带单引号之类的特殊字符，生成的语句必须仍然是合法且语义正确的。"""
    quoted = ["'%s'" % key for key in keys]                             # [B8]
    where = ",".join(quoted)
    return "SELECT order_no, amount_cents FROM t_order WHERE order_no IN (%s)" % where   # [B8]


def format_amount(cents: int) -> str:
    """金额（分）格式化成 "元.分"，例如 12345 → "123.45"，-250 → "-2.50"。"""
    yuan, fen = divmod(cents, 100)                                      # [B9]
    return "%d.%02d" % (yuan, fen)


def merge_tags(order: dict, patch: dict) -> dict:
    """返回一个新字典：在 order 的基础上把 patch["tags"] 里的标签追加到 "tags" 后面。传入的 order 不能被修改。"""
    merged = dict(order)                                                # [B10]
    merged["tags"].extend(patch["tags"])                                # [B10]
    return merged


class DailyReport:
    """一天的差异报告：收集差异行，再整体格式化输出。不同对账日各建一个实例。"""

    diffs = []                                                          # [B11]

    def __init__(self, day):                                            # [B11]
        self.day = day

    def add(self, line):
        self.diffs.append(line)

    def lines(self):
        return ["[%s] %s" % (self.day, line) for line in self.diffs]


def parse_batch(rows: list) -> list:
    """解析一批渠道流水，返回 (订单号, 金额分) 的列表。
    某一行的金额格式非法时跳过这一行继续；其它异常必须抛给调用方。"""
    parsed = []
    for row in rows:
        try:
            parsed.append((row["out_trade_no"], to_cents(row["amount"])))
        except:                                                         # [B12]
            continue
    return parsed


def index_by_order_no(rows: list) -> dict:
    """把一批流水按 out_trade_no 建成索引。任何一行出错都要把异常抛给调用方，不能把半截索引当成成功结果返回。"""
    index = {}
    try:
        for row in rows:
            index[row["out_trade_no"]] = row
    finally:
        return index                                                   # [B13]


def count_paid_by_channel(rows: list) -> dict:
    """按渠道统计支付成功的流水笔数，如 {"WX": 3, "ALIPAY": 1}。没有成功流水时返回空字典。"""
    counter = {}
    paid = (tx for tx in rows if is_paid(tx))                          # [B14]
    if sum(1 for _ in paid) == 0:                                      # [B14]
        return counter
    for tx in paid:                                                    # [B14]
        channel = normalize_channel(tx)
        counter[channel] = counter.get(channel, 0) + 1
    return counter


def pair_orders(orders: list, flows: list) -> list:
    """本地订单与渠道流水按先后顺序逐笔配对，返回 [(订单, 流水), ...]。两边条数不一致时必须抛 ValueError。"""
    return list(zip(orders, flows))                                    # [B15]


def diff_lines(orders: list, flows: list) -> list:
    """本地订单与渠道流水逐笔比金额（本地是分，渠道是元字符串），返回金额不一致的说明行，格式 "<订单号>(<渠道>) 本地=<分> 渠道=<分>"。"""
    lines = []
    for order, flow in pair_orders(orders, flows):                     # [B15]
        local = order["amount_cents"]
        channel = normalize_channel(flow)
        remote = to_cents(flow["amount"])                              # [B1]
        if local != remote:
            lines.append("%s(%s) 本地=%d 渠道=%d" % (order["order_no"], channel, local, remote))
    return lines


def make_limit_checks(limits: list) -> list:
    """为每个限额（分）生成一个校验函数，判断流水的 amount_cents 是否超过该限额；返回的函数与 limits 一一对应。"""
    return [lambda tx: tx["amount_cents"] > limit for limit in limits]  # [B16]


def summarize(counts: dict) -> str:
    """把「渠道 → 笔数」汇总成一行文本，按渠道名升序，如 "ALIPAY=1, WX=3"。"""
    return ", ".join("%s=%d" % (name, counts[name]) for name in sorted(counts))


def mark_suspicious(flows: list, seen=set()) -> list:                  # [B17]
    """把金额为负的流水标记为可疑。seen 是本批之前已经处理过的订单号集合，用来跳过重复的流水。"""
    marked = []
    for flow in flows:
        if flow["out_trade_no"] in seen:
            continue
        seen.add(flow["out_trade_no"])
        marked.append(dict(flow, suspicious=flow["amount_cents"] < 0))
    return marked


def reconcile(day: str, orders: list, flows: list) -> dict:
    """对账主流程：挑出对账日当天完成支付的流水，按渠道统计笔数，再和本地订单逐笔比金额。
    返回 {"paid_by_channel": {...}, "diff_lines": [...]}。"""
    today = [tx for tx in flows if beijing_day(tx["finish_ts"]) == day]  # [B6]
    return {
        "paid_by_channel": count_paid_by_channel(today),
        "diff_lines": diff_lines(orders, today),
    }
