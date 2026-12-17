from collections import deque


def min_cost(price: list[int], lo: list[int], hi: list[int], demand: int) -> int:
    """错误点：忽略了起订量，把每家的采购量当成 0 ~ hi 的任意整数（只受上限约束）。"""
    inf = float("inf")
    dp = [0] + [inf] * demand
    for p, l, h in zip(price, lo, hi):
        best = dp[:]
        window = deque()
        for j in range(demand + 1):
            k = j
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
