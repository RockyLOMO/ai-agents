import java.util.ArrayDeque;
import java.util.Deque;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import java.util.function.LongSupplier;

/** 错误答案（校准用）：边界差一：恰好等于 now - windowMillis 的记录还被算在窗口里。 */
public class SlidingWindowRateLimiter {

    /** 一个 key 的窗口：按时刻升序保存的放行记录，以及窗口内已放行的 permits 之和。 */
    private static final class Window {

        private final Deque<long[]> records = new ArrayDeque<>();    // 每条 [时刻, permits]
        private long used;

        /** 返回窗口内已用量（只统计时刻在 (now - windowMillis, now] 里的记录）。 */
        private synchronized long used(long now, long windowMillis) {
            slide(now, windowMillis);
            return used;
        }

        private synchronized boolean tryAcquire(long now, long windowMillis, int limit, int permits) {
            slide(now, windowMillis);
            if (used + permits > limit) {
                return false;
            }
            used += permits;
            records.addLast(new long[] {now, permits});
            return true;
        }

        /** 把已经滑出窗口的记录从队头清掉。 */
        private void slide(long now, long windowMillis) {
            long earliest = now - windowMillis;
            while (!records.isEmpty() && records.peekFirst()[0] < earliest) {
                used -= records.pollFirst()[1];
            }
        }
    }

    private final int limit;
    private final long windowMillis;
    private final LongSupplier currentMillis;
    private final Map<String, Window> windows = new ConcurrentHashMap<>();

    public SlidingWindowRateLimiter(int limit, long windowMillis) {
        this(limit, windowMillis, System::currentTimeMillis);
    }

    public SlidingWindowRateLimiter(int limit, long windowMillis, LongSupplier currentMillis) {
        if (limit <= 0) {
            throw new IllegalArgumentException("limit 必须大于 0");
        }
        if (windowMillis <= 0) {
            throw new IllegalArgumentException("windowMillis 必须大于 0");
        }
        if (currentMillis == null) {
            throw new IllegalArgumentException("currentMillis 不能为 null");
        }
        this.limit = limit;
        this.windowMillis = windowMillis;
        this.currentMillis = currentMillis;
    }

    public boolean tryAcquire(String key, int permits) {
        if (key == null) {
            throw new IllegalArgumentException("key 不能为 null");
        }
        if (permits <= 0) {
            throw new IllegalArgumentException("permits 必须大于 0");
        }
        if (permits > limit) {
            return false;
        }
        Window window = windows.computeIfAbsent(key, k -> new Window());
        return window.tryAcquire(currentMillis.getAsLong(), windowMillis, limit, permits);
    }

    public boolean tryAcquire(String key) {
        return tryAcquire(key, 1);
    }

    public int remainingPermits(String key) {
        if (key == null) {
            throw new IllegalArgumentException("key 不能为 null");
        }
        Window window = windows.get(key);
        if (window == null) {
            return limit;
        }
        return (int) (limit - window.used(currentMillis.getAsLong(), windowMillis));
    }
}
