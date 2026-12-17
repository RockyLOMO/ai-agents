# 带过期时间的线程安全 LRU 缓存 `TtlLruCache`

实现一个**线程安全**、带**过期时间**的 **LRU** 缓存。起始代码里给出了类的全部签名和 docstring，**签名不能改**。单文件、只用标准库。

## 构造：`TtlLruCache(capacity, default_ttl, clock=time.monotonic)`

- `capacity`：最多保存多少个未过期的条目（`int`），必须 `> 0`。
- `default_ttl`：默认过期时长（秒，`int` 或 `float`），必须 `> 0`。
- `clock`：返回「当前时间」（秒）的可调用对象，默认 `time.monotonic`。**所有时间都必须从它读取**，不要自己调用 `time.time()` / `time.monotonic()`。它返回的值不会倒退。测试时会注入一个可以人为推进的时钟。
- `capacity <= 0` 或 `default_ttl <= 0` 时抛 `ValueError`。
- `key` 可以是任意可哈希的对象（字符串、整数、元组……），`value` 可以是任意对象。

## 规则

### 过期

- 条目在写入时刻 `t0` 记下过期时刻 `expire = t0 + ttl`。读取时若 `clock() >= expire`，视为**已过期**（恰好等于过期时刻也算过期）。
- 已过期的条目视同不存在：读不到、`in` 为 `False`、不计入 `len`、不占容量。
- `ttl` 为 `None` 时用 `default_ttl`；否则必须 `> 0`，否则抛 `ValueError`，并且不写入任何东西。

### 「最近使用」顺序（LRU）

- 让 key 成为「最近使用」的操作：`get` 命中、`put`（包括覆盖已有的 key）、`get_or_load`（命中和加载都算）。
- **不改变**顺序的操作：未命中的 `get`、`in`、`len`。
- `get` / `get_or_load` 命中只刷新「最近使用」，**不延长**过期时刻；只有写入（`put`、`get_or_load` 加载）才重新计时。

### 淘汰

写入（`put` 或 `get_or_load` 加载）之后，如果条目数超过了 `capacity`，淘汰到不超为止：

1. 先淘汰**已过期**的条目（多个都过期时，淘汰其中最久未使用的）；
2. 没有已过期的，淘汰**未过期**里最久未使用的。

覆盖已有的 key 不算新增，不会引起淘汰。

### 各方法

| 调用 | 行为 |
|---|---|
| `get(key, default=None)` | 未过期则返回缓存的值（存进去的值本身是 `None` 时返回 `None`，而不是 `default`）；不存在或已过期返回 `default` |
| `put(key, value, ttl=None)` | 写入并重新计时；无返回值 |
| `key in cache` | 存在且未过期为 `True` |
| `len(cache)` | 未过期条目的个数 |
| `get_or_load(key, loader, ttl=None)` | 见下一节 |
| `stats()` | 返回一个**新的** `dict`：`{"hits": 命中次数, "misses": 未命中次数}`，两个值都是 `int`；改它不影响缓存 |

统计口径：`get` 和 `get_or_load` 每调用一次记一次——读到未过期的条目记 1 次命中；不存在、已过期、加载失败都记 1 次未命中。`put`、`in`、`len` 不计入。

### `get_or_load(key, loader, ttl=None)`

- key 未过期：直接返回缓存的值，不调用 `loader`（此时 `ttl` 参数不起作用）。
- 否则调用 `loader()`（无参数，在当前线程里同步执行），把返回值按 `ttl`（`None` 用 `default_ttl`）写入缓存并返回。返回值是 `None` 也要写入。
- **并发加载只执行一次**：多个线程同时对同一个 key 调用、都需要加载时，只有一个线程执行 `loader`，其余线程等它结束后拿到**同一个结果对象**（不做拷贝）。
- `loader` 抛异常：不写入缓存；执行 `loader` 的线程和所有等待的线程都抛出**同一个异常对象**（原样重新抛出，不要包装成别的异常，也不要吞掉）。之后这个 key 可以再次加载。
- **不同 key 互不阻塞**：某个 key 的 `loader` 还没返回时，其它 key 的 `get` / `put` / `get_or_load`、`in`、`len` 都必须能正常完成——执行 `loader` 期间不能持有会挡住其它 key 的锁。
- `ttl` 的校验与 `put` 相同（`None` 或 `> 0`，否则 `ValueError`，不写入）。

## 线程安全（会这样验证）

所有方法都可以被任意多个线程同时调用，并且：

- 并发 `put` / `get` / `in` / `len` 不丢数据、不抛异常；
- 任何时刻 `len(cache) <= capacity`；
- 上面的「并发加载只执行一次」成立。

实现要求：所有操作在调用线程里同步完成，**不要启动后台线程**（不需要定期清理，过期条目在读 / 写时处理即可）；等待用 `threading` 的同步原语（`Lock` / `Event` / `Condition` 等），**不要用 `sleep` 轮询**。

## 性能

- `capacity = 2000`，20 万次 `put` + 10 万次 `get`（每次 `put` 推进时钟 1 毫秒，持续触发过期和淘汰），要在几秒内完成：单次操作不能靠**全量扫描**缓存里的条目去找过期项或最久未使用的项（用 `OrderedDict`、堆等维护顺序即可）。

## 可用的标准库模块

评测环境只放行纯计算模块：`threading`、`queue`、`time`、`collections`、`typing`、`functools`、`heapq`、`weakref`、`contextlib` 等可以用；`concurrent.futures`、`asyncio`、`multiprocessing`、`os` 不可用（用到会被拦截，直接判 0 分）。

## 示例

下面 `clock` 是注入的时钟，`advance(s)` 表示把时钟推进 `s` 秒。

**示例 1**：`cache = TtlLruCache(2, 10, clock)`，当前时间 `t = 100`。

| 操作 | 结果 |
|---|---|
| `cache.put("a", 1)` | — |
| `cache.put("b", 2, ttl=3)` | — |
| `cache.get("a")` | `1`（命中；`a` 成为最近使用） |
| `cache.get("x")` | `None` |
| `cache.get("x", "缺省")` | `'缺省'` |
| `cache.put("c", 3, ttl=20)` | —（容量满，淘汰最久未使用的 `b`） |
| `"b" in cache` | `False` |
| `cache.get("b", "缺省")` | `'缺省'` |
| `advance(3)`，之后 `t = 103` | — |
| `"a" in cache` | `True` |
| `cache.get("c")` | `3` |
| `advance(8)`，之后 `t = 111` | — |
| `cache.get("a")` | `None`（`a` 在 110 过期） |
| `len(cache)` | `1` |
| `cache.stats()` | `{'hits': 2, 'misses': 4}` |

**示例 2**：新建 `cache = TtlLruCache(2, 10, clock)`，`t = 111`。`loader` 每被调用一次就往 `calls` 里追加一个元素并返回 `"v1"`；`boom` 抛 `RuntimeError("db down")`。

| 操作 | 结果 |
|---|---|
| `cache.get_or_load("k", loader)` | `'v1'`（未命中，调用 `loader`） |
| `len(calls)` | `1` |
| `cache.get_or_load("k", loader)` | `'v1'`（命中，不再调用 `loader`） |
| `len(calls)` | `1` |
| `cache.get("k")` | `'v1'` |
| `cache.get_or_load("bad", boom)` | 抛出 `RuntimeError("db down")` |
| `"bad" in cache` | `False` |
| `cache.stats()` | `{'hits': 2, 'misses': 2}` |
| `cache.put("p", 0)` | — |
| `len(cache)` | `2` |
| `cache.get_or_load("q", lambda: "v2")` | `'v2'`（容量满：`p` 刚写入，淘汰 `k`） |
| `"k" in cache` | `False` |
