import time
from typing import Any, Callable, Optional


class TtlLruCache:
    """带过期时间（TTL）的线程安全 LRU 缓存。

    capacity: 容量，必须大于 0。
    default_ttl: 默认过期时长（秒），必须大于 0。
    clock: 返回当前时间的函数（秒）；测试时会注入一个可以人为推进的时钟。
    """

    def __init__(self, capacity: int, default_ttl: float, clock: Callable[[], float] = time.monotonic) -> None:
        raise NotImplementedError("TODO")

    def get(self, key: Any, default: Any = None) -> Any:
        """命中返回缓存的值并刷新「最近使用」；未命中或已过期返回 default。"""
        raise NotImplementedError("TODO")

    def put(self, key: Any, value: Any, ttl: Optional[float] = None) -> None:
        """写入并从当前时刻重新计时；key 已存在时覆盖旧值。ttl 为 None 用 default_ttl。"""
        raise NotImplementedError("TODO")

    def __contains__(self, key: Any) -> bool:
        """key 存在且未过期时为 True。"""
        raise NotImplementedError("TODO")

    def __len__(self) -> int:
        """未过期条目的个数。"""
        raise NotImplementedError("TODO")

    def get_or_load(self, key: Any, loader: Callable[[], Any], ttl: Optional[float] = None) -> Any:
        """命中直接返回；否则调用 loader()，把结果写入缓存并返回。
        同一个 key 并发加载时，只有一个线程执行 loader，其余线程等它完成后拿到同一个结果（或同一个异常）。"""
        raise NotImplementedError("TODO")

    def stats(self) -> dict:
        """返回 {"hits": 命中次数, "misses": 未命中次数}。"""
        raise NotImplementedError("TODO")
