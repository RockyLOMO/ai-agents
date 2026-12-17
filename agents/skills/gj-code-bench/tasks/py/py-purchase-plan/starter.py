def min_cost(price: list[int], lo: list[int], hi: list[int], demand: int) -> int:
    """求恰好采购 demand 件时的最低总成本；凑不出恰好 demand 件时返回 -1。

    price / lo / hi：每个供应商的单价、起订量、上限。每个供应商要么不采购，要么采购量落在 [lo, hi] 内。
    """
    raise NotImplementedError("TODO")
