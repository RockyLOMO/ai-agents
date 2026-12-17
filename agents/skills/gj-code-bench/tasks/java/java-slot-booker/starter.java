import java.time.LocalDate;
import java.time.LocalDateTime;
import java.time.LocalTime;
import java.util.List;
import java.util.Optional;

/**
 * 时段预约簿：会议室、医生号源这类「资源」按天开放，用户预约其中一段连续时间，
 * 系统保证同一资源在同一时刻被占用的座位数不超过容量。时间区间一律左闭右开。
 * 同一个人（owner）在同一天的有效预约在时间上不能重叠，即使是不同资源。
 * 方法签名和嵌套类 Rules / Booking / RejectedException 不能改；完整规则见题面，各方法的 Javadoc 是要点。
 * 不需要考虑并发。
 */
public class SlotBooker {

    /** 对外约定：常量和枚举集中放在这里。 */
    public static final class Rules {

        private Rules() {
        }

        /** 槽位粒度的最小分钟数。 */
        public static final int MIN_SLOT_MINUTES = 5;

        /** 单个资源的最大座位数（容量上限）。 */
        public static final int MAX_SEATS = 20;

        /** 每周重复预约最多展开的周数。 */
        public static final int MAX_WEEKS = 26;

        /** 跨天查找最早可用时段时，最多往后看多少天。 */
        public static final int MAX_SEARCH_DAYS = 60;

        /** 预约请求格式合法、但被业务规则拒绝的原因。 */
        public enum RejectReason {
            /** 所请求时段内的座位不够。 */
            CAPACITY,
            /** 日期在黑名单里。 */
            BLACKOUT,
            /** 预约人在这天已有时间重叠的预约。 */
            OWNER_CONFLICT
        }
    }

    /** 一次预约（不可变）。 */
    public static final class Booking {

        private final String id;
        private final String resourceId;
        private final LocalDate date;
        private final LocalTime start;
        private final LocalTime end;
        private final int seats;
        private final String owner;

        Booking(String id, String resourceId, LocalDate date, LocalTime start, LocalTime end, int seats, String owner) {
            this.id = id;
            this.resourceId = resourceId;
            this.date = date;
            this.start = start;
            this.end = end;
            this.seats = seats;
            this.owner = owner;
        }

        /** 预约编号：非空、全局唯一，取消后也不会分配给别的预约。 */
        public String getId() {
            return id;
        }

        public String getResourceId() {
            return resourceId;
        }

        public LocalDate getDate() {
            return date;
        }

        /** 起始时刻（含）。 */
        public LocalTime getStart() {
            return start;
        }

        /** 结束时刻（不含）。 */
        public LocalTime getEnd() {
            return end;
        }

        public int getSeats() {
            return seats;
        }

        public String getOwner() {
            return owner;
        }
    }

    /** 预约请求格式合法，但被业务规则（座位不够 / 日期在黑名单 / 预约人时间冲突）拒绝。 */
    public static final class RejectedException extends RuntimeException {

        private static final long serialVersionUID = 1L;

        private final Rules.RejectReason reason;

        RejectedException(Rules.RejectReason reason, String message) {
            super(message);
            this.reason = reason;
        }

        public Rules.RejectReason getReason() {
            return reason;
        }
    }

    /**
     * 每天的开放时间为 [open, close)，从 open 起每 slotMinutes 分钟为一个槽位。
     * 抛 IllegalArgumentException：任一参数为 null；open 或 close 不是整分钟；open 不早于 close；
     * slotMinutes 小于 Rules.MIN_SLOT_MINUTES；open 到 close 的分钟数不是 slotMinutes 的整数倍。
     */
    public SlotBooker(LocalTime open, LocalTime close, int slotMinutes) {
        throw new UnsupportedOperationException("TODO");
    }

    /**
     * 注册一个容量为 seats 的资源。
     * 抛 IllegalArgumentException：resourceId 为 null 或空白；seats 小于 1 或大于 Rules.MAX_SEATS；resourceId 已注册过。
     */
    public void addResource(String resourceId, int seats) {
        throw new UnsupportedOperationException("TODO");
    }

    /**
     * 把 date 加入黑名单（对所有资源生效，不影响已有预约）。date 为 null 抛 IllegalArgumentException。
     * 返回 true 表示这次新加入，false 表示它原本就在黑名单里。
     */
    public boolean addBlackoutDate(LocalDate date) {
        throw new UnsupportedOperationException("TODO");
    }

    /**
     * 在 date 这一天为 owner 预约 [start, end)、占 seats 个座位。
     * 参数不合法抛 IllegalArgumentException（resourceId / owner 为 null 或空白，resourceId 未注册，date / start / end 为 null，
     * seats 小于 1 或超过容量，start 不早于 end，start 早于 open 或 end 晚于 close，start / end 不在槽位边界上）。
     * 参数合法后依次判断：日期在黑名单里抛 RejectedException（BLACKOUT）；座位不够（CAPACITY）；预约人当天已有重叠的预约（OWNER_CONFLICT）。
     * 成功返回新建的预约，编号非空、全局唯一、取消后也不复用。
     */
    public Booking book(String resourceId, LocalDate date, LocalTime start, LocalTime end, int seats, String owner) {
        throw new UnsupportedOperationException("TODO");
    }

    /**
     * 取消一个有效预约。bookingId 为 null 抛 IllegalArgumentException。
     * 取消成功返回 true；编号不存在或预约早已取消返回 false。
     */
    public boolean cancel(String bookingId) {
        throw new UnsupportedOperationException("TODO");
    }

    /**
     * 找最早的槽位边界 t：t 不早于 notBefore，[t, t + durationMinutes 分钟) 落在 [open, close) 内，且每个槽位都放得下 seats 个座位。
     * 参数不合法抛 IllegalArgumentException（resourceId 为 null / 空白 / 未注册，date 或 notBefore 为 null，
     * durationMinutes 小于 1 或不是 slotMinutes 的整数倍，seats 小于 1 或超过容量）。日期在黑名单里或找不到时返回 Optional.empty()。
     * notBefore 不在边界上时，从它之后的第一个边界开始找。
     */
    public Optional<LocalTime> findFirstAvailable(String resourceId, LocalDate date, LocalTime notBefore,
                                                  int durationMinutes, int seats) {
        throw new UnsupportedOperationException("TODO");
    }

    /**
     * 该资源在 date 这一天的全部有效预约，按 start 升序，start 相同的先创建的在前；没有则返回空列表。
     * 返回不可修改的快照。resourceId 为 null / 空白 / 未注册或 date 为 null 时抛 IllegalArgumentException。
     */
    /**
     * 改期：把 bookingId 对应的有效预约改到 newDate 的 [newStart, newEnd)，座位数和 owner 取自原预约。
     * bookingId 为 null / 空白、编号不存在或预约已取消时抛 IllegalArgumentException；新日期和新时段的参数校验同 book。
     * 业务检查也同 book（依次是黑名单 BLACKOUT、座位不够 CAPACITY、预约人当天时间冲突 OWNER_CONFLICT），检查时这条预约自己
     * 原来占的座位不算；被拒绝时原预约保持不变。成功返回改期后的预约，编号不变。
     */
    public Booking reschedule(String bookingId, LocalDate newDate, LocalTime newStart, LocalTime newEnd) {
        throw new UnsupportedOperationException("TODO");
    }

    /**
     * 从 fromDate 当天起连续看 maxDays 个自然日，返回最早的可用起点的日期 + 时刻；找不到返回 Optional.empty()。
     * 第一天从 notBefore 开始找（取整规则同 findFirstAvailable），之后每天从 open 开始找；黑名单日期直接跳过。
     * 参数校验同 findFirstAvailable（date 换成 fromDate），maxDays 不在 1 ~ Rules.MAX_SEARCH_DAYS 之间也抛 IllegalArgumentException。
     */
    public Optional<LocalDateTime> findEarliest(String resourceId, LocalDate fromDate, LocalTime notBefore,
                                                int durationMinutes, int seats, int maxDays) {
        throw new UnsupportedOperationException("TODO");
    }

    /**
     * 该资源在 date 这一天的全部有效预约，按 start 升序，start 相同的先创建的在前；没有则返回空列表。改期不改变创建先后。
     * 返回不可修改的快照。resourceId 为 null / 空白 / 未注册或 date 为 null 时抛 IllegalArgumentException。
     */
    public List<Booking> listBookings(String resourceId, LocalDate date) {
        throw new UnsupportedOperationException("TODO");
    }

    /**
     * 每周重复预约：从 firstDate 起每隔 7 天一次、共 weeks 次，每次占 [start, end)、seats 个座位。返回新建的预约，按日期升序。
     * 参数校验同 book（date 换成 firstDate），weeks 小于 1 或大于 Rules.MAX_WEEKS 也抛 IllegalArgumentException。
     * 黑名单日期直接跳过；其余各次要么全部成功，要么一条都不建（被拒绝时抛 RejectedException，原因是第一份放不下的那次的原因）。
     */
    public List<Booking> bookWeekly(String resourceId, LocalDate firstDate, LocalTime start, LocalTime end, int seats,
                                    String owner, int weeks) {
        throw new UnsupportedOperationException("TODO");
    }
}
