import java.time.LocalDate;
import java.util.Arrays;

/** 错误答案（校准用）：只看窗口跨度，忘了把剩下的补签次数用到窗口两侧的缺口上。 */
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
        int left = 0;
        for (int right = 0; right < n; right++) {
            while ((int) (days[right] - days[left]) - (right - left) > m) {
                left++;
            }
            best = Math.max(best, (int) (days[right] - days[left]) + 1);
        }
        return best;
    }
}
