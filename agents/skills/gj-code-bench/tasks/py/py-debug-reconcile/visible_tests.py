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
