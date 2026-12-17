import java.util.ArrayDeque;
import java.util.Arrays;
import java.util.Deque;

/** 错误答案（校准用）：把「恰好 demand 件」当成「至少 demand 件」，多买也算满足。 */
public class PurchasePlan {

    private static final long UNREACHABLE = 1L << 60;

    public static long minCost(int[] price, int[] lo, int[] hi, int demand) {
        int cap = demand;
        for (int h : hi) {
            cap = Math.max(cap, demand + h);
        }
        long[] dp = new long[cap + 1];
        Arrays.fill(dp, 1, cap + 1, UNREACHABLE);
        long[] next = new long[cap + 1];
        long[] shifted = new long[cap + 1];
        Deque<Integer> queue = new ArrayDeque<>();
        for (int i = 0; i < price.length; i++) {
            long unit = price[i];
            for (int k = 0; k <= cap; k++) {
                shifted[k] = dp[k] - unit * k;
            }
            System.arraycopy(dp, 0, next, 0, cap + 1);
            queue.clear();
            for (int j = lo[i]; j <= cap; j++) {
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
        long answer = UNREACHABLE;
        for (int j = demand; j <= cap; j++) {
            answer = Math.min(answer, dp[j]);
        }
        return answer >= UNREACHABLE ? -1L : answer;
    }

    private static void push(Deque<Integer> queue, long[] shifted, int k) {
        long value = shifted[k];
        while (!queue.isEmpty() && shifted[queue.peekLast()] >= value) {
            queue.pollLast();
        }
        queue.addLast(k);
    }
}
