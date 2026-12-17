from collections import deque


def min_cost(price: list[int], lo: list[int], hi: list[int], demand: int) -> int:
    """错误点：把「恰好 demand 件」当成「至少 demand 件」，多买也算满足，最后取 ≥ demand 的最小值。"""
    inf = float("inf")
    cap = demand + max(hi)
    dp = [0] + [inf] * cap
    for p, l, h in zip(price, lo, hi):
        best = dp[:]
        window = deque()
        for j in range(l, cap + 1):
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
    answer = min(dp[demand:])
    return answer if answer < inf else -1
