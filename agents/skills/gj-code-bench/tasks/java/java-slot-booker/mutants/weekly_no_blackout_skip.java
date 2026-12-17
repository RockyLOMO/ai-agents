import java.time.Duration;
import java.time.LocalDate;
import java.time.LocalDateTime;
import java.time.LocalTime;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.Set;

/** 错误答案（校准用）：每周重复遇到黑名单日期不跳过，而是整个系列按 BLACKOUT 拒绝。 */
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

    /** 一个资源（房间 / 医生）。 */
    private static final class Resource {

        private final int seats;
        private final Map<LocalDate, int[]> usedBySlot = new HashMap<>();
        private final Map<LocalDate, List<Booking>> activeByDate = new HashMap<>();

        Resource(int seats) {
            this.seats = seats;
        }
    }

    /** 一次预约覆盖的槽位下标区间 [from, from + count)。 */
    private static final class SlotRange {

        private final int from;
        private final int count;

        SlotRange(int from, int count) {
            this.from = from;
            this.count = count;
        }

        int end() {
            return from + count;
        }
    }

    private static final long NANOS_PER_MINUTE = 60_000_000_000L;

    private final LocalTime open;
    private final LocalTime close;
    private final int slotMinutes;
    private final int slotsPerDay;
    private final Map<String, Resource> resources = new HashMap<>();
    private final Map<String, Booking> activeById = new HashMap<>();
    private final Map<String, Map<LocalDate, List<Booking>>> activeByOwner = new HashMap<>();
    private final Map<String, Long> createdAt = new HashMap<>();     // 编号 -> 创建序号，用来排「同时开始、先创建的在前」
    private final Set<LocalDate> blackoutDates = new HashSet<>();
    private long nextId = 1;
    private long nextSeq = 1;

    public SlotBooker(LocalTime open, LocalTime close, int slotMinutes) {
        if (open == null || close == null || !isWholeMinute(open) || !isWholeMinute(close)) {
            throw new IllegalArgumentException("开放时间必须是整分钟");
        }
        if (!open.isBefore(close)) {
            throw new IllegalArgumentException("open 必须早于 close");
        }
        if (slotMinutes < Rules.MIN_SLOT_MINUTES) {
            throw new IllegalArgumentException("槽位粒度不能小于 " + Rules.MIN_SLOT_MINUTES + " 分钟");
        }
        long dayMinutes = Duration.between(open, close).toMinutes();
        if (dayMinutes % slotMinutes != 0) {
            throw new IllegalArgumentException("开放时长必须是槽位粒度的整数倍");
        }
        this.open = open;
        this.close = close;
        this.slotMinutes = slotMinutes;
        this.slotsPerDay = (int) (dayMinutes / slotMinutes);
    }

    private static boolean isWholeMinute(LocalTime time) {
        return time.getSecond() == 0 && time.getNano() == 0;
    }

    /** 某个时刻对应的槽位下标；close 对应 slotsPerDay。要求该时刻落在槽位边界上。 */
    private int slotIndexOf(LocalTime time) {
        long nanos = Duration.between(open, time).toNanos();
        long slotNanos = slotMinutes * NANOS_PER_MINUTE;
        if (nanos % slotNanos != 0) {
            throw new IllegalArgumentException("时刻必须落在槽位边界上：" + time);
        }
        return (int) (nanos / slotNanos);
    }

    /** 不早于 time 的第一个槽位下标（早于 open 的按 0 算）。 */
    private int firstSlotAtOrAfter(LocalTime time) {
        long nanos = Duration.between(open, time).toNanos();
        if (nanos <= 0) {
            return 0;
        }
        long slotNanos = slotMinutes * NANOS_PER_MINUTE;
        return (int) ((nanos + slotNanos - 1) / slotNanos);
    }

    private Resource resourceOrThrow(String resourceId) {
        if (resourceId == null || resourceId.isBlank()) {
            throw new IllegalArgumentException("resourceId 不能为空");
        }
        Resource resource = resources.get(resourceId);
        if (resource == null) {
            throw new IllegalArgumentException("未注册的资源：" + resourceId);
        }
        return resource;
    }

    private void requireSeatCount(int seats, int capacity) {
        if (seats < 1 || seats > capacity) {
            throw new IllegalArgumentException("座位数必须在 1 到 " + capacity + " 之间");
        }
    }

    /** [start, end) 覆盖的槽位区间；调用前两个时刻都已确认落在边界上、且在开放时间内。 */
    private SlotRange rangeBetween(LocalTime start, LocalTime end) {
        int from = slotIndexOf(start);
        return new SlotRange(from, slotIndexOf(end) - from);
    }

    /** 校验一次预约请求的参数；返回它覆盖的槽位区间。 */
    private SlotRange validateRequest(Resource resource, LocalDate date, LocalTime start, LocalTime end, int seats,
                                      String owner) {
        if (date == null || start == null || end == null) {
            throw new IllegalArgumentException("日期和起止时刻不能为 null");
        }
        if (owner == null || owner.isBlank()) {
            throw new IllegalArgumentException("owner 不能为空");
        }
        requireSeatCount(seats, resource.seats);
        if (!start.isBefore(end)) {
            throw new IllegalArgumentException("start 必须早于 end");
        }
        if (start.isBefore(open) || end.isAfter(close)) {
            throw new IllegalArgumentException("预约不能超出开放时间");
        }
        return rangeBetween(start, end);
    }

    private void validateQuery(Resource resource, LocalDate date, LocalTime notBefore, int durationMinutes, int seats) {
        if (date == null || notBefore == null) {
            throw new IllegalArgumentException("日期和 notBefore 不能为 null");
        }
        if (durationMinutes <= 0 || durationMinutes % slotMinutes != 0) {
            throw new IllegalArgumentException("时长必须是槽位粒度的正整数倍");
        }
        requireSeatCount(seats, resource.seats);
    }

    public void addResource(String resourceId, int seats) {
        if (resourceId == null || resourceId.isBlank()) {
            throw new IllegalArgumentException("resourceId 不能为空");
        }
        if (seats < 1 || seats > Rules.MAX_SEATS) {
            throw new IllegalArgumentException("座位数必须在 1 到 " + Rules.MAX_SEATS + " 之间");
        }
        if (resources.containsKey(resourceId)) {
            throw new IllegalArgumentException("资源已存在：" + resourceId);
        }
        resources.put(resourceId, new Resource(seats));
    }

    public boolean addBlackoutDate(LocalDate date) {
        if (date == null) {
            throw new IllegalArgumentException("date 不能为 null");
        }
        return blackoutDates.add(date);
    }

    public Booking book(String resourceId, LocalDate date, LocalTime start, LocalTime end, int seats, String owner) {
        Resource resource = resourceOrThrow(resourceId);
        SlotRange range = validateRequest(resource, date, start, end, seats, owner);
        ensureBookable(resource, date, start, end, range, seats, owner);
        Booking booking = new Booking("B" + nextId++, resourceId, date, start, end, seats, owner);
        createdAt.put(booking.getId(), nextSeq++);
        occupy(booking, range);
        return booking;
    }

    /** 三道业务检查，顺序固定：黑名单 → 座位 → 预约人当天的时间冲突。调用前这条预约还没落表。 */
    private void ensureBookable(Resource resource, LocalDate date, LocalTime start, LocalTime end, SlotRange range,
                                int seats, String owner) {
        if (blackoutDates.contains(date)) {
            throw new RejectedException(Rules.RejectReason.BLACKOUT, "该日期不可预约：" + date);
        }
        ensureCapacity(resource, date, range, seats);
        ensureOwnerFree(owner, date, start, end);
    }

    /** 容量不够就抛 RejectedException（CAPACITY）。 */
    private void ensureCapacity(Resource resource, LocalDate date, SlotRange range, int seats) {
        int[] used = resource.usedBySlot.get(date);
        if (used == null) {
            return;
        }
        for (int s = range.from; s < range.end(); s++) {
            if (used[s] + seats > resource.seats) {
                throw new RejectedException(Rules.RejectReason.CAPACITY, "时段内座位不够：" + date + " 槽位 " + s);
            }
        }
    }

    /** 同一个人在同一天、任何资源上的有效预约都不能在时间上重叠（首尾相接不算）。 */
    private void ensureOwnerFree(String owner, LocalDate date, LocalTime start, LocalTime end) {
        Map<LocalDate, List<Booking>> byDate = activeByOwner.get(owner);
        if (byDate == null) {
            return;
        }
        List<Booking> sameDay = byDate.get(date);
        if (sameDay == null) {
            return;
        }
        for (Booking other : sameDay) {
            boolean overlaps = other.getStart().isBefore(end) && start.isBefore(other.getEnd());
            if (overlaps) {
                throw new RejectedException(Rules.RejectReason.OWNER_CONFLICT,
                        owner + " 在 " + date + " 已有重叠的预约：" + other.getId());
            }
        }
    }

    /** 把一次预约记到各张表上（调用前已经确认放得下）。 */
    private void occupy(Booking booking, SlotRange range) {
        Resource resource = resources.get(booking.getResourceId());
        int[] used = resource.usedBySlot.computeIfAbsent(booking.getDate(), d -> new int[slotsPerDay]);
        for (int s = range.from; s < range.end(); s++) {
            used[s] += booking.getSeats();
        }
        List<Booking> sorted = resource.activeByDate.computeIfAbsent(booking.getDate(), d -> new ArrayList<>());
        sorted.add(insertionPoint(sorted, booking), booking);
        activeByOwner.computeIfAbsent(booking.getOwner(), o -> new HashMap<>())
                .computeIfAbsent(booking.getDate(), d -> new ArrayList<>()).add(booking);
        activeById.put(booking.getId(), booking);
    }

    /** 把一次预约从各张表上撤掉。 */
    private void vacate(Booking booking) {
        SlotRange range = rangeBetween(booking.getStart(), booking.getEnd());
        Resource resource = resources.get(booking.getResourceId());
        int[] used = resource.usedBySlot.get(booking.getDate());
        for (int s = range.from; s < range.end(); s++) {
            used[s] -= booking.getSeats();
        }
        resource.activeByDate.get(booking.getDate()).remove(booking);
        activeByOwner.get(booking.getOwner()).get(booking.getDate()).remove(booking);
        activeById.remove(booking.getId());
    }

    /** 已按「开始时间、创建先后」有序的列表里，新预约该插的位置。 */
    private int insertionPoint(List<Booking> sorted, Booking candidate) {
        int lo = 0;
        int hi = sorted.size();
        while (lo < hi) {
            int mid = (lo + hi) >>> 1;
            if (comesAfter(sorted.get(mid), candidate)) {
                hi = mid;
            } else {
                lo = mid + 1;
            }
        }
        return lo;
    }

    private boolean comesAfter(Booking a, Booking b) {
        if (!a.getStart().equals(b.getStart())) {
            return a.getStart().isAfter(b.getStart());
        }
        return createdAt.get(a.getId()) > createdAt.get(b.getId());
    }

    public boolean cancel(String bookingId) {
        if (bookingId == null) {
            throw new IllegalArgumentException("bookingId 不能为 null");
        }
        Booking booking = activeById.get(bookingId);
        if (booking == null) {
            return false;
        }
        vacate(booking);
        return true;
    }

    /** 改期：先校验新时段的参数，再把自己原来占的让出来，按新时段过一遍业务检查；没通过就原样放回去。 */
    public Booking reschedule(String bookingId, LocalDate newDate, LocalTime newStart, LocalTime newEnd) {
        if (bookingId == null || bookingId.isBlank()) {
            throw new IllegalArgumentException("bookingId 不能为空");
        }
        Booking current = activeById.get(bookingId);
        if (current == null) {
            throw new IllegalArgumentException("预约不存在或已取消：" + bookingId);
        }
        Resource resource = resources.get(current.getResourceId());
        SlotRange range = validateRequest(resource, newDate, newStart, newEnd, current.getSeats(), current.getOwner());
        vacate(current);
        try {
            ensureBookable(resource, newDate, newStart, newEnd, range, current.getSeats(), current.getOwner());
        } catch (RejectedException e) {
            occupy(current, rangeBetween(current.getStart(), current.getEnd()));
            throw e;
        }
        Booking moved = new Booking(current.getId(), current.getResourceId(), newDate, newStart, newEnd,
                current.getSeats(), current.getOwner());
        occupy(moved, range);
        return moved;
    }

    public Optional<LocalTime> findFirstAvailable(String resourceId, LocalDate date, LocalTime notBefore,
                                                  int durationMinutes, int seats) {
        Resource resource = resourceOrThrow(resourceId);
        validateQuery(resource, date, notBefore, durationMinutes, seats);
        if (blackoutDates.contains(date)) {
            return Optional.empty();
        }
        int count = durationMinutes / slotMinutes;
        int[] used = resource.usedBySlot.get(date);
        int candidate = firstSlotAtOrAfter(notBefore);
        while (candidate + count <= slotsPerDay) {
            int s = candidate;
            while (s < candidate + count && (used == null || used[s] + seats <= resource.seats)) {
                s++;
            }
            if (s == candidate + count) {
                return Optional.of(open.plusMinutes((long) candidate * slotMinutes));
            }
            candidate = s + 1;
        }
        return Optional.empty();
    }

    /** 从 fromDate 当天起连续看 maxDays 个自然日：第一天从 notBefore 找，之后每天从 open 找；黑名单日期直接跳过。 */
    public Optional<LocalDateTime> findEarliest(String resourceId, LocalDate fromDate, LocalTime notBefore,
                                                int durationMinutes, int seats, int maxDays) {
        resourceOrThrow(resourceId);
        if (fromDate == null || notBefore == null) {
            throw new IllegalArgumentException("fromDate 和 notBefore 不能为 null");
        }
        if (maxDays < 1 || maxDays > Rules.MAX_SEARCH_DAYS) {
            throw new IllegalArgumentException("查找天数必须在 1 到 " + Rules.MAX_SEARCH_DAYS + " 之间");
        }
        LocalTime earliest = notBefore;
        for (int day = 0; day < maxDays; day++) {
            LocalDate date = fromDate.plusDays(day);
            Optional<LocalTime> found = findFirstAvailable(resourceId, date, earliest, durationMinutes, seats);
            if (found.isPresent()) {
                return Optional.of(date.atTime(found.get()));
            }
            earliest = open;
        }
        return Optional.empty();
    }

    public List<Booking> listBookings(String resourceId, LocalDate date) {
        Resource resource = resourceOrThrow(resourceId);
        if (date == null) {
            throw new IllegalArgumentException("date 不能为 null");
        }
        List<Booking> sorted = resource.activeByDate.get(date);
        return sorted == null ? List.of() : List.copyOf(sorted);
    }

    public List<Booking> bookWeekly(String resourceId, LocalDate firstDate, LocalTime start, LocalTime end, int seats,
                                    String owner, int weeks) {
        Resource resource = resourceOrThrow(resourceId);
        SlotRange range = validateRequest(resource, firstDate, start, end, seats, owner);
        if (weeks < 1 || weeks > Rules.MAX_WEEKS) {
            throw new IllegalArgumentException("周数必须在 1 到 " + Rules.MAX_WEEKS + " 之间");
        }
        List<LocalDate> dates = new ArrayList<>();
        for (int k = 0; k < weeks; k++) {
            LocalDate occurrence = firstDate.plusDays(7L * k);
            if (blackoutDates.contains(occurrence)) {
                throw new RejectedException(Rules.RejectReason.BLACKOUT, "该日期不可预约：" + occurrence);
            }
            dates.add(occurrence);
        }
        // 先整体确认每一次都放得下，再落表：保证「要么全部成功、要么一条都不建」
        for (LocalDate occurrence : dates) {
            ensureBookable(resource, occurrence, start, end, range, seats, owner);
        }
        List<Booking> created = new ArrayList<>();
        for (LocalDate occurrence : dates) {
            created.add(book(resourceId, occurrence, start, end, seats, owner));
        }
        return List.copyOf(created);
    }
}
