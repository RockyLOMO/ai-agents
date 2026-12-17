import java.time.Duration;
import java.time.LocalDate;
import java.time.LocalDateTime;
import java.time.LocalTime;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.HashMap;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.Set;

/** 错误答案（校准用）：逻辑都对，但每次操作都把整本预约簿从头扫一遍，数据量一大就超时。 */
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

    private static final long NANOS_PER_MINUTE = 60_000_000_000L;

    private final LocalTime open;
    private final LocalTime close;
    private final int slotMinutes;
    private final Map<String, Integer> seatsOf = new HashMap<>();
    private final List<Booking> active = new ArrayList<>();
    private final Set<LocalDate> blackoutDates = new HashSet<>();
    private long nextId = 1;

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
        if (Duration.between(open, close).toMinutes() % slotMinutes != 0) {
            throw new IllegalArgumentException("开放时长必须是槽位粒度的整数倍");
        }
        this.open = open;
        this.close = close;
        this.slotMinutes = slotMinutes;
    }

    private static boolean isWholeMinute(LocalTime time) {
        return time.getSecond() == 0 && time.getNano() == 0;
    }

    private boolean onBoundary(LocalTime time) {
        return Duration.between(open, time).toNanos() % (slotMinutes * NANOS_PER_MINUTE) == 0;
    }

    /** 不早于 time 的第一个槽位边界；早于 open 的按 open 算。 */
    private LocalTime firstSlotAtOrAfter(LocalTime time) {
        LocalTime t = open;
        while (t.isBefore(time)) {
            t = t.plusMinutes(slotMinutes);
        }
        return t;
    }

    private void requireResource(String resourceId) {
        if (resourceId == null || resourceId.isBlank() || !seatsOf.containsKey(resourceId)) {
            throw new IllegalArgumentException("未注册的资源：" + resourceId);
        }
    }

    private void requireSeatCount(String resourceId, int seats) {
        if (seats < 1 || seats > seatsOf.get(resourceId)) {
            throw new IllegalArgumentException("座位数必须在 1 到 " + seatsOf.get(resourceId) + " 之间");
        }
    }

    /** 校验一次预约请求的参数。 */
    private void checkRequest(String resourceId, LocalDate date, LocalTime start, LocalTime end, int seats,
                              String owner) {
        requireResource(resourceId);
        if (date == null || start == null || end == null) {
            throw new IllegalArgumentException("日期和起止时刻不能为 null");
        }
        if (owner == null || owner.isBlank()) {
            throw new IllegalArgumentException("owner 不能为空");
        }
        requireSeatCount(resourceId, seats);
        if (!start.isBefore(end) || start.isBefore(open) || end.isAfter(close)) {
            throw new IllegalArgumentException("起止时刻不合法");
        }
        if (!onBoundary(start) || !onBoundary(end)) {
            throw new IllegalArgumentException("时刻必须落在槽位边界上");
        }
    }

    /** 槽位 [slotStart, slotStart + slotMinutes) 上已被占用的座位数：每次都把整本预约簿扫一遍。 */
    private int usedSeats(String resourceId, LocalDate date, LocalTime slotStart) {
        LocalTime slotEnd = slotStart.plusMinutes(slotMinutes);
        int used = 0;
        for (Booking b : active) {
            boolean same = b.getResourceId().equals(resourceId) && b.getDate().equals(date);
            boolean overlaps = b.getStart().isBefore(slotEnd) && slotStart.isBefore(b.getEnd());
            if (same && overlaps) {
                used += b.getSeats();
            }
        }
        return used;
    }

    private boolean hasRoom(String resourceId, LocalDate date, LocalTime start, LocalTime end, int seats) {
        int capacity = seatsOf.get(resourceId);
        for (LocalTime t = start; t.isBefore(end); t = t.plusMinutes(slotMinutes)) {
            if (usedSeats(resourceId, date, t) + seats > capacity) {
                return false;
            }
        }
        return true;
    }


    /** 同一个人同一天（任何资源）的有效预约不能时间重叠。 */
    private void requireOwnerFree(String owner, LocalDate date, LocalTime start, LocalTime end) {
        for (Booking b : active) {
            boolean clash = b.getOwner().equals(owner) && b.getDate().equals(date)
                    && b.getStart().isBefore(end) && start.isBefore(b.getEnd());
            if (clash) {
                throw new RejectedException(Rules.RejectReason.OWNER_CONFLICT, "预约人当天已有重叠的预约");
            }
        }
    }

    /** 依次做三道业务检查：黑名单 → 座位 → 预约人时间冲突。 */
    private void checkBookable(String resourceId, LocalDate date, LocalTime start, LocalTime end, int seats,
                               String owner) {
        if (blackoutDates.contains(date)) {
            throw new RejectedException(Rules.RejectReason.BLACKOUT, "该日期不可预约：" + date);
        }
        if (!hasRoom(resourceId, date, start, end, seats)) {
            throw new RejectedException(Rules.RejectReason.CAPACITY, "时段内座位不够：" + date + " " + start);
        }
        requireOwnerFree(owner, date, start, end);
    }

    public void addResource(String resourceId, int seats) {
        if (resourceId == null || resourceId.isBlank()) {
            throw new IllegalArgumentException("resourceId 不能为空");
        }
        if (seats < 1 || seats > Rules.MAX_SEATS) {
            throw new IllegalArgumentException("座位数必须在 1 到 " + Rules.MAX_SEATS + " 之间");
        }
        if (seatsOf.containsKey(resourceId)) {
            throw new IllegalArgumentException("资源已存在：" + resourceId);
        }
        seatsOf.put(resourceId, seats);
    }

    public boolean addBlackoutDate(LocalDate date) {
        if (date == null) {
            throw new IllegalArgumentException("date 不能为 null");
        }
        return blackoutDates.add(date);
    }

    public Booking book(String resourceId, LocalDate date, LocalTime start, LocalTime end, int seats, String owner) {
        checkRequest(resourceId, date, start, end, seats, owner);
        checkBookable(resourceId, date, start, end, seats, owner);
        Booking booking = new Booking("B" + nextId++, resourceId, date, start, end, seats, owner);
        active.add(booking);
        return booking;
    }

    public boolean cancel(String bookingId) {
        if (bookingId == null) {
            throw new IllegalArgumentException("bookingId 不能为 null");
        }
        for (int i = 0; i < active.size(); i++) {
            if (active.get(i).getId().equals(bookingId)) {
                active.remove(i);
                return true;
            }
        }
        return false;
    }

    public Booking reschedule(String bookingId, LocalDate newDate, LocalTime newStart, LocalTime newEnd) {
        if (bookingId == null || bookingId.isBlank()) {
            throw new IllegalArgumentException("bookingId 不能为空");
        }
        Booking current = null;
        int at = -1;
        for (int i = 0; i < active.size(); i++) {
            if (active.get(i).getId().equals(bookingId)) {
                current = active.get(i);
                at = i;
            }
        }
        if (current == null) {
            throw new IllegalArgumentException("预约不存在或已取消：" + bookingId);
        }
        checkRequest(current.getResourceId(), newDate, newStart, newEnd, current.getSeats(), current.getOwner());
        active.remove(at);                      // 先把原来占的让出来，再按新时段检查
        try {
            checkBookable(current.getResourceId(), newDate, newStart, newEnd, current.getSeats(), current.getOwner());
        } catch (RejectedException e) {
            active.add(at, current);            // 没通过：原样放回去
            throw e;
        }
        Booking moved = new Booking(current.getId(), current.getResourceId(), newDate, newStart, newEnd,
                current.getSeats(), current.getOwner());
        active.add(at, moved);                  // 顶替原来的位置，创建先后不变
        return moved;
    }

    public Optional<LocalTime> findFirstAvailable(String resourceId, LocalDate date, LocalTime notBefore,
                                                  int durationMinutes, int seats) {
        requireResource(resourceId);
        if (date == null || notBefore == null) {
            throw new IllegalArgumentException("日期和 notBefore 不能为 null");
        }
        if (durationMinutes <= 0 || durationMinutes % slotMinutes != 0) {
            throw new IllegalArgumentException("时长必须是槽位粒度的正整数倍");
        }
        requireSeatCount(resourceId, seats);
        if (blackoutDates.contains(date)) {
            return Optional.empty();
        }
        LocalTime t = firstSlotAtOrAfter(notBefore);
        while (true) {
            LocalTime end = t.plusMinutes(durationMinutes);
            if (end.isBefore(t) || end.isAfter(close)) {
                break;
            }
            if (hasRoom(resourceId, date, t, end, seats)) {
                return Optional.of(t);
            }
            t = t.plusMinutes(slotMinutes);
        }
        return Optional.empty();
    }

    public Optional<LocalDateTime> findEarliest(String resourceId, LocalDate fromDate, LocalTime notBefore,
                                                int durationMinutes, int seats, int maxDays) {
        requireResource(resourceId);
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
        requireResource(resourceId);
        if (date == null) {
            throw new IllegalArgumentException("date 不能为 null");
        }
        List<Booking> out = new ArrayList<>();
        for (Booking b : active) {
            if (b.getResourceId().equals(resourceId) && b.getDate().equals(date)) {
                out.add(b);
            }
        }
        out.sort(Comparator.comparing(Booking::getStart));      // 稳定排序：开始时间相同的保持创建先后
        return List.copyOf(out);
    }

    public List<Booking> bookWeekly(String resourceId, LocalDate firstDate, LocalTime start, LocalTime end, int seats,
                                    String owner, int weeks) {
        checkRequest(resourceId, firstDate, start, end, seats, owner);
        if (weeks < 1 || weeks > Rules.MAX_WEEKS) {
            throw new IllegalArgumentException("周数必须在 1 到 " + Rules.MAX_WEEKS + " 之间");
        }
        List<LocalDate> dates = new ArrayList<>();
        for (int k = 0; k < weeks; k++) {
            LocalDate occurrence = firstDate.plusDays(7L * k);
            if (!blackoutDates.contains(occurrence)) {
                dates.add(occurrence);
            }
        }
        for (LocalDate occurrence : dates) {
            checkBookable(resourceId, occurrence, start, end, seats, owner);
        }
        List<Booking> created = new ArrayList<>();
        for (LocalDate occurrence : dates) {
            created.add(book(resourceId, occurrence, start, end, seats, owner));
        }
        return List.copyOf(created);
    }
}
