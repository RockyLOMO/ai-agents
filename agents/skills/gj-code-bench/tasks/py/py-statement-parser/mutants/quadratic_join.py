"""支付渠道日对账文件解析：文本 → 结构化字典（金额用 int 分，时间用 datetime）。"""
"""错误答案（校准用）：每处理一条逻辑行都把剩下的文本重新拼一遍（结果正确，但 O(n²)），大文件超时。"""
import re
from datetime import datetime

DETAIL_MARKER = "[DETAIL]"
SUMMARY_MARKER = "[SUMMARY]"
SUMMARY_KEYS = ("TXN_COUNT", "TXN_AMOUNT", "FEE_AMOUNT")
SUMMARY_FIELDS = ("count", "amount", "fee")
TXN_TYPES = ("PAY", "REFUND")
STATUSES = ("SUCCESS", "FAILED")
FIELD_COUNT = 8
MAX_CENTS = 10 ** 16

_KEY = re.compile(r"[A-Z0-9_]+")
_COUNT = re.compile(r"0|[1-9][0-9]*")
_TIMESTAMP = re.compile(r"([0-9]{4})-([0-9]{2})-([0-9]{2}) ([0-9]{2}):([0-9]{2}):([0-9]{2})")
_BODY = re.compile(r"[0-9]+(?:,[0-9]+)*\.[0-9]{2}")


def _fail(lineno, reason):
    raise ValueError("第 %d 行：%s" % (lineno, reason))


# ---------------------------------------------------------------- 金额、时间

def parse_amount(text, lineno):
    """金额文本 → int 分。负数写成 (正文) 或 正文CR / 正文 CR。"""
    body = text.strip()
    negative = False
    if body.startswith("("):
        if not body.endswith(")"):
            _fail(lineno, "金额格式不对：%r" % text)
        body, negative = body[1:-1], True
    elif body.endswith("CR"):
        body, negative = body[:-2].rstrip(), True
    if not _BODY.fullmatch(body):
        _fail(lineno, "金额格式不对：%r" % text)
    integer, decimals = body.split(".")
    digits = integer.replace(",", "")
    if "," in integer:
        groups = integer.split(",")
        if len(groups[0]) > 3 or any(len(group) != 3 for group in groups[1:]):
            _fail(lineno, "千分位不对：%r" % text)
    if digits != "0" and digits[0] == "0":
        _fail(lineno, "金额有前导 0：%r" % text)
    cents = int(digits + decimals)
    if cents > MAX_CENTS:
        _fail(lineno, "金额超出范围：%r" % text)
    return -cents if negative else cents


def parse_time(text, lineno):
    """'YYYY-MM-DD HH:MM:SS'（各段都补足位数）→ datetime；不是真实存在的日期时间也算格式不对。"""
    match = _TIMESTAMP.fullmatch(text)
    if not match:
        _fail(lineno, "时间格式不对：%r" % text)
    try:
        return datetime(*(int(part) for part in match.groups()))
    except ValueError:
        _fail(lineno, "不是合法的日期时间：%r" % text)


def _parse_count(text, lineno):
    if not _COUNT.fullmatch(text):
        _fail(lineno, "TXN_COUNT 必须是非负整数：%r" % text)
    return int(text)


# ---------------------------------------------------------------- 词法：物理行、逻辑行、引号

def _physical_lines(text):
    lines = text.split("\n")
    if lines and lines[-1] == "":
        lines.pop()                                  # 末尾换行符后面的空串不算一行
    return [line[:-1] if line.endswith("\r") else line for line in lines]


def _scan_quote(text, in_quote):
    """从 in_quote 状态开始扫完 text，返回结束时是否在引号里（引号里的 "" 是转义）。"""
    if '"' not in text:
        return in_quote
    i = 0
    while i < len(text):
        if text[i] == '"':
            if in_quote and text.startswith('""', i):
                i += 2
                continue
            in_quote = not in_quote
        i += 1
    return in_quote


def _logical_lines(text):
    lines = _physical_lines(text)
    result, pos, in_quote, first = [], 0, False, 0
    while pos < len(lines):
        remaining = "\n".join(lines[pos:])            # 每条逻辑行都把剩下的文本重新拼一遍
        if not in_quote and (not lines[pos].strip() or lines[pos].lstrip().startswith("#")):
            pos += 1
            continue
        buffer = []
        if not in_quote:
            first = pos + 1
        while pos < len(lines):
            buffer.append(lines[pos])
            in_quote = _scan_quote(lines[pos], in_quote)
            pos += 1
            if not in_quote:
                break
        if not in_quote:
            result.append((first, "\n".join(buffer).strip()))
    if in_quote:
        _fail(first, "引号没有闭合")
    return result


def _split_unquoted(text, sep):
    """按引号外的 sep 切分，各段原样返回（引号不去掉）。"""
    if '"' not in text:
        return text.split(sep)
    parts, start, i, in_quote = [], 0, 0, False
    while i < len(text):
        if text[i] == '"':
            if in_quote and text.startswith('""', i):
                i += 2
                continue
            in_quote = not in_quote
        elif text[i] == sep and not in_quote:
            parts.append(text[start:i])
            start = i + 1
        i += 1
    parts.append(text[start:])
    return parts


def _unquote(segment, lineno):
    """一段的取值：两端带引号时去掉引号并把 "" 还原成 "；不带引号时里面不能再有引号。"""
    if not segment.startswith('"'):
        if '"' in segment:
            _fail(lineno, "不带引号的值里面不能有引号：%r" % segment)
        return segment
    chars, i = [], 1
    while True:
        end = segment.find('"', i)
        if end < 0:
            _fail(lineno, "引号没有闭合：%r" % segment)
        if segment.startswith('""', end):
            chars.append(segment[i:end] + '"')
            i = end + 2
        else:
            chars.append(segment[i:end])
            i = end + 1
            break
    if i != len(segment):
        _fail(lineno, "引号后面只能跟分隔符或行尾：%r" % segment)
    return "".join(chars)


def _parse_pairs(text, lineno):
    """'键=值;键=值' → [(键, 值), ...]；格式不对就报错。"""
    pairs = []
    for segment in _split_unquoted(text, ";"):
        key, has_eq, value = segment.partition("=")
        if not has_eq or not _KEY.fullmatch(key):
            _fail(lineno, "键值格式不对：%r" % segment)
        pairs.append((key, _unquote(value, lineno)))
    return pairs


# ---------------------------------------------------------------- 语义：分段、明细、汇总

def _parse_detail(content, lineno):
    raw_fields = _split_unquoted(content, "|")
    if len(raw_fields) != FIELD_COUNT:
        _fail(lineno, "明细应该有 %d 个字段，实际 %d 个" % (FIELD_COUNT, len(raw_fields)))
    order_no, channel_ref, txn_type, amount, fee, paid_at, status, remark = [_unquote(f, lineno) for f in raw_fields]
    if not order_no or not channel_ref:
        _fail(lineno, "订单号、渠道流水号不能为空")
    if txn_type not in TXN_TYPES:
        _fail(lineno, "未知的交易类型：%r" % txn_type)
    if status not in STATUSES:
        _fail(lineno, "未知的状态：%r" % status)
    return {"order_no": order_no, "channel_ref": channel_ref, "txn_type": txn_type,
            "amount": parse_amount(amount, lineno), "fee": parse_amount(fee, lineno),
            "paid_at": parse_time(paid_at, lineno), "status": status, "remark": remark, "line": lineno}


def _enter_section(content, section, lineno):
    if content not in (DETAIL_MARKER, SUMMARY_MARKER):
        _fail(lineno, "未知的分段：%s" % content)
    if content == DETAIL_MARKER:
        if section != "header":
            _fail(lineno, "[DETAIL] 只能出现一次，并且必须在 [SUMMARY] 之前")
        return "detail"
    if section != "detail":
        _fail(lineno, "[SUMMARY] 必须在 [DETAIL] 之后，并且只能出现一次")
    return "summary"


def _add_pairs(target, content, lineno, label, where=None, allowed=None):
    for key, value in _parse_pairs(content, lineno):
        if allowed is not None and key not in allowed:
            _fail(lineno, "%s里未知的键 %s" % (label, key))
        if key in target:
            _fail(lineno, "%s里重复的键 %s" % (label, key))
        target[key] = value
        if where is not None:
            where[key] = lineno


def _check_summary(summary, where, summary_line, details):
    for key in SUMMARY_KEYS:
        if key not in summary:
            _fail(summary_line, "汇总段缺少 %s" % key)
    declared = {"count": _parse_count(summary["TXN_COUNT"], where["TXN_COUNT"]),
                "amount": parse_amount(summary["TXN_AMOUNT"], where["TXN_AMOUNT"]),
                "fee": parse_amount(summary["FEE_AMOUNT"], where["FEE_AMOUNT"])}
    actual = (len(details), sum(d["amount"] for d in details), sum(d["fee"] for d in details))
    for key, field, got in zip(SUMMARY_KEYS, SUMMARY_FIELDS, actual):
        if declared[field] != got:
            _fail(where[key], "汇总 %s 是 %d，明细算出来是 %d" % (key, declared[field], got))
    return declared


def parse_statement(text: str) -> dict:
    """解析渠道对账文件。规则见题面；所有格式问题都抛 ValueError，并在信息里带上出错的行号。"""
    if not isinstance(text, str):
        raise TypeError("text 必须是 str")
    if text.startswith("\ufeff"):
        text = text[1:]
    meta, details, summary, where = {}, [], {}, {}
    section, summary_line = "header", 0
    for lineno, content in _logical_lines(text):
        if content.startswith("[") and content.endswith("]"):
            section = _enter_section(content, section, lineno)
            if section == "summary":
                summary_line = lineno
            continue
        if section == "header":
            _add_pairs(meta, content, lineno, "文件头")
        elif section == "detail":
            details.append(_parse_detail(content, lineno))
        else:
            _add_pairs(summary, content, lineno, "汇总段", where, SUMMARY_KEYS)
    if section != "summary":
        _fail(len(_physical_lines(text)), "缺少 [SUMMARY] 段")
    return {"meta": meta, "details": details,
            "summary": _check_summary(summary, where, summary_line, details)}
