"""错误答案（校准用）：完全不加锁，赌「Python 有 GIL，不会出事」。"""
import heapq
import time
from collections import OrderedDict
from typing import Any, Callable, Optional


class _Entry:
    """一个缓存条目。"""

    __slots__ = ("value", "expires_at", "version")

    def __init__(self, value: Any, expires_at: float, version: int) -> None:
        self.value = value
        self.expires_at = expires_at
        self.version = version


class TtlLruCache:
    """带过期时间的线程安全 LRU 缓存。"""

    def __init__(self, capacity: int, default_ttl: float, clock: Callable[[], float] = time.monotonic) -> None:
        if capacity <= 0:
            raise ValueError("capacity 必须大于 0")
        if default_ttl <= 0:
            raise ValueError("default_ttl 必须大于 0")
        self._capacity = capacity
        self._default_ttl = default_ttl
        self._clock = clock
        self._data: "OrderedDict[Any, _Entry]" = OrderedDict()
        self._expiries: list = []
        self._version = 0
        self._hits = 0
        self._misses = 0

    def get(self, key: Any, default: Any = None) -> Any:
        entry = self._data.get(key)
        if entry is None or entry.expires_at <= self._clock():
            self._misses += 1
            return default
        self._data.move_to_end(key)
        self._hits += 1
        return entry.value

    def put(self, key: Any, value: Any, ttl: Optional[float] = None) -> None:
        ttl = self._check_ttl(ttl)
        now = self._clock()
        if key not in self._data:
            self._make_room(now)
        self._version += 1
        entry = _Entry(value, now + ttl, self._version)
        self._data[key] = entry
        self._data.move_to_end(key)
        heapq.heappush(self._expiries, (entry.expires_at, entry.version, key))

    def __contains__(self, key: Any) -> bool:
        self._drop_expired(self._clock())
        return key in self._data

    def __len__(self) -> int:
        self._drop_expired(self._clock())
        return len(self._data)

    def get_or_load(self, key: Any, loader: Callable[[], Any], ttl: Optional[float] = None) -> Any:
        ttl = self._check_ttl(ttl)
        entry = self._data.get(key)
        if entry is not None and entry.expires_at > self._clock():
            self._data.move_to_end(key)
            self._hits += 1
            return entry.value
        self._misses += 1
        value = loader()
        self.put(key, value, ttl)
        return value

    def stats(self) -> dict:
        return {"hits": self._hits, "misses": self._misses}

    def _check_ttl(self, ttl: Optional[float]) -> float:
        if ttl is None:
            return self._default_ttl
        if ttl <= 0:
            raise ValueError("ttl 必须大于 0")
        return ttl

    def _drop_expired(self, now: float) -> None:
        while self._expiries and self._expiries[0][0] <= now:
            expires_at, version, key = heapq.heappop(self._expiries)
            entry = self._data.get(key)
            if entry is not None and entry.version == version:
                del self._data[key]

    def _make_room(self, now: float) -> None:
        """新写入一个 key 之前，先把已过期的清掉，不够位置再淘汰最久未使用的。"""
        self._drop_expired(now)
        while len(self._data) >= self._capacity:
            oldest, _ = next(iter(self._data.items()))
            del self._data[oldest]
