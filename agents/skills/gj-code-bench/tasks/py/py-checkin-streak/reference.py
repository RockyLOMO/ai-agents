from datetime import date


def longest_streak(dates: list[str], m: int) -> int:
    """计算在最多补签 m 天的前提下，能得到的最长连续签到天数。

    dates: ISO 格式（YYYY-MM-DD）日期字符串列表，可能重复、无序；为空时返回 0。
    m: 最多可补签的天数；补签的日期必须在最早和最晚签到日期之间。
    """
    if not dates:
        return 0
    days = sorted({date.fromisoformat(s) for s in dates})
    n = len(days)
    best = 0
    right = 0
    gaps = 0                                  # 窗口 [left, right] 内部缺的天数
    for left in range(n):
        if right < left:
            right, gaps = left, 0
        elif left > 0:                       # 左端右移：把刚移出窗口的那段缺口减掉
            gaps -= (days[left] - days[left - 1]).days - 1
        while right + 1 < n:
            step = (days[right + 1] - days[right]).days - 1
            if gaps + step > m:
                break
            gaps += step
            right += 1
        span = (days[right] - days[left]).days + 1
        left_gap = (days[left] - days[left - 1]).days - 1 if left > 0 else 0
        right_gap = (days[right + 1] - days[right]).days - 1 if right + 1 < n else 0
        # 剩下的补签次数可以用在窗口左右两侧的缺口上，但不能越出最早、最晚签到日期
        best = max(best, span + min(m - gaps, left_gap + right_gap))
    return best
