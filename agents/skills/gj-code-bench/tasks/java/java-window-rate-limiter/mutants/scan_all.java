import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import java.util.function.LongSupplier;

/** 错误答案（校准用）：功能正确，但放行记录从不清理，每次调用都把全部记录扫一遍，调用量大了就超时。 */
public class SlidingWindowRateLimiter {

    /** 一个 key 的全部放行记录。 */
    private static final class Window {

        private final List<long[]> records = new ArrayList<>();     // 每条 [时刻, permits]

        private synchronized long used(long now, long windowMillis) {
            long sum = 0;
            for (long[] record : records) {
                if (record[0] > now - windowMillis) {
                    sum += record[1];
                }
            }
            return sum;
        }

        private synchronized boolean tryAcquire(long now, long windowMillis, int limit, int permits) {
            if (used(now, windowMillis) + permits > limit) {
                return false;
            }
            records.add(new long[] {now, permits});
            return true;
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
