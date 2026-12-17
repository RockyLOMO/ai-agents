import java.math.BigDecimal;
import java.time.LocalDate;
import java.util.List;

/**
 * 优惠券服务的已有测试（仓库里现有的）。每个用例是一个以 test_ 开头的静态方法；eq / check / raises 是断言。
 */
public class Tests extends Checks {

    static final Class<IllegalArgumentException> IAE = IllegalArgumentException.class;
    static final LocalDate D = LocalDate.of(2026, 5, 20);
    static final Long ALICE = 1L;
    static final Long BOB = 2L;

    /**
     * 模板 1：满 100 减 10，限量 2 张、每人限领 1 张；模板 2：8.5 折，无门槛、不限量、不限领；
     * 模板 3：无门槛的 5 元满减券，不限量、不限领。可用日期都是 2026-05-01 ~ 2026-05-31。
     */
    static CouponService service() {
        CouponService s = new CouponService();
        s.createTemplate(CouponService.TYPE_CASH, new BigDecimal("10"), 0, new BigDecimal("100"),
                LocalDate.of(2026, 5, 1), LocalDate.of(2026, 5, 31), 2, 1);
        s.createTemplate(CouponService.TYPE_DISCOUNT, null, 85, null,
                LocalDate.of(2026, 5, 1), LocalDate.of(2026, 5, 31), 0, 0);
        s.createTemplate(CouponService.TYPE_CASH, new BigDecimal("5"), 0, null,
                LocalDate.of(2026, 5, 1), LocalDate.of(2026, 5, 31), 0, 0);
        return s;
    }

    /** 该用户手里第一张券的编号。 */
    static int firstCoupon(CouponService s, Long userId) {
        return s.couponsOf(userId).get(0).getId();
    }

    static void test_basic_issue_and_remaining() {
        CouponService s = service();
        eq(s.remaining(1), 2, "限量 2 张，还没人领");
        eq(s.remaining(2), Integer.MAX_VALUE, "不限量");
        eq(s.issue(1, ALICE), true, "Alice 领满减券");
        eq(s.remaining(1), 1, "剩 1 张");
        eq(s.issue(1, ALICE), false, "每人限领 1 张");
        eq(s.issue(1, BOB), true, "Bob 领满减券");
        eq(s.issue(1, 3L), false, "领完了");
        eq(s.remaining(1), 0, "剩 0 张");
        eq(s.issue(2, ALICE), true, "折扣券不限量");
        eq(s.issue(2, ALICE), true, "折扣券不限领");
        eq(s.remaining(2), Integer.MAX_VALUE, "不限量");
        raises(IAE, () -> s.issue(99, ALICE));
        raises(IAE, () -> s.issue(1, null));
    }

    static void test_basic_discount_cash() {
        CouponService s = service();
        s.issue(3, ALICE);
        int c = firstCoupon(s, ALICE);
        eq(s.discountFor(c, new BigDecimal("200")), new BigDecimal("5.00"), "满减券抵扣面值");
        eq(s.discountFor(c, new BigDecimal("120.5")).scale(), 2, "保留 2 位小数");
        eq(s.discountFor(c, new BigDecimal("3")), new BigDecimal("3.00"), "面值大于订单金额时按订单金额抵扣");
    }

    static void test_basic_discount_percent() {
        CouponService s = service();
        s.issue(2, ALICE);
        int c = firstCoupon(s, ALICE);
        eq(s.discountFor(c, new BigDecimal("200")), new BigDecimal("30.00"), "8.5 折：200 元抵扣 30");
        eq(s.discountFor(c, new BigDecimal("100")), new BigDecimal("15.00"), "8.5 折：100 元抵扣 15");
        eq(s.discountFor(c, new BigDecimal("0")), new BigDecimal("0.00"), "0 元订单抵扣 0");
    }

    static void test_basic_can_use() {
        CouponService s = service();
        s.issue(1, ALICE);
        s.issue(2, ALICE);
        int cash = firstCoupon(s, ALICE);
        int disc = s.couponsOf(ALICE).get(1).getId();
        eq(s.canUse(cash, ALICE, new BigDecimal("100"), D), true, "自己的券，金额够，日期在有效期内");
        eq(s.canUse(cash, ALICE, new BigDecimal("99.99"), D), false, "不满 100 元");
        eq(s.canUse(cash, ALICE, BigDecimal.ZERO, D), false, "0 元订单");
        eq(s.canUse(cash, ALICE, new BigDecimal("150"), LocalDate.of(2026, 4, 30)), false, "还没到可用日期");
        eq(s.canUse(cash, ALICE, new BigDecimal("150"), LocalDate.of(2026, 6, 1)), false, "已过可用日期");
        eq(s.canUse(cash, ALICE, new BigDecimal("150"), LocalDate.of(2026, 5, 1)), true, "validFrom 当天可用");
        eq(s.canUse(cash, ALICE, new BigDecimal("150"), LocalDate.of(2026, 5, 31)), true, "validTo 当天可用");
        eq(s.canUse(cash, BOB, new BigDecimal("150"), D), false, "不是 Bob 的券");
        eq(s.canUse(disc, ALICE, new BigDecimal("0.01"), D), true, "无门槛的折扣券");
        raises(IAE, () -> s.canUse(99, ALICE, new BigDecimal("100"), D));
    }

    static void test_basic_redeem() {
        CouponService s = service();
        s.issue(2, ALICE);
        s.issue(2, ALICE);
        s.issue(2, BOB);
        int c1 = firstCoupon(s, ALICE);
        int c2 = s.couponsOf(ALICE).get(1).getId();
        eq(s.redeem(c1, BOB, new BigDecimal("100"), D), null, "不是自己的券不能核销");
        eq(s.redeem(c1, ALICE, new BigDecimal("100"), D), new BigDecimal("15.00"), "核销返回抵扣金额");
        eq(s.canUse(c1, ALICE, new BigDecimal("100"), D), false, "核销后不能再核销");
        eq(s.redeem(c1, ALICE, new BigDecimal("100"), D), null, "第二次核销返回 null");
        eq(s.couponsOf(ALICE).size(), 1, "核销后从该用户的券里移除");
        eq(s.couponsOf(ALICE).get(0).getId(), c2, "剩下的应该是另一张");
        eq(s.redeem(c2, ALICE, new BigDecimal("200"), D), new BigDecimal("30.00"), "核销第二张");
        eq(s.couponsOf(ALICE).size(), 0, "两张都核销后没有券了");
        eq(s.couponsOf(BOB).size(), 1, "别人的券不受影响");
    }

    static void test_basic_coupons_of() {
        CouponService s = service();
        eq(s.couponsOf(ALICE), List.of(), "还没领券");
        s.issue(2, ALICE);
        s.issue(2, BOB);
        s.issue(2, ALICE);
        List<CouponService.Coupon> mine = s.couponsOf(ALICE);
        eq(mine.size(), 2, "Alice 有 2 张");
        eq(mine.get(0).getTemplateId(), 2, "都是折扣券");
        eq(mine.get(1).getTemplateId(), 2, "都是折扣券");
        check(mine.get(0).getId() < mine.get(1).getId(), "按领取先后排列");
        eq(mine.get(0).getUserId(), ALICE, "userId");
        eq(mine.get(0).isUsed(), false, "还没核销");
        eq(s.couponsOf(BOB).size(), 1, "Bob 有 1 张");
        raises(IAE, () -> s.couponsOf(null));
    }

    static void test_basic_points() {
        CouponService s = new CouponService();
        eq(s.pointsFor(new BigDecimal("99.99")), 1980L, "99 元 × 10 × 2");
        eq(s.pointsFor(new BigDecimal("100")), 2000L, "100 元");
        eq(s.pointsFor(new BigDecimal("0.99")), 0L, "不足 1 元不计");
        eq(s.pointsFor(BigDecimal.ZERO), 0L, "0 元");
        raises(IAE, () -> s.pointsFor(null));
        raises(IAE, () -> s.pointsFor(new BigDecimal("-0.01")));
    }

    static void test_edge_template_args() {
        CouponService s = new CouponService();
        LocalDate from = LocalDate.of(2026, 5, 1);
        LocalDate to = LocalDate.of(2026, 5, 31);
        eq(s.createTemplate(CouponService.TYPE_CASH, new BigDecimal("10"), 0, null, from, to, 0, 0), 1, "第一个模板编号是 1");
        eq(s.createTemplate(CouponService.TYPE_DISCOUNT, null, 88, null, from, to, 0, 0), 2, "编号递增");
        eq(s.createTemplate(CouponService.TYPE_CASH, new BigDecimal("5"), 0, null, to, to, 0, 0), 3, "validFrom 等于 validTo");
        raises(IAE, () -> s.createTemplate("GIFT", new BigDecimal("10"), 0, null, from, to, 0, 0));
        raises(IAE, () -> s.createTemplate(null, new BigDecimal("10"), 0, null, from, to, 0, 0));
        raises(IAE, () -> s.createTemplate(CouponService.TYPE_CASH, null, 0, null, from, to, 0, 0));
        raises(IAE, () -> s.createTemplate(CouponService.TYPE_CASH, BigDecimal.ZERO, 0, null, from, to, 0, 0));
        raises(IAE, () -> s.createTemplate(CouponService.TYPE_CASH, new BigDecimal("-1"), 0, null, from, to, 0, 0));
        raises(IAE, () -> s.createTemplate(CouponService.TYPE_DISCOUNT, null, 0, null, from, to, 0, 0));
        raises(IAE, () -> s.createTemplate(CouponService.TYPE_DISCOUNT, null, 100, null, from, to, 0, 0));
        raises(IAE, () -> s.createTemplate(CouponService.TYPE_CASH, new BigDecimal("10"), 0, new BigDecimal("-1"), from, to, 0, 0));
        raises(IAE, () -> s.createTemplate(CouponService.TYPE_CASH, new BigDecimal("10"), 0, null, to, from, 0, 0));
        raises(IAE, () -> s.createTemplate(CouponService.TYPE_CASH, new BigDecimal("10"), 0, null, null, to, 0, 0));
        raises(IAE, () -> s.createTemplate(CouponService.TYPE_CASH, new BigDecimal("10"), 0, null, from, null, 0, 0));
        raises(IAE, () -> s.createTemplate(CouponService.TYPE_CASH, new BigDecimal("10"), 0, null, from, to, -1, 0));
        raises(IAE, () -> s.createTemplate(CouponService.TYPE_CASH, new BigDecimal("10"), 0, null, from, to, 0, -1));
        raises(IAE, () -> s.remaining(99));
        raises(IAE, () -> s.discountFor(99, BigDecimal.ONE));
        raises(IAE, () -> s.discountFor(1, null));
        raises(IAE, () -> s.discountFor(1, new BigDecimal("-1")));
    }

    // ---------------------------------------------------------------- 下面是隐藏用例

    /** 0 元订单：金额的标度各种各样。 */
    static void test_edge_zero_amount_with_scale() {
        CouponService s = service();
        s.issue(2, ALICE);
        int disc = firstCoupon(s, ALICE);
        eq(s.canUse(disc, ALICE, new BigDecimal("0.00"), D), false, "0.00 元的订单不能用券");
        eq(s.canUse(disc, ALICE, new BigDecimal("0.0"), D), false, "0.0 元");
        eq(s.canUse(disc, ALICE, new BigDecimal("0E+2"), D), false, "0E+2 也是 0");
        eq(s.canUse(disc, ALICE, new BigDecimal("-0.01"), D), false, "负数金额");
        eq(s.redeem(disc, ALICE, new BigDecimal("0.00"), D), null, "0.00 元的订单不能核销");
        eq(s.couponsOf(ALICE).size(), 1, "券还在");
        eq(s.canUse(disc, ALICE, new BigDecimal("0.01"), D), true, "无门槛的券，0.01 元就能用");
        eq(s.redeem(disc, ALICE, new BigDecimal("0.01"), D), new BigDecimal("0.00"), "0.01 元用 8.5 折，抵扣 0.00");
        eq(s.couponsOf(ALICE).size(), 0, "核销成功");
    }

    /** 用户编号超出 Long 缓存范围（-128 ~ 127）。 */
    static void test_edge_large_user_ids() {
        CouponService s = service();
        long u1 = 300L;
        long u2 = 10086L;
        long u3 = 2296562527100000L;
        eq(s.issue(2, u1), true, "领取");
        eq(s.issue(2, u2), true, "领取");
        int c1 = firstCoupon(s, u1);
        int c2 = firstCoupon(s, u2);
        eq(s.canUse(c1, u1, new BigDecimal("100"), D), true, "自己的券");
        eq(s.canUse(c1, u2, new BigDecimal("100"), D), false, "不是自己的券");
        eq(s.canUse(c1, u3, new BigDecimal("100"), D), false, "没领过券的用户");
        eq(s.redeem(c2, u2, new BigDecimal("100"), D), new BigDecimal("15.00"), "核销自己的券");
        eq(s.redeem(c1, u2, new BigDecimal("100"), D), null, "不能核销别人的券");
        eq(s.couponsOf(u1).size(), 1, "c1 还在");
        eq(s.couponsOf(u2).size(), 0, "c2 已核销");
        eq(s.couponsOf(u3), List.of(), "没领过券的用户返回空列表");
        // 满减券的限领、限量也按用户区分
        eq(s.issue(1, u1), true, "领满减券");
        eq(s.issue(1, u1), false, "每人限领 1 张");
        eq(s.issue(1, u2), true, "另一个用户");
        eq(s.issue(1, u3), false, "领完了");
        eq(s.redeem(c1, u1, new BigDecimal("100"), D), new BigDecimal("15.00"), "核销");
        eq(s.couponsOf(u1).size(), 1, "还剩满减券");
    }

    /** couponsOf 返回的列表不能是服务内部的那一份。 */
    static void test_edge_coupons_of_returns_copy() {
        CouponService s = service();
        s.issue(2, ALICE);
        s.issue(2, ALICE);
        List<CouponService.Coupon> mine = s.couponsOf(ALICE);
        try {
            mine.clear();
        } catch (UnsupportedOperationException e) {
            // 返回不可修改的列表也算合规
        }
        eq(s.couponsOf(ALICE).size(), 2, "调用方清空拿到的列表，不应影响服务内部");
        try {
            s.couponsOf(ALICE).remove(0);
            s.couponsOf(ALICE).set(0, null);
            s.couponsOf(ALICE).add(null);
        } catch (UnsupportedOperationException e) {
            // 同上
        }
        eq(s.couponsOf(ALICE).size(), 2, "增删改都不影响内部");
        eq(s.couponsOf(ALICE).get(0).isUsed(), false, "内容不变");
        int c = firstCoupon(s, ALICE);
        eq(s.redeem(c, ALICE, new BigDecimal("100"), D), new BigDecimal("15.00"), "核销第一张");
        eq(s.couponsOf(ALICE).size(), 1, "核销之后才会少一张");
    }

    /** 期望值用另一种算法算：整数元部分 × 10 × 2。 */
    static long wantPoints(String amount) {
        return new BigDecimal(amount).toBigInteger().longValueExact() * 10L * 2L;
    }

    /** 积分不能溢出。 */
    static void test_edge_points_no_overflow() {
        CouponService s = new CouponService();
        eq(s.pointsFor(new BigDecimal("107374182.99")), wantPoints("107374182"), "int 范围内的大金额，小数部分不计");
        eq(s.pointsFor(new BigDecimal("107374183")), wantPoints("107374183"), "再大 1 元就超出 int");
        eq(s.pointsFor(new BigDecimal("100000000")), wantPoints("100000000"), "1 亿元");
        eq(s.pointsFor(new BigDecimal("300000000.99")), wantPoints("300000000"), "3 亿元");
        eq(s.pointsFor(new BigDecimal("1000000000")), wantPoints("1000000000"), "10 亿元");
        eq(s.pointsFor(new BigDecimal("2147483647.5")), wantPoints("2147483647"), "21 亿元");
        eq(s.pointsFor(new BigDecimal("123456789.12")), 2469135780L, "小数部分不计");
    }

    /** 可用日期的首尾两天。 */
    static void test_edge_date_boundaries() {
        CouponService s = new CouponService();
        s.createTemplate(CouponService.TYPE_DISCOUNT, null, 90, null, LocalDate.of(2024, 2, 29), LocalDate.of(2024, 2, 29),
                0, 0);
        s.issue(1, ALICE);
        int c = firstCoupon(s, ALICE);
        eq(s.canUse(c, ALICE, BigDecimal.ONE, LocalDate.of(2024, 2, 28)), false, "前一天");
        eq(s.canUse(c, ALICE, BigDecimal.ONE, LocalDate.of(2024, 2, 29)), true, "只有这一天可用");
        eq(s.canUse(c, ALICE, BigDecimal.ONE, LocalDate.of(2024, 3, 1)), false, "后一天");
        s.createTemplate(CouponService.TYPE_DISCOUNT, null, 90, null, LocalDate.of(2025, 12, 31),
                LocalDate.of(2026, 1, 1), 0, 0);
        s.issue(2, BOB);
        int c2 = firstCoupon(s, BOB);
        eq(s.canUse(c2, BOB, BigDecimal.ONE, LocalDate.of(2025, 12, 31)), true, "跨年：第一天");
        eq(s.canUse(c2, BOB, BigDecimal.ONE, LocalDate.of(2026, 1, 1)), true, "跨年：最后一天");
        eq(s.canUse(c2, BOB, BigDecimal.ONE, LocalDate.of(2026, 1, 2)), false, "过期");
    }

    /** 折扣金额必须精确计算，四舍五入（HALF_UP）到分。 */
    static void test_edge_discount_rounding() {
        CouponService s = new CouponService();
        LocalDate from = LocalDate.of(2026, 1, 1);
        LocalDate to = LocalDate.of(2026, 12, 31);
        s.createTemplate(CouponService.TYPE_DISCOUNT, null, 85, null, from, to, 0, 0);      // 8.5 折
        s.createTemplate(CouponService.TYPE_DISCOUNT, null, 33, null, from, to, 0, 0);      // 3.3 折
        s.createTemplate(CouponService.TYPE_DISCOUNT, null, 99, null, from, to, 0, 0);      // 9.9 折
        s.createTemplate(CouponService.TYPE_DISCOUNT, null, 1, null, from, to, 0, 0);       // 0.1 折
        s.issue(1, ALICE);
        s.issue(2, ALICE);
        s.issue(3, ALICE);
        s.issue(4, ALICE);
        int c85 = s.couponsOf(ALICE).get(0).getId();
        int c33 = s.couponsOf(ALICE).get(1).getId();
        int c99 = s.couponsOf(ALICE).get(2).getId();
        int c1 = s.couponsOf(ALICE).get(3).getId();
        eq(s.discountFor(c85, new BigDecimal("10.10")), new BigDecimal("1.52"), "10.10 × 15% = 1.515，进位成 1.52");
        eq(s.discountFor(c85, new BigDecimal("99.99")), new BigDecimal("15.00"), "99.99 × 15% = 14.9985，进位成 15.00");
        eq(s.discountFor(c85, new BigDecimal("0.30")), new BigDecimal("0.05"), "0.045 → 0.05（HALF_UP，不是银行家舍入）");
        eq(s.discountFor(c85, new BigDecimal("0.70")), new BigDecimal("0.11"), "0.105 → 0.11（HALF_UP，不是银行家舍入）");
        eq(s.discountFor(c85, new BigDecimal("0.10")), new BigDecimal("0.02"), "0.015 → 0.02");
        eq(s.discountFor(c85, new BigDecimal("0.01")), new BigDecimal("0.00"), "0.0015 → 0.00");
        eq(s.discountFor(c85, new BigDecimal("123456789.12")), new BigDecimal("18518518.37"), "金额很大也要精确");
        eq(s.discountFor(c33, new BigDecimal("100")), new BigDecimal("67.00"), "3.3 折：100 元抵扣 67");
        eq(s.discountFor(c33, new BigDecimal("10.10")), new BigDecimal("6.77"), "10.10 × 67% = 6.767 → 6.77");
        eq(s.discountFor(c99, new BigDecimal("100")), new BigDecimal("1.00"), "9.9 折：100 元抵扣 1");
        eq(s.discountFor(c1, new BigDecimal("100")), new BigDecimal("99.00"), "0.1 折：100 元抵扣 99");
        eq(s.discountFor(c99, new BigDecimal("0.01")).scale(), 2, "scale 是 2");
        eq(s.discountFor(c33, new BigDecimal("33.33")).scale(), 2, "scale 是 2");
    }

    /** 限领、限量与核销的关系：限领和限量计的都是「领取次数」，核销不会把名额还回去。 */
    static void test_edge_quota_and_limit_flow() {
        CouponService s = new CouponService();
        s.createTemplate(CouponService.TYPE_DISCOUNT, null, 90, null, LocalDate.of(2026, 5, 1), LocalDate.of(2026, 5, 31),
                3, 2);
        eq(s.issue(1, ALICE), true, "Alice 第 1 张");
        eq(s.issue(1, ALICE), true, "Alice 第 2 张");
        eq(s.issue(1, ALICE), false, "每人限领 2 张");
        eq(s.issue(1, BOB), true, "Bob 第 1 张");
        eq(s.remaining(1), 0, "领完了");
        eq(s.issue(1, 3L), false, "别人也领不到");
        int c = firstCoupon(s, ALICE);
        eq(s.redeem(c, ALICE, BigDecimal.ONE, D), new BigDecimal("0.10"), "核销一张");
        eq(s.issue(1, ALICE), false, "核销不会让已领取的数量减少");
        eq(s.remaining(1), 0, "剩余数量不变");
        eq(s.couponsOf(ALICE).size(), 1, "手里还剩 1 张");
    }

    /** 核销的完整流程。 */
    static void test_edge_redeem_flow() {
        CouponService s = service();
        s.issue(1, ALICE);
        int cash = firstCoupon(s, ALICE);
        eq(s.redeem(cash, ALICE, new BigDecimal("99.99"), D), null, "不满 100 不能用");
        eq(s.canUse(cash, ALICE, new BigDecimal("100"), D), true, "没核销成功，券还能用");
        eq(s.redeem(cash, ALICE, new BigDecimal("250"), D), new BigDecimal("10.00"), "核销");
        eq(s.canUse(cash, ALICE, new BigDecimal("250"), D), false, "已核销");
        eq(s.redeem(cash, ALICE, new BigDecimal("250"), D), null, "不能再核销");
        eq(s.couponsOf(ALICE), List.of(), "券已移除");
        raises(IAE, () -> s.redeem(99, ALICE, BigDecimal.ONE, D));
        raises(IAE, () -> s.redeem(cash, null, BigDecimal.ONE, D));
        raises(IAE, () -> s.redeem(cash, ALICE, null, D));
        raises(IAE, () -> s.redeem(cash, ALICE, BigDecimal.ONE, null));
        raises(IAE, () -> s.canUse(cash, ALICE, BigDecimal.ONE, null));
    }
}
