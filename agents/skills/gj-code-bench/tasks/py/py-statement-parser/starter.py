def parse_statement(text: str) -> dict:
    """解析支付渠道的日对账文件（格式见题面「对账文件解析」）。

    返回 {"meta": {...}, "details": [...], "summary": {...}}：金额是 int 分，时间是 datetime。
    text 不是 str 时抛 TypeError；内容有格式问题时抛 ValueError，信息里带「第 N 行」。
    """
    raise NotImplementedError("TODO")
