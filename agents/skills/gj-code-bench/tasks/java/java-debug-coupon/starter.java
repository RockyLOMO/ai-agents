import java.math.BigDecimal;
import java.math.RoundingMode;
import java.time.LocalDate;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;

/**
 * 优惠券服务（纯内存实现）：创建券模板、领券、判断能否使用、计算优惠金额、核销、核销后发积分。
 * 方法签名不能改；每个方法的 Javadoc 是对外约定，不能改。
 */
public class CouponService {

    /** 满减券：抵扣面值（元）。 */
    public static final String TYPE_CASH = "CASH";
    /** 折扣券：按折让百分比打折，discountPercent 为 85 表示 8.5 折。 */
    public static final String TYPE_DISCOUNT = "DISCOUNT";

    /** 每 1 元实付金额的基础积分。 */
    static final int POINTS_PER_YUAN = 10;
    /** 活动期间积分翻倍。 */
    static final int POINTS_MULTIPLIER = 2;

    /** 优惠券模板（不可变）。 */
    public static final class Template {

        private final int id;
        private final String type;                // TYPE_CASH / TYPE_DISCOUNT
        private final BigDecimal faceValue;       // 满减券的面值（元）；折扣券为 null
        private final int discountPercent;        // 折扣券的折让百分比；满减券为 0
        private final BigDecimal minSpend;        // 最低消费（元）；0 表示无门槛
        private final LocalDate validFrom;        // 可用日期（含）
        private final LocalDate validTo;          // 可用日期（含）
        private final int quota;                  // 发行总量；0 表示不限量
        private final int limitPerUser;           // 每人限领张数；0 表示不限

        Template(int id, String type, BigDecimal faceValue, int discountPercent, BigDecimal minSpend,
                 LocalDate validFrom, LocalDate validTo, int quota, int limitPerUser) {
            this.id = id;
            this.type = type;
            this.faceValue = faceValue;
            this.discountPercent = discountPercent;
            this.minSpend = minSpend;
            this.validFrom = validFrom;
            this.validTo = validTo;
            this.quota = quota;
            this.limitPerUser = limitPerUser;
        }
    }

    /** 用户手里的一张券。 */
    public static final class Coupon {

        private final int id;
        private final Template template;
        private final Long userId;
        private boolean used;

        Coupon(int id, Template template, Long userId) {
            this.id = id;
            this.template = template;
            this.userId = userId;
        }

        /** 券编号，从 1 开始递增。 */
        public int getId() {
            return id;
        }

        public int getTemplateId() {
            return template.id;
        }

        public Long getUserId() {
            return userId;
        }

        /** 是否已经核销。 */
        public boolean isUsed() {
            return used;
        }
    }

    private final Map<Integer, Template> templates = new HashMap<>();
    private final Map<Integer, Coupon> couponsById = new HashMap<>();
    private final Map<Long, List<Coupon>> couponsByUser = new HashMap<>();          // 用户 -> 手里的券，按领取先后
    private final Map<Long, Map<Integer, Integer>> issuedByUser = new HashMap<>();  // 用户 -> 模板 -> 已领取张数
    private final Map<Integer, Integer> issuedByTemplate = new HashMap<>();         // 模板 -> 已领取总数
    private int nextTemplateId = 1;
    private int nextCouponId = 1;

    /**
     * 创建一个券模板，返回模板编号（从 1 开始递增）。
     * type 只能是 TYPE_CASH（满减券）或 TYPE_DISCOUNT（折扣券）：满减券必须给出大于 0 的 faceValue；
     * 折扣券的 discountPercent 必须在 1 ~ 99 之间（85 表示 8.5 折）。
     * minSpend 是最低消费（元），传 null 表示无门槛。validFrom、validTo 是可用日期（含这两天），validTo 不能早于 validFrom。
     * quota 是发行总量，limitPerUser 是每人限领张数，0 都表示不限制。
     * 参数不合法时抛 IllegalArgumentException。
     */
    public int createTemplate(String type, BigDecimal faceValue, int discountPercent, BigDecimal minSpend,
                              LocalDate validFrom, LocalDate validTo, int quota, int limitPerUser) {
        boolean cash = TYPE_CASH.equals(type);
        if (!cash && !TYPE_DISCOUNT.equals(type)) {
            throw new IllegalArgumentException("type 只能是 CASH 或 DISCOUNT");
        }
        if (cash && (faceValue == null || faceValue.signum() <= 0)) {
            throw new IllegalArgumentException("满减券的面值必须大于 0");
        }
        if (!cash && (discountPercent < 1 || discountPercent > 99)) {
            throw new IllegalArgumentException("折扣必须在 1 ~ 99 之间");
        }
        if (minSpend != null && minSpend.signum() < 0) {
            throw new IllegalArgumentException("最低消费不能为负");
        }
        if (validFrom == null || validTo == null || validTo.isBefore(validFrom)) {
            throw new IllegalArgumentException("可用日期不合法");
        }
        if (quota < 0 || limitPerUser < 0) {
            throw new IllegalArgumentException("数量不能为负");
        }
        Template t = new Template(nextTemplateId++, type, cash ? faceValue : null, cash ? 0 : discountPercent,
                minSpend == null ? BigDecimal.ZERO : minSpend, validFrom, validTo, quota, limitPerUser);
        templates.put(t.id, t);
        return t.id;
    }

    private Template requireTemplate(int templateId) {
        Template t = templates.get(templateId);
        if (t == null) {
            throw new IllegalArgumentException("模板不存在：" + templateId);
        }
        return t;
    }

    private Coupon requireCoupon(int couponId) {
        Coupon c = couponsById.get(couponId);
        if (c == null) {
            throw new IllegalArgumentException("券不存在：" + couponId);
        }
        return c;
    }

    /**
     * 领券：给 userId 发一张 templateId 对应的券，成功返回 true。
     * 模板不存在、userId 为 null 时抛 IllegalArgumentException。
     * 该券已经领完（quota 不为 0 且已领取的总数达到 quota），或者该用户对这个模板已领取的数量（核销不会让它减少）
     * 已经达到 limitPerUser 时，返回 false。
     */
    public boolean issue(int templateId, Long userId) {
        Template t = requireTemplate(templateId);
        if (userId == null) {
            throw new IllegalArgumentException("userId 不能为空");
        }
        if (t.quota > 0 && issuedByTemplate.getOrDefault(t.id, 0) >= t.quota) {
            return false;
        }
        Map<Integer, Integer> mine = issuedByUser.computeIfAbsent(userId, k -> new HashMap<>());
        if (t.limitPerUser > 0) {
            int held = mine.get(t.id);
            if (held >= t.limitPerUser) {
                return false;
            }
        }
        Coupon c = new Coupon(nextCouponId++, t, userId);
        couponsById.put(c.id, c);
        couponsByUser.computeIfAbsent(userId, k -> new ArrayList<>()).add(c);
        issuedByTemplate.merge(t.id, 1, Integer::sum);
        mine.merge(t.id, 1, Integer::sum);
        return true;
    }

    /**
     * 这张券还能被领取多少张：quota 为 0（不限量）时返回 Integer.MAX_VALUE；否则是 quota 减去已领取的总数，最小为 0。
     * 模板不存在时抛 IllegalArgumentException。
     */
    public int remaining(int templateId) {
        Template t = requireTemplate(templateId);
        if (t.quota == 0) {
            return Integer.MAX_VALUE;
        }
        return Math.max(0, t.quota - issuedByTemplate.getOrDefault(t.id, 0));
    }

    /**
     * 这张券能否用于 userId 在 date 这天、金额为 orderAmount 的订单。下面几条同时满足才返回 true：
     * 是该用户的券；还没有核销；date 在可用日期内（含 validFrom、validTo 两天）；orderAmount 大于 0，并且不低于 minSpend。
     * 不是该用户的券时返回 false。
     * 券不存在，或 userId、orderAmount、date 为 null 时抛 IllegalArgumentException。
     */
    public boolean canUse(int couponId, Long userId, BigDecimal orderAmount, LocalDate date) {
        Coupon c = requireCoupon(couponId);
        if (userId == null || orderAmount == null || date == null) {
            throw new IllegalArgumentException("参数不能为空");
        }
        if (c.userId != userId) {
            return false;
        }
        if (c.used) {
            return false;
        }
        Template t = c.template;
        if (!date.isAfter(t.validFrom) || !date.isBefore(t.validTo)) {
            return false;
        }
        if (orderAmount.equals(BigDecimal.ZERO) || orderAmount.compareTo(t.minSpend) < 0) {
            return false;
        }
        return true;
    }

    /**
     * 这张券在一笔 orderAmount 的订单上能抵扣多少钱。只看券的类型和订单金额，不看归属、日期、是否已核销。
     * 满减券：抵扣面值；面值大于订单金额时按订单金额抵扣。
     * 折扣券：抵扣 orderAmount × (100 − discountPercent)%，四舍五入（HALF_UP）到分。
     * 返回值的 scale() 必须是 2。券不存在，或 orderAmount 为 null、为负数时抛 IllegalArgumentException。
     */
    public BigDecimal discountFor(int couponId, BigDecimal orderAmount) {
        Coupon c = requireCoupon(couponId);
        if (orderAmount == null || orderAmount.signum() < 0) {
            throw new IllegalArgumentException("订单金额不合法");
        }
        Template t = c.template;
        BigDecimal discount = BigDecimal.ZERO;
        switch (t.type) {
            case TYPE_CASH:
                discount = t.faceValue.min(orderAmount);
            case TYPE_DISCOUNT:
                BigDecimal rate = new BigDecimal((100 - t.discountPercent) / 100);
                discount = orderAmount.multiply(rate);
                break;
            default:
                break;
        }
        return discount.setScale(2, RoundingMode.HALF_UP);
    }

    /**
     * 核销：先用 canUse 判断这张券能不能用，canUse 返回 false 时返回 null（canUse 抛出的异常原样抛出）。
     * 能用时把这张券标记为已核销、从该用户的券里移除，返回它抵扣的金额（实付金额 = orderAmount − 返回值）。
     */
    public BigDecimal redeem(int couponId, Long userId, BigDecimal orderAmount, LocalDate date) {
        if (!canUse(couponId, userId, orderAmount, date)) {
            return null;
        }
        BigDecimal discount = discountFor(couponId, orderAmount);
        Coupon c = requireCoupon(couponId);
        List<Coupon> owned = couponsByUser.get(userId);
        c.used = true;
        owned.remove(couponId);
        return discount;
    }

    /**
     * 该用户当前持有的券（不含已核销的），按领取先后排列；没有券时返回空列表。
     * 返回的是一份新的列表，调用方修改它不影响服务内部状态。userId 为 null 时抛 IllegalArgumentException。
     */
    public List<Coupon> couponsOf(Long userId) {
        if (userId == null) {
            throw new IllegalArgumentException("userId 不能为空");
        }
        List<Coupon> owned = couponsByUser.get(userId);
        return owned == null ? new ArrayList<>() : owned;
    }

    /**
     * 核销后按实付金额发放的积分：每满 1 元计 10 积分，不足 1 元的部分不计，活动期间再乘 2。
     * 单笔实付金额最大可以到 10 亿元，结果用 long 表示，不能溢出。
     * paidAmount 为 null 或为负数时抛 IllegalArgumentException。
     */
    public long pointsFor(BigDecimal paidAmount) {
        if (paidAmount == null || paidAmount.signum() < 0) {
            throw new IllegalArgumentException("实付金额不合法");
        }
        int yuan = paidAmount.intValue();
        int points = yuan * POINTS_PER_YUAN * POINTS_MULTIPLIER;
        return points;
    }
}
