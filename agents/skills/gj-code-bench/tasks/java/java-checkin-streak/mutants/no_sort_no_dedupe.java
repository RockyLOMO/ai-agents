import java.time.LocalDate;

/** 错误答案（校准用）：不排序、不去重，直接按输入顺序做双指针。 */
public class Streak {

    public static int longestStreak(String[] dates, int m) {
        if (dates.length == 0) {
            return 0;
        }
        long[] days = new long[dates.length];
        for (int i = 0; i < dates.length; i++) {
            days[i] = LocalDate.parse(dates[i]).toEpochDay();
        }
        int best = 0;
        int left = 0;
        for (int right = 0; right < days.length; right++) {
            while ((int) (days[right] - days[left]) - (right - left) > m) {
                left++;
            }
            best = Math.max(best, (int) (days[right] - days[left]) + 1);
        }
        return best;
    }
}
