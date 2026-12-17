from collections import deque


def min_cost(price: list[int], lo: list[int], hi: list[int], demand: int) -> int:
    """错误点：lo = 0 的供应商按完全背包原地更新，相当于允许从同一家重复拿货、突破 hi 的上限。"""
    inf = float("inf")
    dp = [0] + [inf] * demand
    for p, l, h in zip(price, lo, hi):
        if l == 0:
            for j in range(1, demand + 1):
                if dp[j - 1] < inf and dp[j - 1] + p < dp[j]:
                    dp[j] = dp[j - 1] + p
            continue
        best = dp[:]
        window = deque()
        for j in range(l, demand + 1):
            k = j - l
            if dp[k] < inf:
                key = dp[k] - p * k
                while window and window[-1][1] >= key:
                    window.pop()
                window.append((k, key))
            while window and window[0][0] < j - h:
                window.popleft()
            if window:
                cost = window[0][1] + p * j
                if cost < best[j]:
                    best[j] = cost
        dp = best
    return dp[demand] if dp[demand] < inf else -1
