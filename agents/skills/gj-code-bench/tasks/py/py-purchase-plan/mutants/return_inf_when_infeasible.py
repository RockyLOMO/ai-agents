def min_cost(price: list[int], lo: list[int], hi: list[int], demand: int) -> int:
    """错误点：凑不出恰好 demand 件时直接把「不可达」的大数 INF 返回了，没有返回 -1。"""
    inf = 1 << 62
    dp = [0] + [inf] * demand
    for p, l, h in zip(price, lo, hi):
        nxt = dp[:]
        window = []                       # (k, key) 两端都可能弹出的单调队列，这里用 list 模拟
        head = 0
        for j in range(l, demand + 1):
            k = j - l
            if dp[k] < inf:
                key = dp[k] - p * k
                while len(window) > head and window[-1][1] >= key:
                    window.pop()
                window.append((k, key))
            while len(window) > head and window[head][0] < j - h:
                head += 1
            if len(window) > head:
                cost = window[head][1] + p * j
                if cost < nxt[j]:
                    nxt[j] = cost
        dp = nxt
    return dp[demand]
