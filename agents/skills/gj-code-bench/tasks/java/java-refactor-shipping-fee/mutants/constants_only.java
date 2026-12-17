import java.math.BigDecimal;
import java.math.RoundingMode;

/**
 * 运费计算。对外只有 calc 一个静态方法，签名不能改。
 */
public class ShippingFee {

    private static final BigDecimal MAX_KG = new BigDecimal("50");
    private static final BigDecimal OVERWEIGHT_KG = new BigDecimal("5");
    private static final BigDecimal HEAVY_KG = new BigDecimal("20");
    private static final BigDecimal FIRST_LOCAL = new BigDecimal("6");
    private static final BigDecimal PER_KG_LOCAL = new BigDecimal("1.5");
    private static final BigDecimal OVERWEIGHT_FEE = new BigDecimal("8");
    private static final BigDecimal THIRTY = new BigDecimal("30");
    private static final BigDecimal TEN = new BigDecimal("10");
    private static final BigDecimal PER_KG_MAINLAND = new BigDecimal("2.5");
    private static final BigDecimal FIRST_REMOTE = new BigDecimal("18");
    private static final BigDecimal BULKY_REMOTE = new BigDecimal("25");
    private static final BigDecimal PER_KG_OVERSEAS = new BigDecimal("12");
    private static final BigDecimal BULKY_OVERSEAS = new BigDecimal("60");
    private static final BigDecimal GOLD_NUM = new BigDecimal("85");
    private static final BigDecimal HUNDRED = new BigDecimal("100");
    private static final BigDecimal ZERO = new BigDecimal("0");
    private static final BigDecimal MAX_LEVEL = new BigDecimal("3");

    /**
     * 计算一件商品的运费（元）。
     *
     * @param region      地区：LOCAL（同城）、MAINLAND（国内普通地区）、REMOTE（偏远地区）、OVERSEAS（港澳台及海外）
     * @param weightKg    重量（公斤），大于 0、不超过 50
     * @param bulky       是否大件
     * @param memberLevel 会员等级：0 普通、1 银卡、2 金卡、3 黑卡
     * @return 运费（元），保留 2 位小数
     * @throws IllegalArgumentException 地区、重量或会员等级不合法
     */
    public static BigDecimal calc(String region, BigDecimal weightKg, boolean bulky, int memberLevel) {
        if (region == null || weightKg == null) {
            throw new IllegalArgumentException("region 和 weightKg 不能为空");
        }
        if (weightKg.signum() <= 0 || weightKg.compareTo(MAX_KG) > 0) {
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
            fee = FIRST_LOCAL;
            fee = fee.add(PER_KG_LOCAL.multiply(extraKg));
            if (weightKg.compareTo(OVERWEIGHT_KG) > 0) {
                if (weightKg.compareTo(HEAVY_KG) > 0) {
                    fee = fee.add(OVERWEIGHT_FEE).add(THIRTY);
                } else {
                    fee = fee.add(OVERWEIGHT_FEE);
                }
            }
            if (bulky) {
                fee = fee.add(TEN);
            }
        } else if (region.equals("MAINLAND")) {
            fee = TEN;
            fee = fee.add(PER_KG_MAINLAND.multiply(extraKg));
            if (weightKg.compareTo(OVERWEIGHT_KG) > 0) {
                if (weightKg.compareTo(HEAVY_KG) > 0) {
                    fee = fee.add(OVERWEIGHT_FEE).add(THIRTY);
                } else {
                    fee = fee.add(OVERWEIGHT_FEE);
                }
            }
            if (bulky) {
                fee = fee.add(TEN);
            }
        } else if (region.equals("REMOTE")) {
            fee = FIRST_REMOTE;
            fee = fee.add(FIRST_LOCAL.multiply(extraKg));
            if (weightKg.compareTo(OVERWEIGHT_KG) > 0) {
                if (weightKg.compareTo(HEAVY_KG) > 0) {
                    fee = fee.add(OVERWEIGHT_FEE).add(THIRTY);
                } else {
                    fee = fee.add(OVERWEIGHT_FEE);
                }
            }
            if (bulky) {
                fee = fee.add(BULKY_REMOTE);
            }
        } else if (region.equals("OVERSEAS")) {
            fee = THIRTY;
            fee = fee.add(PER_KG_OVERSEAS.multiply(extraKg));
            if (weightKg.compareTo(OVERWEIGHT_KG) > 0) {
                if (weightKg.compareTo(HEAVY_KG) > 0) {
                    fee = fee.add(OVERWEIGHT_FEE).add(THIRTY);
                } else {
                    fee = fee.add(OVERWEIGHT_FEE);
                }
            }
            if (bulky) {
                fee = fee.add(BULKY_OVERSEAS);
            }
        } else {
            throw new IllegalArgumentException("不支持的地区：" + region);
        }
        // ===== 会员权益 =====
        if (memberLevel > 0) {
            if (memberLevel == 1) {
                // 银卡：首重免费
                if (region.equals("LOCAL")) {
                    fee = fee.subtract(FIRST_LOCAL);
                } else if (region.equals("MAINLAND")) {
                    fee = fee.subtract(TEN);
                } else if (region.equals("REMOTE")) {
                    fee = fee.subtract(FIRST_REMOTE);
                } else {
                    fee = fee.subtract(THIRTY);
                }
            } else {
                if (memberLevel == 2) {
                    // 金卡：首重费和超重附加费打 85 折，续重费和大件费不打折
                    BigDecimal discountPart = ZERO;
                    if (region.equals("LOCAL")) {
                        discountPart = FIRST_LOCAL;
                    } else if (region.equals("MAINLAND")) {
                        discountPart = TEN;
                    } else if (region.equals("REMOTE")) {
                        discountPart = FIRST_REMOTE;
                    } else {
                        discountPart = THIRTY;
                    }
                    if (weightKg.compareTo(OVERWEIGHT_KG) > 0) {
                        discountPart = discountPart.add(OVERWEIGHT_FEE);
                    }
                    if (weightKg.compareTo(HEAVY_KG) > 0) {
                        discountPart = discountPart.add(THIRTY);
                    }
                    BigDecimal rest = fee.subtract(discountPart);
                    fee = discountPart.multiply(GOLD_NUM).divide(HUNDRED).setScale(2, RoundingMode.HALF_UP).add(rest);
                } else {
                    // 黑卡：同城和国内普通地区的非大件免运费，其余情况首重费和超重附加费打 5 折
                    BigDecimal discountPart = ZERO;
                    if (region.equals("LOCAL")) {
                        discountPart = FIRST_LOCAL;
                    } else if (region.equals("MAINLAND")) {
                        discountPart = TEN;
                    } else if (region.equals("REMOTE")) {
                        discountPart = FIRST_REMOTE;
                    } else {
                        discountPart = THIRTY;
                    }
                    if (weightKg.compareTo(OVERWEIGHT_KG) > 0) {
                        discountPart = discountPart.add(OVERWEIGHT_FEE);
                    }
                    if (weightKg.compareTo(HEAVY_KG) > 0) {
                        discountPart = discountPart.add(THIRTY);
                    }
                    BigDecimal rest = fee.subtract(discountPart);
                    if (bulky == false) {
                        if (region.equals("LOCAL") || region.equals("MAINLAND")) {
                            fee = ZERO;
                        } else {
                            fee = discountPart.multiply(MAX_KG).divide(HUNDRED).setScale(2, RoundingMode.HALF_UP).add(rest);
                        }
                    } else {
                        fee = discountPart.multiply(MAX_KG).divide(HUNDRED).setScale(2, RoundingMode.HALF_UP).add(rest);
                    }
                }
            }
        }
        return fee.setScale(2, RoundingMode.HALF_UP);
    }
}
