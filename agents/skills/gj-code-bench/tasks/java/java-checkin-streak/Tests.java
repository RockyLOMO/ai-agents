import java.time.LocalDate;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.List;
import java.util.Random;

/**
 * 隐藏用例（py-checkin-streak 的 Java 移植）。手写用例的期望值都由 brute（按定义枚举）核对过；
 * 性能用例的期望值由 byBinarySearch（独立的第二种算法）现场算出。
 */
public class Tests extends Checks {

    private static final long BASE = LocalDate.of(2000, 1, 1).toEpochDay();

    /** BASE 之后第 offset 天的 ISO 字符串。 */
    static String iso(long offset) {
        return LocalDate.ofEpochDay(BASE + offset).toString();
    }

    /** 一条手写用例。 */
    private static final class Row {
        final String[] dates;
        final int m;
        final int want;
        final String why;

        Row(int want, String why, int m, String... dates) {
            this.dates = dates;
            this.m = m;
            this.want = want;
            this.why = why;
        }
    }

    /** 一个随机小实例。 */
    private static final class Instance {
        final String[] dates;
        final int m;

        Instance(String[] dates, int m) {
            this.dates = dates;
            this.m = m;
        }

        String show() {
            return "dates=" + Arrays.toString(dates) + " m=" + m;
        }
    }

    static Row[] examples() {
        return new Row[] {
            new Row(3, "已经连续 3 天", 0, "2026-01-01", "2026-01-02", "2026-01-03"),
            new Row(2, "只能补 1 天", 1, "2026-01-01", "2026-01-04"),
            new Row(4, "补 2 天连成 4 天", 2, "2026-01-01", "2026-01-04"),
            new Row(2, "重复日期只算一天", 0, "2026-01-01", "2026-01-01", "2026-01-02"),
            new Row(3, "从 01-05 往后补 2 天", 2, "2026-01-05", "2026-01-10"),
            new Row(5, "补前面的缺口更划算", 2, "2026-01-01", "2026-01-03", "2026-01-05", "2026-01-07"),
        };
    }

    static Row[] emptyAndSingle() {
        return new Row[] {
            new Row(0, "空数组", 0),
            new Row(0, "空数组 + 能补签也是 0", 5),
            new Row(1, "单日", 0, "2026-05-05"),
            new Row(1, "单日：不能往外补", 3, "2026-05-05"),
        };
    }

    static Row[] extendIntoGap() {
        String[] two = {"2026-01-05", "2026-01-10"};
        String[] three = {"2026-01-01", "2026-01-04", "2026-01-07"};
        return new Row[] {
            new Row(6, "补 4 天正好接到 01-10，连成 6 天", 4, two),
            new Row(4, "从 01-01 往后补到 01-04，或从 01-10 往前补到 01-07，都是 4 天", 3, "2026-01-01", "2026-01-10"),
            new Row(2, "只补得起 1 天：单独一天往一边延 1 天，共 2 天", 1, three),
            new Row(4, "补 2 天把 01-01 和 01-04 连起来，共 4 天", 2, three),
            new Row(5, "补 2 天连起前两段，再往后延 1 天，共 5 天", 3, three),
            new Row(7, "全部补齐，共 7 天", 4, three),
        };
    }

    static Row[] unsortedAndDuplicates() {
        return new Row[] {
            new Row(3, "乱序输入", 0, "2026-01-03", "2026-01-01", "2026-01-02"),
            new Row(3, "大量重复", 1, "2026-01-01", "2026-01-01", "2026-01-01", "2026-01-01", "2026-01-01", "2026-01-03"),
            new Row(3, "乱序 + 重复：只能补 1 天，所以是 02-01 ~ 02-03", 1, "2026-02-05", "2026-02-01", "2026-02-01", "2026-02-02"),
        };
    }

    static Row[] cannotPatchOutsideRange() {
        return new Row[] {
            new Row(3, "缺口只有 1 天，多的补签天数用不上", 5, "2026-01-01", "2026-01-03"),
            new Row(11, "不能越过 06-10 往前补，也不能越过 06-20 往后补", 100, "2026-06-10", "2026-06-20"),
            new Row(2, "两天本来就相邻，无处可补", 3, "2026-01-05", "2026-01-06"),
        };
    }

    static Row[] monthAndYearBoundaries() {
        return new Row[] {
            new Row(2, "跨年相邻", 0, "2025-12-31", "2026-01-01"),
            new Row(3, "跨年补 12-31", 1, "2025-12-30", "2026-01-01"),
            new Row(3, "闰年：02-29 可以补", 1, "2024-02-28", "2024-03-01"),
            new Row(2, "平年：02-28 和 03-01 本来就相邻，无处可补", 1, "2023-02-28", "2023-03-01"),
            new Row(2, "大小月交界", 0, "2024-01-31", "2024-02-01"),
            new Row(3, "补 05-01", 1, "2026-04-30", "2026-05-02"),
        };
    }

    static Row[] mZeroWithGaps() {
        return new Row[] {
            new Row(1, "m=0 且全不连续", 0, "2026-01-01", "2026-01-03", "2026-01-05", "2026-01-07"),
            new Row(3, "m=0 取最长一段", 0, "2026-01-01", "2026-01-02", "2026-01-10", "2026-01-11", "2026-01-12"),
        };
    }

    static Row[] manyGapsBridging() {
        String[] five = {"2026-01-01", "2026-01-03", "2026-01-05", "2026-01-07", "2026-01-09"};
        return new Row[] {
            new Row(7, "4 个缺口只补得起 3 个：最多连起 7 天", 3, five),
            new Row(9, "4 个缺口全补上：9 天", 4, five),
        };
    }

    static void run(Row[] rows) {
        for (Row r : rows) {
            eq(Streak.longestStreak(r.dates.clone(), r.m), r.want, r.why);
        }
    }

    static void test_basic_examples() {
        run(examples());
    }

    static void test_basic_empty_and_single() {
        run(emptyAndSingle());
    }

    static void test_basic_extend_into_gap() {
        run(extendIntoGap());
    }

    static void test_basic_returns_int() {
        Object got = Streak.longestStreak(new String[] {"2026-01-01", "2026-01-03"}, 1);
        check(got instanceof Integer, "返回值必须是 int");
        Object empty = Streak.longestStreak(new String[0], 0);
        check(empty instanceof Integer, "空数组也必须返回 int");
    }

    static void test_edge_unsorted_and_duplicates() {
        run(unsortedAndDuplicates());
    }

    static void test_edge_cannot_patch_outside_range() {
        run(cannotPatchOutsideRange());
    }

    static void test_edge_month_and_year_boundaries() {
        run(monthAndYearBoundaries());
    }

    static void test_edge_m_zero_with_gaps() {
        run(mZeroWithGaps());
    }

    static void test_edge_many_gaps_bridging() {
        run(manyGapsBridging());
    }

    // ---------------------------------------------------------------- 按定义枚举的暴力

    /**
     * 按题面定义直接枚举：把最早 ~ 最晚签到日期之间缺失的日期全部列出来，
     * 枚举「补其中不超过 m 个」的所有子集，逐天数最长连续段。只用于 span ≤ 13 的小实例。
     */
    static int brute(String[] dates, int m) {
        long[] unique = sortedUniqueDays(dates);
        long lo = unique[0];
        int span = (int) (unique[unique.length - 1] - lo) + 1;
        boolean[] signed = new boolean[span];
        for (long d : unique) {
            signed[(int) (d - lo)] = true;
        }
        int[] indexOfMissing = new int[span];       // 这一天如果是缺失日期，它在缺失列表里的下标；否则 -1
        Arrays.fill(indexOfMissing, -1);
        int missing = 0;
        for (int t = 0; t < span; t++) {
            if (!signed[t]) {
                indexOfMissing[t] = missing++;
            }
        }
        int best = 0;
        for (int mask = 0; mask < (1 << missing); mask++) {
            if (Integer.bitCount(mask) > m) {
                continue;
            }
            int cur = 0;
            for (int t = 0; t < span; t++) {
                boolean has = signed[t] || (indexOfMissing[t] >= 0 && (mask >> indexOfMissing[t] & 1) == 1);
                cur = has ? cur + 1 : 0;
                best = Math.max(best, cur);
            }
        }
        return best;
    }

    static long[] sortedUniqueDays(String[] dates) {
        long[] days = new long[dates.length];
        for (int i = 0; i < dates.length; i++) {
            days[i] = LocalDate.parse(dates[i]).toEpochDay();
        }
        Arrays.sort(days);
        int n = 0;
        for (long day : days) {
            if (n == 0 || day != days[n - 1]) {
                days[n++] = day;
            }
        }
        return Arrays.copyOf(days, n);
    }

    /** 固定种子的小实例：2026-03-01 起 13 天以内挑 1 ~ span 个日期（顺序打乱），m 取 0 ~ 4。 */
    static List<Instance> smallInstances(long seed, int count) {
        Random rng = new Random(seed);
        long start = LocalDate.of(2026, 3, 1).toEpochDay() - BASE;
        List<Instance> out = new ArrayList<>();
        for (int t = 0; t < count; t++) {
            int span = 1 + rng.nextInt(13);
            int n = 1 + rng.nextInt(span);
            Integer[] offsets = new Integer[span];
            for (int i = 0; i < span; i++) {
                offsets[i] = i;
            }
            Collections.shuffle(Arrays.asList(offsets), rng);
            String[] dates = new String[n];
            for (int i = 0; i < n; i++) {
                dates[i] = iso(start + offsets[i]);
            }
            out.add(new Instance(dates, rng.nextInt(5)));
        }
        return out;
    }

    static void test_edge_handwritten_cases_agree_with_bruteforce() {
        Row[][] tables = {examples(), emptyAndSingle(), extendIntoGap(), unsortedAndDuplicates(), cannotPatchOutsideRange(),
                monthAndYearBoundaries(), mZeroWithGaps(), manyGapsBridging()};
        for (Row[] table : tables) {
            for (Row r : table) {
                if (r.dates.length == 0) {
                    eq(0, r.want, "空数组按定义就是 0");
                    continue;
                }
                eq(brute(r.dates, r.m), r.want, "手写期望值与按定义枚举不一致：" + Arrays.toString(r.dates) + " m=" + r.m);
            }
        }
    }

    static void test_edge_matches_bruteforce_small() {
        for (Instance ins : smallInstances(20261126L, 300)) {
            eq(Streak.longestStreak(ins.dates.clone(), ins.m), brute(ins.dates, ins.m),
                    "小规模随机用例应与按定义枚举的结果一致：" + ins.show());
        }
    }

    // ---------------------------------------------------------------- 独立的第二种算法（给性能用例算期望值）

    /**
     * 独立于参考答案的第二种写法：把「窗口 [i, j] 内缺失的天数」写成 e[j] - e[i]（e[i] = 第 i 个日期 - i），
     * 对每个右端 j 二分找出最左的可行左端 i，再看窗口两侧的缺口还能用掉多少剩余的补签次数。
     */
    static int byBinarySearch(String[] dates, int m) {
        long[] day = sortedUniqueDays(dates);
        int n = day.length;
        long[] e = new long[n];
        for (int i = 0; i < n; i++) {
            e[i] = day[i] - i;
        }
        int best = 0;
        for (int j = 0; j < n; j++) {
            int lo = 0;
            int hi = j;
            while (lo < hi) {                       // 最小的 i 使 e[i] >= e[j] - m（e 单调不减）
                int mid = (lo + hi) >>> 1;
                if (e[mid] >= e[j] - m) {
                    hi = mid;
                } else {
                    lo = mid + 1;
                }
            }
            int i = lo;
            int span = (int) (day[j] - day[i]) + 1;
            int left = i > 0 ? (int) (day[i] - day[i - 1]) - 1 : 0;
            int right = j + 1 < n ? (int) (day[j + 1] - day[j]) - 1 : 0;
            best = Math.max(best, span + Math.min(m - (int) (e[j] - e[i]), left + right));
        }
        return best;
    }

    static void test_edge_second_implementation_agrees_with_bruteforce() {
        for (Instance ins : smallInstances(20261126L, 300)) {
            eq(byBinarySearch(ins.dates, ins.m), brute(ins.dates, ins.m), "性能用例所用的对照算法本身要正确：" + ins.show());
        }
    }

    // ---------------------------------------------------------------- 性能用例
    //
    // Java 跑得快，单次调用未必能让平方复杂度的写法超时，所以每个用例都连续调用几次，并且让两组数据互补：
    //   「补签次数很多」的实例窗口很长，卡住「每个左端向右一直扩」的写法；
    //   「隔天签到 + 很小的 m」的实例窗口很短，卡住「每个右端都从 0 开始找左端」的写法。

    static void test_perf_random_large() {
        Random rng = new Random(20261126);
        String[] dates = new String[200000];
        for (int i = 0; i < dates.length; i++) {
            dates[i] = iso(rng.nextInt(200000));
        }
        eq(Streak.longestStreak(dates, 30000), byBinarySearch(dates, 30000), "20 万个随机日期、允许补 3 万天");
        eq(Streak.longestStreak(dates, 200000), byBinarySearch(dates, 200000), "同一批日期、允许补 20 万天：窗口非常长");
        String[] wider = new String[200000];
        for (int i = 0; i < wider.length; i++) {
            wider[i] = iso(rng.nextInt(400000));
        }
        eq(Streak.longestStreak(wider, 200000), byBinarySearch(wider, 200000), "另一批随机日期、允许补 20 万天");
    }

    static void test_perf_long_consecutive_run() {
        String[] strings = new String[200000];
        for (int i = 0; i < strings.length; i++) {
            strings[i] = iso(i);
        }
        eq(Streak.longestStreak(strings, 0), 200000, "20 万个连续日期、不补签");
        String[] reversed = new String[strings.length];
        for (int i = 0; i < reversed.length; i++) {
            reversed[i] = strings[strings.length - 1 - i];
        }
        eq(Streak.longestStreak(reversed, 10), 200000, "倒序输入也一样");
        String[] alternate = new String[200000];
        for (int i = 0; i < alternate.length; i++) {
            alternate[i] = iso(2L * i);
        }
        eq(Streak.longestStreak(alternate, 0), 1, "隔天签到、不补签");
        eq(Streak.longestStreak(alternate, 40), 81, "隔天签到、补 40 天：41 个签到日加 40 个补签日连成 81 天");
        eq(Streak.longestStreak(alternate, 60), 121, "隔天签到、补 60 天");
    }
}
