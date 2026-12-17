import java.math.BigDecimal;
import java.math.BigInteger;
import java.time.LocalDate;
import java.time.temporal.ChronoUnit;
import java.util.List;
import java.util.Random;

public class Tests extends Checks {

    static void eqSegs(List<Settlement.Segment> got, String[][] exp, String msg) {
        check(got != null, msg + "：返回了 null");
        eq(got.size(), exp.length, msg + "：段数");
        for (int i = 0; i < exp.length; i++) {
            Settlement.Segment s = got.get(i);
            eq(s.getStart().toString(), exp[i][0], msg + "：第 " + (i + 1) + " 段的起点");
            eq(s.getEnd().toString(), exp[i][1], msg + "：第 " + (i + 1) + " 段的终点");
            eq(s.getDays(), Integer.parseInt(exp[i][2]), msg + "：第 " + (i + 1) + " 段的天数");
        }
    }

    /** 与参考答案无关的精确算法：用整数算 round_half_up(taxInclusive × 100 ÷ (1 + rate))，再除回 100。 */
    static BigDecimal exactExcludeTax(BigDecimal taxInclusive, BigDecimal rate) {
        BigDecimal divisor = BigDecimal.ONE.add(rate);
        BigInteger num = taxInclusive.unscaledValue().multiply(BigInteger.TEN.pow(divisor.scale())).multiply(BigInteger.valueOf(100));
        BigInteger den = divisor.unscaledValue().multiply(BigInteger.TEN.pow(taxInclusive.scale()));
        BigInteger[] qr = num.divideAndRemainder(den);
        BigInteger q = qr[0];
        if (qr[1].shiftLeft(1).compareTo(den) >= 0) {
            q = q.add(BigInteger.ONE);
        }
        return BigDecimal.valueOf(q.longValueExact(), 2);
    }

    static void test_basic_split_examples() {
        eq(Settlement.splitByWeights(100L, new long[] {1, 1, 1}), new long[] {34, 33, 33}, "100 按 1:1:1，余数给下标小的");
        eq(Settlement.splitByWeights(100L, new long[] {5, 3, 2}), new long[] {50, 30, 20}, "恰好整除");
        eq(Settlement.splitByWeights(10L, new long[] {0, 0}), new long[] {5, 5}, "权重全 0 → 等权");
        eq(Settlement.splitByWeights(7L, new long[] {0, 1, 0}), new long[] {0, 7, 0}, "只有一份有权重");
        eq(Settlement.splitByWeights(10L, new long[] {3, 1, 1, 1}), new long[] {6, 2, 1, 1}, "余数先给权重大的");
        eq(Settlement.splitByWeights(5L, new long[] {1, 2, 1}), new long[] {1, 3, 1}, "余数给权重最大的那一份");
    }

    static void test_basic_split_small_totals() {
        eq(Settlement.splitByWeights(0L, new long[] {2, 3}), new long[] {0, 0}, "总额 0");
        eq(Settlement.splitByWeights(1L, new long[] {1, 1, 1}), new long[] {1, 0, 0}, "总额 1");
        eq(Settlement.splitByWeights(2L, new long[] {1, 1, 1}), new long[] {1, 1, 0}, "总额 2");
        eq(Settlement.splitByWeights(99L, new long[] {1, 1, 1, 1}), new long[] {25, 25, 25, 24}, "余数 3 逐份加 1");
        eq(Settlement.splitByWeights(100L, new long[] {999999999L, 1L}), new long[] {100, 0}, "100 分给 [999999999, 1]");
    }

    static void test_basic_tax_examples() {
        eq(Settlement.excludeTax(new BigDecimal("100.00"), new BigDecimal("0.13")), new BigDecimal("88.50"), "100 含 13% 税");
        eq(Settlement.excludeTax(new BigDecimal("1.13"), new BigDecimal("0.13")), new BigDecimal("1.00"), "1.13 含 13% 税");
        eq(Settlement.excludeTax(new BigDecimal("1.125"), BigDecimal.ZERO), new BigDecimal("1.13"), "1.125、税率 0：HALF_UP 进位");
        eq(Settlement.excludeTax(BigDecimal.ZERO, new BigDecimal("0.06")), new BigDecimal("0.00"), "0 元");
        eq(Settlement.excludeTax(new BigDecimal("113"), BigDecimal.ZERO), new BigDecimal("113.00"), "113、税率 0");
        eq(Settlement.excludeTax(new BigDecimal("12345.67"), new BigDecimal("0.09")), new BigDecimal("11326.30"), "12345.67 含 9% 税");
    }

    static void test_basic_month_examples() {
        eqSegs(Settlement.splitByMonth(LocalDate.of(2024, 2, 1), LocalDate.of(2024, 2, 29)),
                new String[][] {{"2024-02-01", "2024-02-29", "29"}}, "恰好一个闰年二月");
        eqSegs(Settlement.splitByMonth(LocalDate.of(2024, 2, 10), LocalDate.of(2024, 3, 5)),
                new String[][] {{"2024-02-10", "2024-02-29", "20"}, {"2024-03-01", "2024-03-05", "5"}}, "跨月");
        eqSegs(Settlement.splitByMonth(LocalDate.of(2024, 12, 15), LocalDate.of(2025, 1, 20)),
                new String[][] {{"2024-12-15", "2024-12-31", "17"}, {"2025-01-01", "2025-01-20", "20"}}, "跨年");
        eqSegs(Settlement.splitByMonth(LocalDate.of(2026, 5, 5), LocalDate.of(2026, 5, 5)),
                new String[][] {{"2026-05-05", "2026-05-05", "1"}}, "单日");
    }

    static void test_edge_split_invalid() {
        raises(IllegalArgumentException.class, () -> Settlement.splitByWeights(10L, null));
        raises(IllegalArgumentException.class, () -> Settlement.splitByWeights(10L, new long[0]));
        raises(IllegalArgumentException.class, () -> Settlement.splitByWeights(-1L, new long[] {1}));
        raises(IllegalArgumentException.class, () -> Settlement.splitByWeights(10L, new long[] {1, -1}));
    }

    static void test_edge_split_overflow() {
        eq(Settlement.splitByWeights(10_000_000_000L, new long[] {999_999_999L, 1L}), new long[] {9_999_999_990L, 10L},
                "total × weight 超出 long 范围");
        BigInteger total = BigInteger.valueOf(10_000_000_000L);
        long[] ws = {1_000_000_000L, 1_000_000_000L, 3L};
        BigInteger wsum = BigInteger.valueOf(2_000_000_003L);
        BigInteger[] base = new BigInteger[3];
        BigInteger used = BigInteger.ZERO;
        long[] exp = new long[3];
        for (int i = 0; i < 3; i++) {
            base[i] = total.multiply(BigInteger.valueOf(ws[i])).divide(wsum);
            used = used.add(base[i]);
            exp[i] = base[i].longValueExact();
        }
        long r = total.subtract(used).longValueExact();
        int[] order = {0, 1, 2};        // 权重从大到小；相同按下标
        for (int k = 0; k < r; k++) {
            exp[order[k % 3]]++;
        }
        eq(Settlement.splitByWeights(10_000_000_000L, ws), exp, "大数也要精确");
    }

    static void test_edge_split_invariants() {
        Random rng = new Random(20261126);
        for (int t = 0; t < 200; t++) {
            int n = 1 + rng.nextInt(12);
            long[] ws = new long[n];
            boolean allZero = true;
            for (int i = 0; i < n; i++) {
                ws[i] = rng.nextInt(4) == 0 ? 0L : 1L + rng.nextInt(1_000_000_000);
                allZero &= ws[i] == 0L;
            }
            BigInteger wsum = BigInteger.valueOf(allZero ? n : 0);
            if (!allZero) {
                for (long w : ws) {
                    wsum = wsum.add(BigInteger.valueOf(w));
                }
            }
            long total = rng.nextInt(5) == 0 ? 10_000_000_000L : (long) rng.nextInt(1_000_000);
            long[] got = Settlement.splitByWeights(total, ws);
            eq(got.length, n, "份数");
            long sum = 0;
            for (int i = 0; i < n; i++) {
                check(got[i] >= 0, "第 " + i + " 份不应为负");
                BigInteger w = allZero ? BigInteger.ONE : BigInteger.valueOf(ws[i]);
                long floor = BigInteger.valueOf(total).multiply(w).divide(wsum).longValueExact();
                check(got[i] >= floor && got[i] <= floor + n, "第 " + i + " 份与精确比例相差不应超过 1");
                sum += got[i];
            }
            eq(sum, total, "合计必须等于 total");
        }
    }

    static void test_edge_tax_invalid() {
        raises(IllegalArgumentException.class, () -> Settlement.excludeTax(null, BigDecimal.ZERO));
        raises(IllegalArgumentException.class, () -> Settlement.excludeTax(BigDecimal.ONE, null));
        raises(IllegalArgumentException.class, () -> Settlement.excludeTax(new BigDecimal("-0.01"), BigDecimal.ZERO));
        raises(IllegalArgumentException.class, () -> Settlement.excludeTax(BigDecimal.ONE, new BigDecimal("-0.01")));
        raises(IllegalArgumentException.class, () -> Settlement.excludeTax(BigDecimal.ONE, new BigDecimal("1.01")));
        raises(IllegalArgumentException.class, () -> Settlement.excludeTax(BigDecimal.ONE, new BigDecimal("2")));
    }

    static void test_edge_tax_rounding() {
        eq(Settlement.excludeTax(new BigDecimal("0.015"), BigDecimal.ZERO), new BigDecimal("0.02"), "0.015 → 0.02");
        eq(Settlement.excludeTax(new BigDecimal("0.025"), BigDecimal.ZERO), new BigDecimal("0.03"), "0.025 → 0.03");
        eq(Settlement.excludeTax(new BigDecimal("0.005"), BigDecimal.ZERO), new BigDecimal("0.01"), "0.005 → 0.01");
        eq(Settlement.excludeTax(new BigDecimal("2.345"), BigDecimal.ZERO), new BigDecimal("2.35"), "2.345 → 2.35");
        eq(Settlement.excludeTax(new BigDecimal("0.03"), BigDecimal.ONE), new BigDecimal("0.02"), "0.03 ÷ 2 精确值是 0.015 → 0.02");
        eq(Settlement.excludeTax(new BigDecimal("99999999999999.99"), BigDecimal.ZERO), new BigDecimal("99999999999999.99"), "金额很大，分不能丢");
        eq(Settlement.excludeTax(new BigDecimal("99999999999999.99"), new BigDecimal("0.13")), exactExcludeTax(new BigDecimal("99999999999999.99"), new BigDecimal("0.13")), "金额很大时的价税分离");
        eq(Settlement.excludeTax(new BigDecimal("10.00"), new BigDecimal("0.06")).scale(), 2, "scale 必须是 2");
        eq(Settlement.excludeTax(BigDecimal.ZERO, BigDecimal.ONE).scale(), 2, "0 元 scale 也是 2");
    }

    static void test_edge_tax_matches_exact() {
        Random rng = new Random(20261126);
        for (int t = 0; t < 500; t++) {
            BigDecimal amount = BigDecimal.valueOf(rng.nextInt(5_000_001), rng.nextInt(4));
            BigDecimal rate = BigDecimal.valueOf(rng.nextInt(1001), 3);
            eq(Settlement.excludeTax(amount, rate), exactExcludeTax(amount, rate), "金额 " + amount + "、税率 " + rate);
        }
    }

    static void test_edge_month_boundaries() {
        eqSegs(Settlement.splitByMonth(LocalDate.of(1900, 2, 1), LocalDate.of(1900, 2, 28)),
                new String[][] {{"1900-02-01", "1900-02-28", "28"}}, "1900 年不是闰年");
        eqSegs(Settlement.splitByMonth(LocalDate.of(2000, 2, 1), LocalDate.of(2000, 2, 29)),
                new String[][] {{"2000-02-01", "2000-02-29", "29"}}, "2000 年是闰年");
        eqSegs(Settlement.splitByMonth(LocalDate.of(2024, 2, 29), LocalDate.of(2024, 3, 1)),
                new String[][] {{"2024-02-29", "2024-02-29", "1"}, {"2024-03-01", "2024-03-01", "1"}}, "闰日到下月 1 号");
        eqSegs(Settlement.splitByMonth(LocalDate.of(2026, 1, 31), LocalDate.of(2026, 2, 1)),
                new String[][] {{"2026-01-31", "2026-01-31", "1"}, {"2026-02-01", "2026-02-01", "1"}}, "大月最后一天到下月 1 号");
        eqSegs(Settlement.splitByMonth(LocalDate.of(2026, 4, 1), LocalDate.of(2026, 6, 30)),
                new String[][] {{"2026-04-01", "2026-04-30", "30"}, {"2026-05-01", "2026-05-31", "31"}, {"2026-06-01", "2026-06-30", "30"}},
                "三个完整月");
    }

    static void test_edge_month_invalid() {
        raises(IllegalArgumentException.class, () -> Settlement.splitByMonth(null, LocalDate.of(2026, 1, 1)));
        raises(IllegalArgumentException.class, () -> Settlement.splitByMonth(LocalDate.of(2026, 1, 1), null));
        raises(IllegalArgumentException.class, () -> Settlement.splitByMonth(LocalDate.of(2026, 1, 2), LocalDate.of(2026, 1, 1)));
    }

    static void test_edge_month_long_range() {
        LocalDate start = LocalDate.of(2000, 1, 1);
        LocalDate end = LocalDate.of(2025, 12, 31);
        List<Settlement.Segment> segs = Settlement.splitByMonth(start, end);
        eq(segs.size(), 312, "26 年 × 12 个月");
        long days = 0;
        LocalDate expect = start;
        for (Settlement.Segment s : segs) {
            eq(s.getStart(), expect, "相邻两段要首尾相接");
            check(!s.getEnd().isBefore(s.getStart()), "终点不应早于起点");
            days += s.getDays();
            expect = s.getEnd().plusDays(1);
        }
        eq(expect, end.plusDays(1), "最后一段应正好停在 end");
        eq(days, ChronoUnit.DAYS.between(start, end) + 1, "总天数应等于区间长度");
    }

    static void test_perf_split_many_parts() {
        Random rng = new Random(7);
        long[] ws = new long[5000];
        for (int i = 0; i < ws.length; i++) {
            ws[i] = 1L + rng.nextInt(1_000_000_000);
        }
        long total = 10_000_000_000L;
        long checksum = 0;
        for (int t = 0; t < 200; t++) {
            long[] r = Settlement.splitByWeights(total, ws);
            checksum += r[t % ws.length];
        }
        check(checksum > 0, "不应出现负数");
    }
}
