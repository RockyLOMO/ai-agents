import java.time.LocalDate;
import java.util.Arrays;

/** 错误答案（校准用）：结果正确，但每个右端都从 0 开始找左端，没有利用左端单调右移，最坏 O(n²)。 */
public class Streak {

    public static int longestStreak(String[] dates, int m) {
        if (dates.length == 0) {
            return 0;
        }
        long[] days = new long[dates.length];
        for (int i = 0; i < dates.length; i++) {
            days[i] = LocalDate.parse(dates[i]).toEpochDay();
        }
        Arrays.sort(days);
        int n = 0;
        for (long day : days) {
            if (n == 0 || day != days[n - 1]) {
                days[n++] = day;
            }
        }
        int best = 0;
        for (int right = 0; right < n; right++) {
            int left = 0;
            while ((int) (days[right] - days[left]) - (right - left) > m) {
                left++;
            }
            int span = (int) (days[right] - days[left]) + 1;
            int leftGap = left > 0 ? (int) (days[left] - days[left - 1]) - 1 : 0;
            int rightGap = right + 1 < n ? (int) (days[right + 1] - days[right]) - 1 : 0;
            best = Math.max(best, span + Math.min(m - ((int) (days[right] - days[left]) - (right - left)), leftGap + rightGap));
        }
        return best;
    }
}
