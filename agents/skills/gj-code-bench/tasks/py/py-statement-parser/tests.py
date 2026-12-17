import random
import re
from datetime import datetime
from decimal import Decimal

from harness import check, eq, not_raises, raises

import solution

# ---------------------------------------------------------------- 题面示例（与 statement.md 里的文件、结果一致）

EXAMPLE = '''# 支付渠道日对账文件
FILE_TYPE=DAILY;CHANNEL=WECHAT_PAY;MERCHANT_ID=1900001234
ACCOUNT_NAME="高济 ""大药房"" 旗舰店";CURRENCY=CNY;GENERATED_AT=2026-11-25 02:10:33

[DETAIL]
# 订单号|渠道流水号|交易类型|金额|手续费|交易时间|状态|备注
GJ2026112500001|4200001234567890123456789011|PAY|1,234.56|0.70|2026-11-25 10:00:01|SUCCESS|"用户备注 ""加急"""
GJ2026112500002|4200001234567890123456789012|REFUND|(500.00)|0.00|2026-11-25 11:30:00|SUCCESS|
GJ2026112500003|4200001234567890123456789013|PAY|3,000.00|1.80|2026-11-25 12:00:00|SUCCESS|"备注里有|竖线和 # 井号"
GJ2026112500004|4200001234567890123456789014|REFUND|88.00 CR|0.53|2026-11-25 12:30:00|FAILED|"跨行
备注第二行"

[SUMMARY]
TXN_COUNT=4
TXN_AMOUNT=3,646.56
FEE_AMOUNT=3.03
'''

EXPECTED_EXAMPLE = {
    "meta": {
        "FILE_TYPE": "DAILY",
        "CHANNEL": "WECHAT_PAY",
        "MERCHANT_ID": "1900001234",
        "ACCOUNT_NAME": '高济 "大药房" 旗舰店',
        "CURRENCY": "CNY",
        "GENERATED_AT": "2026-11-25 02:10:33",
    },
    "details": [
        {"order_no": "GJ2026112500001", "channel_ref": "4200001234567890123456789011", "txn_type": "PAY",
         "amount": 123456, "fee": 70, "paid_at": datetime(2026, 11, 25, 10, 0, 1), "status": "SUCCESS",
         "remark": '用户备注 "加急"', "line": 7},
        {"order_no": "GJ2026112500002", "channel_ref": "4200001234567890123456789012", "txn_type": "REFUND",
         "amount": -50000, "fee": 0, "paid_at": datetime(2026, 11, 25, 11, 30), "status": "SUCCESS",
         "remark": "", "line": 8},
        {"order_no": "GJ2026112500003", "channel_ref": "4200001234567890123456789013", "txn_type": "PAY",
         "amount": 300000, "fee": 180, "paid_at": datetime(2026, 11, 25, 12, 0), "status": "SUCCESS",
         "remark": "备注里有|竖线和 # 井号", "line": 9},
        {"order_no": "GJ2026112500004", "channel_ref": "4200001234567890123456789014", "txn_type": "REFUND",
         "amount": -8800, "fee": 53, "paid_at": datetime(2026, 11, 25, 12, 30), "status": "FAILED",
         "remark": "跨行\n备注第二行", "line": 10},
    ],
    "summary": {"count": 4, "amount": 364656, "fee": 303},
}


# ---------------------------------------------------------------- 拼文件的小工具

def _row(order="A", ref="B", txn="PAY", amount="1.00", fee="0.00", when="2026-01-01 00:00:00", status="SUCCESS", remark=""):
    return "|".join([order, ref, txn, amount, fee, when, status, remark])


def _doc(*lines):
    return "\n".join(lines)


def _amount_text(cents):
    """把分写成合法的金额文本（拼汇总行用）：负数用圆括号。"""
    return "(%d.%02d)" % divmod(-cents, 100) if cents < 0 else "%d.%02d" % divmod(cents, 100)


def _single(amount_text, amount_cents, fee_text="0.00", fee_cents=0):
    """一行明细（金额、手续费文本由参数给）+ 与之相符的汇总。返回 (文件文本, 期望的那条明细)。"""
    text = _doc("[DETAIL]", _row(amount=amount_text, fee=fee_text), "[SUMMARY]",
                "TXN_COUNT=1;TXN_AMOUNT=%s;FEE_AMOUNT=%s" % (_amount_text(amount_cents), _amount_text(fee_cents)))
    detail = {"order_no": "A", "channel_ref": "B", "txn_type": "PAY", "amount": amount_cents, "fee": fee_cents,
              "paid_at": datetime(2026, 1, 1), "status": "SUCCESS", "remark": "", "line": 2}
    return text, detail


def _bad(text, lineno, label=""):
    """断言解析抛 ValueError，并且信息里写着「第 N 行」。"""
    e = raises(ValueError, solution.parse_statement, text)
    check(re.search(r"第\s*%d\s*行" % lineno, str(e)) is not None,
          "%s：错误信息里要有「第 %d 行」，实际是：%s" % (label, lineno, e))


ZERO_SUMMARY = "TXN_COUNT=0;TXN_AMOUNT=0.00;FEE_AMOUNT=0.00"
ROW = "A|B|PAY|1.50|0.30|2026-01-01 00:00:00|SUCCESS|"
PRE = "[DETAIL]\n" + ROW + "\n"


def _summary_doc(*summary_lines):
    """PRE + [SUMMARY] + 汇总行。[SUMMARY] 在第 3 行，汇总行从第 4 行开始。"""
    return PRE + "[SUMMARY]\n" + "\n".join(summary_lines)


# ---------------------------------------------------------------- 随机文件生成器（测试侧的独立实现：只负责「写」，不解析）

_REMARKS = ["", "用户备注", "带|竖线", '带"引号"', "带;分号=等号", "多行\n备注第二行", '跨行 ""转义""\n备注', "  两边空格  ",
            "# 井号开头", '引号"结尾"', "制表\t和空格 ", "\n\n连续空行", "#看起来像注释\n第二行 # 也是", "CR", "1,234.56", "(500.00)",
            "多行\n\n第三行 # 伪注释\n第四行"]
_META_KEYS = ["FILE_TYPE", "CHANNEL", "MERCHANT_ID", "ACCOUNT_NAME", "CURRENCY", "GENERATED_AT", "X_1", "NOTE"]
_META_VALUES = ["DAILY", "WECHAT_PAY", "1900001234", "2026-11-25 02:10:33", '高济 "大药房" 旗舰店', "a;b=c", "", 'x""y',
                "多行\n值", " # 不是注释", " 结尾空格 ", "CR"]


def _quote(text):
    return '"' + text.replace('"', '""') + '"'


def _need_quotes(text):
    return any(ch in text for ch in '"|;\n') or text != text.strip()


def _field(text, rng, sep):
    if text and not _need_quotes(text) and sep not in text and rng.random() < 0.75:
        return text
    return _quote(text)


def _fmt_amount(rng, cents):
    """把分随机写成一种合法的金额文本。"""
    negative = cents < 0
    integer, decimals = divmod(abs(cents), 100)
    digits = "%d.%02d" % (integer, decimals)
    if integer >= 1000 and rng.random() < 0.7:
        groups = []
        head = str(integer)
        while len(head) > 3:
            groups.insert(0, head[-3:])
            head = head[:-3]
        groups.insert(0, head)
        digits = ",".join(groups) + "." + "%02d" % decimals
    style = rng.choice(["paren", "cr", "cr_space"]) if negative else "plain"
    if style == "paren":
        return "(%s)" % digits
    if style == "cr":
        return digits + "CR"
    if style == "cr_space":
        return digits + " CR"
    return digits


def _fmt_time(rng):
    return "%04d-%02d-%02d %02d:%02d:%02d" % (rng.randint(1, 9999), rng.randint(1, 12), rng.randint(1, 28),
                                              rng.randint(0, 23), rng.randint(0, 59), rng.randint(0, 59))


def _rand_file(rng):
    """生成一个合法的随机对账文件，同时给出它的期望解析结果。"""
    phys, meta, details = [], {}, []
    for _ in range(rng.randint(0, 3)):
        pairs = []
        for _ in range(rng.randint(1, 3)):
            key = rng.choice(_META_KEYS)
            if key in meta:
                continue
            value = rng.choice(_META_VALUES)
            meta[key] = value
            pairs.append("%s=%s" % (key, _field(value, rng, ";")))
        if pairs:
            phys.extend(";".join(pairs).split("\n"))
        if rng.random() < 0.3:
            phys.append(rng.choice(["", "   ", "\t"]))
        if rng.random() < 0.3:
            phys.append(rng.choice(["# 注释", "   # 缩进的注释", "#"]))
    phys.append(rng.choice(["[DETAIL]", "  [DETAIL]  ", "[DETAIL]"]))
    if rng.random() < 0.5:
        phys.append("# 订单号|渠道流水号|交易类型|金额|手续费|交易时间|状态|备注")
    total = fee_total = 0
    for _ in range(rng.randint(0, 6)):
        amount = rng.choice([rng.randint(-500000, 3000000), rng.randint(-10 ** 7, 10 ** 7), rng.randint(0, 99), 0, -1, 1])
        fee = rng.choice([rng.randint(0, 20000), 0, rng.randint(-99, 99)])
        row = {"order_no": "GJ%013d" % rng.randint(0, 10 ** 13 - 1), "channel_ref": "%d" % rng.randint(10 ** 20, 10 ** 28),
               "txn_type": rng.choice(["PAY", "REFUND"]), "amount": amount, "fee": fee,
               "paid_at": datetime.strptime(_fmt_time(rng), "%Y-%m-%d %H:%M:%S"),
               "status": rng.choice(["SUCCESS", "FAILED"]), "remark": rng.choice(_REMARKS), "line": len(phys) + 1}
        amount_text = _fmt_amount(rng, amount)
        if rng.random() < 0.15:
            amount_text = " %s  " % amount_text
        fields = [row["order_no"], _field(row["channel_ref"], rng, "|"), _field(row["txn_type"], rng, "|"),
                  _field(amount_text, rng, "|"), _field(_fmt_amount(rng, fee), rng, "|"),
                  _field(row["paid_at"].strftime("%Y-%m-%d %H:%M:%S"), rng, "|"), _field(row["status"], rng, "|"),
                  _field(row["remark"], rng, "|")]
        phys.extend("|".join(fields).split("\n"))
        details.append(row)
        total += amount
        fee_total += fee
        if rng.random() < 0.3:
            phys.append(rng.choice(["", "  ", "# 下一行是流水", "\t# 注释"]))
    phys.append(rng.choice(["[SUMMARY]", " [SUMMARY]"]))
    summary_pairs = {"TXN_COUNT": str(len(details)), "TXN_AMOUNT": _fmt_amount(rng, total),
                     "FEE_AMOUNT": _fmt_amount(rng, fee_total)}
    keys = list(summary_pairs)
    rng.shuffle(keys)
    pos = 0
    while pos < len(keys):
        take = rng.randint(1, len(keys) - pos)
        phys.append(";".join("%s=%s" % (k, _field(summary_pairs[k], rng, ";")) for k in keys[pos:pos + take]))
        pos += take
        if rng.random() < 0.4:
            phys.append(rng.choice(["", "# 汇总", "   # x"]))
    eol = "\r\n" if rng.random() < 0.3 else "\n"
    text = eol.join(phys) + (eol if rng.random() < 0.5 else "")
    if rng.random() < 0.3:
        text = "\ufeff" + text
    return text, {"meta": meta, "details": details, "summary": {"count": len(details), "amount": total, "fee": fee_total}}


# ---------------------------------------------------------------- 用例

def test_basic_example():
    eq(solution.parse_statement(EXAMPLE), EXPECTED_EXAMPLE, "题面示例")


def test_basic_empty_detail_and_no_header():
    empty = {"meta": {}, "details": [], "summary": {"count": 0, "amount": 0, "fee": 0}}
    eq(solution.parse_statement("[DETAIL]\n[SUMMARY]\n" + ZERO_SUMMARY), empty, "没有文件头、没有明细")
    eq(solution.parse_statement("# 只有注释\n\n[DETAIL]\n  \n# 没有明细\n[SUMMARY]\nTXN_COUNT=0\nTXN_AMOUNT=(0.00)\nFEE_AMOUNT=0.00CR\n"),
       empty, "负零也是 0；注释、空行到处都可以有")
    got = solution.parse_statement("A=1\n[DETAIL]\n[SUMMARY]\n" + ZERO_SUMMARY)
    eq(got["meta"], {"A": "1"}, "只有一行文件头")


def test_basic_amount_formats():
    cases = [("1234.56", 123456), ("1,234.56", 123456), ("12,345,678.90", 1234567890), ("0.45", 45), ("0.00", 0),
             ("(1,234.56)", -123456), ("500.00CR", -50000), ("88.00 CR", -8800), ("(0.00)", 0), ("1000.00", 100000),
             ("999.99", 99999), ('" 1,234.56 "', 123456), ('"88.00 CR"', -8800)]
    for amount_text, cents in cases:
        text, detail = _single(amount_text, cents)
        got = solution.parse_statement(text)
        eq(got["details"], [detail], "金额 %r" % amount_text)
        eq(got["summary"], {"count": 1, "amount": cents, "fee": 0}, "金额 %r 的汇总" % amount_text)
    text, detail = _single("1.00", 100, "(0.70)", -70)
    detail["fee"] = -70
    eq(solution.parse_statement(text)["details"], [detail], "手续费也可以是负数")


def test_basic_quoted_fields():
    text = _doc(
        'CHANNEL=WECHAT;MERCHANT="高济 ""大药房"" 旗舰店";NOTE="a;b=c"',
        'EMPTY="";ALSO_EMPTY=',
        'SP=" 首尾空格 ";LEAD= 前导空格;EQ=b=c',
        "[DETAIL]",
        _row(order='"GJ-1"', ref='"000123"', txn='"PAY"', amount='"1,234.56"', fee='"0.00"',
             when='"2026-01-02 03:04:05"', status='"SUCCESS"', remark='"备注 ""引号"" 和 | 竖线 ; 分号 = 等号 # 井号"'),
        _row(order="GJ-2", remark='"  备注首尾空格  "'),
        "[SUMMARY]",
        'TXN_COUNT="2";TXN_AMOUNT=1,235.56;FEE_AMOUNT=0.00')
    got = solution.parse_statement(text)
    eq(got["meta"], {"CHANNEL": "WECHAT", "MERCHANT": '高济 "大药房" 旗舰店', "NOTE": "a;b=c", "EMPTY": "", "ALSO_EMPTY": "",
                     "SP": " 首尾空格 ", "LEAD": " 前导空格", "EQ": "b=c"}, "文件头的引号、空值、空格")
    eq(got["details"][0], {"order_no": "GJ-1", "channel_ref": "000123", "txn_type": "PAY", "amount": 123456, "fee": 0,
                           "paid_at": datetime(2026, 1, 2, 3, 4, 5), "status": "SUCCESS",
                           "remark": '备注 "引号" 和 | 竖线 ; 分号 = 等号 # 井号', "line": 5}, "带引号的字段")
    eq(got["details"][1]["remark"], "  备注首尾空格  ", "引号里的首尾空格要保留")
    eq(got["details"][1]["line"], 6, "第 6 行")


def test_edge_multiline_fields():
    text = _doc(
        '[DETAIL]',
        '# 下面这条明细的备注跨了 3 行',
        'A1|B|PAY|1.00|0.00|2026-01-01 00:00:00|SUCCESS|"第一行',
        '# 这一行看起来像注释，其实在引号里',
        '',
        '最后一行"',
        'A2|B|REFUND|2.00|0.00|2026-01-02 00:00:00|SUCCESS|"x',
        'y"',
        '',
        '[SUMMARY]',
        'TXN_COUNT=2;TXN_AMOUNT=3.00;FEE_AMOUNT=0.00')
    got = solution.parse_statement(text)
    eq(got["details"][0]["remark"], "第一行\n# 这一行看起来像注释，其实在引号里\n\n最后一行", "引号里的换行、伪注释、空行都要保留")
    eq([d["line"] for d in got["details"]], [3, 7], "多行明细的行号是它第一行的行号")
    eq(got["details"][1]["remark"], "x\ny", "两行备注")
    # 引号里的 "" 转义 + 换行 + CRLF
    text = '\ufeffA="第一行\r\n第二行""引号""";B=1\r\n[DETAIL]\r\nA|B|PAY|1.00|0.00|2026-01-01 00:00:00|SUCCESS|"a""\r\nb"""\r\n[SUMMARY]\r\nTXN_COUNT=1;TXN_AMOUNT=1.00;FEE_AMOUNT=0.00\r\n'
    got = solution.parse_statement(text)
    eq(got["meta"], {"A": '第一行\n第二行"引号"', "B": "1"}, "文件头的值也可以跨行")
    eq(got["details"][0]["remark"], 'a"\nb"', "跨行字段里的 "" 转义；CRLF 的 \\r 不算内容")
    eq(got["details"][0]["line"], 4, "文件头多占的物理行要算进行号")
    # 错误的行号
    _bad(_doc('[DETAIL]', 'A|B|PAY|1.00|0.00|2026-01-01 00:00:00|SUCCESS|"没闭合', '[SUMMARY]', 'TXN_COUNT=1;TXN_AMOUNT=1.00;FEE_AMOUNT=0.00'),
         2, "引号没闭合")
    _bad(_doc('[DETAIL]', '', 'A|B|PAY|1.00|0.00|2026-01-01 00:00:00|SUCCESS|"多行', '备注"|多了一个', '[SUMMARY]', ZERO_SUMMARY),
         3, "多行明细出错时报第一行")
    _bad(_doc('[DETAIL]', 'A|B|PAY|1.00|0.00|2026-01-01 00:00:00|SUCCESS|"备注|里有竖线', '还有一行"|x', '[SUMMARY]', ZERO_SUMMARY),
         2, "多行明细字段数不对")


def test_edge_bom_crlf_comments_blanks():
    eq(solution.parse_statement(EXAMPLE.replace("\n", "\r\n")), EXPECTED_EXAMPLE, "CRLF 换行")
    eq(solution.parse_statement("\ufeff" + EXAMPLE), EXPECTED_EXAMPLE, "开头有 BOM")
    text = ("\ufeff# 首行注释\r\nA=1\r\n\r\n\t\r\n   # 缩进注释\r\n[DETAIL]\r\n \t \r\n"
            "A|B|PAY|1.00|0.00|2026-01-01 00:00:00|SUCCESS|x\r\n[SUMMARY]\r\nTXN_COUNT=1;TXN_AMOUNT=1.00;FEE_AMOUNT=0.00\r\n")
    got = solution.parse_statement(text)
    eq(got, {"meta": {"A": "1"}, "summary": {"count": 1, "amount": 100, "fee": 0},
             "details": [{"order_no": "A", "channel_ref": "B", "txn_type": "PAY", "amount": 100, "fee": 0,
                          "paid_at": datetime(2026, 1, 1), "status": "SUCCESS", "remark": "x", "line": 8}]},
       "BOM、CRLF、空白行、缩进注释都不占逻辑内容，但都占行号")
    got = solution.parse_statement("  [DETAIL]  \n\t[SUMMARY]\t\n" + ZERO_SUMMARY + "\n")
    eq(got["summary"], {"count": 0, "amount": 0, "fee": 0}, "分段标记行首尾可以有空白；文件末尾的换行不算一行")


def test_edge_header_rules():
    rest = "[DETAIL]\n[SUMMARY]\n" + ZERO_SUMMARY
    _bad("A=1\nB=2\nA=3\n" + rest, 3, "跨行重复的键")
    _bad("A=1;A=2\n" + rest, 1, "同一行重复的键")
    _bad("a=1\n" + rest, 1, "小写的键")
    _bad("A B=1\n" + rest, 1, "键里有空格")
    _bad("=1\n" + rest, 1, "空的键")
    _bad("ABC\n" + rest, 1, "没有等号")
    _bad("A=1;;B=2\n" + rest, 1, "空段")
    _bad("A=1;\n" + rest, 1, "末尾多一个分号")
    _bad('A=B"C"\n' + rest, 1, "裸值里有引号")
    _bad('A="x"y\n' + rest, 1, "引号后面还有字符")
    _bad('A="x\n' + rest, 1, "引号没闭合")
    _bad("A|B|PAY|1.00|0.00|2026-01-01 00:00:00|SUCCESS|\n" + rest, 1, "明细行出现在文件头")
    got = solution.parse_statement("A=;B=\"\"\n" + rest)
    eq(got["meta"], {"A": "", "B": ""}, "空值")


def test_edge_bad_amounts():
    for bad in ["12,34.56", ",234.56", "1,234.56,", "1,234.5", "0123.45", "-1,234.56", "+1.00", "(1.00) CR", "( 1.00 )",
                "1.00 cr", "1.00 C R", "1.005", "1.5", ".50", "1.234,56", "(1.00", "1.00)", "", "100000000000000.01"]:
        text, _ = _single(bad, 0)
        _bad(text, 2, "金额 %r" % bad)
    got = solution.parse_statement(_single("1.00", 100, " 1.00 ", 100)[0])
    eq(got["details"][0]["fee"], 100, "金额文本两端允许有空白")


def test_edge_bad_datetime():
    for bad in ["2026-02-30 00:00:00", "2026-01-01 24:00:00", "2026-1-05 10:00:00", "2026-01-05T10:00:00", "2026-01-05  10:00:00",
                "2026-01-05 10:00", "2026-13-01 00:00:00", "2026-04-31 00:00:00", "2023-02-29 00:00:00", "2026-01-05 10:00:60",
                "26-01-05 10:00:00", ""]:
        _bad(_doc("[DETAIL]", _row(when=bad), "[SUMMARY]", "TXN_COUNT=1;TXN_AMOUNT=1.00;FEE_AMOUNT=0.00"), 2, "时间 %r" % bad)
    for good, want in [("2024-02-29 23:59:59", datetime(2024, 2, 29, 23, 59, 59)), ("0001-01-01 00:00:00", datetime(1, 1, 1)),
                       ("9999-12-31 23:59:59", datetime(9999, 12, 31, 23, 59, 59)), ("2026-12-31 08:09:10", datetime(2026, 12, 31, 8, 9, 10))]:
        eq(solution.parse_statement(_doc("[DETAIL]", _row(when=good), "[SUMMARY]", "TXN_COUNT=1;TXN_AMOUNT=1.00;FEE_AMOUNT=0.00"))
           ["details"][0]["paid_at"], want, "时间 %s" % good)


def test_edge_bad_enums_and_empty_fields():
    for kwargs in [{"txn": "XX"}, {"txn": "pay"}, {"txn": ""}, {"status": "DONE"}, {"status": ""},
                   {"order": ""}, {"order": '""'}, {"ref": ""}, {"ref": '""'}]:
        _bad(_doc("[DETAIL]", _row(**kwargs), "[SUMMARY]", "TXN_COUNT=1;TXN_AMOUNT=1.00;FEE_AMOUNT=0.00"), 2, repr(kwargs))
    got = solution.parse_statement(_doc("[DETAIL]", _row(txn='"REFUND"', status='"FAILED"'), "[SUMMARY]",
                                        "TXN_COUNT=1;TXN_AMOUNT=1.00;FEE_AMOUNT=0.00"))["details"][0]
    eq((got["txn_type"], got["status"]), ("REFUND", "FAILED"), "带引号的枚举值照样合法")


def test_edge_field_count():
    good = "A|B|PAY|1.00|0.00|2026-01-01 00:00:00|SUCCESS|x"
    _bad(_doc("[DETAIL]", good.replace("|SUCCESS|x", "|SUCCESS"), "[SUMMARY]", "TXN_COUNT=1;TXN_AMOUNT=1.00;FEE_AMOUNT=0.00"),
         2, "只有 7 个字段")
    _bad(_doc("[DETAIL]", good + "|", "[SUMMARY]", "TXN_COUNT=1;TXN_AMOUNT=1.00;FEE_AMOUNT=0.00"), 2, "末尾多一个竖线")
    _bad(_doc("[DETAIL]", "|" + good, "[SUMMARY]", "TXN_COUNT=1;TXN_AMOUNT=1.00;FEE_AMOUNT=0.00"), 2, "开头多一个竖线")
    got = solution.parse_statement(_doc("[DETAIL]", "A|B|PAY|1.00|0.00|2026-01-01 00:00:00|SUCCESS|\"有|竖线\"", "[SUMMARY]",
                                        "TXN_COUNT=1;TXN_AMOUNT=1.00;FEE_AMOUNT=0.00"))
    eq(got["details"][0]["remark"], "有|竖线", "引号里的竖线不算分隔符")
    eq(got["details"][0]["line"], 2, "明细在第 2 行")


def test_edge_section_rules():
    zero = ZERO_SUMMARY
    row = "A|B|PAY|1.00|0.00|2026-01-01 00:00:00|SUCCESS|"
    _bad("[FOO]\n[DETAIL]\n[SUMMARY]\n" + zero, 1, "未知分段")
    _bad("[]\n[DETAIL]\n[SUMMARY]\n" + zero, 1, "空的方括号")
    _bad("[detail]\n[DETAIL]\n[SUMMARY]\n" + zero, 1, "小写的分段名")
    _bad("[SUMMARY]\n" + zero, 1, "没有 DETAIL 就出现 SUMMARY")
    _bad("[DETAIL]\n[DETAIL]\n[SUMMARY]\n" + zero, 2, "DETAIL 重复")
    _bad("[DETAIL]\n[SUMMARY]\n" + zero + "\n[SUMMARY]\n" + zero, 4, "SUMMARY 重复")
    _bad("[DETAIL]\n[SUMMARY]\n" + zero + "\n[DETAIL]", 4, "DETAIL 在 SUMMARY 之后")
    _bad("A=1\n[DETAIL]", 2, "缺 SUMMARY：报最后一行")
    _bad("A=1\n[DETAIL]\n", 2, "缺 SUMMARY：末尾换行符后面的空串不算一行")
    _bad("A=1\nB=2", 2, "只有文件头")
    _bad(row + "\n[DETAIL]\n[SUMMARY]\n" + zero, 1, "明细行出现在文件头")
    _bad("[DETAIL]\n[SUMMARY]\n" + zero + "\n" + row, 4, "明细行出现在汇总段")
    _bad("[DETAIL]\nA=1\n[SUMMARY]\n" + zero, 2, "键值行出现在明细段")
    _bad("[DETAIL] extra\n[SUMMARY]\n" + zero, 1, "分段标记行后面多了内容")
    not_raises(solution.parse_statement, "[DETAIL]\n[SUMMARY]\n" + zero + "\n# 汇总段里的注释\n")


def test_edge_summary_rules():
    good = {"count": 1, "amount": 150, "fee": 30}
    eq(solution.parse_statement(_summary_doc("TXN_COUNT=1;TXN_AMOUNT=1.50;FEE_AMOUNT=0.30"))["summary"], good, "三个键在同一行")
    eq(solution.parse_statement(_summary_doc('FEE_AMOUNT="0.30"', "TXN_AMOUNT=1.50", 'TXN_COUNT="1"'))["summary"], good,
       "键的顺序、行数、引号都可以变")
    _bad(_summary_doc("TXN_COUNT=1;TXN_AMOUNT=1.50;FEE_AMOUNT=0.30", "X=1"), 5, "未知的键")
    _bad(_summary_doc("TXN_COUNT=1", "TXN_COUNT=1", "TXN_AMOUNT=1.50;FEE_AMOUNT=0.30"), 5, "重复的键")
    _bad(_summary_doc("TXN_COUNT=1;TXN_AMOUNT=1.50"), 3, "缺键：报 [SUMMARY] 所在行")
    _bad(_summary_doc("TXN_COUNT=2;TXN_AMOUNT=1.50;FEE_AMOUNT=0.30"), 4, "笔数不符")
    _bad(_summary_doc("TXN_COUNT=1", "TXN_AMOUNT=1.51", "FEE_AMOUNT=0.30"), 5, "金额不符：报 TXN_AMOUNT 所在行")
    _bad(_summary_doc("TXN_COUNT=1", "TXN_AMOUNT=1.50", "FEE_AMOUNT=0.00"), 6, "手续费不符：报 FEE_AMOUNT 所在行")
    _bad(_summary_doc("TXN_COUNT=2;TXN_AMOUNT=9.99;FEE_AMOUNT=9.99"), 4, "按笔数、金额、手续费的顺序核对")
    _bad(_summary_doc("TXN_COUNT=1", "TXN_AMOUNT=9.99", "FEE_AMOUNT=9.99"), 5, "先报金额、后报手续费")
    for bad_count in ["TXN_COUNT=1,5", "TXN_COUNT=-1", "TXN_COUNT=01", "TXN_COUNT=1.0", "TXN_COUNT="]:
        _bad(_summary_doc(bad_count, "TXN_AMOUNT=1.50", "FEE_AMOUNT=0.30"), 4, "笔数 %r" % bad_count)
    _bad(_summary_doc("TXN_COUNT=1", "TXN_AMOUNT=abc", "FEE_AMOUNT=0.30"), 5, "汇总金额不是金额文本")
    _bad(_summary_doc("TXN_COUNT=1", "TXN_AMOUNT=12,34.50", "FEE_AMOUNT=0.30"), 5, "汇总金额千分位不对")
    # 合计为负数时也要写成负数形式
    text = _doc("[DETAIL]",
                "A|B|PAY|1.00|0.10|2026-01-01 00:00:00|SUCCESS|",
                "C|D|REFUND|(3.00)|0.20|2026-01-01 00:00:00|SUCCESS|",
                "[SUMMARY]", "TXN_COUNT=2;TXN_AMOUNT=(2.00);FEE_AMOUNT=0.30")
    eq(solution.parse_statement(text)["summary"], {"count": 2, "amount": -200, "fee": 30}, "负的合计")
    text = text.replace("TXN_AMOUNT=(2.00)", "TXN_AMOUNT=2.00 CR")
    eq(solution.parse_statement(text)["summary"]["amount"], -200, "负的合计写成 CR")


def test_edge_non_str_and_empty():
    raises(TypeError, solution.parse_statement, b"[DETAIL]")
    raises(TypeError, solution.parse_statement, None)
    raises(TypeError, solution.parse_statement, 123)
    _bad("", 0, "空文件")
    _bad("   \n# 只有注释\n", 2, "只有空白和注释")


def test_edge_result_types_and_structure():
    got = solution.parse_statement(EXAMPLE)
    check(type(got) is dict, "最外层是 dict")
    eq(sorted(got), ["details", "meta", "summary"], "最外层固定三个键")
    check(type(got["meta"]) is dict and type(got["details"]) is list and type(got["summary"]) is dict, "三段的类型")
    for d in got["details"]:
        eq(sorted(d), ["amount", "channel_ref", "fee", "line", "order_no", "paid_at", "remark", "status", "txn_type"], "明细固定 9 个键")
        check(type(d["order_no"]) is str and type(d["channel_ref"]) is str and type(d["txn_type"]) is str, "字符串字段是 str")
        check(type(d["amount"]) is int and type(d["fee"]) is int, "金额必须是 int（不能是 float / bool）")
        check(type(d["paid_at"]) is datetime, "交易时间是 datetime")
        check(type(d["status"]) is str and type(d["remark"]) is str and type(d["line"]) is int, "状态、备注、行号")
    check(all(type(v) is str for v in got["meta"].values()), "meta 的值都是 str")
    eq(sorted(got["summary"]), ["amount", "count", "fee"], "summary 固定三个键")
    check(all(type(v) is int for v in got["summary"].values()), "summary 的值都是 int")


def test_edge_large_amounts():
    text, detail = _single("99,999,999,999,999.99", 9999999999999999, "100,000,000,000,000.00", 10 ** 16)
    got = solution.parse_statement(text)
    eq(got["details"], [detail], "接近 10^16 分的金额、手续费")
    eq(got["summary"], {"count": 1, "amount": 9999999999999999, "fee": 10 ** 16}, "合计")
    text, detail = _single("90,071,992,547,409.93", 9007199254740993)
    eq(solution.parse_statement(text)["details"], [detail], "2^53 + 1 分")
    _bad(_single("100,000,000,000,000.01", 0)[0], 2, "超过 10^16 分")
    _bad(_single("1.00", 100, "100000000000000.01", 0)[0], 2, "手续费超过 10^16 分")
    _bad("[DETAIL]\n[SUMMARY]\nTXN_COUNT=0\nTXN_AMOUNT=100000000000000.01\nFEE_AMOUNT=0.00", 4, "汇总金额超过 10^16 分：报这个键所在的行")


def test_edge_random_roundtrip():
    rng = random.Random(20261126)
    kinds = set()
    for _ in range(250):
        text, want = _rand_file(rng)
        got = solution.parse_statement(text)
        eq(got, want, "随机生成的合法文件（种子固定）：%r" % text[:120])
        kinds.add(("\r\n" in text, text.startswith("\ufeff"), any("\n" in d["remark"] for d in want["details"]),
                   not want["meta"], not want["details"]))
    check(len(kinds) >= 8, "随机文件要覆盖到 CRLF / BOM / 多行字段 / 空文件头 / 空明细段的各种组合（实际 %d 种）" % len(kinds))


def test_edge_random_amount_grammar():
    """随机金额文本：与 Decimal 独立算出的分值比较。"""
    rng = random.Random(20261127)
    for _ in range(200):
        cents = rng.randint(-99999, 99999) if rng.random() < 0.5 else rng.randint(-10 ** 16, 10 ** 16)
        text = _fmt_amount(rng, cents)
        body = text.strip()
        negative = body.startswith("(") or body.endswith("CR")
        body = body.strip("()").replace("CR", "").strip().replace(",", "")
        eq(int(Decimal(body) * 100) * (-1 if negative else 1), cents, "测试侧对照：%r" % text)
        got = solution.parse_statement(_single(text, cents)[0])
        eq(got["details"][0]["amount"], cents, "金额文本 %r" % text)


def test_perf_big_file():
    rng = random.Random(7)
    lines = ["FILE_TYPE=DAILY;CHANNEL=X", "[DETAIL]"]
    line_no = len(lines)
    total = 0
    sampled = {}
    for i in range(60000):
        cents = rng.randint(-10 ** 9, 10 ** 9)
        if i % 3 == 0:
            remark, extra = '"备注 ""%d"" 和 | 竖线"' % i, 0
        elif i % 97 == 0:
            remark, extra = '"第一行\n第二行"', 1
        else:
            remark, extra = "r%d" % i, 0
        line_no += 1
        if i % 1000 == 0:
            sampled[i] = (cents, line_no)
        lines.append("GJ%05d|REF%05d|%s|%s|0.01|2026-11-25 10:00:00|SUCCESS|%s" % (
            i, i, "PAY" if cents >= 0 else "REFUND", _amount_text(cents), remark))
        line_no += extra
        total += cents
    lines.append("[SUMMARY]")
    lines.append("TXN_COUNT=60000;TXN_AMOUNT=%s;FEE_AMOUNT=600.00" % _amount_text(total))
    text = "\n".join(lines)
    got = solution.parse_statement(text)
    eq(got["summary"], {"count": 60000, "amount": total, "fee": 60000}, "六万行明细的汇总")
    for i, (cents, line_no) in sampled.items():
        d = got["details"][i]
        eq((d["amount"], d["line"], d["order_no"]), (cents, line_no, "GJ%05d" % i), "抽样核对第 %d 条" % i)
    eq(got["details"][97]["remark"], "第一行\n第二行", "多行备注")
