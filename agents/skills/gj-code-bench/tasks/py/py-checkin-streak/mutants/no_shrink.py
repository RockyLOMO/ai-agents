from datetime import date


def longest_streak(dates: list[str], m: int) -> int:
    """错误点：双指针只扩张不收缩，缺口多的时候会把不够补的日期也算进去。"""
    if not dates:
        return 0
    days = sorted({date.fromisoformat(s) for s in dates})
    best = 1
    for right in range(len(days)):
        span = (days[right] - days[0]).days + 1
        if span - (right + 1) <= m:
            best = span
    return best
