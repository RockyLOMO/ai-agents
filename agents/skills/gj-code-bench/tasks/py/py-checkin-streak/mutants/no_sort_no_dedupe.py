from datetime import date


def longest_streak(dates: list[str], m: int) -> int:
    if not dates:
        return 0
    days = [date.fromisoformat(s) for s in dates]
    best = 0
    left = 0
    for right, day in enumerate(days):
        while (day - days[left]).days - (right - left) > m:
            left += 1
        best = max(best, (day - days[left]).days + 1)
    return best
