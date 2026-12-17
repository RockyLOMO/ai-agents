from datetime import date


def longest_streak(dates: list[str], m: int) -> int:
    """错误点：只看窗口跨度，忘了把剩下的补签次数用到窗口两侧的缺口上。"""
    if not dates:
        return 0
    days = sorted({date.fromisoformat(s) for s in dates})
    best = 0
    left = 0
    for right, day in enumerate(days):
        while (day - days[left]).days - (right - left) > m:
            left += 1
        best = max(best, (day - days[left]).days + 1)
    return best
