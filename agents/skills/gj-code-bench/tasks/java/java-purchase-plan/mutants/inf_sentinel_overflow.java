import java.util.ArrayDeque;
import java.util.Arrays;
import java.util.Deque;

/** 错误答案（校准用）：用 Long.MAX_VALUE 当「凑不出」的哨兵，又不判断可达性，哨兵加上成本后溢出成负数被当成最低成本。 */
public class PurchasePlan {

    private static final long UNREACHABLE = Long.MAX_VALUE;

    public static long minCost(int[] price, int[] lo, int[] hi, int demand) {
        long[] dp = new long[demand + 1];
        Arrays.fill(dp, 1, demand + 1, UNREACHABLE);
        long[] next = new long[demand + 1];
        long[] shifted = new long[demand + 1];
        Deque<Integer> queue = new ArrayDeque<>();
        for (int i = 0; i < price.length; i++) {
            long unit = price[i];
            for (int k = 0; k <= demand; k++) {
                shifted[k] = dp[k] - unit * k;
            }
            System.arraycopy(dp, 0, next, 0, demand + 1);
            queue.clear();
            for (int j = lo[i]; j <= demand; j++) {
                push(queue, shifted, j - lo[i]);
                while (!queue.isEmpty() && queue.peekFirst() < j - hi[i]) {
                    queue.pollFirst();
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
        return dp[demand] == UNREACHABLE ? -1L : dp[demand];
    }

    private static void push(Deque<Integer> queue, long[] shifted, int k) {
        long value = shifted[k];
        while (!queue.isEmpty() && shifted[queue.peekLast()] >= value) {
            queue.pollLast();
        }
        queue.addLast(k);
    }
}
