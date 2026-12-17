def min_cost(price: list[int], lo: list[int], hi: list[int], demand: int) -> int:
    """错误点：结果正确，但对「每个供应商 × 每个总件数」再枚举采购量，O(n × demand²)，大实例超时。"""
    inf = float("inf")
    dp = [0] + [inf] * demand
    for p, l, h in zip(price, lo, hi):
        nxt = dp[:]
        for j in range(l, demand + 1):
            for q in range(l, min(h, j) + 1):
                prev = dp[j - q]
                if prev < inf:
                    cost = prev + p * q
                    if cost < nxt[j]:
                        nxt[j] = cost
        dp = nxt
    return dp[demand] if dp[demand] < inf else -1
