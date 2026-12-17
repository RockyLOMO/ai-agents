from datetime import date


def longest_streak(dates: list[str], m: int) -> int:
    """错误点：结果正确但完全是暴力 O(n²)，大数据超时。"""
    if not dates:
        return 0
    days = sorted({date.fromisoformat(s) for s in dates})
    n = len(days)
    best = 0
    for left in range(n):
        gaps = 0
        right = left
        while right + 1 < n:
            step = (days[right + 1] - days[right]).days - 1
            if gaps + step > m:
                break
            gaps += step
            right += 1
        span = (days[right] - days[left]).days + 1
        left_gap = (days[left] - days[left - 1]).days - 1 if left > 0 else 0
        right_gap = (days[right + 1] - days[right]).days - 1 if right + 1 < n else 0
        best = max(best, span + min(m - gaps, left_gap + right_gap))
    return best
