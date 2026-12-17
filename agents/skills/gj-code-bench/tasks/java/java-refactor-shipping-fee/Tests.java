import java.math.BigDecimal;
import java.math.RoundingMode;
import java.util.Random;

public class Tests extends Checks {

    static BigDecimal legacyCalc(String region, BigDecimal weightKg, boolean bulky, int memberLevel) {
        if (region == null || weightKg == null) {
            throw new IllegalArgumentException("region 和 weightKg 不能为空");
        }
        if (weightKg.signum() <= 0 || weightKg.compareTo(new BigDecimal(50)) > 0) {
            throw new IllegalArgumentException("重量必须在 0 ~ 50kg 之间");
        }
        if (memberLevel < 0 || memberLevel > 3) {
            throw new IllegalArgumentException("会员等级不合法");
        }
        BigDecimal fee = BigDecimal.ZERO;
        // 续重公斤数：不足 1 公斤按 1 公斤算
        int kg = 1;
        while (new BigDecimal(kg).compareTo(weightKg) < 0) {
            kg = kg + 1;
        }
        BigDecimal extraKg = new BigDecimal(kg - 1);
        if (region.equals("LOCAL")) {
            fee = new BigDecimal(6);
            fee = fee.add(new BigDecimal(1.5).multiply(extraKg));
            if (weightKg.compareTo(new BigDecimal(5)) > 0) {
                if (weightKg.compareTo(new BigDecimal(20)) > 0) {
                    fee = fee.add(new BigDecimal(8)).add(new BigDecimal(30));
                } else {
                    fee = fee.add(new BigDecimal(8));
                }
            }
            if (bulky) {
                fee = fee.add(new BigDecimal(10));
            }
        } else if (region.equals("MAINLAND")) {
            fee = new BigDecimal(10);
            fee = fee.add(new BigDecimal(2.5).multiply(extraKg));
            if (weightKg.compareTo(new BigDecimal(5)) > 0) {
                if (weightKg.compareTo(new BigDecimal(20)) > 0) {
                    fee = fee.add(new BigDecimal(8)).add(new BigDecimal(30));
                } else {
                    fee = fee.add(new BigDecimal(8));
                }
            }
            if (bulky) {
                fee = fee.add(new BigDecimal(10));
            }
        } else if (region.equals("REMOTE")) {
            fee = new BigDecimal(18);
            fee = fee.add(new BigDecimal(6).multiply(extraKg));
            if (weightKg.compareTo(new BigDecimal(5)) > 0) {
                if (weightKg.compareTo(new BigDecimal(20)) > 0) {
                    fee = fee.add(new BigDecimal(8)).add(new BigDecimal(30));
                } else {
                    fee = fee.add(new BigDecimal(8));
                }
            }
            if (bulky) {
                fee = fee.add(new BigDecimal(25));
            }
        } else if (region.equals("OVERSEAS")) {
            fee = new BigDecimal(30);
            fee = fee.add(new BigDecimal(12).multiply(extraKg));
            if (weightKg.compareTo(new BigDecimal(5)) > 0) {
                if (weightKg.compareTo(new BigDecimal(20)) > 0) {
                    fee = fee.add(new BigDecimal(8)).add(new BigDecimal(30));
                } else {
                    fee = fee.add(new BigDecimal(8));
                }
            }
            if (bulky) {
                fee = fee.add(new BigDecimal(60));
            }
        } else {
            throw new IllegalArgumentException("不支持的地区：" + region);
        }
        // ===== 会员权益 =====
        if (memberLevel > 0) {
            if (memberLevel == 1) {
                // 银卡：首重免费
                if (region.equals("LOCAL")) {
                    fee = fee.subtract(new BigDecimal(6));
                } else if (region.equals("MAINLAND")) {
                    fee = fee.subtract(new BigDecimal(10));
                } else if (region.equals("REMOTE")) {
                    fee = fee.subtract(new BigDecimal(18));
                } else {
                    fee = fee.subtract(new BigDecimal(30));
                }
            } else {
                if (memberLevel == 2) {
                    // 金卡：首重费和超重附加费打 85 折，续重费和大件费不打折
                    BigDecimal discountPart = new BigDecimal(0);
                    if (region.equals("LOCAL")) {
                        discountPart = new BigDecimal(6);
                    } else if (region.equals("MAINLAND")) {
                        discountPart = new BigDecimal(10);
                    } else if (region.equals("REMOTE")) {
                        discountPart = new BigDecimal(18);
                    } else {
                        discountPart = new BigDecimal(30);
                    }
                    if (weightKg.compareTo(new BigDecimal(5)) > 0) {
                        discountPart = discountPart.add(new BigDecimal(8));
                    }
                    if (weightKg.compareTo(new BigDecimal(20)) > 0) {
                        discountPart = discountPart.add(new BigDecimal(30));
                    }
                    BigDecimal rest = fee.subtract(discountPart);
                    fee = discountPart.multiply(new BigDecimal(85)).divide(new BigDecimal(100)).setScale(2, RoundingMode.HALF_UP).add(rest);
                } else {
                    // 黑卡：同城和国内普通地区的非大件免运费，其余情况首重费和超重附加费打 5 折
                    BigDecimal discountPart = new BigDecimal(0);
                    if (region.equals("LOCAL")) {
                        discountPart = new BigDecimal(6);
                    } else if (region.equals("MAINLAND")) {
                        discountPart = new BigDecimal(10);
                    } else if (region.equals("REMOTE")) {
                        discountPart = new BigDecimal(18);
                    } else {
                        discountPart = new BigDecimal(30);
                    }
                    if (weightKg.compareTo(new BigDecimal(5)) > 0) {
                        discountPart = discountPart.add(new BigDecimal(8));
                    }
                    if (weightKg.compareTo(new BigDecimal(20)) > 0) {
                        discountPart = discountPart.add(new BigDecimal(30));
                    }
                    BigDecimal rest = fee.subtract(discountPart);
                    if (bulky == false) {
                        if (region.equals("LOCAL") || region.equals("MAINLAND")) {
                            fee = new BigDecimal(0);
                        } else {
                            fee = discountPart.multiply(new BigDecimal(50)).divide(new BigDecimal(100)).setScale(2, RoundingMode.HALF_UP).add(rest);
                        }
                    } else {
                        fee = discountPart.multiply(new BigDecimal(50)).divide(new BigDecimal(100)).setScale(2, RoundingMode.HALF_UP).add(rest);
                    }
                }
            }
        }
        return fee.setScale(2, RoundingMode.HALF_UP);
    }

    static final Class<IllegalArgumentException> IAE = IllegalArgumentException.class;
    static final String[] REGIONS = {"LOCAL", "MAINLAND", "REMOTE", "OVERSEAS"};

    static BigDecimal bd(String weight) {
        return new BigDecimal(weight);
    }

    /** 重构后的实现算一遍；抛 IllegalArgumentException 时返回 null（别的异常直接冒出来）。 */
    static BigDecimal fee(String region, BigDecimal weight, boolean bulky, int level) {
        try {
            return ShippingFee.calc(region, weight, bulky, level);
        } catch (IllegalArgumentException e) {
            return null;
        }
    }

    /** 重构前的原始实现算一遍；抛 IllegalArgumentException 时返回 null。 */
    static BigDecimal legacy(String region, BigDecimal weight, boolean bulky, int level) {
        try {
            return legacyCalc(region, weight, bulky, level);
        } catch (IllegalArgumentException e) {
            return null;
        }
    }

    /** 两边必须一致：都抛 IllegalArgumentException，或者金额相等且都保留 2 位小数。 */
    static void sameFee(String what, String region, String weight, boolean bulky, int level) {
        BigDecimal want = legacy(region, bd(weight), bulky, level);
        BigDecimal got = fee(region, bd(weight), bulky, level);
        if (want == null || got == null) {
            check(want == null && got == null, what + "：原实现" + (want == null ? "抛 IllegalArgumentException" : "返回 " + want)
                    + "，重构后" + (got == null ? "抛 IllegalArgumentException" : "返回 " + got));
            return;
        }
        eq(got, want, what + " 的运费");
        eq(got.scale(), 2, what + "：返回值应保留 2 位小数");
    }

    static void test_basic_examples() {
        eq(fee("LOCAL", bd("1"), false, 0), new BigDecimal("6.00"), "同城 1 公斤，普通会员");
        eq(fee("MAINLAND", bd("2.5"), false, 0), new BigDecimal("15.00"), "国内普通地区 2.5 公斤");
        eq(fee("REMOTE", bd("6"), true, 0), new BigDecimal("81.00"), "偏远地区 6 公斤大件");
        eq(fee("OVERSEAS", bd("1.01"), true, 0), new BigDecimal("102.00"), "海外 1.01 公斤大件");
        eq(fee("MAINLAND", bd("20.5"), false, 0), new BigDecimal("98.00"), "20.5 公斤：两档超重附加费都收");
        eq(fee("MAINLAND", bd("2.5"), true, 1), new BigDecimal("15.00"), "银卡：首重免费");
        eq(fee("MAINLAND", bd("2.5"), true, 2), new BigDecimal("23.50"), "金卡：首重费打 85 折");
        eq(fee("LOCAL", bd("1"), false, 3), new BigDecimal("0.00"), "黑卡：同城非大件免运费");
        eq(fee("LOCAL", bd("30"), true, 3), new BigDecimal("75.50"), "黑卡：同城大件不免，首重和超重附加费打 5 折");
        eq(fee("REMOTE", bd("30"), false, 3), new BigDecimal("202.00"), "黑卡：偏远地区首重和超重附加费打 5 折");
        check(fee("LOCAL", bd("0"), false, 0) == null, "重量为 0 抛 IllegalArgumentException");
        check(fee("local", bd("1"), false, 0) == null, "地区代码区分大小写");
        check(fee("MAINLAND", bd("1"), false, 4) == null, "会员等级不合法");
        for (Object[] row : new Object[][] {{"LOCAL", "1", false, 0}, {"MAINLAND", "2.5", false, 0}, {"REMOTE", "6", true, 0},
                {"OVERSEAS", "1.01", true, 0}, {"MAINLAND", "20.5", false, 0}, {"MAINLAND", "2.5", true, 1},
                {"MAINLAND", "2.5", true, 2}, {"LOCAL", "1", false, 3}, {"LOCAL", "30", true, 3}, {"REMOTE", "30", false, 3},
                {"LOCAL", "0", false, 0}, {"local", "1", false, 0}, {"MAINLAND", "1", false, 4}}) {
            sameFee("示例 " + row[0] + " " + row[1] + "kg 大件=" + row[2] + " 等级 " + row[3], (String) row[0], (String) row[1],
                    (Boolean) row[2], (Integer) row[3]);
        }
    }

    static void test_basic_each_region() {
        String[] firstFee = {"6.00", "10.00", "18.00", "30.00"};
        String[] twoKgBulky = {"17.50", "22.50", "49.00", "102.00"};
        String[] oneKgSilver = {"0.00", "0.00", "0.00", "0.00"};
        String[] oneKgBlack = {"0.00", "0.00", "9.00", "15.00"};
        String[] oneKgBulkyBlack = {"13.00", "15.00", "34.00", "75.00"};
        String[] heavyGold = {"80.90", "113.30", "221.60", "405.80"};
        String[] heavyBlack = {"0.00", "0.00", "202.00", "382.00"};
        for (int i = 0; i < REGIONS.length; i++) {
            String r = REGIONS[i];
            eq(fee(r, bd("1"), false, 0), new BigDecimal(firstFee[i]), r + "：首重费");
            eq(fee(r, bd("2"), true, 0), new BigDecimal(twoKgBulky[i]), r + "：2 公斤大件");
            eq(fee(r, bd("1"), false, 1), new BigDecimal(oneKgSilver[i]), r + "：银卡 1 公斤");
            eq(fee(r, bd("1"), false, 3), new BigDecimal(oneKgBlack[i]), r + "：黑卡 1 公斤");
            eq(fee(r, bd("1"), true, 3), new BigDecimal(oneKgBulkyBlack[i]), r + "：黑卡 1 公斤大件");
            eq(fee(r, bd("30"), false, 2), new BigDecimal(heavyGold[i]), r + "：金卡 30 公斤");
            eq(fee(r, bd("30"), true, 2), new BigDecimal(heavyGold[i]).add(new BigDecimal(bulkyFee(i))), r + "：金卡 30 公斤大件");
            eq(fee(r, bd("30"), false, 3), new BigDecimal(heavyBlack[i]), r + "：黑卡 30 公斤");
            sameFee(r + "：普通会员 30 公斤", r, "30", false, 0);
            sameFee(r + "：银卡 30 公斤", r, "30", false, 1);
            sameFee(r + "：黑卡 30 公斤大件", r, "30", true, 3);
            sameFee(r + "：金卡 1.01 公斤", r, "1.01", false, 2);
        }
    }

    static String bulkyFee(int regionIndex) {
        return new String[] {"10.00", "10.00", "25.00", "60.00"}[regionIndex];
    }

    static void test_basic_extra_weight_rounding() {
        eq(fee("MAINLAND", bd("1"), false, 0), new BigDecimal("10.00"), "1 公斤：没有续重");
        eq(fee("MAINLAND", bd("1.01"), false, 0), new BigDecimal("12.50"), "1.01 公斤：续重按 1 公斤算");
        eq(fee("MAINLAND", bd("2"), false, 0), new BigDecimal("12.50"), "2 公斤：续重 1 公斤");
        eq(fee("MAINLAND", bd("2.01"), false, 0), new BigDecimal("15.00"), "2.01 公斤：续重按 2 公斤算");
        eq(fee("MAINLAND", bd("3.2"), false, 0), new BigDecimal("17.50"), "3.2 公斤：续重 3 公斤");
        eq(fee("LOCAL", bd("1.5"), false, 0), new BigDecimal("7.50"), "同城 1.5 公斤");
        eq(fee("OVERSEAS", bd("1.5"), false, 0), new BigDecimal("42.00"), "海外 1.5 公斤");
        eq(fee("REMOTE", bd("0.2"), false, 0), new BigDecimal("18.00"), "0.2 公斤");
        eq(fee("REMOTE", bd("0.001"), false, 0), new BigDecimal("18.00"), "很轻也算首重");
    }

    static void test_basic_overweight_tiers() {
        eq(fee("MAINLAND", bd("5"), false, 0), new BigDecimal("20.00"), "5 公斤：没有超重附加费");
        eq(fee("MAINLAND", bd("5.01"), false, 0), new BigDecimal("30.50"), "5.01 公斤：加收 8 元");
        eq(fee("MAINLAND", bd("20"), false, 0), new BigDecimal("65.50"), "20 公斤：只收第一档");
        eq(fee("MAINLAND", bd("20.01"), false, 0), new BigDecimal("98.00"), "20.01 公斤：两档都收");
        eq(fee("MAINLAND", bd("49.99"), false, 0), new BigDecimal("170.50"), "49.99 公斤");
        eq(fee("MAINLAND", bd("50"), false, 0), new BigDecimal("170.50"), "50 公斤：上限（含）");
        check(fee("MAINLAND", bd("50.01"), false, 0) == null, "超过 50 公斤抛 IllegalArgumentException");
    }

    static void test_basic_member_levels() {
        eq(fee("REMOTE", bd("30"), false, 1), new BigDecimal("212.00"), "银卡：首重免费，其余照收");
        eq(fee("REMOTE", bd("30"), false, 2), new BigDecimal("221.60"), "金卡：首重费 + 超重附加费打 85 折");
        eq(fee("REMOTE", bd("30"), false, 3), new BigDecimal("202.00"), "黑卡：偏远地区打 5 折");
        eq(fee("OVERSEAS", bd("30"), false, 1), new BigDecimal("386.00"), "银卡：首重免费，续重费和超重附加费照收");
        eq(fee("OVERSEAS", bd("30"), true, 1), new BigDecimal("446.00"), "银卡：大件费照收");
        eq(fee("OVERSEAS", bd("30"), true, 2), new BigDecimal("465.80"), "金卡：大件费不打折");
        eq(fee("OVERSEAS", bd("30"), true, 3), new BigDecimal("442.00"), "黑卡：海外大件");
        eq(fee("MAINLAND", bd("30"), false, 1), new BigDecimal("110.50"), "银卡：超重附加费照收");
        eq(fee("MAINLAND", bd("30"), true, 1), new BigDecimal("120.50"), "银卡：普通地区大件费照收");
        eq(fee("MAINLAND", bd("30"), true, 3), new BigDecimal("106.50"), "黑卡：普通地区大件不免运费");
    }

    static void test_edge_validation() {
        raises(IAE, () -> ShippingFee.calc(null, BigDecimal.ONE, false, 0));
        raises(IAE, () -> ShippingFee.calc("MAINLAND", null, false, 0));
        raises(IAE, () -> ShippingFee.calc("MARS", BigDecimal.ONE, false, 0));
        raises(IAE, () -> ShippingFee.calc(" MAINLAND", BigDecimal.ONE, false, 0));
        raises(IAE, () -> ShippingFee.calc("", BigDecimal.ONE, false, 0));
        raises(IAE, () -> ShippingFee.calc("MAINLAND", BigDecimal.ZERO, false, 0));
        raises(IAE, () -> ShippingFee.calc("MAINLAND", new BigDecimal("-1"), false, 0));
        raises(IAE, () -> ShippingFee.calc("MAINLAND", new BigDecimal("-0.001"), false, 0));
        raises(IAE, () -> ShippingFee.calc("MAINLAND", new BigDecimal("50.001"), false, 0));
        raises(IAE, () -> ShippingFee.calc("MAINLAND", new BigDecimal("100"), false, 0));
        raises(IAE, () -> ShippingFee.calc("MAINLAND", BigDecimal.ONE, false, -1));
        raises(IAE, () -> ShippingFee.calc("MAINLAND", BigDecimal.ONE, false, 4));
        raises(IAE, () -> ShippingFee.calc("MARS", new BigDecimal("60"), false, 9));
        eq(fee("MAINLAND", BigDecimal.ONE, false, 0), new BigDecimal("10.00"), "等级 0 合法");
        eq(fee("MAINLAND", BigDecimal.ONE, false, 3), new BigDecimal("0.00"), "等级 3 合法");
    }

    static void test_edge_scale_is_two() {
        for (String r : REGIONS) {
            for (String w : new String[] {"0.001", "1", "1.01", "5", "5.01", "20", "20.01", "50"}) {
                for (int level = 0; level < 4; level++) {
                    for (boolean bulky : new boolean[] {false, true}) {
                        BigDecimal got = fee(r, bd(w), bulky, level);
                        check(got != null, "合法输入不应抛异常");
                        eq(got.scale(), 2, r + " " + w + "kg 大件=" + bulky + " 等级 " + level + "：scale 必须是 2");
                    }
                }
            }
        }
    }

    static void test_edge_grid_matches_legacy() {
        String[] weights = {"0.01", "1", "1.01", "1.5", "2", "2.01", "3.2", "5", "5.01", "10", "20", "20.01", "49.99", "50"};
        for (String r : REGIONS) {
            for (String w : weights) {
                for (boolean bulky : new boolean[] {false, true}) {
                    for (int level = 0; level < 4; level++) {
                        sameFee("网格 " + r + " " + w + "kg 大件=" + bulky + " 等级 " + level, r, w, bulky, level);
                    }
                }
            }
        }
    }

    static void test_edge_random_matches_legacy() {
        Random rng = new Random(20261126L);
        String[] regions = {"LOCAL", "MAINLAND", "REMOTE", "OVERSEAS", "local", "MARS", ""};
        for (int i = 0; i < 20000; i++) {
            String region = rng.nextInt(40) == 0 ? null : regions[rng.nextInt(regions.length)];
            BigDecimal weight = BigDecimal.valueOf(rng.nextInt(5200), 2);      // 0.00 ~ 51.99
            boolean bulky = rng.nextBoolean();
            int level = rng.nextInt(6) - 1;                                    // -1 ~ 4
            BigDecimal want = legacy(region, weight, bulky, level);
            BigDecimal got = fee(region, weight, bulky, level);
            if (want == null || got == null) {
                check(want == null && got == null, "随机第 " + i + " 组（" + region + "，" + weight + "kg，大件=" + bulky + "，等级 "
                        + level + "）：原实现" + (want == null ? "抛 IllegalArgumentException" : "返回 " + want) + "，重构后"
                        + (got == null ? "抛 IllegalArgumentException" : "返回 " + got));
            } else {
                eq(got, want, "随机第 " + i + " 组（" + region + "，" + weight + "kg，大件=" + bulky + "，等级 " + level + "）");
                eq(got.scale(), 2, "随机第 " + i + " 组：返回值应保留 2 位小数");
            }
        }
    }
}
