import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import java.util.Random;
import java.util.concurrent.CyclicBarrier;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;

public class Tests extends Checks {

    private static final int WAIT_SECONDS = 5;      // 等待同步原语的统一超时；超时即判失败，不会一直挂着

    /** 与参考答案无关的对照实现：保留全部放行记录，每次从头扫一遍。 */
    private static long used(List<long[]> records, long now, long windowMillis) {
        long sum = 0;
        for (long[] record : records) {
            if (record[0] > now - windowMillis && record[0] <= now) {
                sum += record[1];
            }
        }
        return sum;
    }

    private interface Work {
        void run(int threadIndex) throws Exception;
    }

    /** n 个线程在闸门处集合后同时开始执行 work；全部结束后返回各线程抛出的异常。 */
    private static List<Throwable> runTogether(int threads, Work work) throws Exception {
        CyclicBarrier barrier = new CyclicBarrier(threads);
        List<Throwable> errors = Collections.synchronizedList(new ArrayList<>());
        List<Thread> all = new ArrayList<>();
        for (int i = 0; i < threads; i++) {
            final int index = i;
            Thread thread = new Thread(() -> {
                try {
                    barrier.await(WAIT_SECONDS, TimeUnit.SECONDS);
                    work.run(index);
                } catch (Throwable e) {
                    errors.add(e);
                }
            }, "worker-" + i);
            thread.setDaemon(true);
            all.add(thread);
        }
        for (Thread thread : all) {
            thread.start();
        }
        for (Thread thread : all) {
            thread.join(TimeUnit.SECONDS.toMillis(WAIT_SECONDS));
        }
        for (Thread thread : all) {
            check(!thread.isAlive(), "线程 " + thread.getName() + " 在 " + WAIT_SECONDS + " 秒内没有结束（死锁？）");
        }
        return errors;
    }

    // ---------------------------------------------------------------- 基本行为

    static void test_basic_examples() {
        long[] now = {0L};
        SlidingWindowRateLimiter limiter = new SlidingWindowRateLimiter(5, 1_000L, () -> now[0]);
        check(limiter.tryAcquire("a", 3), "t=0：已用量 0，放行 3");
        now[0] = 100;
        check(!limiter.tryAcquire("a", 3), "t=100：3 + 3 > 5，拒绝");
        eq(limiter.remainingPermits("a"), 2, "t=100：剩余额度");
        now[0] = 400;
        check(limiter.tryAcquire("a", 2), "t=400：3 + 2 = 5，放行");
        check(!limiter.tryAcquire("a", 1), "t=400：已满，拒绝");
        now[0] = 999;
        eq(limiter.remainingPermits("a"), 0, "t=999：t=0 的记录还没滑出");
        now[0] = 1000;
        eq(limiter.remainingPermits("a"), 3, "t=1000：t=0 的记录恰好滑出，只剩 t=400 的 2");
        check(limiter.tryAcquire("a", 1), "t=1000：2 + 1 = 3，放行");
        now[0] = 1399;
        check(!limiter.tryAcquire("a", 5), "t=1399：窗口内已有 3，3 + 5 > 5");
        now[0] = 1400;
        eq(limiter.remainingPermits("a"), 4, "t=1400：t=400 的记录滑出，只剩 t=1000 的 1");
        check(limiter.tryAcquire("a", 4), "t=1400：1 + 4 = 5，放行");
        check(!limiter.tryAcquire("a", 1), "t=1400：已满，拒绝");
        check(limiter.tryAcquire("b"), "t=1400：另一个 key 不受影响");
        check(!limiter.tryAcquire("a", 6), "t=1400：permits 大于 limit，直接拒绝");
        eq(limiter.remainingPermits("b"), 4, "b 放行了 1 个");
        eq(limiter.remainingPermits("nobody"), 5, "没有记录的 key 返回 limit");
    }

    static void test_basic_permits_accumulate() {
        long[] now = {0L};
        SlidingWindowRateLimiter limiter = new SlidingWindowRateLimiter(10, 1_000L, () -> now[0]);
        check(limiter.tryAcquire("k", 4), "0 + 4");
        eq(limiter.remainingPermits("k"), 6, "放行 4 之后");
        check(limiter.tryAcquire("k", 4), "4 + 4");
        eq(limiter.remainingPermits("k"), 2, "再放行 4 之后");
        check(!limiter.tryAcquire("k", 3), "8 + 3 > 10");
        eq(limiter.remainingPermits("k"), 2, "被拒绝的申请不占额度");
        check(limiter.tryAcquire("k", 2), "8 + 2 = 10");
        eq(limiter.remainingPermits("k"), 0, "用满");
        check(!limiter.tryAcquire("k", 1), "用满之后 1 个也不行");
        now[0] = 1_000;
        eq(limiter.remainingPermits("k"), 10, "窗口滑过去之后额度恢复");
        check(limiter.tryAcquire("k", 10), "一次申请恰好等于 limit");
        eq(limiter.remainingPermits("k"), 0, "再用满");
        check(!limiter.tryAcquire("k", 1), "满了");
    }

    static void test_basic_single_permit() {
        long[] now = {0L};
        SlidingWindowRateLimiter limiter = new SlidingWindowRateLimiter(3, 1_000L, () -> now[0]);
        check(limiter.tryAcquire("k"), "第 1 个");
        check(limiter.tryAcquire("k"), "第 2 个");
        check(limiter.tryAcquire("k"), "第 3 个");
        check(!limiter.tryAcquire("k"), "第 4 个应被拒绝");
        eq(limiter.remainingPermits("k"), 0, "tryAcquire(key) 每次占 1 个额度");
        eq(limiter.remainingPermits("other"), 3, "别的 key 不受影响");
        now[0] = 1_000;
        check(limiter.tryAcquire("k"), "窗口滑过后恢复");
    }

    static void test_basic_keys_independent() {
        long[] now = {0L};
        SlidingWindowRateLimiter limiter = new SlidingWindowRateLimiter(2, 1_000L, () -> now[0]);
        check(limiter.tryAcquire("a", 2), "a 用满");
        check(!limiter.tryAcquire("a"), "a 拒绝");
        check(limiter.tryAcquire("b"), "b 不受 a 影响");
        check(limiter.tryAcquire("A"), "key 区分大小写：A 和 a 是不同的 key");
        check(limiter.tryAcquire(""), "空字符串也是合法的 key");
        eq(limiter.remainingPermits("a"), 0, "a");
        eq(limiter.remainingPermits("b"), 1, "b");
        eq(limiter.remainingPermits("A"), 1, "A");
        eq(limiter.remainingPermits(""), 1, "空字符串");
        check(limiter.tryAcquire("b"), "b 再用一个");
        check(!limiter.tryAcquire("b"), "b 用满");
        check(limiter.tryAcquire("A"), "A 再用一个");
        check(!limiter.tryAcquire("A"), "A 用满");
    }

    static void test_basic_window_slides() {
        long[] now = {0L};
        SlidingWindowRateLimiter limiter = new SlidingWindowRateLimiter(2, 1_000L, () -> now[0]);
        check(limiter.tryAcquire("k"), "t=0");
        now[0] = 500;
        check(limiter.tryAcquire("k"), "t=500");
        check(!limiter.tryAcquire("k"), "t=500 已满");
        eq(limiter.remainingPermits("k"), 0, "t=500");
        now[0] = 999;
        check(!limiter.tryAcquire("k"), "t=999：t=0 的记录还在窗口里");
        now[0] = 1_000;
        eq(limiter.remainingPermits("k"), 1, "t=1000：t=0 的滑出，t=500 的还在");
        check(limiter.tryAcquire("k"), "t=1000");
        now[0] = 1_200;
        eq(limiter.remainingPermits("k"), 0, "t=1200：500 和 1000 的都在窗口 (200, 1200] 里");
        now[0] = 1_500;
        eq(limiter.remainingPermits("k"), 1, "t=1500：500 的滑出，只剩 1000 的");
        check(limiter.tryAcquire("k"), "t=1500");
        now[0] = 1_999;
        eq(limiter.remainingPermits("k"), 0, "t=1999：1000 和 1500 的都在");
        now[0] = 2_000;
        eq(limiter.remainingPermits("k"), 1, "t=2000：1000 的滑出");
        now[0] = 2_500;
        eq(limiter.remainingPermits("k"), 2, "t=2500：全部滑出");
    }

    static void test_basic_two_arg_constructor() {
        SlidingWindowRateLimiter limiter = new SlidingWindowRateLimiter(3, 3_600_000L);
        check(limiter.tryAcquire("k"), "第 1 个");
        check(limiter.tryAcquire("k"), "第 2 个");
        check(limiter.tryAcquire("k"), "第 3 个");
        check(!limiter.tryAcquire("k"), "第 4 个");
        eq(limiter.remainingPermits("k"), 0, "用满");
        check(limiter.tryAcquire("k2"), "两参构造的实例同样按 key 隔离");
    }

    // ---------------------------------------------------------------- 边界

    static void test_edge_invalid_args() {
        raises(IllegalArgumentException.class, () -> new SlidingWindowRateLimiter(0, 1_000L));
        raises(IllegalArgumentException.class, () -> new SlidingWindowRateLimiter(-5, 1_000L));
        raises(IllegalArgumentException.class, () -> new SlidingWindowRateLimiter(5, 0L));
        raises(IllegalArgumentException.class, () -> new SlidingWindowRateLimiter(5, -1L));
        raises(IllegalArgumentException.class, () -> new SlidingWindowRateLimiter(0, 0L));
        raises(IllegalArgumentException.class, () -> new SlidingWindowRateLimiter(5, 1_000L, null));
        raises(IllegalArgumentException.class, () -> new SlidingWindowRateLimiter(0, 1_000L, null));
        SlidingWindowRateLimiter limiter = new SlidingWindowRateLimiter(5, 1_000L, () -> 0L);
        raises(IllegalArgumentException.class, () -> limiter.tryAcquire(null, 1));
        raises(IllegalArgumentException.class, () -> limiter.tryAcquire("k", 0));
        raises(IllegalArgumentException.class, () -> limiter.tryAcquire("k", -1));
        raises(IllegalArgumentException.class, () -> limiter.tryAcquire(null));
        raises(IllegalArgumentException.class, () -> limiter.remainingPermits(null));
        eq(limiter.remainingPermits("k"), 5, "非法调用不应留下任何记录");
        eq(limiter.remainingPermits("null"), 5, "字符串 \"null\" 只是普通的 key，没有被 null key 的调用影响");
    }

    static void test_edge_boundary_left_open() {
        long[] now = {0L};
        SlidingWindowRateLimiter limiter = new SlidingWindowRateLimiter(1, 1_000L, () -> now[0]);
        check(limiter.tryAcquire("k"), "t=0");
        now[0] = 1;
        check(!limiter.tryAcquire("k"), "t=1");
        now[0] = 999;
        check(!limiter.tryAcquire("k"), "t=999：恰好满 1000 毫秒之前才算滑出");
        eq(limiter.remainingPermits("k"), 0, "t=999");
        now[0] = 1_000;
        eq(limiter.remainingPermits("k"), 1, "t=1000：窗口是 (0, 1000]，t=0 的记录不算");
        check(limiter.tryAcquire("k"), "t=1000");
        check(!limiter.tryAcquire("k"), "t=1000 再申请");
        now[0] = 1_999;
        check(!limiter.tryAcquire("k"), "t=1999");
        now[0] = 2_000;
        check(limiter.tryAcquire("k"), "t=2000");

        now[0] = 5;
        SlidingWindowRateLimiter tiny = new SlidingWindowRateLimiter(1, 1L, () -> now[0]);
        check(tiny.tryAcquire("k"), "窗口长度为 1：t=5");
        check(!tiny.tryAcquire("k"), "窗口长度为 1：同一时刻再申请");
        now[0] = 6;
        eq(tiny.remainingPermits("k"), 1, "窗口长度为 1：窗口 (5, 6] 不含 t=5");
        check(tiny.tryAcquire("k"), "窗口长度为 1：t=6");
    }

    static void test_edge_permits_over_limit() {
        long[] now = {0L};
        SlidingWindowRateLimiter limiter = new SlidingWindowRateLimiter(5, 1_000L, () -> now[0]);
        check(!limiter.tryAcquire("k", 6), "permits 大于 limit：直接拒绝");
        check(!limiter.tryAcquire("k", 100), "permits 远大于 limit：直接拒绝");
        eq(limiter.remainingPermits("k"), 5, "被拒绝的申请不记账");
        check(limiter.tryAcquire("k", 5), "permits 等于 limit：放行");
        check(!limiter.tryAcquire("k", 6), "满了之后仍然拒绝，而不是抛异常");
        eq(limiter.remainingPermits("k"), 0, "用满");
    }

    static void test_edge_rejected_not_recorded() {
        long[] now = {0L};
        SlidingWindowRateLimiter limiter = new SlidingWindowRateLimiter(3, 1_000L, () -> now[0]);
        check(limiter.tryAcquire("k", 2), "t=0：放行 2");
        check(!limiter.tryAcquire("k", 2), "t=0：2 + 2 > 3，拒绝");
        eq(limiter.remainingPermits("k"), 1, "被拒绝的不占额度");
        check(limiter.tryAcquire("k", 1), "t=0：再放行 1");
        now[0] = 500;
        check(!limiter.tryAcquire("k", 3), "t=500：已满");
        now[0] = 999;
        check(!limiter.tryAcquire("k", 1), "t=999：t=0 的两条记录都还在");
        now[0] = 1_000;
        eq(limiter.remainingPermits("k"), 3, "t=1000：t=0 的两条都滑出；期间被拒绝的申请没有留下任何记录");
        check(limiter.tryAcquire("k", 3), "t=1000：额度全部恢复");
    }

    static void test_edge_remaining_does_not_change_state() {
        long[] now = {0L};
        SlidingWindowRateLimiter limiter = new SlidingWindowRateLimiter(2, 1_000L, () -> now[0]);
        check(limiter.tryAcquire("k"), "放行 1 个");
        for (int i = 0; i < 5; i++) {
            eq(limiter.remainingPermits("k"), 1, "第 " + (i + 1) + " 次查询：查询不改变状态");
            eq(limiter.remainingPermits("k"), 1, "再查一次");
        }
        check(limiter.tryAcquire("k"), "仍然能放行第 2 个");
        for (int i = 0; i < 5; i++) {
            eq(limiter.remainingPermits("k"), 0, "用满之后反复查询");
        }
        check(!limiter.tryAcquire("k"), "查询不会让额度变多");
    }

    static void test_edge_quota_restored_after_idle() {
        long[] now = {0L};
        SlidingWindowRateLimiter limiter = new SlidingWindowRateLimiter(3, 1_000L, () -> now[0]);
        check(limiter.tryAcquire("k") && limiter.tryAcquire("k") && limiter.tryAcquire("k"), "三个都放行");
        now[0] = 999;
        eq(limiter.remainingPermits("k"), 0, "不到一个窗口：额度没有恢复");
        now[0] = 1_000_000_000L;
        eq(limiter.remainingPermits("k"), 3, "很久之后再来：额度全部恢复（不需要中间有人调用）");
        check(limiter.tryAcquire("k", 2), "恢复后可以放行");
        check(limiter.tryAcquire("k"), "恢复后可以放行");
        check(!limiter.tryAcquire("k"), "再放就不行");
    }

    static void test_edge_time_bases() {
        long[] now = {0L};
        SlidingWindowRateLimiter limiter = new SlidingWindowRateLimiter(2, 60_000L, () -> now[0]);
        check(limiter.tryAcquire("k") && limiter.tryAcquire("k"), "时间从 0 开始");
        check(!limiter.tryAcquire("k"), "用满");
        now[0] = 59_999;
        check(!limiter.tryAcquire("k"), "t=59999：还没滑出");
        now[0] = 60_000;
        check(limiter.tryAcquire("k"), "t=60000：滑出");

        now[0] = 1_700_000_000_000L;           // 真实的毫秒时间戳量级
        SlidingWindowRateLimiter epoch = new SlidingWindowRateLimiter(2, 60_000L, () -> now[0]);
        check(epoch.tryAcquire("k") && epoch.tryAcquire("k"), "时间戳很大时也正常");
        check(!epoch.tryAcquire("k"), "用满");
        now[0] += 59_999;
        check(!epoch.tryAcquire("k"), "差 1 毫秒才满一个窗口");
        now[0] += 1;
        check(epoch.tryAcquire("k"), "正好一个窗口");
    }

    static void test_edge_random_against_bruteforce() {
        Random rng = new Random(20261126L);
        int checked = 0;
        for (int round = 0; round < 40; round++) {
            int limit = 1 + rng.nextInt(8);
            long window = 1 + rng.nextInt(20);
            long[] now = {rng.nextInt(1_000)};
            SlidingWindowRateLimiter limiter = new SlidingWindowRateLimiter(limit, window, () -> now[0]);
            List<List<long[]>> records = new ArrayList<>();
            for (int k = 0; k < 4; k++) {
                records.add(new ArrayList<>());
            }
            for (int step = 0; step < 300; step++) {
                now[0] += rng.nextInt((int) window + 1);
                String key = "k" + rng.nextInt(4);
                List<long[]> history = records.get(Integer.parseInt(key.substring(1)));
                if (rng.nextInt(10) < 6) {
                    int permits = 1 + rng.nextInt(limit + 2);        // 有时会超过 limit
                    long expect = used(history, now[0], window) + permits;
                    boolean granted = permits <= limit && expect <= limit;
                    String where = "round " + round + " step " + step + "：limit=" + limit + " window=" + window
                            + " now=" + now[0] + " permits=" + permits;
                    eq(limiter.tryAcquire(key, permits), granted, where);
                    if (granted) {
                        history.add(new long[] {now[0], permits});
                    }
                } else {
                    eq(limiter.remainingPermits(key), (int) (limit - used(history, now[0], window)),
                            "round " + round + " step " + step + "：remaining");
                }
                checked++;
            }
            // 硬保证：对每个 key，以任意一条记录的时刻为右端点、长度为 window 的左开右闭区间里，放行总数不超过 limit
            for (List<long[]> history : records) {
                for (long[] anchor : history) {
                    long sum = used(history, anchor[0], window);
                    check(sum <= limit, "任意长度为 window 的时间段内放行总数不应超过 limit：" + sum + " > " + limit);
                }
            }
        }
        check(checked > 10_000, "随机用例数量：" + checked);
    }

    // ---------------------------------------------------------------- 并发

    static void test_edge_concurrent_burst_exactly_limit() throws Exception {
        long[] now = {5_000L};
        SlidingWindowRateLimiter limiter = new SlidingWindowRateLimiter(5, 1_000L, () -> now[0]);
        AtomicInteger granted = new AtomicInteger();
        for (int round = 0; round < 60; round++) {
            String key = "burst-" + round;
            granted.set(0);
            List<Throwable> errors = runTogether(16, i -> {
                if (limiter.tryAcquire(key)) {
                    granted.incrementAndGet();
                }
            });
            check(errors.isEmpty(), "并发 tryAcquire 不应抛异常：" + errors);
            eq(granted.get(), 5, "第 " + round + " 轮：16 个线程同时各申请 1 个名额（limit = 5），放行次数应恰好是 5");
            eq(limiter.remainingPermits(key), 0, "第 " + round + " 轮：放行 5 个之后剩余额度应为 0");
        }
        for (int round = 0; round < 20; round++) {
            String key = "loop-" + round;
            granted.set(0);
            List<Throwable> errors = runTogether(8, i -> {
                for (int k = 0; k < 40; k++) {
                    if (limiter.tryAcquire(key)) {
                        granted.incrementAndGet();
                    }
                }
            });
            check(errors.isEmpty(), "并发 tryAcquire 不应抛异常：" + errors);
            eq(granted.get(), 5, "第 " + round + " 轮：8 个线程各连续申请 40 次（共 320 次，limit = 5），放行次数应恰好是 5");
        }
        SlidingWindowRateLimiter ten = new SlidingWindowRateLimiter(10, 1_000L, () -> now[0]);
        for (int round = 0; round < 20; round++) {
            String key = "permits-" + round;
            granted.set(0);
            List<Throwable> errors = runTogether(16, i -> {
                if (ten.tryAcquire(key, 3)) {
                    granted.incrementAndGet();
                }
            });
            check(errors.isEmpty(), "并发 tryAcquire 不应抛异常：" + errors);
            eq(granted.get(), 3, "第 " + round + " 轮：16 个线程同时各申请 3 个名额（limit = 10），只应放行 3 次（第四次 9 + 3 > 10）");
            eq(ten.remainingPermits(key), 1, "第 " + round + " 轮：10 - 9 = 1");
        }
    }

    static void test_edge_concurrent_keys_independent() throws Exception {
        long[] now = {0L};
        SlidingWindowRateLimiter limiter = new SlidingWindowRateLimiter(5, 1_000L, () -> now[0]);
        int keys = 4;
        AtomicInteger[] granted = new AtomicInteger[keys];
        for (int k = 0; k < keys; k++) {
            granted[k] = new AtomicInteger();
        }
        List<Throwable> errors = runTogether(16, i -> {
            int k = i % keys;
            for (int attempt = 0; attempt < 25; attempt++) {
                if (limiter.tryAcquire("key-" + k)) {
                    granted[k].incrementAndGet();
                }
            }
        });
        check(errors.isEmpty(), "不同 key 并发调用不应抛异常：" + errors);
        for (int k = 0; k < keys; k++) {
            eq(granted[k].get(), 5, "key-" + k + "：4 个线程共 100 次申请（limit = 5），放行次数应恰好是 5");
            eq(limiter.remainingPermits("key-" + k), 0, "key-" + k + " 的额度应恰好用完");
        }
    }

    static void test_edge_concurrent_real_clock() throws Exception {
        SlidingWindowRateLimiter limiter = new SlidingWindowRateLimiter(20, 60_000L, () -> System.nanoTime() / 1_000_000L);
        AtomicInteger granted = new AtomicInteger();
        AtomicInteger rejected = new AtomicInteger();
        List<Throwable> errors = runTogether(16, i -> {
            for (int k = 0; k < 50; k++) {
                if (limiter.tryAcquire("api")) {
                    granted.incrementAndGet();
                } else {
                    rejected.incrementAndGet();
                }
            }
        });
        check(errors.isEmpty(), "并发 tryAcquire 不应抛异常：" + errors);
        eq(granted.get(), 20, "16 个线程共 800 次申请（都在同一个 60 秒窗口内完成），放行次数应恰好是 limit = 20");
        eq(rejected.get(), 780, "其余全部被拒绝");
        eq(limiter.remainingPermits("api"), 0, "用满");
    }

    // ---------------------------------------------------------------- 性能

    static void test_perf_many_calls() {
        long[] now = {0L};
        SlidingWindowRateLimiter limiter = new SlidingWindowRateLimiter(1_000, 100L, () -> now[0]);
        int granted = 0;
        for (int i = 0; i < 200_000; i++) {
            if (limiter.tryAcquire("hot", 1)) {
                granted++;
            }
            if (i == 199_999) {
                eq(limiter.remainingPermits("hot"), 900, "最后 100 毫秒（含当前时刻）里有 100 条记录");
            }
            now[0]++;
        }
        eq(granted, 200_000, "窗口 100 毫秒内最多 100 条记录，远小于 limit，所以每次都应放行");
    }
}
