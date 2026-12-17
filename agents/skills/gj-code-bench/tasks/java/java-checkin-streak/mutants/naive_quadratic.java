import java.time.LocalDate;
import java.util.Arrays;

/** 错误答案（校准用）：结果正确但完全是暴力 O(n²)，大数据超时。 */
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
        for (int left = 0; left < n; left++) {
            int gaps = 0;
            int right = left;
            while (right + 1 < n) {
                int step = (int) (days[right + 1] - days[right]) - 1;
                if (gaps + step > m) {
                    break;
                }
                gaps += step;
                right++;
            }
            int span = (int) (days[right] - days[left]) + 1;
            int leftGap = left > 0 ? (int) (days[left] - days[left - 1]) - 1 : 0;
            int rightGap = right + 1 < n ? (int) (days[right + 1] - days[right]) - 1 : 0;
            best = Math.max(best, span + Math.min(m - gaps, leftGap + rightGap));
        }
        return best;
    }
}
