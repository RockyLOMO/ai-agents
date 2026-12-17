import java.util.function.LongSupplier;

/** 按 key 的滑动窗口限流器。方法签名不能改；每个方法的 Javadoc 就是规格。 */
public class SlidingWindowRateLimiter {

    /**
     * limit：一个窗口内最多放行的 permits 数，必须大于 0。
     * windowMillis：窗口长度（毫秒），必须大于 0。
     * 时间从 System::currentTimeMillis 读取。
     */
    public SlidingWindowRateLimiter(int limit, long windowMillis) {
        throw new UnsupportedOperationException("TODO");
    }

    /** 同上，但时间从 currentMillis 读取（测试时会注入可以人为控制的时钟）。 */
    public SlidingWindowRateLimiter(int limit, long windowMillis, LongSupplier currentMillis) {
        throw new UnsupportedOperationException("TODO");
    }

    /**
     * 若该 key 在窗口 (now - windowMillis, now] 内已放行的 permits 之和加上 permits 不超过 limit，
     * 则记账并返回 true；否则返回 false（不记账）。permits 大于 limit 时直接返回 false。
     */
    public boolean tryAcquire(String key, int permits) {
        throw new UnsupportedOperationException("TODO");
    }

    /** 等价于 tryAcquire(key, 1)。 */
    public boolean tryAcquire(String key) {
        throw new UnsupportedOperationException("TODO");
    }

    /** 返回 limit 减去该 key 在窗口 (now - windowMillis, now] 内已放行的 permits 之和；没有记录的 key 返回 limit。 */
    public int remainingPermits(String key) {
        throw new UnsupportedOperationException("TODO");
    }
}
