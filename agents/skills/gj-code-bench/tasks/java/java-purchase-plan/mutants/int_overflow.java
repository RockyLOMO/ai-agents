import java.util.ArrayDeque;
import java.util.Arrays;
import java.util.Deque;

/** 错误答案（校准用）：全程用 int 存成本，成本超过 2^31 - 1 时溢出。 */
public class PurchasePlan {

    private static final int UNREACHABLE = Integer.MAX_VALUE / 4;

    public static long minCost(int[] price, int[] lo, int[] hi, int demand) {
        int[] dp = new int[demand + 1];
        Arrays.fill(dp, 1, demand + 1, UNREACHABLE);
        int[] next = new int[demand + 1];
        int[] shifted = new int[demand + 1];
        Deque<Integer> queue = new ArrayDeque<>();
        for (int i = 0; i < price.length; i++) {
            int unit = price[i];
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
                    int cost = unit * j + shifted[queue.peekFirst()];
                    if (cost < next[j]) {
                        next[j] = cost;
                    }
                }
            }
            int[] swap = dp;
            dp = next;
            next = swap;
        }
        return dp[demand] >= UNREACHABLE ? -1L : dp[demand];
    }

    private static void push(Deque<Integer> queue, int[] shifted, int k) {
        int value = shifted[k];
        while (!queue.isEmpty() && shifted[queue.peekLast()] >= value) {
            queue.pollLast();
        }
        queue.addLast(k);
    }
}
