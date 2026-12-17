import java.math.BigDecimal;
import java.math.BigInteger;
import java.math.RoundingMode;
import java.time.LocalDate;
import java.time.temporal.ChronoUnit;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Comparator;
import java.util.List;

/** 错误答案（校准用）：价税分离过了 double，丢精度。 */
public final class Settlement {

    private Settlement() {
    }

    /** 大数：total 最大 10^10、权重最大 10^9，相乘会超出 long，所以全程用 BigInteger。 */
    public static long[] splitByWeights(long total, long[] weights) {
        if (weights == null || weights.length == 0 || total < 0) {
            throw new IllegalArgumentException("weights 不能为空，total 不能为负");
        }
        final int n = weights.length;
        long weightSum = 0;
        for (long w : weights) {
            if (w < 0) {
                throw new IllegalArgumentException("权重不能为负");
            }
            weightSum += w;
        }
        boolean equalWeight = weightSum == 0;
        BigInteger denom = BigInteger.valueOf(equalWeight ? n : weightSum);
        BigInteger totalBig = BigInteger.valueOf(total);
        long[] parts = new long[n];
        long assigned = 0;
        for (int i = 0; i < n; i++) {
            BigInteger w = BigInteger.valueOf(equalWeight ? 1 : weights[i]);
            parts[i] = totalBig.multiply(w).divide(denom).longValueExact();
            assigned += parts[i];
        }
        distributeRemainder(total - assigned, parts, equalWeight ? new long[n] : weights.clone());
        return parts;
    }

    /** 余数逐份加 1：权重大的先，权重相同则下标小的先。 */
    private static void distributeRemainder(long remainder, long[] parts, long[] weights) {
        Integer[] order = new Integer[parts.length];
        for (int i = 0; i < order.length; i++) {
            order[i] = i;
        }
        Arrays.sort(order, Comparator.comparingLong((Integer i) -> -weights[i]).thenComparingInt(i -> i));
        for (int k = 0; k < remainder; k++) {
            parts[order[k % parts.length]]++;
        }
    }

    public static BigDecimal excludeTax(BigDecimal taxInclusive, BigDecimal rate) {
        if (taxInclusive == null || rate == null || taxInclusive.signum() < 0 || rate.signum() < 0
                || rate.compareTo(BigDecimal.ONE) > 0) {
            throw new IllegalArgumentException("金额或税率不合法");
        }
        double result = taxInclusive.doubleValue() / (1.0 + rate.doubleValue());
        return BigDecimal.valueOf(result).setScale(2, RoundingMode.HALF_UP);
    }

    public static List<Segment> splitByMonth(LocalDate start, LocalDate end) {
        if (start == null || end == null || end.isBefore(start)) {
            throw new IllegalArgumentException("日期区间不合法");
        }
        List<Segment> segments = new ArrayList<>();
        LocalDate cursor = start;
        while (!cursor.isAfter(end)) {
            LocalDate monthEnd = cursor.withDayOfMonth(cursor.lengthOfMonth());
            LocalDate segmentEnd = monthEnd.isBefore(end) ? monthEnd : end;
            segments.add(new Segment(cursor, segmentEnd));
            cursor = segmentEnd.plusDays(1);
        }
        return segments;
    }

    /** 一个自然月内的日期段，起、止两天都包含在内。 */
    public static final class Segment {

        private final LocalDate start;
        private final LocalDate end;

        public Segment(LocalDate start, LocalDate end) {
            this.start = start;
            this.end = end;
        }

        public LocalDate getStart() {
            return start;
        }

        public LocalDate getEnd() {
            return end;
        }

        public int getDays() {
            return Math.toIntExact(ChronoUnit.DAYS.between(start, end) + 1);
        }
    }
}
