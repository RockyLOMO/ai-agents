package com.demo.goods.cache;

import lombok.RequiredArgsConstructor;
import lombok.extern.slf4j.Slf4j;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.stereotype.Component;

import javax.annotation.PostConstruct;
import javax.annotation.PreDestroy;
import java.text.SimpleDateFormat;
import java.util.ArrayList;
import java.util.Date;
import java.util.List;
import java.util.Map;
import java.util.concurrent.BlockingQueue;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionException;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ConcurrentMap;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.FutureTask;
import java.util.concurrent.LinkedBlockingQueue;
import java.util.concurrent.ReentrantLock;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicLong;

/**
 * 商品热点数据的本地缓存：缓存读写、异步刷新、回源限流、批量任务。
 * 单例 Bean，多实例部署；所有公开方法都会被多个请求线程并发调用。
 */
@Slf4j
@Component
@RequiredArgsConstructor
public class HotProductCache {

    private static final long TTL_MILLIS = 5 * 60 * 1000L;
    private static final long ABSENT_TTL_MILLIS = 60 * 1000L;
    private static final int FETCH_LIMIT_PER_SECOND = 5;
    private static final SimpleDateFormat TIME_FORMAT = new SimpleDateFormat("yyyy-MM-dd HH:mm:ss");    // [B1]
    private static final ThreadLocal<String> OPERATOR = new ThreadLocal<>();

    private final ProductClient productClient;
    private final StockClient stockClient;
    private final PriceClient priceClient;
    private final ConcurrentMap<String, CacheEntry> cache = new ConcurrentHashMap<>();
    private final ConcurrentMap<String, FutureTask<CacheEntry>> loading = new ConcurrentHashMap<>();
    private final ConcurrentMap<String, StockInfo> stockCache = new ConcurrentHashMap<>();
    private final ConcurrentMap<String, PriceInfo> priceCache = new ConcurrentHashMap<>();
    private final ConcurrentMap<String, AtomicLong> fetchCounters = new ConcurrentHashMap<>();

    /** 类目索引（类目 -> 属性名列表）：第一次用到时构建，约 2 秒，之后一直复用。 */
    private Map<String, List<String>> categoryIndex;                                            // [B2]
    /** 回源失败的累计次数：监控按它告警，必须与实际失败次数一致。 */
    private volatile int refreshFailures = 0;
    /** 累计淘汰次数：读写都在 statsLock 里进行。 */
    private long evictCount = 0;
    /** 后台刷新线程是否继续运行：stop() 会把它置为 false。 */
    private boolean running = true;                                                             // [B3]

    private final ReentrantLock reloadLock = new ReentrantLock();
    private final Object cacheLock = new Object();
    private final Object statsLock = new Object();
    /** 后台刷新任务的等待队列：排队中的商品最多 1000 个，超出的提交必须被拒绝。 */
    private final BlockingQueue<String> refreshQueue = new LinkedBlockingQueue<>();             // [B4]

    /** 类目索引。并发调用时只构建一次，并且不能把还没构建完的索引返回出去。 */
    Map<String, List<String>> categoryIndex() {
        if (categoryIndex == null) {                                              // [B2]
            synchronized (this) {
                if (categoryIndex == null) {
                    categoryIndex = CategoryTable.loadIndex();                    // [B2]
                }
            }
        }
        return categoryIndex;
    }

    /**
     * 读取商品信息：命中本地缓存直接返回；未命中时回源（productClient.fetch），结果写进本地缓存，TTL 内复用。
     * 同一个 code 并发回源时只回源一次，其它调用等这一次的结果；最多等 3 秒，超时抛 BizException。
     * 商品不存在时返回 null，并且 1 分钟内不再回源；回源失败抛 BizException，失败的结果不能留在缓存里。
     */
    public ProductInfo get(String code) {
        CacheEntry entry = cache.get(code);
        if (entry != null) {
            if (entry.expireAt > System.currentTimeMillis()) {
                return entry.value;
            }
            cache.remove(code, entry);
        }
        FutureTask<CacheEntry> task = loading.get(code);
        if (task == null) {
            task = new FutureTask<>(() -> load(code));
            loading.put(code, task);                                              // [B5]
            try {
                task.run();
            } finally {
                loading.remove(code);
            }
        }
        try {
            entry = task.get();                                                   // [B6]
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            throw new BizException("加载商品被中断：" + code, e);
        } catch (ExecutionException e) {
            refreshFailures++;                                                    // [B7]
            throw new BizException("加载商品失败：" + code, e);
        }
        return entry.value;
    }

    /** 回源一次并把结果写进本地缓存。查不到商品时写一条「不存在」的记录（value 为 null），1 分钟后失效。 */
    private CacheEntry load(String code) {
        ProductInfo info = productClient.fetch(code);
        long ttl = info == null ? ABSENT_TTL_MILLIS : TTL_MILLIS;
        CacheEntry entry = new CacheEntry(info, System.currentTimeMillis() + ttl);
        cache.put(code, entry);
        return entry;
    }

    /** 商品下架后调用：丢掉本地缓存里的旧值，并且 1 分钟内不再回源（这期间 get 返回 null）。 */
    public void invalidate(String code) {
        cache.put(code, null);                                                    // [B8]
    }

    /** 库存快照：本地没有时回源（stockClient.get 是远程调用，耗时 50ms ~ 2s）并缓存。不同商品之间不能互相阻塞。 */
    public StockInfo stock(String code) {
        return stockCache.computeIfAbsent(code, key -> stockClient.get(key));     // [B9]
    }

    /** 回源限流：上游在调用 get() 之前先用它判断。同一个 code 每秒最多放行 5 次（计数器由 resetFetchCounters 每秒清零），超出返回 false。 */
    public boolean allowFetch(String code) {
        AtomicLong counter = fetchCounters.computeIfAbsent(code, key -> new AtomicLong());
        long current = counter.get();                                             // [B10]
        if (current >= FETCH_LIMIT_PER_SECOND) {
            return false;
        }
        counter.set(current + 1);                                                 // [B10]
        return true;
    }

    /** 每秒清零一次限流计数器。 */
    @Scheduled(fixedDelay = 1000)
    public void resetFetchCounters() {
        fetchCounters.values().forEach(counter -> counter.set(0L));
    }

    /** 运维用的缓存概览：条数和累计淘汰次数必须是同一时刻的快照。 */
    public String stats() {
        String updatedAt = TIME_FORMAT.format(new Date());                    // [B1]
        synchronized (statsLock) {                                            // [B11]
            long evictions = evictCount;
            int size;
            synchronized (cacheLock) {                                            // [B11]
                size = cache.size();
            }
            return "size=" + size + ", evictions=" + evictions + ", updatedAt=" + updatedAt;
        }
    }

    /** 把一个商品淘汰出本地缓存，并累计一次淘汰。 */
    public void evict(String code) {
        synchronized (cacheLock) {                                            // [B11]
            cache.remove(code);
            synchronized (statsLock) {                                            // [B11]
                evictCount++;
            }
        }
    }

    /**
     * 全量重载：重新拉取热点商品写进本地缓存，已经不在热点名单里的要从缓存里去掉。
     * 同一时刻只允许一个线程重载，拿不到锁的调用直接返回（不排队）。任何情况下都不能让 reloadLock 一直被持有。
     */
    public void reload() {
        if (!reloadLock.tryLock()) {                                          // [B12]
            return;
        }
        Map<String, CacheEntry> fresh = productClient.fetchAllHot();              // [B12]
        cache.keySet().removeIf(code -> !fresh.containsKey(code));
        cache.putAll(fresh);
        reloadLock.unlock();                                                      // [B12]
    }

    /** 按店铺刷新价格缓存。同一个店铺的刷新必须串行（否则先发后到的旧价格会覆盖新价格），不同店铺互不阻塞。 */
    public void refreshPrices(Long shopId, List<String> codes) {
        synchronized (shopId) {                                                   // [B13]
            for (PriceInfo price : priceClient.batchGet(shopId, codes)) {
                priceCache.put(price.getCode(), price);
            }
        }
    }

    /** 开始一个操作批次：之后在当前线程里执行的操作都带上这个操作人（写日志、审计用）。 */
    public void beginBatch(String operator) {
        OPERATOR.set(operator);
    }

    /** 结束当前批次。之后同一线程里的操作不能再带这个操作人（请求线程来自线程池，会被别的请求复用）。 */
    public void endBatch() {
        LOG.debug("batch ended by {}", OPERATOR.get());                           // [B14]
    }

    /** 每 5 分钟给热点商品续期：把过期时间往后推 5 分钟。某一次续期失败不能影响后面的续期。 */
    @Scheduled(fixedDelay = 300_000)
    public void renewTtl() {
        for (String code : productClient.listHotCodes()) {
            cache.computeIfPresent(code, (key, entry) -> entry.renewed());
        }
    }

    /** 异步刷新一个商品：立刻返回，不阻塞调用方；成功时用新值替换缓存，失败时保留旧值并记 error 日志。 */
    public void refreshAsync(String code) {
        CompletableFuture.runAsync(() -> {                                        // [B16]
            try {
                load(code);
            } catch (RuntimeException e) {
                LOG.error("refresh failed, code={}", code, e);
            }
        });                                                                       // [B16]
    }

    /** 提交一个后台刷新任务：队列满了返回 false，绝不阻塞调用方。 */
    public boolean submitRefresh(String code) {
        return refreshQueue.offer(code);
    }

    /** 启动后台刷新线程：不停地在队列里取商品回源。 */
    @PostConstruct
    public void startWorker() {
        Thread worker = new Thread(() -> {
            while (running) {                                                     // [B3]
                try {
                    String code = refreshQueue.poll(1, TimeUnit.SECONDS);
                    if (code != null) {
                        load(code);
                    }
                } catch (InterruptedException e) {
                    Thread.currentThread().interrupt();
                    return;
                } catch (RuntimeException e) {
                    LOG.warn("background refresh failed", e);
                }
            }
        }, "hot-product-refresher");
        worker.setDaemon(true);
        worker.start();
    }

    /** 通知后台刷新线程退出（守护线程，最多 1 秒后自行结束）。 */
    @PreDestroy
    public void stop() {
        running = false;                                                          // [B3]
    }

    /** 预热一批商品：全部刷新完成后才返回。任何一个 code 刷新失败都要让调用方知道（抛 BizException）。 */
    public void warmUp(List<String> codes) {
        ExecutorService pool = Executors.newFixedThreadPool(8);                   // [B17]
        CompletableFuture[] futures = codes.stream()
                .map(code -> CompletableFuture.runAsync(() -> load(code), pool))
                .toArray(CompletableFuture[]::new);
        try {
            CompletableFuture.allOf(futures).join();                              // [B18]
        } catch (CompletionException e) {                                         // [B18]
            LOG.warn("warm up failed", e);                                        // [B18]
        }
    }

    /** 校验一批商品的资料是否完整（纯本地计算，每个约 10ms）。返回资料不完整的 code，一个都不能漏。 */
    public List<String> validateAll(List<String> codes) {
        List<String> incomplete = new ArrayList<>();                              // [B20]
        codes.parallelStream().forEach(code -> {                                  // [B20]
            if (!ProductValidator.isComplete(code)) {
                incomplete.add(code);                                             // [B20]
            }
        });
        return incomplete;
    }

    /** 一条缓存记录：value 为 null 表示「商品不存在」。 */
    static final class CacheEntry {

        private final ProductInfo value;
        private final long expireAt;

        CacheEntry(ProductInfo value, long expireAt) {
            this.value = value;
            this.expireAt = expireAt;
        }

        CacheEntry renewed() {
            return new CacheEntry(value, System.currentTimeMillis() + TTL_MILLIS);
        }
    }
}
