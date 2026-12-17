import java.math.BigDecimal;
import java.time.LocalDate;
import java.util.List;

/** 结算工具类。方法签名不能改；每个方法的 Javadoc 就是规格。 */
public final class Settlement {

    private Settlement() {
    }

    /**
     * 把总额 total（单位：分）按权重比例拆成 weights.length 份，返回每一份的金额（分）。
     * 参数不合法时抛 IllegalArgumentException：weights 为 null 或长度为 0；total < 0；任一权重 < 0。
     * 第 i 份的基础值 = floor(total × weights[i] / W)，W 为权重和，必须精确计算（不能有浮点误差、不能溢出）。
     * 余数 R = total − Σ基础值，逐份加 1：先给权重最大的份，权重相同则下标小的先加。
     * W == 0 时视为等权（每份权重按 1 计算）。取值范围：0 ≤ total ≤ 10^10，1 ≤ weights.length ≤ 5000，0 ≤ weights[i] ≤ 10^9。
     */
    public static long[] splitByWeights(long total, long[] weights) {
        throw new UnsupportedOperationException("TODO");
    }

    /**
     * 价税分离：返回不含税金额 = taxInclusive ÷ (1 + rate)。
     * 结果用 RoundingMode.HALF_UP 保留 2 位小数，返回值的 scale() 必须是 2；不能经过 double / float。
     * 参数不合法时抛 IllegalArgumentException：任一参数为 null；taxInclusive < 0；rate < 0 或 rate > 1。
     */
    public static BigDecimal excludeTax(BigDecimal taxInclusive, BigDecimal rate) {
        throw new UnsupportedOperationException("TODO");
    }

    /**
     * 把闭区间 [start, end] 按自然月切成若干段，返回按时间升序的列表。
     * 相邻两段首尾相接、不重叠，合起来恰好是原区间；每一段要么是完整的自然月，要么是首、尾两个不满月的片段。
     * 参数不合法时抛 IllegalArgumentException：任一参数为 null，或 end 早于 start。
     */
    public static List<Segment> splitByMonth(LocalDate start, LocalDate end) {
        throw new UnsupportedOperationException("TODO");
    }

    /** 一个自然月内的日期段，起、止两天都包含在内。 */
    public static final class Segment {

        public Segment(LocalDate start, LocalDate end) {
            throw new UnsupportedOperationException("TODO");
        }

        public LocalDate getStart() {
            throw new UnsupportedOperationException("TODO");
        }

        public LocalDate getEnd() {
            throw new UnsupportedOperationException("TODO");
        }

        /** 含首尾两天的天数。 */
        public int getDays() {
            throw new UnsupportedOperationException("TODO");
        }
    }
}
