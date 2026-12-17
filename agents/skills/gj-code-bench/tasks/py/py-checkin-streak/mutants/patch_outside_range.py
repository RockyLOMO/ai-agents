from datetime import date


def longest_streak(dates: list[str], m: int) -> int:
    """错误点：补签可以越出最早、最晚签到日期的范围。"""
    if not dates:
        return 0
    days = sorted({date.fromisoformat(s) for s in dates})
    n = len(days)
    best = 0
    right = 0
    gaps = 0
    for left in range(n):
        if right < left:
            right, gaps = left, 0
        while right + 1 < n:
            step = (days[right + 1] - days[right]).days - 1
            if gaps + step > m:
                break
            gaps += step
            right += 1
        span = (days[right] - days[left]).days + 1
        best = max(best, span + (m - gaps))
    return best
