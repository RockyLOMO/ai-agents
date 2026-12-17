from collections import deque


def min_cost(price: list[int], lo: list[int], hi: list[int], demand: int) -> int:
    """求恰好采购 demand 件时的最低总成本；凑不出恰好 demand 件时返回 -1。

    price / lo / hi：每个供应商的单价、起订量、上限。每个供应商要么不采购，要么采购量落在 [lo, hi] 内。
    """
    inf = float("inf")
    dp = [0] + [inf] * demand                 # dp[j]：已考虑过的供应商恰好共买 j 件的最低成本
    for p, l, h in zip(price, lo, hi):
        best = dp[:]                          # 不从当前供应商采购
        window = deque()                      # 候选 k（此前共买 k 件）按 dp[k] - p * k 单调递增
        for j in range(l, demand + 1):        # 从当前供应商买 j - k 件，k 落在 [j - h, j - l]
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
