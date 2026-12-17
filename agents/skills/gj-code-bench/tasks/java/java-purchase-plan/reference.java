import java.util.ArrayDeque;
import java.util.Arrays;
import java.util.Deque;

/** 采购方案：每个供应商有起订量和供货上限，求恰好凑够需求量时的最低总成本。 */
public class PurchasePlan {

    /** 「凑不出」的哨兵值：远大于任何真实成本，加上成本后仍然远大于真实成本，比较时不会被选中。 */
    private static final long UNREACHABLE = 1L << 60;

    public static long minCost(int[] price, int[] lo, int[] hi, int demand) {
        long[] dp = new long[demand + 1];          // dp[j]：已考虑过的供应商恰好共买 j 件的最低成本
        Arrays.fill(dp, 1, demand + 1, UNREACHABLE);
        long[] next = new long[demand + 1];
        long[] shifted = new long[demand + 1];     // shifted[k] = dp[k] - 单价 × k
        Deque<Integer> queue = new ArrayDeque<>();
        for (int i = 0; i < price.length; i++) {
            long unit = price[i];
            for (int k = 0; k <= demand; k++) {
                shifted[k] = dp[k] - unit * k;      // 从第 i 家买 j - k 件的总成本 = 单价 × j + shifted[k]
            }
            System.arraycopy(dp, 0, next, 0, demand + 1);   // 不从第 i 家买
            queue.clear();
            for (int j = lo[i]; j <= demand; j++) {
                push(queue, shifted, j - lo[i]);             // 新进入窗口的候选
                while (!queue.isEmpty() && queue.peekFirst() < j - hi[i]) {
                    queue.pollFirst();                        // 离开窗口的候选
                }
                if (!queue.isEmpty()) {
                    long cost = unit * j + shifted[queue.peekFirst()];
                    if (cost < next[j]) {
                        next[j] = cost;
                    }
                }
            }
            long[] swap = dp;
            dp = next;
            next = swap;
        }
        return dp[demand] >= UNREACHABLE ? -1L : dp[demand];
    }

    /** 把候选 k 压入单调队列：队列里 shifted 值保持严格递增，队首就是窗口内的最小值。 */
    private static void push(Deque<Integer> queue, long[] shifted, int k) {
        long value = shifted[k];
        while (!queue.isEmpty() && shifted[queue.peekLast()] >= value) {
            queue.pollLast();
        }
        queue.addLast(k);
    }
}
