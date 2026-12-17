import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import java.util.function.LongSupplier;

/** 错误答案（校准用）：把时间按 windowMillis 切成固定的时间片，每个时间片单独计数（固定窗口，不是滑动窗口）。 */
public class SlidingWindowRateLimiter {

    /** 一个 key 的计数器：当前时间片的起点和这个时间片内已放行的 permits。 */
    private static final class Bucket {

        private long sliceStart = Long.MIN_VALUE;
        private long used;

        private synchronized long used(long sliceStart, int limit) {
            roll(sliceStart);
            return limit - used;
        }

        private synchronized boolean tryAcquire(long sliceStart, int limit, int permits) {
            roll(sliceStart);
            if (used + permits > limit) {
                return false;
            }
            used += permits;
            return true;
        }

        /** 进入新的时间片就清零。 */
        private void roll(long sliceStart) {
            if (this.sliceStart != sliceStart) {
                this.sliceStart = sliceStart;
                this.used = 0;
            }
        }
    }

    private final int limit;
    private final long windowMillis;
    private final LongSupplier currentMillis;
    private final Map<String, Bucket> buckets = new ConcurrentHashMap<>();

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
        long sliceStart = currentMillis.getAsLong() / windowMillis * windowMillis;
        Bucket bucket = buckets.computeIfAbsent(key, k -> new Bucket());
        return bucket.tryAcquire(sliceStart, limit, permits);
    }

    public boolean tryAcquire(String key) {
        return tryAcquire(key, 1);
    }

    public int remainingPermits(String key) {
        if (key == null) {
            throw new IllegalArgumentException("key 不能为 null");
        }
        Bucket bucket = buckets.get(key);
        if (bucket == null) {
            return limit;
        }
        long sliceStart = currentMillis.getAsLong() / windowMillis * windowMillis;
        return (int) bucket.used(sliceStart, limit);
    }
}
