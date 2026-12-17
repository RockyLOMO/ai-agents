import java.math.BigDecimal;
import java.math.RoundingMode;

/**
 * 运费计算。对外只有 calc 一个静态方法，签名不能改。
 */
public class ShippingFee {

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
}
