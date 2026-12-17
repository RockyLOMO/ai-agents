"""错误答案（校准用）：过期判断差一：到达过期时刻的那一刻还算没过期。"""
import heapq
import threading
import time
from collections import OrderedDict
from typing import Any, Callable, Optional


class _Entry:
    """一个缓存条目。version 用来识别过期堆里已经作废的记录（同一个 key 被覆盖过）。"""

    __slots__ = ("value", "expires_at", "version")

    def __init__(self, value: Any, expires_at: float, version: int) -> None:
        self.value = value
        self.expires_at = expires_at
        self.version = version


class _Loading:
    """某个 key 正在进行的一次加载：done 置位后 value、error 二者之一有效。"""

    __slots__ = ("done", "value", "error")

    def __init__(self) -> None:
        self.done = threading.Event()
        self.value: Any = None
        self.error: Optional[BaseException] = None


class TtlLruCache:
    """带过期时间的线程安全 LRU 缓存。所有公开方法都可以在多个线程里同时调用。"""

    def __init__(self, capacity: int, default_ttl: float, clock: Callable[[], float] = time.monotonic) -> None:
        if capacity <= 0:
            raise ValueError("capacity 必须大于 0")
        if default_ttl <= 0:
            raise ValueError("default_ttl 必须大于 0")
        self._capacity = capacity
        self._default_ttl = default_ttl
        self._clock = clock
        self._lock = threading.Lock()
        self._data: "OrderedDict[Any, _Entry]" = OrderedDict()    # 顺序即「最近使用」顺序：末尾最新
        self._expiries: list = []                                 # 小顶堆 (过期时刻, 版本号, key)
        self._version = 0
        self._loading: dict = {}                                  # 正在加载的 key -> _Loading
        self._hits = 0
        self._misses = 0

    def get(self, key: Any, default: Any = None) -> Any:
        """命中返回缓存的值并刷新「最近使用」；未命中或已过期返回 default。"""
        with self._lock:
            entry = self._fresh(key, self._clock())
            if entry is None:
                self._misses += 1
                return default
            self._hits += 1
            return entry.value

    def put(self, key: Any, value: Any, ttl: Optional[float] = None) -> None:
        """写入并重新计时；key 已存在时覆盖。ttl 为 None 用 default_ttl。"""
        ttl = self._check_ttl(ttl)
        with self._lock:
            self._store(key, value, ttl, self._clock())

    def __contains__(self, key: Any) -> bool:
        with self._lock:
            self._drop_expired(self._clock())
            return key in self._data

    def __len__(self) -> int:
        with self._lock:
            self._drop_expired(self._clock())
            return len(self._data)

    def get_or_load(self, key: Any, loader: Callable[[], Any], ttl: Optional[float] = None) -> Any:
        """命中直接返回；否则调用 loader() 写入缓存并返回结果。
        同一个 key 并发加载时只有一个线程执行 loader，其余线程等它完成后拿到同一个结果或同一个异常。"""
        ttl = self._check_ttl(ttl)
        with self._lock:
            entry = self._fresh(key, self._clock())
            if entry is not None:
                self._hits += 1
                return entry.value
            self._misses += 1
            loading = self._loading.get(key)
            owner = loading is None
            if owner:
                loading = self._loading[key] = _Loading()
        if not owner:
            loading.done.wait()
            if loading.error is not None:
                raise loading.error
            return loading.value
        return self._load(key, loader, ttl, loading)

    def _load(self, key: Any, loader: Callable[[], Any], ttl: float, loading: _Loading) -> Any:
        """执行 loader（不持有锁），把结果或异常交给所有等待者。"""
        try:
            value = loader()
        except BaseException as e:
            with self._lock:
                loading.error = e
                del self._loading[key]
            loading.done.set()
            raise
        with self._lock:
            self._store(key, value, ttl, self._clock())
            loading.value = value
            del self._loading[key]
        loading.done.set()
        return value

    def stats(self) -> dict:
        """返回 {"hits": 命中次数, "misses": 未命中次数} 的副本。"""
        with self._lock:
            return {"hits": self._hits, "misses": self._misses}

    def _check_ttl(self, ttl: Optional[float]) -> float:
        if ttl is None:
            return self._default_ttl
        if ttl <= 0:
            raise ValueError("ttl 必须大于 0")
        return ttl

    def _fresh(self, key: Any, now: float) -> Optional[_Entry]:
        """未过期则返回条目并移到「最近使用」的末尾；不存在或已过期返回 None。"""
        entry = self._data.get(key)
        if entry is None or entry.expires_at < now:
            return None
        self._data.move_to_end(key)
        return entry

    def _drop_expired(self, now: float) -> None:
        """把已过期的条目全部移除（过期堆的堆顶就是最早过期的）。"""
        while self._expiries and self._expiries[0][0] < now:
            expires_at, version, key = heapq.heappop(self._expiries)
            entry = self._data.get(key)
            if entry is not None and entry.version == version:
                del self._data[key]

    def _store(self, key: Any, value: Any, ttl: float, now: float) -> None:
        self._version += 1
        entry = _Entry(value, now + ttl, self._version)
        self._data[key] = entry
        self._data.move_to_end(key)
        heapq.heappush(self._expiries, (entry.expires_at, entry.version, key))
        while len(self._data) > self._capacity:
            self._evict_one(now)

    def _evict_one(self, now: float) -> None:
        """优先淘汰已过期的条目；都没有过期时淘汰最久未使用的。"""
        while self._expiries and self._expiries[0][0] < now:
            expires_at, version, key = heapq.heappop(self._expiries)
            entry = self._data.get(key)
            if entry is not None and entry.version == version:
                del self._data[key]
                return
        self._data.popitem(last=False)
