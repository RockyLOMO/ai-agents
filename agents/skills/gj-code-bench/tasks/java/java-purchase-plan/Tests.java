import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;
import java.util.Random;

/**
 * 隐藏用例。手写用例的期望值都由 brute（按定义枚举）核对过；性能用例的期望值由 sparseTable（独立的第二种算法）现场算出。
 */
public class Tests extends Checks {

    private static final long UNREACHABLE = 1L << 60;

    /** 一组输入。 */
    private static final class Case {
        final int[] price;
        final int[] lo;
        final int[] hi;
        final int demand;

        Case(int[] price, int[] lo, int[] hi, int demand) {
            this.price = price;
            this.lo = lo;
            this.hi = hi;
            this.demand = demand;
        }

        String show() {
            return "price=" + Arrays.toString(price) + " lo=" + Arrays.toString(lo) + " hi=" + Arrays.toString(hi)
                    + " demand=" + demand;
        }
    }

    /** 一条手写用例：输入 + 期望值 + 说明。 */
    private static final class Row {
        final Case input;
        final long want;
        final String why;

        Row(Case input, long want, String why) {
            this.input = input;
            this.want = want;
            this.why = why;
        }
    }

    static Row row(long want, String why, int demand, int[] price, int[] lo, int[] hi) {
        return new Row(new Case(price, lo, hi, demand), want, why);
    }

    static void run(Row[] rows) {
        for (Row r : rows) {
            Case c = r.input;
            eq(PurchasePlan.minCost(c.price.clone(), c.lo.clone(), c.hi.clone(), c.demand), r.want, r.why);
        }
    }


    static final Row[] EXAMPLES = {
            row(75, "示例 1：只能从第二家买 25 件", 25, new int[] {5, 3}, new int[] {10, 20}, new int[] {20, 50}),
            row(75, "示例 2：只有第一家能供 15 件", 15, new int[] {5, 3}, new int[] {10, 20}, new int[] {20, 50}),
            row(-1, "示例 3：两家的起订量都超过 5", 5, new int[] {5, 3}, new int[] {10, 20}, new int[] {20, 50}),
            row(28, "示例 4：lo = 0，数量随便分", 7, new int[] {4, 4, 4}, new int[] {0, 0, 0}, new int[] {3, 3, 3}),
            row(22, "示例 5：第一家固定买 2 件，剩下 2 件从第二家拿", 4, new int[] {1, 10}, new int[] {2, 0}, new int[] {2, 5}),
            row(42, "示例 6：免费的那家固定 3 件，再买 6 件", 9, new int[] {0, 7}, new int[] {3, 1}, new int[] {3, 6}),
            row(12, "示例 7：后两家各买 3 件比从第一家全拿便宜", 6, new int[] {6, 2, 2}, new int[] {0, 3, 3}, new int[] {10, 4, 4}),
            row(120, "示例 8：两家的上限都等于需求量，全从便宜的那家拿", 60, new int[] {2, 8}, new int[] {0, 3}, new int[] {60, 60}),
    };

    static final Row[] ZERO_LOWER_BOUND = {
            row(36, "lo = 0：三家各拿满 3 件", 9, new int[] {4, 4, 4}, new int[] {0, 0, 0}, new int[] {3, 3, 3}),
            row(-1, "lo = 0 也受上限约束：三家最多 9 件", 10, new int[] {4, 4, 4}, new int[] {0, 0, 0}, new int[] {3, 3, 3}),
            row(4, "只买 1 件", 1, new int[] {4, 4, 4}, new int[] {0, 0, 0}, new int[] {3, 3, 3}),
            row(4, "便宜的那家拿满 4 件", 4, new int[] {3, 1}, new int[] {0, 0}, new int[] {1, 4}),
            row(600, "hi = 0 的供应商等于不存在", 6, new int[] {1, 100}, new int[] {0, 3}, new int[] {0, 9}),
            row(12, "两家都得买：2 + 2", 4, new int[] {5, 1}, new int[] {0, 0}, new int[] {2, 2}),
            row(12, "第一家 lo = 0 又足够便宜，全从它拿", 6, new int[] {2, 9}, new int[] {0, 2}, new int[] {7, 3}),
    };

    static final Row[] FIXED_LOTS = {
            row(6, "固定包装：两箱各 3 件", 6, new int[] {1, 1}, new int[] {3, 3}, new int[] {3, 3}),
            row(-1, "固定包装凑不出 5 件", 5, new int[] {1, 1}, new int[] {3, 3}, new int[] {3, 3}),
            row(35, "4 件装 + 3 件装正好 7 件，不用拿 2 件装", 7, new int[] {7, 2, 9}, new int[] {2, 4, 3}, new int[] {2, 4, 3}),
            row(49, "9 件只能三箱全拿", 9, new int[] {7, 2, 9}, new int[] {2, 4, 3}, new int[] {2, 4, 3}),
            row(-1, "2 / 4 / 3 三种箱型凑不出 8 件", 8, new int[] {7, 2, 9}, new int[] {2, 4, 3}, new int[] {2, 4, 3}),
            row(30, "三箱全拿", 6, new int[] {5, 5, 5}, new int[] {2, 2, 2}, new int[] {2, 2, 2}),
            row(-1, "全是 2 件装，凑不出 7 件", 7, new int[] {5, 5, 5}, new int[] {2, 2, 2}, new int[] {2, 2, 2}),
    };

    static final Row[] SINGLE_SUPPLIER = {
            row(84, "唯一的供应商在区间内随便买", 12, new int[] {7}, new int[] {5}, new int[] {20}),
            row(-1, "超过上限", 25, new int[] {7}, new int[] {5}, new int[] {20}),
            row(-1, "低于起订量", 3, new int[] {7}, new int[] {5}, new int[] {20}),
            row(35000, "lo = hi = demand", 5000, new int[] {7}, new int[] {5000}, new int[] {5000}),
            row(0, "单价为 0", 60, new int[] {0}, new int[] {0}, new int[] {60}),
            row(3, "lo = 0、hi = demand", 1, new int[] {3}, new int[] {0}, new int[] {60}),
    };

    static final Row[] ZERO_PRICE = {
            row(0, "单价全为 0：只要凑得出来成本就是 0", 7, new int[] {0, 0}, new int[] {1, 2}, new int[] {3, 5}),
            row(5, "免费的那家必须买满 4 件", 5, new int[] {0, 5}, new int[] {4, 1}, new int[] {4, 1}),
            row(-1, "单价为 0 也得恰好凑出", 3, new int[] {0, 0}, new int[] {2, 2}, new int[] {2, 2}),
            row(24, "免费的那家最多 2 件", 10, new int[] {0, 3}, new int[] {2, 1}, new int[] {2, 9}),
    };

    static final Row[] NO_SOLUTION = {
            row(-1, "两箱 3 件装凑不出 4", 4, new int[] {1, 1}, new int[] {3, 3}, new int[] {3, 3}),
            row(-1, "上限之和 9 < 10", 10, new int[] {2, 3}, new int[] {1, 1}, new int[] {4, 5}),
            row(-1, "起订量都超过 6", 6, new int[] {5, 5}, new int[] {7, 8}, new int[] {9, 9}),
            row(-1, "7 - 5 = 2 低于第一家的起订量", 7, new int[] {2, 4}, new int[] {3, 5}, new int[] {6, 5}),
            row(-1, "唯一的供应商起订量 4", 3, new int[] {1}, new int[] {4}, new int[] {4}),
            row(-1, "4 件装和 6 件装凑不出 9 件", 9, new int[] {3, 3}, new int[] {4, 6}, new int[] {4, 6}),
    };

    static final Row[] BOUNDS_BEYOND_DEMAND = {
            row(40, "上限等于需求：全从便宜的那家拿", 40, new int[] {9, 1}, new int[] {0, 0}, new int[] {40, 40}),
            row(80, "两家都能单独供满", 40, new int[] {2, 8}, new int[] {0, 3}, new int[] {40, 40}),
            row(64, "第二家最多 4 件，其余从第一家拿", 10, new int[] {10, 1}, new int[] {0, 3}, new int[] {40, 4}),
            row(156, "两家同价，从哪一家拿都一样", 39, new int[] {4, 4}, new int[] {1, 1}, new int[] {40, 40}),
            row(44, "便宜的那家只能补 4 件", 10, new int[] {6, 2}, new int[] {3, 0}, new int[] {40, 4}),
            row(40, "上限远大于需求：全从便宜的那家拿 40 件", 40, new int[] {9, 1}, new int[] {0, 0}, new int[] {5000, 5000}),
            row(156, "上限远大于需求：39 件从任意一家拿", 39, new int[] {4, 4}, new int[] {1, 1}, new int[] {5000, 5000}),
            row(10, "第二家上限 20 超过需求量：10 件全从便宜的这家拿", 10, new int[] {10, 1}, new int[] {0, 3}, new int[] {5000, 20}),
            row(44, "便宜的那家上限只有 4 件，其余 6 件从第一家拿", 10, new int[] {6, 2}, new int[] {3, 0}, new int[] {5000, 4}),
            row(40, "第一家的起订量超过需求量，只能从第二家买", 40, new int[] {5, 1}, new int[] {60, 0}, new int[] {5000, 5000}),
            row(-1, "第一家起订量超过需求、第二家是固定 2 件装：凑不出 3 件", 3, new int[] {5, 1}, new int[] {60, 2}, new int[] {5000, 2}),
    };

    static final Row[] MUST_BE_EXACT = {
            row(-1, "买两箱是 6 件，多了；恰好 4 件凑不出来", 4, new int[] {1, 1}, new int[] {3, 3}, new int[] {3, 3}),
            row(-1, "2 件不够、5 件太多，2 + 5 = 7 也不行", 3, new int[] {2, 1}, new int[] {5, 2}, new int[] {5, 2}),
            row(21, "恰好 7 件只有 2 + 5 这一种分法", 7, new int[] {3, 3}, new int[] {2, 4}, new int[] {5, 5}),
            row(4, "第二家买 6 件会超量，只能从第一家拿 4 件", 4, new int[] {1, 5}, new int[] {0, 6}, new int[] {4, 6}),
            row(-1, "3 件不够、5 件又超，恰好 4 件凑不出来", 4, new int[] {8, 2}, new int[] {3, 5}, new int[] {3, 9}),
    };

    static final Row[] LOWER_BOUND_MATTERS = {
            row(12, "后两家至少各 3 件", 6, new int[] {6, 2, 2}, new int[] {0, 3, 3}, new int[] {10, 4, 4}),
            row(-1, "第二家不能只买 2 件", 2, new int[] {1, 10}, new int[] {0, 3}, new int[] {0, 5}),
            row(15, "第二家最多 6 件，不够 7 件的那部分只能从第一家买", 7, new int[] {5, 1}, new int[] {2, 4}, new int[] {3, 6}),
            row(11, "第二家至少 4 件：2 + 5 比 3 + 4 便宜", 7, new int[] {3, 1}, new int[] {2, 4}, new int[] {3, 6}),
            row(8, "后两家各买 4 件正好", 8, new int[] {9, 1, 1}, new int[] {0, 4, 4}, new int[] {10, 4, 4}),
            row(16, "第二家最多 8 件，剩下 2 件从第一家拿", 10, new int[] {4, 1}, new int[] {0, 3}, new int[] {9, 8}),
            row(6, "第二家要么不买、要么至少 2 件：只能 2 + 2", 4, new int[] {1, 2}, new int[] {0, 2}, new int[] {3, 5}),
    };

    static void test_basic_examples() {
        run(EXAMPLES);
    }

    static void test_basic_zero_lower_bound() {
        run(ZERO_LOWER_BOUND);
    }

    static void test_basic_fixed_lots() {
        run(FIXED_LOTS);
    }

    static void test_basic_single_supplier() {
        run(SINGLE_SUPPLIER);
    }

    static void test_basic_zero_price() {
        run(ZERO_PRICE);
    }

    static void test_basic_no_solution() {
        run(NO_SOLUTION);
    }

    static void test_edge_bounds_beyond_demand() {
        run(BOUNDS_BEYOND_DEMAND);
    }

    static void test_edge_must_be_exactly() {
        run(MUST_BE_EXACT);
    }

    static void test_edge_lower_bound_matters() {
        run(LOWER_BOUND_MATTERS);
    }

    static void test_edge_handwritten_cases_agree_with_bruteforce() {
        Row[][] tables = {EXAMPLES, ZERO_LOWER_BOUND, FIXED_LOTS, SINGLE_SUPPLIER, ZERO_PRICE, NO_SOLUTION, BOUNDS_BEYOND_DEMAND, MUST_BE_EXACT, LOWER_BOUND_MATTERS};
        for (Row[] table : tables) {
            for (Row r : table) {
                Case c = r.input;
                check(c.price.length == c.lo.length && c.lo.length == c.hi.length && c.demand >= 1,
                        "手写用例的入参结构不对：" + c.show());
                for (int i = 0; i < c.price.length; i++) {
                    check(c.price[i] >= 0 && c.price[i] <= 1_000_000 && c.lo[i] >= 0 && c.lo[i] <= c.hi[i] && c.hi[i] <= 5000,
                            "手写用例超出题面的取值范围：" + c.show());
                }
                eq(brute(c), r.want, "手写期望值与按定义枚举不一致：" + c.show());
            }
        }
    }


    static void test_edge_answer_exceeds_int32() {
        eq(PurchasePlan.minCost(new int[] {1_000_000}, new int[] {5000}, new int[] {5000}, 5000), 5_000_000_000L,
                "5000 件 × 10^6 = 5 × 10^9，超过 32 位有符号整数的上限");
        eq(PurchasePlan.minCost(new int[] {1_000_000, 1_000_000, 1_000_000}, new int[] {1000, 2000, 2000}, new int[] {1000, 2000, 2000}, 5000),
                5_000_000_000L, "三家都必须买满");
    }

    // ---------------------------------------------------------------- 按定义枚举的暴力

    /** 按题面定义直接枚举：递归决定每家供应商买 0 件还是区间内的某个数量，穷举所有组合，取恰好凑够的最低成本。 */
    static long brute(Case c) {
        int n = c.price.length;
        long[] reach = new long[n + 1];               // reach[i]：第 i 家及之后的供应商最多能提供多少件
        for (int i = n - 1; i >= 0; i--) {
            reach[i] = reach[i + 1] + c.hi[i];
        }
        long best = enumerate(c, reach, 0, c.demand, 0L, Long.MAX_VALUE);
        return best == Long.MAX_VALUE ? -1L : best;
    }

    /** 从第 i 家开始、还要买 left 件、已花 cost 元：返回所有完整方案里的最低总成本；没有比 limit 更好的方案时返回 limit。 */
    static long enumerate(Case c, long[] reach, int i, int left, long cost, long limit) {
        if (cost >= limit) {
            return limit;                             // 单价都不为负，继续买只会更贵
        }
        if (left == 0) {
            return cost;                              // 剩下的供应商只能都不买，这是一个完整方案
        }
        if (i == c.price.length || reach[i] < left) {
            return limit;
        }
        long best = enumerate(c, reach, i + 1, left, cost, limit);   // 不从第 i 家买
        for (int q = c.lo[i]; q <= Math.min(c.hi[i], left); q++) {
            long cost2 = cost + (long) c.price[i] * q;
            best = Math.min(best, enumerate(c, reach, i + 1, left - q, cost2, best));
        }
        return best;
    }

    /** 固定种子的小实例（n ≤ 7、demand ≤ 14），四种分布各有侧重。 */
    static List<Case> smallCases(long seed, int count, String kind) {
        Random rng = new Random(seed);
        List<Case> cases = new ArrayList<>();
        for (int t = 0; t < count; t++) {
            int n = 1 + rng.nextInt(7);
            int demand = 1 + rng.nextInt(14);
            int[] price = new int[n];
            int[] lo = new int[n];
            int[] hi = new int[n];
            for (int i = 0; i < n; i++) {
                int low;
                int high;
                switch (kind) {
                    case "general":                          // 起订量、上限都可能超过 demand
                        low = rng.nextInt(demand + 4);
                        high = low + rng.nextInt(demand + 5 - low);
                        break;
                    case "zero_lo":
                        low = rng.nextInt(100) < 65 ? 0 : 1 + rng.nextInt(Math.min(demand, 5));
                        high = low + rng.nextInt(Math.min(demand, 5) - low + 1);
                        break;
                    case "fixed_lot":
                        if (rng.nextBoolean()) {
                            low = 1 + rng.nextInt(demand);
                            high = low;
                        } else {
                            low = rng.nextInt(demand + 1);
                            high = low + rng.nextInt(demand - low + 1);
                        }
                        break;
                    default:                          // large_min_qty：起订量超过需求的一半，只能靠一家供满
                        low = demand / 2 + 1 + rng.nextInt(demand - demand / 2);
                        high = low + rng.nextInt(demand - low + 1);
                        break;
                }
                price[i] = rng.nextInt(10);
                lo[i] = low;
                hi[i] = high;
            }
            cases.add(new Case(price, lo, hi, demand));
        }
        return cases;
    }

    static void againstBruteforce(long seed, int count, String kind) {
        for (Case c : smallCases(seed, count, kind)) {
            eq(PurchasePlan.minCost(c.price.clone(), c.lo.clone(), c.hi.clone(), c.demand), brute(c),
                    "小规模随机实例（" + kind + "）应与按定义枚举的结果一致：" + c.show());
        }
    }

    static void test_edge_matches_bruteforce_general() {
        againstBruteforce(20261126L, 400, "general");
    }

    static void test_edge_matches_bruteforce_zero_lo() {
        againstBruteforce(20261127L, 300, "zero_lo");
    }

    static void test_edge_matches_bruteforce_fixed_lots() {
        againstBruteforce(20261128L, 300, "fixed_lot");
    }

    static void test_edge_matches_bruteforce_large_min_qty() {
        againstBruteforce(20261129L, 300, "large_min_qty");
    }

    // ---------------------------------------------------------------- 独立的第二种算法（给性能用例算期望值）

    /**
     * 独立于参考答案的第二种算法：同样逐家 DP，但转移不用单调队列，而是用 ST 表（稀疏表）做静态区间最小值查询：
     * 令 g[k] = dp[k] - 单价 × k，则买 j 件的最优转移 = 单价 × j + min(g[j - hi .. j - lo])。
     */
    static long sparseTable(Case c) {
        final int demand = c.demand;
        long[] dp = new long[demand + 1];
        Arrays.fill(dp, 1, demand + 1, UNREACHABLE);
        long[] next = new long[demand + 1];
        int rows = 32 - Integer.numberOfLeadingZeros(demand + 1);
        long[][] table = new long[rows][];          // table[e][k] = min(g[k .. k + 2^e - 1])
        for (int e = 0; e < rows; e++) {
            table[e] = new long[demand + 2 - (1 << e)];
        }
        for (int i = 0; i < c.price.length; i++) {
            long unit = c.price[i];
            int l = c.lo[i];
            int h = c.hi[i];
            int levels = Math.min(rows, 32 - Integer.numberOfLeadingZeros(h - l + 1));   // 窗口再长也不超过数组长度
            for (int k = 0; k <= demand; k++) {
                table[0][k] = dp[k] - unit * k;
            }
            for (int e = 1; e < levels; e++) {
                int half = 1 << (e - 1);
                for (int k = 0; k < table[e].length; k++) {
                    table[e][k] = Math.min(table[e - 1][k], table[e - 1][k + half]);
                }
            }
            System.arraycopy(dp, 0, next, 0, demand + 1);
            for (int j = l; j <= demand; j++) {
                int start = Math.max(0, j - h);     // 候选区间 [j - h, j - l]
                int end = j - l;
                int e = 31 - Integer.numberOfLeadingZeros(end - start + 1);
                long m = Math.min(table[e][start], table[e][end + 1 - (1 << e)]);
                if (m + unit * j < next[j]) {
                    next[j] = m + unit * j;
                }
            }
            long[] swap = dp;
            dp = next;
            next = swap;
        }
        return dp[demand] >= UNREACHABLE ? -1L : dp[demand];
    }

    static void test_edge_second_algorithm_agrees_with_bruteforce() {
        String[] kinds = {"general", "zero_lo", "fixed_lot", "large_min_qty"};
        for (int i = 0; i < kinds.length; i++) {
            for (Case c : smallCases(1L + i, 80, kinds[i])) {
                eq(sparseTable(c), brute(c), "性能用例所用的对照算法本身要正确：" + c.show());
            }
        }
    }

    // ---------------------------------------------------------------- 性能用例

    /** n = 200、demand = 5000 的实例。wide / big 的采购区间都很宽：朴素三重循环每个实例要枚举约 2.5 × 10^9 个组合。 */
    static Case bigCase(long seed, String mode) {
        Random rng = new Random(seed);
        int[] price = new int[200];
        int[] lo = new int[200];
        int[] hi = new int[200];
        for (int i = 0; i < 200; i++) {
            if ("fixed".equals(mode)) {              // 每家都是固定包装，其中一部分是 1 件装保证凑得出来
                lo[i] = hi[i] = i % 10 == 0 ? 1 : 2 + rng.nextInt(299);
            } else {
                lo[i] = rng.nextInt(21);
                hi[i] = 4980 + rng.nextInt(21);
            }
            price[i] = "big".equals(mode) ? 999_000 + rng.nextInt(1_001) : rng.nextInt(1_000_001);
        }
        return new Case(price, lo, hi, 5000);
    }

    static void test_perf_random_large() {
        for (int t = 0; t < 24; t++) {
            Case c = bigCase(20261126L + t, "wide");
            eq(PurchasePlan.minCost(c.price.clone(), c.lo.clone(), c.hi.clone(), c.demand), sparseTable(c),
                    "第 " + (t + 1) + " 个实例：200 个供应商、需求 5000 件，采购区间很宽");
        }
    }

    static void test_perf_all_fixed_lots() {
        for (int t = 0; t < 2; t++) {
            Case c = bigCase(20261127L + t, "fixed");
            eq(PurchasePlan.minCost(c.price.clone(), c.lo.clone(), c.hi.clone(), c.demand), sparseTable(c),
                    "第 " + (t + 1) + " 个实例：200 个供应商都是固定包装（lo == hi）");
        }
    }

    static void test_perf_big_answer() {
        for (int t = 0; t < 12; t++) {
            Case c = bigCase(20261128L + t, "big");
            long want = sparseTable(c);
            check(want > 1L << 31, "这个实例的答案应当超过 32 位有符号整数的上限");
            eq(PurchasePlan.minCost(c.price.clone(), c.lo.clone(), c.hi.clone(), c.demand), want,
                    "第 " + (t + 1) + " 个实例：单价接近 10^6、需求 5000 件，答案约 5 × 10^9");
        }
    }
}
