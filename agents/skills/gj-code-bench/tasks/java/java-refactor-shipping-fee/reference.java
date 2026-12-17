import java.math.BigDecimal;
import java.math.RoundingMode;

/** 运费计算：地区运价 + 续重 + 超重附加费 + 大件费，再按会员权益结算。对外只有 calc 一个静态方法。 */
public final class ShippingFee {

    /** 普通会员：没有优惠。 */
    static final int LEVEL_NORMAL = 0;
    /** 银卡：首重免费。 */
    static final int LEVEL_SILVER = 1;
    /** 金卡：可打折部分按金卡折扣。 */
    static final int LEVEL_GOLD = 2;
    /** 黑卡：同城和国内普通地区的非大件免运费，其余情况可打折部分按黑卡折扣。 */
    static final int LEVEL_BLACK = 3;

    /** 重量上限（公斤，含）。 */
    private static final BigDecimal MAX_WEIGHT_KG = new BigDecimal("50");
    /** 第一档超重附加费的起点（公斤，不含）。 */
    private static final BigDecimal OVERWEIGHT_FROM_KG = new BigDecimal("5");
    /** 第二档超重附加费的起点（公斤，不含）。 */
    private static final BigDecimal VERY_OVERWEIGHT_FROM_KG = new BigDecimal("20");
    private static final BigDecimal OVERWEIGHT_FEE = new BigDecimal("8");
    private static final BigDecimal VERY_OVERWEIGHT_EXTRA_FEE = new BigDecimal("30");
    /** 金卡折扣：可打折部分乘以它。 */
    private static final BigDecimal GOLD_RATE = new BigDecimal("0.85");
    /** 黑卡折扣：可打折部分乘以它。 */
    private static final BigDecimal BLACK_RATE = new BigDecimal("0.5");
    private static final int MONEY_SCALE = 2;

    private ShippingFee() {
    }

    /** 地区运价表：首重费、续重单价（元 / 公斤）、大件费。 */
    private enum Region {
        LOCAL("6", "1.5", "10"),
        MAINLAND("10", "2.5", "10"),
        REMOTE("18", "6", "25"),
        OVERSEAS("30", "12", "60");

        private final BigDecimal firstWeightFee;
        private final BigDecimal feePerExtraKg;
        private final BigDecimal bulkyFee;

        Region(String firstWeightFee, String feePerExtraKg, String bulkyFee) {
            this.firstWeightFee = new BigDecimal(firstWeightFee);
            this.feePerExtraKg = new BigDecimal(feePerExtraKg);
            this.bulkyFee = new BigDecimal(bulkyFee);
        }

        /** 按代码找地区（区分大小写）；找不到抛 IllegalArgumentException。 */
        static Region of(String code) {
            for (Region region : values()) {
                if (region.name().equals(code)) {
                    return region;
                }
            }
            throw new IllegalArgumentException("不支持的地区：" + code);
        }

        /** 黑卡在这些地区免运费（仅限非大件）。 */
        boolean freeForBlackCard() {
            return this == LOCAL || this == MAINLAND;
        }
    }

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
        Region area = Region.of(region);
        validateWeight(weightKg);
        validateMemberLevel(memberLevel);
        BigDecimal overweightFee = overweightFee(weightKg);
        BigDecimal fullPricePart = area.feePerExtraKg.multiply(extraKg(weightKg));
        if (bulky) {
            fullPricePart = fullPricePart.add(area.bulkyFee);
        }
        return settle(memberLevel, area, bulky, area.firstWeightFee, overweightFee, fullPricePart)
                .setScale(MONEY_SCALE, RoundingMode.HALF_UP);
    }

    /** 可打折的部分是首重费和超重附加费；续重费、大件费（fullPricePart）永远按原价收。 */
    private static BigDecimal settle(int memberLevel, Region area, boolean bulky, BigDecimal firstWeightFee,
                                     BigDecimal overweightFee, BigDecimal fullPricePart) {
        BigDecimal discountable = firstWeightFee.add(overweightFee);
        if (memberLevel == LEVEL_SILVER) {
            return overweightFee.add(fullPricePart);
        }
        if (memberLevel == LEVEL_GOLD) {
            return atRate(discountable, GOLD_RATE).add(fullPricePart);
        }
        if (memberLevel == LEVEL_BLACK) {
            if (bulky || !area.freeForBlackCard()) {
                return atRate(discountable, BLACK_RATE).add(fullPricePart);
            }
            return BigDecimal.ZERO;
        }
        return discountable.add(fullPricePart);
    }

    /** 按比例打折，四舍五入到分。 */
    private static BigDecimal atRate(BigDecimal amount, BigDecimal rate) {
        return amount.multiply(rate).setScale(MONEY_SCALE, RoundingMode.HALF_UP);
    }

    /** 续重公斤数：重量向上取整到整公斤，再扣掉首重的 1 公斤。 */
    private static BigDecimal extraKg(BigDecimal weightKg) {
        return weightKg.setScale(0, RoundingMode.CEILING).subtract(BigDecimal.ONE);
    }

    /** 超重附加费：超过 5 公斤加收一笔，超过 20 公斤再加收一笔。 */
    private static BigDecimal overweightFee(BigDecimal weightKg) {
        BigDecimal fee = BigDecimal.ZERO;
        if (weightKg.compareTo(OVERWEIGHT_FROM_KG) > 0) {
            fee = fee.add(OVERWEIGHT_FEE);
        }
        if (weightKg.compareTo(VERY_OVERWEIGHT_FROM_KG) > 0) {
            fee = fee.add(VERY_OVERWEIGHT_EXTRA_FEE);
        }
        return fee;
    }

    private static void validateWeight(BigDecimal weightKg) {
        if (weightKg == null || weightKg.signum() <= 0 || weightKg.compareTo(MAX_WEIGHT_KG) > 0) {
            throw new IllegalArgumentException("重量必须在 0 ~ 50kg 之间");
        }
    }

    private static void validateMemberLevel(int memberLevel) {
        if (memberLevel < LEVEL_NORMAL || memberLevel > LEVEL_BLACK) {
            throw new IllegalArgumentException("会员等级不合法");
        }
    }
}
