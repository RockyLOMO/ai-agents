import java.time.LocalDate;
import java.util.Arrays;

/** 最长连续签到（允许补签）。 */
public class Streak {

    public static int longestStreak(String[] dates, int m) {
        if (dates.length == 0) {
            return 0;
        }
        long[] days = new long[dates.length];          // 每个日期换成「从 1970-01-01 起的天数」，方便直接相减
        for (int i = 0; i < dates.length; i++) {
            days[i] = LocalDate.parse(dates[i]).toEpochDay();
        }
        Arrays.sort(days);
        int n = 0;                                     // 排序后原地去重
        for (long day : days) {
            if (n == 0 || day != days[n - 1]) {
                days[n++] = day;
            }
        }
        int best = 0;
        int right = 0;
        int gaps = 0;                                  // 窗口 [left, right] 内部缺的天数
        for (int left = 0; left < n; left++) {
            if (right < left) {
                right = left;
                gaps = 0;
            } else if (left > 0) {                    // 左端右移：把刚移出窗口的那段缺口减掉
                gaps -= (int) (days[left] - days[left - 1]) - 1;
            }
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
            // 剩下的补签次数可以用在窗口左右两侧的缺口上，但不能越出最早、最晚签到日期
            best = Math.max(best, span + Math.min(m - gaps, leftGap + rightGap));
        }
        return best;
    }
}
