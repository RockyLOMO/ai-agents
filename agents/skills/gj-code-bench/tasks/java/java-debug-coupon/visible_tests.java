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
}
