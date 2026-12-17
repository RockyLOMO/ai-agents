import java.time.LocalDate;
import java.util.Arrays;

/** 错误答案（校准用）：双指针只扩张不收缩，缺口多的时候会把补不起的日期也算进去。 */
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
        int best = 1;
        for (int right = 0; right < n; right++) {
            int span = (int) (days[right] - days[0]) + 1;
            if (span - (right + 1) <= m) {
                best = span;
            }
        }
        return best;
    }
}
