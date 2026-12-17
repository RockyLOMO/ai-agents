# 按 key 的滑动窗口限流器 `SlidingWindowRateLimiter`

实现一个按 key 隔离的**滑动窗口限流器**：每个 key 在任意一个长度为 `windowMillis` 毫秒的时间窗口内最多放行 `limit` 个 permits。类声明是 `public class SlidingWindowRateLimiter`，单文件、默认包；起始代码里的签名**不能改**；只能用 JDK 自带的类。

## 构造

```java
public SlidingWindowRateLimiter(int limit, long windowMillis)
public SlidingWindowRateLimiter(int limit, long windowMillis, LongSupplier currentMillis)
```

- `limit`：一个窗口内最多放行的 permits 数，必须 `> 0`。
- `windowMillis`：窗口长度（毫秒），必须 `> 0`。
- `currentMillis`：返回当前时间（毫秒）的函数。**所有时间都必须从它读取**，不要自己调用 `System.currentTimeMillis()`。它返回的值不会倒退。测试时会注入可以人为控制的时钟。
- 两参构造等价于传入 `System::currentTimeMillis`。
- 任一参数不合法（`limit <= 0`、`windowMillis <= 0`、`currentMillis == null`）抛 `IllegalArgumentException`。

## 规则

设某个 key 每放行一次就记一条记录 `(t, permits)`（`t` 是放行时刻）。该 key 在时刻 `now` 的**窗口内已用量** = 所有满足 `t > now − windowMillis` 的记录的 permits 之和。也就是说只统计落在左开右闭区间 `(now − windowMillis, now]` 里的记录；**恰好等于 `now − windowMillis` 的记录已经滑出窗口**。

### `boolean tryAcquire(String key, int permits)`

- `key == null` 或 `permits <= 0`：抛 `IllegalArgumentException`。
- `permits > limit`：直接返回 `false`，不记账。
- 否则：若「窗口内已用量 `+ permits <= limit`」，记一条记录并返回 `true`；否则返回 `false`，不记账。

### `boolean tryAcquire(String key)`

等价于 `tryAcquire(key, 1)`。

### `int remainingPermits(String key)`

返回 `limit − 窗口内已用量`（范围 `0 ~ limit`）。没有记录的 key 返回 `limit`。`key == null` 抛 `IllegalArgumentException`。这个调用本身不改变任何状态。

### key 之间

不同 key 互不影响，包括只差大小写的 key。`key` 是任意非 `null` 字符串（空字符串也是合法的 key）。

### 线程安全

所有方法都可以被多个线程同时调用。**硬保证**：无论多少线程同时调用，对同一个 key、任意时刻 `now`，窗口 `(now − windowMillis, now]` 内已放行的 permits 总和都不超过 `limit`。也就是说，并发调用的结果必须等价于某一种先后顺序的串行执行——不能因为「检查已用量 → 记账」不是原子的而多放行。

### 性能

已经滑出窗口的记录要及时清理：20 万次连续调用（时钟每次前进 1 毫秒）要在几秒内完成，内存和单次调用的工作量不能随历史请求总数增长。

## 示例

`limit = 5`、`windowMillis = 1000`，时钟可以人为设置，`now` 是当前时间（毫秒）：

| `now` | 调用 | 结果 | 说明 |
|---|---|---|---|
| 0 | `tryAcquire("a", 3)` | `true` | 已用量 0 → 3 |
| 100 | `tryAcquire("a", 3)` | `false` | 3 + 3 > 5 |
| 100 | `remainingPermits("a")` | `2` | |
| 400 | `tryAcquire("a", 2)` | `true` | 3 + 2 = 5 |
| 400 | `tryAcquire("a", 1)` | `false` | 已满 |
| 999 | `remainingPermits("a")` | `0` | `t = 0` 的记录还在窗口里 |
| 1000 | `remainingPermits("a")` | `3` | 窗口是 `(0, 1000]`，`t = 0` 的记录恰好滑出，只剩 `t = 400` 的 2 |
| 1000 | `tryAcquire("a", 1)` | `true` | 2 + 1 = 3 |
| 1399 | `tryAcquire("a", 5)` | `false` | 窗口 `(399, 1399]` 内已有 2 + 1 = 3 |
| 1400 | `remainingPermits("a")` | `4` | `t = 400` 的记录滑出，只剩 `t = 1000` 的 1 |
| 1400 | `tryAcquire("a", 4)` | `true` | 1 + 4 = 5 |
| 1400 | `tryAcquire("a", 1)` | `false` | 已满 |
| 1400 | `tryAcquire("b")` | `true` | 另一个 key 不受影响 |
| 1400 | `tryAcquire("a", 6)` | `false` | permits 大于 limit |
| 1400 | `remainingPermits("b")` | `4` | |
| 1400 | `remainingPermits("nobody")` | `5` | 没有记录的 key |
