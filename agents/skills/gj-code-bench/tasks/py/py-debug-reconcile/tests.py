from datetime import date, datetime
from decimal import Decimal

from harness import check, eq, raises

import solution

START, END = date(2026, 11, 25), date(2026, 11, 26)


def _order(ref, amount, status="SUCCESS", currency="CNY", paid_at=datetime(2026, 11, 25, 10, 0, 0)):
    return {"ref_no": ref, "order_no": "GJ" + ref, "amount": amount, "status": status, "currency": currency,
            "paid_at": paid_at}


def _bill(ref, amount, status="SUCCESS", currency="CNY", paid_at=datetime(2026, 11, 25, 10, 0, 0)):
    return {"ref_no": ref, "order_no": "GJ" + ref, "amount": amount, "status": status, "currency": currency,
            "paid_at": paid_at}


def test_basic_normalize_ref():
    eq(solution.normalize_ref("00012345"), "12345")
    eq(solution.normalize_ref("0012340"), "12340")
    eq(solution.normalize_ref("7"), "7")


def test_basic_to_cents():
    eq(solution.to_cents("19.99"), 1999)
    eq(solution.to_cents(0.1), 10)
    eq(solution.to_cents(12.34), 1234)
    eq(solution.to_cents(5), 500)
    eq(solution.to_cents(Decimal("123.45")), 12345)


def test_basic_amounts_match():
    check(solution.amounts_match(19.99, "19.99"), "19.99 和 '19.99' 应该相等")
    check(solution.amounts_match(0.1 + 0.2, 0.3), "0.1 + 0.2 和 0.3 应该相等")
    check(not solution.amounts_match(19.99, 20.0), "19.99 和 20.0 不相等")


def test_basic_format_amount():
    eq(solution.format_amount(0), "0.00")
    eq(solution.format_amount(5), "0.05")
    eq(solution.format_amount(123456), "1234.56")
    eq(solution.format_amount(-150), "-1.50")
    eq(solution.format_amount(-5), "-0.05")


def test_basic_in_window():
    check(solution.in_window(datetime(2026, 11, 25, 0, 0, 0), START, END), "开始那天 00:00:00 算在内")
    check(solution.in_window(datetime(2026, 11, 26, 23, 59, 59), START, END), "结束那天 23:59:59 算在内")
    check(not solution.in_window(datetime(2026, 11, 27, 0, 0, 0), START, END), "结束之后的第二天不算")
    check(not solution.in_window(datetime(2026, 11, 24, 23, 59, 59), START, END), "开始之前不算")


def test_basic_total_cents():
    rows = [{"amount": "1.10"}, {"amount": 2.20}, {"amount": Decimal("3.30")}]
    eq(solution.total_cents(rows), 660)
    raises(ValueError, solution.total_cents, [{"amount": "1.10"}, {"amount": "-0.50"}])


def test_basic_index_by_ref():
    rows = [{"ref_no": "0001", "order_no": "A"}, {"ref_no": "002", "order_no": "B"}]
    eq(solution.index_by_ref(rows, {}), {"1": rows[0], "2": rows[1]})


def test_basic_active_bills():
    bills = {"1": {"ref_no": "1", "status": "SUCCESS"}, "2": {"ref_no": "2", "status": "FAILED"}}
    eq(solution.active_bills(bills), bills)


def test_basic_make_field_checkers():
    checkers = solution.make_field_checkers()
    eq(len(checkers), 2)
    order = {"status": "SUCCESS", "currency": "CNY"}
    eq(checkers[1](order, {"status": "SUCCESS", "currency": "USD"}), "币种 不一致")
    eq(checkers[0](order, order), None)


def test_basic_sort_diffs():
    diffs = [{"amount": 300}, {"amount": None}, {"amount": 100}]
    eq([d["amount"] for d in solution.sort_diffs(diffs)], [None, 100, 300])
    eq(solution.sort_diffs([]), [])


def test_basic_reconcile():
    orders = [_order("0001", 19.99), _order("0002", 88.00), _order("0003", 5.00),
              _order("0004", 10.00, paid_at=datetime(2026, 11, 1))]
    bills = [_bill("1", "19.99"), _bill("3", 5.50), _bill("4", "10.00")]
    result = solution.reconcile(orders, bills, START, END)
    eq(result["matched"], 1)
    eq([(d["type"], d["ref"]) for d in result["diffs"]], [("AMOUNT", "3"), ("TIME", "4"), ("MISSING", "2")])
    eq(result["diffs"][2], {"ref": "2", "order_no": "GJ0002", "type": "MISSING", "amount": 8800,
                            "detail": "渠道没有这笔账单"})

# ---------------------------------------------------------------- 只在隐藏用例里暴露的缺陷 + 回归保护


def test_edge_to_cents_rounds_half_up():
    # docstring 说的是四舍五入：正好一半时要进位，不能是「银行家舍入」
    eq(solution.to_cents("0.125"), 13)
    eq(solution.to_cents("1.005"), 101)
    eq(solution.to_cents("0.145"), 15)
    eq(solution.to_cents("1.125"), 113)
    eq(solution.to_cents(0.125), 13)
    eq(solution.to_cents("3.125"), 313)
    eq(solution.to_cents("2.005"), 201)
    eq(solution.to_cents("1.234"), 123)
    eq(solution.to_cents("1.236"), 124)
    eq(solution.to_cents(Decimal("0.135")), 14)


def test_edge_index_by_ref_default_index_is_fresh():
    first = solution.index_by_ref([{"ref_no": "0001", "order_no": "A"}])
    second = solution.index_by_ref([{"ref_no": "002", "order_no": "B"}])
    eq(sorted(second), ["2"], "不传 index 时每次都新建：不能带上上一次调用加进去的行")
    eq(sorted(first), ["1"], "之前返回的索引不能被后面的调用改掉")
    base = {"9": {"ref_no": "9"}}
    merged = solution.index_by_ref([{"ref_no": "0002", "order_no": "B"}], base)
    eq(sorted(merged), ["2", "9"], "传入已有索引时继续往里加")


def test_edge_active_bills_drops_void_and_keeps_input():
    keep = {"ref_no": "1", "status": "SUCCESS"}
    void = {"ref_no": "2", "status": "VOID"}
    last = {"ref_no": "3", "status": "FAILED"}
    index = {"1": keep, "2": void, "3": last}
    got = solution.active_bills(index)
    eq(got, {"1": keep, "3": last}, "作废的账单被去掉")
    eq(index, {"1": keep, "2": void, "3": last}, "传入的 index 不能被修改")
    only_void = {"2": void}
    eq(solution.active_bills(only_void), {}, "只有一条、而且就是作废的那条")
    eq(only_void, {"2": void}, "这种情况下入参同样不能被修改")
    eq(solution.active_bills({}), {})


def test_edge_field_checkers_check_their_own_field():
    checkers = solution.make_field_checkers()
    eq(len(checkers), len(solution.FIELDS))
    order = {"status": "SUCCESS", "currency": "CNY"}
    eq(checkers[0](order, {"status": "FAILED", "currency": "CNY"}), "状态 不一致", "第 1 个检查函数管状态")
    eq(checkers[1](order, {"status": "FAILED", "currency": "CNY"}), None, "第 2 个检查函数不管状态")
    eq(checkers[1](order, {"status": "SUCCESS", "currency": "USD"}), "币种 不一致", "第 2 个检查函数管币种")
    eq(checkers[0](order, {"status": "SUCCESS", "currency": "USD"}), None, "第 1 个检查函数不管币种")
    eq(checkers[0](order, order), None)
    eq(checkers[1](order, order), None)


def test_edge_reconcile_status_diff_and_void_bill():
    orders = [_order("001", 10.00, status="SUCCESS"), _order("002", 20.00, status="FAILED"),
              _order("003", 30.00, currency="CNY")]
    bills = [_bill("1", "10.00", status="FAILED"),      # 状态不一致 → FIELD
             _bill("2", "20.00", status="FAILED"),      # 一致
             _bill("3", "30.00", status="VOID"),        # 作废 → MISSING
             _bill("4", 1.00)]                          # 平台没有 → EXTRA
    result = solution.reconcile(orders, bills, START, END)
    eq(result["matched"], 1)
    eq(result["diffs"], [
        {"ref": "4", "order_no": None, "type": "EXTRA", "amount": None, "detail": "平台没有这笔订单"},
        {"ref": "1", "order_no": "GJ001", "type": "FIELD", "amount": 1000, "detail": "状态 不一致"},
        {"ref": "3", "order_no": "GJ003", "type": "MISSING", "amount": 3000, "detail": "渠道没有这笔账单"},
    ], "EXTRA（amount 为 None）排在最前，其余按金额升序")


def test_edge_reconcile_precedence():
    # 金额不一致优先于字段不一致，字段不一致优先于时间窗外；每一笔最多记一条差异
    early = datetime(2026, 11, 1)
    orders = [_order("001", 10.00, status="SUCCESS", paid_at=early),
              _order("002", 20.00, status="SUCCESS", currency="CNY", paid_at=early),
              _order("003", 30.00, status="SUCCESS"),
              _order("004", 40.00, status="SUCCESS", currency="CNY")]
    bills = [_bill("1", "10.01", status="FAILED", paid_at=early),
             _bill("2", "20.00", status="FAILED"),
             _bill("3", "30.00", status="FAILED"),
             _bill("4", "40.00", status="FAILED", currency="USD")]
    result = solution.reconcile(orders, bills, START, END)
    eq([(d["type"], d["ref"]) for d in result["diffs"]],
       [("AMOUNT", "1"), ("FIELD", "2"), ("FIELD", "3"), ("FIELD", "4")])
    eq([d["detail"] for d in result["diffs"]], ["金额不一致", "状态 不一致", "状态 不一致", "状态 不一致"],
       "状态和币种都不一致时，记第一个检查函数的结论")
    eq(result["matched"], 0)
    eq(result["diffs"][0]["amount"], 1000)


def test_edge_reconcile_keeps_inputs_untouched():
    orders = [_order("0000001", 10.00), _order("2", "5.00")]
    bills = [_bill("1", "10.00"),
             {"ref_no": "00000002", "order_no": "GJ2", "amount": "5.00", "status": "VOID", "currency": "CNY",
              "paid_at": datetime(2026, 11, 25, 10, 0, 0)}]
    result = solution.reconcile(orders, bills, START, END)
    eq(result, {"matched": 1, "diffs": [{"ref": "2", "order_no": "GJ2", "type": "MISSING", "amount": 500,
                                         "detail": "渠道没有这笔账单"}]}, "流水号补位的 0 要先去掉再配对")
    eq(bills, [_bill("1", "10.00"),
               {"ref_no": "00000002", "order_no": "GJ2", "amount": "5.00", "status": "VOID", "currency": "CNY",
                "paid_at": datetime(2026, 11, 25, 10, 0, 0)}], "入参不能被修改")


def test_edge_normalize_ref_regression():
    eq(solution.normalize_ref("0"), "0")
    eq(solution.normalize_ref(""), "0")
    eq(solution.normalize_ref("000"), "0")
    eq(solution.normalize_ref("12300"), "12300")
    eq(solution.normalize_ref("100"), "100")
    eq(solution.normalize_ref("00123450"), "123450")


def test_edge_format_amount_regression():
    eq(solution.format_amount(-1), "-0.01")
    eq(solution.format_amount(-100), "-1.00")
    eq(solution.format_amount(-101), "-1.01")
    eq(solution.format_amount(1), "0.01")
    eq(solution.format_amount(-123456), "-1234.56")


def test_edge_in_window_regression():
    check(solution.in_window(datetime(2026, 11, 25, 12, 0, 0), date(2026, 11, 25), date(2026, 11, 25)), "开始 = 结束的同一天")
    check(not solution.in_window(datetime(2026, 11, 24, 0, 0, 0), date(2026, 11, 25), date(2026, 11, 25)), "前一天不算")
    check(not solution.in_window(datetime(2026, 11, 26, 0, 0, 0), date(2026, 11, 25), date(2026, 11, 25)), "后一天不算")
    check(solution.in_window(datetime(2024, 2, 29, 23, 59, 59), date(2024, 2, 29), date(2024, 3, 1)), "闰日")


def test_edge_total_cents_regression():
    eq(solution.total_cents([]), 0)
    eq(solution.total_cents([{"amount": "0"}]), 0)
    rows = [{"amount": "0.10"}, {"amount": 0.2}, {"amount": Decimal("0.30")}]
    eq(solution.total_cents(rows), 60)
    raises(ValueError, solution.total_cents, [{"amount": -1}])


def test_edge_amounts_match_regression():
    check(solution.amounts_match("0.30", 0.1 + 0.2))
    check(solution.amounts_match(100, "100.00"))
    check(solution.amounts_match(Decimal("19.99"), 19.99))
    check(not solution.amounts_match("19.99", "19.98"))
    check(not solution.amounts_match(0, "0.01"))


def test_edge_sort_diffs_regression():
    diffs = [{"amount": 300, "ref": "a"}, {"amount": None, "ref": "b"}, {"amount": 100, "ref": "c"},
             {"amount": None, "ref": "d"}, {"amount": 0, "ref": "e"}]
    got = solution.sort_diffs(diffs)
    eq([d["ref"] for d in got], ["b", "d", "e", "c", "a"], "None 在最前，然后 0、100、300")
    eq([d["ref"] for d in diffs], ["a", "b", "c", "d", "e"], "返回新列表，不改入参")
