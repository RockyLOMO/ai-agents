import java.util.Arrays;

/** 错误答案（校准用）：结果正确，但对「每个供应商 × 每个总件数」再枚举采购量，O(n × demand²)，性能用例超时。 */
public class PurchasePlan {

    private static final long UNREACHABLE = 1L << 60;

    public static long minCost(int[] price, int[] lo, int[] hi, int demand) {
        long[] dp = new long[demand + 1];
        Arrays.fill(dp, 1, demand + 1, UNREACHABLE);
        long[] next = new long[demand + 1];
        for (int i = 0; i < price.length; i++) {
            long unit = price[i];
            System.arraycopy(dp, 0, next, 0, demand + 1);
            for (int j = lo[i]; j <= demand; j++) {
                long best = next[j];
                int maxQ = Math.min(hi[i], j);
                for (int q = lo[i]; q <= maxQ; q++) {
                    long prev = dp[j - q];
                    if (prev < UNREACHABLE) {
                        long cost = prev + unit * q;
                        if (cost < best) {
                            best = cost;
                        }
                    }
                }
                next[j] = best;
            }
            long[] swap = dp;
            dp = next;
            next = swap;
        }
        return dp[demand] >= UNREACHABLE ? -1L : dp[demand];
    }
}
