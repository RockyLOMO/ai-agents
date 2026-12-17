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
import java.util.Random;
import java.util.Set;

public class Tests extends Checks {

    static final Class<IllegalArgumentException> IAE = IllegalArgumentException.class;
    static final Class<UnsupportedOperationException> UOE = UnsupportedOperationException.class;
    static final LocalTime T0900 = LocalTime.of(9, 0);
    static final LocalTime T0930 = LocalTime.of(9, 30);
    static final LocalTime T1000 = LocalTime.of(10, 0);
    static final LocalTime T1030 = LocalTime.of(10, 30);
    static final LocalTime T1100 = LocalTime.of(11, 0);
    static final LocalTime T1130 = LocalTime.of(11, 30);
    static final LocalTime T1200 = LocalTime.of(12, 0);
    static final LocalDate D = LocalDate.of(2026, 5, 6);

    /** 随机用例共用的预约簿：每天 08:00 ~ 18:00，槽位 10 分钟（60 个槽位）。 */
    static final String[] RES = {"room-1", "room-2", "room-3"};
    static final int[] CAPS = {1, 3, 2};
    static final LocalTime O = LocalTime.of(8, 0);
    static final LocalTime C = LocalTime.of(18, 0);
    static final int SLOT = 10;
    static final int EDGES = 61;                 // 边界 0..60，第 60 个就是 close
    static final LocalDate BASE = LocalDate.of(2026, 3, 2);

    interface Op<T> {
        T run();
    }

    /** 装返回值用的盒子。 */
    static final class Box<T> {
        T value;
    }

    // ---------------------------------------------------------------- 小工具

    /** 标准预约簿：每天 09:00 ~ 12:00，槽位 30 分钟（6 个）；A 2 座、B 1 座、C 3 座。 */
    static SlotBooker std() {
        SlotBooker booker = new SlotBooker(T0900, T1200, 30);
        booker.addResource("A", 2);
        booker.addResource("B", 1);
        booker.addResource("C", 3);
        return booker;
    }

    /** 断言 call 被业务规则拒绝，且原因正确。 */
    static void rejected(SlotBooker.Rules.RejectReason reason, Call call) {
        Throwable t = raises(SlotBooker.RejectedException.class, call);
        eq(((SlotBooker.RejectedException) t).getReason(), reason, "拒绝原因");
    }

    static LocalTime edge(int k) {
        return O.plusMinutes((long) k * SLOT);
    }

    static String desc(SlotBooker.Booking b) {
        check(b != null, "返回了 null 预约");
        return b.getResourceId() + " " + b.getDate() + " [" + b.getStart() + ", " + b.getEnd() + ") x"
                + b.getSeats() + " " + b.getOwner();
    }

    static List<String> descs(List<SlotBooker.Booking> list) {
        List<String> out = new ArrayList<>();
        for (SlotBooker.Booking b : list) {
            out.add(desc(b));
        }
        return out;
    }

    static List<String> dates(List<SlotBooker.Booking> list) {
        List<String> out = new ArrayList<>();
        for (SlotBooker.Booking b : list) {
            out.add(b.getDate().toString());
        }
        return out;
    }

    /** 执行一次调用，返回它抛出的异常（没抛返回 null）。抛了约定之外的东西直接让用例失败。 */
    static Throwable run(Op<?> op) {
        try {
            op.run();
            return null;
        } catch (IllegalArgumentException | SlotBooker.RejectedException e) {
            return e;
        }
    }

    static <T> T pick(T[] items, Random rng) {
        return items[rng.nextInt(items.length)];
    }

    // ---------------------------------------------------------------- 按定义写的对照实现

    /**
     * 与参考答案无关的按定义实现：槽位边界从 open 起一分钟一分钟累加出来，每次操作都把所有预约从头扫一遍。
     * 只用来给小规模随机用例算期望值。Bad 对应 IllegalArgumentException，No 对应 RejectedException。
     */
    static final class Oracle {

        static final class Bad extends RuntimeException {
            private static final long serialVersionUID = 1L;
        }

        /** 被业务规则拒绝：reason 0 = 座位不够，1 = 黑名单，2 = 预约人时间冲突。 */
        static final class No extends RuntimeException {
            private static final long serialVersionUID = 1L;
            final int reason;

            No(int reason) {
                this.reason = reason;
            }
        }

        static final class B {
            final String id;
            final String res;
            final String owner;
            LocalDate date;
            LocalTime start;
            LocalTime end;
            final int seats;
            final int seq;
            boolean active = true;

            B(String id, String res, LocalDate date, LocalTime start, LocalTime end, int seats, String owner, int seq) {
                this.id = id;
                this.res = res;
                this.date = date;
                this.start = start;
                this.end = end;
                this.seats = seats;
                this.owner = owner;
                this.seq = seq;
            }
        }

        final LocalTime open;
        final LocalTime close;
        final int slot;
        final List<LocalTime> edges = new ArrayList<>();      // 所有槽位边界，最后一个就是 close
        final Map<String, Integer> capacity = new HashMap<>();
        final List<B> bookings = new ArrayList<>();           // 含已取消的
        final Set<LocalDate> blackout = new HashSet<>();
        int seq;

        Oracle(LocalTime open, LocalTime close, int slot) {
            this.open = open;
            this.close = close;
            this.slot = slot;
            for (LocalTime t = open; t.isBefore(close); t = t.plusMinutes(slot)) {
                edges.add(t);
            }
            edges.add(close);
        }

        void addResource(String id, int seats) {
            if (id == null || id.isBlank() || seats < 1 || seats > SlotBooker.Rules.MAX_SEATS
                    || capacity.containsKey(id)) {
                throw new Bad();
            }
            capacity.put(id, seats);
        }

        boolean addBlackoutDate(LocalDate date) {
            if (date == null) {
                throw new Bad();
            }
            return blackout.add(date);
        }

        void checkArgs(String res, LocalDate date, LocalTime start, LocalTime end, int seats, String owner) {
            if (res == null || res.isBlank() || !capacity.containsKey(res)) {
                throw new Bad();
            }
            if (date == null || start == null || end == null || owner == null || owner.isBlank()) {
                throw new Bad();
            }
            if (seats < 1 || seats > capacity.get(res)) {
                throw new Bad();
            }
            if (!start.isBefore(end) || start.isBefore(open) || end.isAfter(close)) {
                throw new Bad();
            }
            // 是不是落在边界上：拿逐个累加出来的边界表按 equals 查
            if (!edges.contains(start) || !edges.contains(end)) {
                throw new Bad();
            }
        }

        boolean hasRoom(String res, LocalDate date, LocalTime start, LocalTime end, int seats) {
            int cap = capacity.get(res);
            for (int i = 0; i < edges.size() - 1; i++) {
                LocalTime slotStart = edges.get(i);
                LocalTime slotEnd = edges.get(i + 1);
                boolean inside = !slotStart.isBefore(start) && !slotEnd.isAfter(end);
                if (!inside) {
                    continue;
                }
                int used = 0;
                for (B b : bookings) {
                    boolean covers = b.active && b.res.equals(res) && b.date.equals(date)
                            && b.start.isBefore(slotEnd) && slotStart.isBefore(b.end);
                    if (covers) {
                        used += b.seats;
                    }
                }
                if (used + seats > cap) {
                    return false;
                }
            }
            return true;
        }

        /** 返回新预约的编号。 */
        String book(String res, LocalDate date, LocalTime start, LocalTime end, int seats, String owner) {
            checkArgs(res, date, start, end, seats, owner);
            if (blackout.contains(date)) {
                throw new No(1);
            }
            if (!hasRoom(res, date, start, end, seats)) {
                throw new No(0);
            }
            checkOwnerFree(owner, date, start, end, null);
            seq++;
            B b = new B("o" + seq, res, date, start, end, seats, owner, seq);
            bookings.add(b);
            return b.id;
        }

        List<String> weekly(String res, LocalDate first, LocalTime start, LocalTime end, int seats, String owner,
                            int weeks) {
            checkArgs(res, first, start, end, seats, owner);
            if (weeks < 1 || weeks > SlotBooker.Rules.MAX_WEEKS) {
                throw new Bad();
            }
            List<LocalDate> dates = new ArrayList<>();
            for (int k = 0; k < weeks; k++) {
                LocalDate d = first.plusDays(7L * k);
                if (!blackout.contains(d)) {
                    dates.add(d);
                }
            }
            for (LocalDate d : dates) {
                if (!hasRoom(res, d, start, end, seats)) {
                    throw new No(0);
                }
                checkOwnerFree(owner, d, start, end, null);
            }
            List<String> ids = new ArrayList<>();
            for (LocalDate d : dates) {
                ids.add(book(res, d, start, end, seats, owner));
            }
            return ids;
        }

        boolean cancel(String id) {
            if (id == null) {
                throw new Bad();
            }
            for (B b : bookings) {
                if (b.id.equals(id) && b.active) {
                    b.active = false;
                    return true;
                }
            }
            return false;
        }

        /** 同一个人同一天（任何资源）的有效预约不能时间重叠；excludeId 用来排除正在改期的那一条。 */
        void checkOwnerFree(String owner, LocalDate date, LocalTime start, LocalTime end, String excludeId) {
            for (B b : bookings) {
                boolean clash = b.active && !b.id.equals(excludeId) && b.owner.equals(owner) && b.date.equals(date)
                        && b.start.isBefore(end) && start.isBefore(b.end);
                if (clash) {
                    throw new No(2);
                }
            }
        }

        /** 改期：编号不变；不合法抛 Bad，被拒绝抛 No，原来的预约原样保留。 */
        String reschedule(String id, LocalDate date, LocalTime start, LocalTime end) {
            B b = null;
            if (id != null) {
                for (B x : bookings) {
                    if (x.id.equals(id) && x.active) {
                        b = x;
                    }
                }
            }
            if (b == null) {
                throw new Bad();
            }
            checkArgs(b.res, date, start, end, b.seats, b.owner);
            if (blackout.contains(date)) {
                throw new No(1);
            }
            b.active = false;                    // 先把自己让出来再检查；不管结果如何都要恢复
            try {
                if (!hasRoom(b.res, date, start, end, b.seats)) {
                    throw new No(0);
                }
                checkOwnerFree(b.owner, date, start, end, null);
            } finally {
                b.active = true;
            }
            b.date = date;
            b.start = start;
            b.end = end;
            return id;
        }

        /** 找不到返回 null。第一天从 notBefore 找，之后每天从 open 找。 */
        LocalDateTime findEarliest(String res, LocalDate from, LocalTime notBefore, int duration, int seats, int maxDays) {
            if (from == null || notBefore == null || maxDays < 1 || maxDays > SlotBooker.Rules.MAX_SEARCH_DAYS) {
                throw new Bad();
            }
            for (int k = 0; k < maxDays; k++) {
                LocalDate date = from.plusDays(k);
                LocalTime t = find(res, date, k == 0 ? notBefore : open, duration, seats);
                if (t != null) {
                    return date.atTime(t);
                }
            }
            return null;
        }

        B byId(String id) {
            for (B b : bookings) {
                if (b.id.equals(id)) {
                    return b;
                }
            }
            throw new IllegalStateException("对照实现里没有这个编号：" + id);
        }

        /** 找不到返回 null。 */
        LocalTime find(String res, LocalDate date, LocalTime notBefore, int duration, int seats) {
            if (res == null || res.isBlank() || !capacity.containsKey(res) || date == null || notBefore == null) {
                throw new Bad();
            }
            if (duration <= 0 || duration % slot != 0 || seats < 1 || seats > capacity.get(res)) {
                throw new Bad();
            }
            if (blackout.contains(date)) {
                return null;
            }
            for (LocalTime t : edges) {
                if (t.isBefore(notBefore)) {
                    continue;
                }
                LocalTime end = t.plusMinutes(duration);
                if (end.isAfter(close)) {
                    break;
                }
                if (hasRoom(res, date, t, end, seats)) {
                    return t;
                }
            }
            return null;
        }

        List<B> list(String res, LocalDate date) {
            if (res == null || res.isBlank() || !capacity.containsKey(res) || date == null) {
                throw new Bad();
            }
            List<B> out = new ArrayList<>();
            for (B b : bookings) {
                if (b.active && b.res.equals(res) && b.date.equals(date)) {
                    out.add(b);
                }
            }
            out.sort(Comparator.comparing((B b) -> b.start).thenComparingInt(b -> b.seq));
            return out;
        }
    }

    // ---------------------------------------------------------------- 题面示例

    static void test_basic_examples() {
        SlotBooker booker = std();
        // book：首尾相接、容量、参数不合法
        SlotBooker.Booking b1 = booker.book("B", D, T0900, T1000, 1, "u1");
        check(b1 != null, "预约成功应返回预约对象");
        booker.book("B", D, T1000, T1100, 1, "u1");
        rejected(SlotBooker.Rules.RejectReason.CAPACITY, () -> booker.book("B", D, T1000, T1100, 1, "u2"));
        raises(IAE, () -> booker.book("B", D, T1100, T1130, 2, "u2"));
        SlotBooker.Booking b5 = booker.book("A", D, T0900, T1000, 2, "u3");
        rejected(SlotBooker.Rules.RejectReason.CAPACITY, () -> booker.book("A", D, T0930, T1030, 1, "u4"));
        SlotBooker.Booking b7 = booker.book("A", D, T1000, T1030, 1, "u4");
        raises(IAE, () -> booker.book("A", D, LocalTime.of(10, 15), LocalTime.of(10, 45), 1, "u4"));
        raises(IAE, () -> booker.book("A", D, T1130, LocalTime.of(12, 30), 1, "u4"));
        eq(descs(booker.listBookings("A", D)),
                List.of("A 2026-05-06 [09:00, 10:00) x2 u3", "A 2026-05-06 [10:00, 10:30) x1 u4"), "listBookings");
        eq(booker.cancel(b5.getId()), true, "第一次取消");
        eq(booker.cancel(b5.getId()), false, "重复取消");
        booker.book("A", D, T0900, T1000, 2, "u4");
        eq(descs(booker.listBookings("A", D)),
                List.of("A 2026-05-06 [09:00, 10:00) x2 u4", "A 2026-05-06 [10:00, 10:30) x1 u4"), "取消后可重新预约");
        check(!b1.getId().equals(b5.getId()) && !b1.getId().equals(b7.getId()), "编号不能重复");

        // findFirstAvailable
        SlotBooker finder = std();
        finder.book("B", D, T0930, T1030, 1, "u1");
        eq(finder.findFirstAvailable("B", D, T0900, 30, 1), Optional.of(T0900), "09:00 起找 30 分钟");
        eq(finder.findFirstAvailable("B", D, T0900, 60, 1), Optional.of(T1030), "09:00 起找 60 分钟");
        eq(finder.findFirstAvailable("B", D, T1000, 30, 1), Optional.of(T1030), "10:00 起找 30 分钟");
        eq(finder.findFirstAvailable("B", D, LocalTime.of(10, 31), 30, 1), Optional.of(T1100), "10:31 起找 30 分钟");
        eq(finder.findFirstAvailable("B", D, T1130, 60, 1), Optional.empty(), "只剩 30 分钟");

        // 黑名单
        SlotBooker blocked = std();
        LocalDate d2 = D.plusDays(1);
        eq(blocked.addBlackoutDate(d2), true, "第一次加入黑名单");
        eq(blocked.addBlackoutDate(d2), false, "重复加入黑名单");
        rejected(SlotBooker.Rules.RejectReason.BLACKOUT, () -> blocked.book("B", d2, T0900, T1000, 1, "u1"));
        eq(blocked.findFirstAvailable("B", d2, T0900, 60, 1), Optional.empty(), "黑名单日期找不到可用时段");
        blocked.book("B", D, T0900, T0930, 1, "u1");

        // 每周重复
        SlotBooker weekly = new SlotBooker(T0900, T1200, 60);
        weekly.addResource("W", 1);
        LocalDate monday = LocalDate.of(2026, 5, 4);
        weekly.addBlackoutDate(LocalDate.of(2026, 5, 11));
        List<SlotBooker.Booking> series = weekly.bookWeekly("W", monday, T0900, T1000, 1, "u9", 4);
        eq(dates(series), List.of("2026-05-04", "2026-05-18", "2026-05-25"), "黑名单日期被跳过");
        weekly.book("W", LocalDate.of(2026, 5, 12), T0900, T1000, 1, "boss");
        rejected(SlotBooker.Rules.RejectReason.CAPACITY,
                () -> weekly.bookWeekly("W", LocalDate.of(2026, 5, 5), T0900, T1000, 1, "u9", 3));
        eq(weekly.listBookings("W", LocalDate.of(2026, 5, 5)).size(), 0, "整体失败时 05-05 上不应留下预约");
        eq(descs(weekly.listBookings("W", LocalDate.of(2026, 5, 12))),
                List.of("W 2026-05-12 [09:00, 10:00) x1 boss"), "05-12 上只有 boss 的预约");

        // 预约人冲突
        SlotBooker clash = std();
        clash.book("A", D, T0900, T1000, 1, "tom");
        rejected(SlotBooker.Rules.RejectReason.OWNER_CONFLICT, () -> clash.book("A", D, T0930, T1030, 1, "tom"));
        rejected(SlotBooker.Rules.RejectReason.OWNER_CONFLICT, () -> clash.book("B", D, T0930, T1030, 1, "tom"));
        clash.book("B", D, T1000, T1100, 1, "tom");
        clash.book("A", D, T0900, T1000, 1, "jerry");

        // 改期
        SlotBooker moved = std();
        LocalDate day2 = D.plusDays(1);
        String rid = moved.book("B", D, T0900, T1000, 1, "tom").getId();
        SlotBooker.Booking after = moved.reschedule(rid, D, T0930, T1030);
        eq(desc(after), "B 2026-05-06 [09:30, 10:30) x1 tom", "改期后占新时段");
        eq(after.getId(), rid, "改期后编号不变");
        moved.book("B", D, T1030, T1130, 1, "ann");
        rejected(SlotBooker.Rules.RejectReason.CAPACITY, () -> moved.reschedule(rid, D, T1000, T1100));
        eq(descs(moved.listBookings("B", D)),
                List.of("B 2026-05-06 [09:30, 10:30) x1 tom", "B 2026-05-06 [10:30, 11:30) x1 ann"), "被拒绝时原预约不变");
        moved.book("A", D, T1130, T1200, 1, "tom");
        rejected(SlotBooker.Rules.RejectReason.OWNER_CONFLICT, () -> moved.reschedule(rid, D, T1130, T1200));
        moved.addBlackoutDate(day2);
        rejected(SlotBooker.Rules.RejectReason.BLACKOUT, () -> moved.reschedule(rid, day2, T0900, T1000));
        eq(desc(moved.reschedule(rid, day2.plusDays(1), T0900, T1000)), "B 2026-05-08 [09:00, 10:00) x1 tom", "改到别的日期");
        eq(moved.listBookings("B", D).size(), 1, "原日期上只剩 ann 的");

        // 跨天查找
        SlotBooker scan = std();
        eq(scan.findEarliest("B", D, LocalTime.of(10, 31), 30, 1, 1), Optional.of(D.atTime(T1100)), "当天就有");
        scan.book("B", D, T0900, T1200, 1, "u");
        eq(scan.findEarliest("B", D, T0900, 60, 1, 1), Optional.empty(), "只看今天：今天全满");
        eq(scan.findEarliest("B", D, T0900, 60, 1, 2), Optional.of(D.plusDays(1).atTime(T0900)), "第二天从 open 开始找");
    }

    // ---------------------------------------------------------------- 基本行为

    static void test_basic_booking_fields_and_order() {
        SlotBooker booker = std();
        SlotBooker.Booking b1 = booker.book("A", D, T0930, T1030, 1, "u1");
        eq(b1.getResourceId(), "A", "resourceId");
        eq(b1.getDate(), D, "date");
        eq(b1.getStart(), T0930, "start");
        eq(b1.getEnd(), T1030, "end");
        eq(b1.getSeats(), 1, "seats");
        eq(b1.getOwner(), "u1", "owner");
        SlotBooker.Booking b2 = booker.book("A", D, T0900, T0930, 2, "u2");
        SlotBooker.Booking b3 = booker.book("A", D, T0930, T1000, 1, "u3");
        SlotBooker.Booking b4 = booker.book("A", D, T1030, T1200, 1, "u4");
        eq(descs(booker.listBookings("A", D)),
                List.of("A 2026-05-06 [09:00, 09:30) x2 u2", "A 2026-05-06 [09:30, 10:30) x1 u1",
                        "A 2026-05-06 [09:30, 10:00) x1 u3", "A 2026-05-06 [10:30, 12:00) x1 u4"),
                "按开始时间升序，开始时间相同的先创建的在前");
        eq(booker.listBookings("A", D.plusDays(1)), List.of(), "别的日期没有预约");
        eq(booker.listBookings("B", D), List.of(), "别的资源没有预约");
        check(!b1.getId().equals(b3.getId()) && b1.getId() != null && !b1.getId().isEmpty(), "同 starts 的两次预约编号不同");
    }

    static void test_basic_capacity_per_slot() {
        SlotBooker booker = std();
        booker.book("C", D, T0900, T1000, 2, "a");
        booker.book("C", D, T0930, T1030, 1, "b");
        rejected(SlotBooker.Rules.RejectReason.CAPACITY, () -> booker.book("C", D, T0900, T1000, 1, "c"));
        rejected(SlotBooker.Rules.RejectReason.CAPACITY, () -> booker.book("C", D, T0930, T1030, 1, "c"));
        rejected(SlotBooker.Rules.RejectReason.CAPACITY, () -> booker.book("C", D, T1000, T1030, 3, "d"));
        booker.book("C", D, T1030, T1100, 3, "d");
        booker.book("C", D, T0900, T0930, 1, "e");
        eq(booker.listBookings("C", D).size(), 4, "四个预约");

        // 按槽位逐个判断，而不是把所有重叠预约的座位数加在一起
        SlotBooker booker2 = std();
        booker2.book("A", D, T0900, T0930, 1, "a");
        booker2.book("A", D, T0930, T1000, 1, "b");
        booker2.book("A", D, T0900, T1000, 1, "c");
        rejected(SlotBooker.Rules.RejectReason.CAPACITY, () -> booker2.book("A", D, T0900, T0930, 1, "d"));
        rejected(SlotBooker.Rules.RejectReason.CAPACITY, () -> booker2.book("A", D, T0930, T1000, 1, "d"));
        booker2.book("A", D, T1000, T1030, 2, "d");
    }

    static void test_basic_cancel_frees_seats() {
        SlotBooker booker = std();
        String id = booker.book("B", D, T0900, T1000, 1, "u1").getId();
        eq(booker.cancel(id), true, "取消存在的有效预约");
        eq(booker.cancel(id), false, "重复取消");
        eq(booker.cancel("no-such-id"), false, "取消不存在的编号");
        eq(booker.listBookings("B", D), List.of(), "取消后列表里不再有它");
        String again = booker.book("B", D, T0900, T1000, 1, "u1").getId();
        check(!again.equals(id), "取消后编号不会复用");
        booker.cancel(again);

        String c1 = booker.book("C", D, T0900, T1000, 2, "a").getId();
        booker.book("C", D, T0900, T1000, 1, "b");
        rejected(SlotBooker.Rules.RejectReason.CAPACITY, () -> booker.book("C", D, T0900, T1000, 1, "c"));
        eq(booker.cancel(c1), true, "取消占 2 座的预约");
        booker.book("C", D, T0900, T1000, 2, "c");
        eq(descs(booker.listBookings("C", D)),
                List.of("C 2026-05-06 [09:00, 10:00) x1 b", "C 2026-05-06 [09:00, 10:00) x2 c"), "只释放被取消的那一份");
    }

    static void test_basic_blackout() {
        SlotBooker booker = std();
        LocalDate d2 = D.plusDays(1);
        String id = booker.book("B", d2, T0900, T1000, 1, "u1").getId();
        booker.addBlackoutDate(d2);
        rejected(SlotBooker.Rules.RejectReason.BLACKOUT, () -> booker.book("B", d2, T1000, T1100, 1, "u1"));
        rejected(SlotBooker.Rules.RejectReason.BLACKOUT, () -> booker.book("A", d2, T1000, T1100, 1, "u1"));
        eq(booker.listBookings("B", d2).size(), 1, "加入黑名单不影响已有预约");
        eq(booker.cancel(id), true, "黑名单日期照样可以取消");
        rejected(SlotBooker.Rules.RejectReason.BLACKOUT, () -> booker.book("B", d2, T0900, T1000, 1, "u1"));
        eq(booker.findFirstAvailable("B", d2, T0900, 60, 1), Optional.empty(), "黑名单日期没有可用时段");
        booker.book("B", D, T0900, T1000, 1, "u1");
        booker.book("B", d2.plusDays(1), T0900, T1000, 1, "u1");
        eq(booker.addBlackoutDate(LocalDate.of(1999, 1, 1)), true, "很早的日期也能加");
        eq(booker.addBlackoutDate(LocalDate.of(1999, 1, 1)), false, "重复加入返回 false");
    }

    static void test_basic_find_with_seats() {
        SlotBooker booker = std();
        booker.book("A", D, T0930, T1000, 1, "c");
        booker.book("A", D, T1000, T1030, 1, "d");
        eq(booker.findFirstAvailable("A", D, T0900, 30, 1), Optional.of(T0900), "09:00 起还有 1 座");
        eq(booker.findFirstAvailable("A", D, T0900, 30, 2), Optional.of(T0900), "09:00~09:30 两个座都空");
        eq(booker.findFirstAvailable("A", D, T0930, 30, 2), Optional.of(T1030), "09:30 起只剩 1 座，要 2 座得等到 10:30");
        eq(booker.findFirstAvailable("A", D, T0900, 60, 2), Optional.of(T1030), "连续 60 分钟要 2 座");
        eq(booker.findFirstAvailable("A", D, T0900, 60, 1), Optional.of(T0900), "每个槽位都还剩 1 座");
        eq(booker.findFirstAvailable("A", D, T0900, 90, 1), Optional.of(T0900), "连续 90 分钟要 1 座");
        eq(booker.findFirstAvailable("A", D, T0900, 120, 1), Optional.of(T0900), "每个槽位都还剩 1 座，连续 120 分钟也放得下");
        eq(booker.findFirstAvailable("C", D, T0900, 180, 3), Optional.of(T0900), "整天没人订");
    }

    // ---------------------------------------------------------------- 边界：参数不合法

    static void test_edge_ctor_invalid() {
        raises(IAE, () -> new SlotBooker(null, T1200, 30));
        raises(IAE, () -> new SlotBooker(T0900, null, 30));
        raises(IAE, () -> new SlotBooker(T1200, T0900, 30));
        raises(IAE, () -> new SlotBooker(T0900, T0900, 30));
        raises(IAE, () -> new SlotBooker(T0900, T1200, 0));
        raises(IAE, () -> new SlotBooker(T0900, T1200, -30));
        raises(IAE, () -> new SlotBooker(T0900, T1200, 4));
        raises(IAE, () -> new SlotBooker(T0900, T1200, 40));
        raises(IAE, () -> new SlotBooker(LocalTime.of(9, 0, 30), T1200, 30));
        raises(IAE, () -> new SlotBooker(T0900, LocalTime.of(12, 0, 1), 30));
        // 合法的边界值
        new SlotBooker(T0900, T1200, 180);
        new SlotBooker(LocalTime.MIDNIGHT, LocalTime.of(23, 55), 5);
        new SlotBooker(T0900, LocalTime.of(9, 35), 5);
        new SlotBooker(LocalTime.of(8, 30), LocalTime.of(17, 0), 30);
    }

    static void test_edge_resource_invalid() {
        SlotBooker booker = std();
        raises(IAE, () -> booker.addResource(null, 1));
        raises(IAE, () -> booker.addResource("   ", 1));
        raises(IAE, () -> booker.addResource("X", 0));
        raises(IAE, () -> booker.addResource("X", -1));
        raises(IAE, () -> booker.addResource("X", SlotBooker.Rules.MAX_SEATS + 1));
        raises(IAE, () -> booker.addResource("A", 1));
        booker.addResource("X", SlotBooker.Rules.MAX_SEATS);
        booker.addResource("Y", 1);
        eq(booker.book("X", D, T0900, T1000, SlotBooker.Rules.MAX_SEATS, "u").getSeats(), SlotBooker.Rules.MAX_SEATS,
                "恰好等于容量的座位数可以预约");
        raises(IAE, () -> booker.book("nope", D, T0900, T1000, 1, "u"));
        raises(IAE, () -> booker.book(null, D, T0900, T1000, 1, "u"));
        raises(IAE, () -> booker.book(" ", D, T0900, T1000, 1, "u"));
        raises(IAE, () -> booker.listBookings("nope", D));
        raises(IAE, () -> booker.listBookings(null, D));
        raises(IAE, () -> booker.listBookings("A", null));
        raises(IAE, () -> booker.findFirstAvailable("nope", D, T0900, 60, 1));
        raises(IAE, () -> booker.findFirstAvailable(null, D, T0900, 60, 1));
        raises(IAE, () -> booker.bookWeekly("nope", D, T0900, T1000, 1, "u", 2));
        raises(IAE, () -> booker.bookWeekly(" ", D, T0900, T1000, 1, "u", 2));
        raises(IAE, () -> booker.addBlackoutDate(null));
        raises(IAE, () -> booker.cancel(null));
        eq(booker.cancel("no-such-id"), false, "取消不存在的编号返回 false");
    }

    static void test_edge_book_invalid_args() {
        SlotBooker booker = std();
        raises(IAE, () -> booker.book("B", null, T0900, T1000, 1, "u"));
        raises(IAE, () -> booker.book("B", D, null, T1000, 1, "u"));
        raises(IAE, () -> booker.book("B", D, T0900, null, 1, "u"));
        raises(IAE, () -> booker.book("B", D, T0900, T0900, 1, "u"));
        raises(IAE, () -> booker.book("B", D, T1000, T0900, 1, "u"));
        raises(IAE, () -> booker.book("B", D, LocalTime.of(8, 30), T0900, 1, "u"));
        raises(IAE, () -> booker.book("B", D, T1130, LocalTime.of(12, 30), 1, "u"));
        raises(IAE, () -> booker.book("B", D, LocalTime.of(9, 10), T0930, 1, "u"));
        raises(IAE, () -> booker.book("B", D, T0900, LocalTime.of(9, 10), 1, "u"));
        raises(IAE, () -> booker.book("B", D, LocalTime.of(9, 0, 30), T1000, 1, "u"));
        raises(IAE, () -> booker.book("B", D, T0900, LocalTime.of(10, 0, 1), 1, "u"));
        raises(IAE, () -> booker.book("B", D, T0900, T1000, 0, "u"));
        raises(IAE, () -> booker.book("B", D, T0900, T1000, -1, "u"));
        raises(IAE, () -> booker.book("B", D, T0900, T1000, 2, "u"));
        raises(IAE, () -> booker.book("C", D, T0900, T1000, SlotBooker.Rules.MAX_SEATS + 1, "u"));
        raises(IAE, () -> booker.book("B", D, T0900, T1000, 1, null));
        raises(IAE, () -> booker.book("B", D, T0900, T1000, 1, "   "));
        eq(booker.listBookings("B", D), List.of(), "参数不合法的请求不应留下任何预约");
        eq(booker.findFirstAvailable("B", D, T0900, 60, 1), Optional.of(T0900), "失败的请求不占座位");

        // 参数不合法 + 黑名单：参数校验优先，抛 IllegalArgumentException
        booker.addBlackoutDate(D);
        raises(IAE, () -> booker.book("B", D, T0900, T0900, 1, "u"));
        raises(IAE, () -> booker.book("B", D, T0900, T1000, 5, "u"));
        raises(IAE, () -> booker.book("B", D, LocalTime.of(9, 1), T1000, 1, "u"));
        raises(IAE, () -> booker.findFirstAvailable("B", D, T0900, 45, 1));
        raises(IAE, () -> booker.findFirstAvailable("B", D, T0900, 60, 2));
        raises(IAE, () -> booker.bookWeekly("B", D, LocalTime.of(9, 1), T1000, 1, "u", 2));

        // 合法的边界值
        SlotBooker.Booking whole = booker.book("B", D.plusDays(1), T0900, T1200, 1, "u");
        eq(desc(whole), "B 2026-05-07 [09:00, 12:00) x1 u", "正好一整天");
        eq(desc(booker.book("A", D.plusDays(1), T1130, T1200, 2, "v")), "A 2026-05-07 [11:30, 12:00) x2 v", "最后一个槽位");
        eq(desc(booker.book("A", D.minusYears(1), T0900, T0930, 1, "u")), "A 2025-05-06 [09:00, 09:30) x1 u", "很早的日期");
    }

    // ---------------------------------------------------------------- 边界：重叠与容量

    static void test_edge_overlap_boundaries() {
        SlotBooker booker = new SlotBooker(T0900, T1000, 5);
        booker.addResource("R", 1);
        booker.book("R", D, LocalTime.of(9, 0), LocalTime.of(9, 5), 1, "a");
        booker.book("R", D, LocalTime.of(9, 5), LocalTime.of(9, 10), 1, "b");
        booker.book("R", D, LocalTime.of(9, 30), LocalTime.of(9, 40), 1, "d");
        rejected(SlotBooker.Rules.RejectReason.CAPACITY, () -> booker.book("R", D, T0900, LocalTime.of(9, 5), 1, "c"));
        rejected(SlotBooker.Rules.RejectReason.CAPACITY, () -> booker.book("R", D, T0900, LocalTime.of(9, 10), 1, "c"));
        rejected(SlotBooker.Rules.RejectReason.CAPACITY, () -> booker.book("R", D, LocalTime.of(9, 25), LocalTime.of(9, 35), 1, "e"));
        rejected(SlotBooker.Rules.RejectReason.CAPACITY, () -> booker.book("R", D, LocalTime.of(9, 35), LocalTime.of(9, 45), 1, "e"));
        rejected(SlotBooker.Rules.RejectReason.CAPACITY, () -> booker.book("R", D, LocalTime.of(9, 20), LocalTime.of(9, 50), 1, "e"));
        booker.book("R", D, LocalTime.of(9, 25), LocalTime.of(9, 30), 1, "e");
        booker.book("R", D, LocalTime.of(9, 40), LocalTime.of(9, 45), 1, "f");
        booker.book("R", D, LocalTime.of(9, 55), T1000, 1, "g");
        rejected(SlotBooker.Rules.RejectReason.CAPACITY, () -> booker.book("R", D, LocalTime.of(9, 55), T1000, 1, "h"));
        eq(booker.listBookings("R", D).size(), 6, "六个预约");
        eq(booker.findFirstAvailable("R", D, T0900, 10, 1), Optional.of(LocalTime.of(9, 10)), "从 09:00 起最早的 10 分钟是 09:10");
        eq(booker.findFirstAvailable("R", D, T0900, 15, 1), Optional.of(LocalTime.of(9, 10)), "09:10 起正好连续 15 分钟");
        eq(booker.findFirstAvailable("R", D, T0900, 20, 1), Optional.empty(), "找不到连续 20 分钟");
        eq(booker.findFirstAvailable("R", D, T0900, 25, 1), Optional.empty(), "找不到连续 25 分钟");
        eq(booker.findFirstAvailable("R", D, LocalTime.of(9, 11), 10, 1), Optional.of(LocalTime.of(9, 15)), "09:11 起最早是 09:15");
        eq(booker.findFirstAvailable("R", D, LocalTime.of(9, 16), 10, 1), Optional.of(LocalTime.of(9, 45)), "09:16 起最早要到 09:45");
        eq(booker.findFirstAvailable("R", D, LocalTime.of(9, 45), 10, 1), Optional.of(LocalTime.of(9, 45)), "09:45 起有连续 10 分钟");
        eq(booker.findFirstAvailable("R", D, LocalTime.of(9, 45), 15, 1), Optional.empty(), "09:45 起只有 10 分钟");
    }

    static void test_edge_find_boundaries() {
        SlotBooker booker = std();
        booker.book("B", D, T0930, T1030, 1, "u1");
        eq(booker.findFirstAvailable("B", D, T1030, 60, 1), Optional.of(T1030), "notBefore 正好在边界上，它自己可以当起点");
        eq(booker.findFirstAvailable("B", D, LocalTime.of(8, 0), 30, 1), Optional.of(T0900), "早于 open 时从 open 开始找");
        eq(booker.findFirstAvailable("B", D, LocalTime.of(9, 10), 60, 1), Optional.of(T1030), "不在边界上：从之后的边界开始找");
        eq(booker.findFirstAvailable("B", D, LocalTime.of(10, 30, 30), 60, 1), Optional.of(T1100), "带秒的时刻不算在边界上");
        eq(booker.findFirstAvailable("B", D, LocalTime.of(9, 30), 60, 1), Optional.of(T1030), "不能早于 notBefore");
        eq(booker.findFirstAvailable("B", D, T1100, 60, 1), Optional.of(T1100), "最后一个放得下的起点");
        eq(booker.findFirstAvailable("B", D, T1130, 60, 1), Optional.empty(), "只剩 30 分钟");
        eq(booker.findFirstAvailable("B", D, T1200, 30, 1), Optional.empty(), "notBefore 等于 close");
        eq(booker.findFirstAvailable("B", D, LocalTime.of(13, 0), 30, 1), Optional.empty(), "notBefore 晚于 close");
        eq(booker.findFirstAvailable("B", D, T0900, 180, 1), Optional.empty(), "要一整天但中间被占了一段");
        eq(booker.findFirstAvailable("B", D, T0900, 240, 1), Optional.empty(), "时长超过开放时长：找不到，不报错");
        eq(booker.findFirstAvailable("C", D, T0900, 180, 3), Optional.of(T0900), "一整天、3 座");
        raises(IAE, () -> booker.findFirstAvailable("B", null, T0900, 60, 1));
        raises(IAE, () -> booker.findFirstAvailable("B", D, null, 60, 1));
        raises(IAE, () -> booker.findFirstAvailable("B", D, T0900, 0, 1));
        raises(IAE, () -> booker.findFirstAvailable("B", D, T0900, -30, 1));
        raises(IAE, () -> booker.findFirstAvailable("B", D, T0900, 45, 1));
        raises(IAE, () -> booker.findFirstAvailable("B", D, T0900, 60, 0));
        raises(IAE, () -> booker.findFirstAvailable("B", D, T0900, 60, 2));
        raises(IAE, () -> booker.findFirstAvailable("C", D, T0900, 60, SlotBooker.Rules.MAX_SEATS + 1));
        LocalDate d2 = D.plusDays(1);
        booker.addBlackoutDate(d2);
        eq(booker.findFirstAvailable("B", d2, T0900, 60, 1), Optional.empty(), "黑名单日期");
    }

    static void test_edge_reject_precedence_and_isolation() {
        SlotBooker booker = std();
        LocalDate d2 = D.plusDays(1);
        booker.book("B", d2, T1000, T1100, 1, "u");
        booker.addBlackoutDate(d2);
        rejected(SlotBooker.Rules.RejectReason.BLACKOUT, () -> booker.book("B", d2, T0900, T1000, 1, "u"));
        // 既在黑名单、又没座位：原因是 BLACKOUT
        rejected(SlotBooker.Rules.RejectReason.BLACKOUT, () -> booker.book("B", d2, T1030, T1130, 1, "u"));
        // 不在黑名单、没座位：原因是 CAPACITY
        booker.book("B", D, T0900, T1000, 1, "u");
        SlotBooker.RejectedException ex = (SlotBooker.RejectedException) raises(SlotBooker.RejectedException.class,
                () -> booker.book("B", D, T0930, T1030, 1, "u"));
        eq(ex.getReason(), SlotBooker.Rules.RejectReason.CAPACITY, "没座位的原因");
        // 不同资源、不同日期互不影响
        booker.book("A", D, T0900, T1000, 2, "v");
        booker.book("B", D.plusDays(2), T0900, T1000, 1, "w");
        booker.book("C", D, T0930, T1030, 3, "x");
        // 座位不够、预约人又冲突：座位检查在前，原因是 CAPACITY
        rejected(SlotBooker.Rules.RejectReason.CAPACITY, () -> booker.book("B", D, T0930, T1030, 1, "u"));
        eq(booker.listBookings("B", D).size(), 1, "B 上还是只有一条");
        eq(booker.listBookings("B", D.plusDays(2)).size(), 1, "别的日期的 B");
    }

    static void test_edge_weekly_atomic() {
        SlotBooker booker = new SlotBooker(T0900, T1200, 60);
        booker.addResource("A", 1);
        LocalDate monday = LocalDate.of(2026, 5, 4);
        String blocker = booker.book("A", monday.plusDays(14), T0900, T1000, 1, "boss").getId();
        rejected(SlotBooker.Rules.RejectReason.CAPACITY, () -> booker.bookWeekly("A", monday, T0900, T1000, 1, "u", 4));
        eq(booker.listBookings("A", monday).size(), 0, "系列里第 1 次不应留下");
        eq(booker.listBookings("A", monday.plusDays(7)).size(), 0, "第 2 次不应留下");
        eq(booker.listBookings("A", monday.plusDays(21)).size(), 0, "第 4 次不应留下");
        booker.addBlackoutDate(monday.plusDays(21));
        rejected(SlotBooker.Rules.RejectReason.CAPACITY, () -> booker.bookWeekly("A", monday, T0900, T1000, 1, "u", 4));
        eq(booker.cancel(blocker), true, "已有预约照样能取消");
        List<SlotBooker.Booking> made = booker.bookWeekly("A", monday, T0900, T1000, 1, "u", 4);
        eq(dates(made), List.of("2026-05-04", "2026-05-11", "2026-05-18"), "黑名单日期被跳过");
        eq(made.get(0).getStart(), T0900, "预约的时刻与入参一致");
        eq(booker.listBookings("A", monday.plusDays(21)).size(), 0, "黑名单日期上不应有预约");
        eq(descs(booker.listBookings("A", monday.plusDays(14))), List.of("A 2026-05-18 [09:00, 10:00) x1 u"), "05-18 上是新系列的那一条");
        raises(UOE, () -> made.add(null));
        raises(UOE, () -> made.set(0, made.get(1)));
        // 多次之间互相重叠也不行：同一周内两次同一天
        rejected(SlotBooker.Rules.RejectReason.CAPACITY, () -> booker.bookWeekly("A", monday, T0900, T1000, 1, "v", 2));
        // 参数校验
        raises(IAE, () -> booker.bookWeekly("A", monday, T0900, T1000, 1, "u", 0));
        raises(IAE, () -> booker.bookWeekly("A", monday, T0900, T1000, 1, "u", -3));
        raises(IAE, () -> booker.bookWeekly("A", monday, T0900, T1000, 1, "u", SlotBooker.Rules.MAX_WEEKS + 1));
        raises(IAE, () -> booker.bookWeekly("A", monday, LocalTime.of(9, 30), T1000, 1, "u", 2));
        raises(IAE, () -> booker.bookWeekly("A", null, T0900, T1000, 1, "u", 2));
        raises(IAE, () -> booker.bookWeekly("A", monday, T0900, T1000, 2, "u", 2));
        raises(IAE, () -> booker.bookWeekly("A", monday, T0900, T1000, 1, " ", 2));
        eq(booker.listBookings("A", monday.plusDays(7)).size(), 1, "失败的请求不新增预约");
        // weeks 的上界合法；跨月展开
        List<SlotBooker.Booking> longest = booker.bookWeekly("A", LocalDate.of(2026, 1, 31), T1100, T1200, 1, "w",
                SlotBooker.Rules.MAX_WEEKS);
        eq(longest.size(), SlotBooker.Rules.MAX_WEEKS, "周数上限");
        eq(longest.get(longest.size() - 1).getDate(), LocalDate.of(2026, 1, 31).plusDays(7L * (longest.size() - 1)),
                "最后一次的日期");
        eq(longest.get(1).getDate(), LocalDate.of(2026, 2, 7), "跨月");
        // 所有日期都在黑名单：返回空列表
        LocalDate tue = LocalDate.of(2026, 5, 5);
        booker.addBlackoutDate(tue);
        booker.addBlackoutDate(tue.plusDays(7));
        List<SlotBooker.Booking> none = booker.bookWeekly("A", tue, T1000, T1100, 1, "v", 2);
        eq(none, List.of(), "全在黑名单");
        raises(UOE, () -> none.clear());
        // 冲突的是第 1 次也一样整体失败
        rejected(SlotBooker.Rules.RejectReason.CAPACITY, () -> booker.bookWeekly("A", monday, T0900, T1000, 1, "v", 1));
        eq(booker.listBookings("A", monday).size(), 1, "第 1 次冲突时也不新增");
    }

    static void test_edge_lists_are_snapshots() {
        SlotBooker booker = std();
        String id = booker.book("A", D, T0900, T1000, 1, "u1").getId();
        List<SlotBooker.Booking> snap = booker.listBookings("A", D);
        raises(UOE, () -> snap.add(null));
        raises(UOE, () -> snap.remove(0));
        raises(UOE, () -> snap.clear());
        booker.cancel(id);
        eq(snap.size(), 1, "之前拿到的列表是快照，不随之后的取消而变");
        eq(desc(snap.get(0)), "A 2026-05-06 [09:00, 10:00) x1 u1", "快照内容不变");
        List<SlotBooker.Booking> empty = booker.listBookings("A", D);
        eq(empty, List.of(), "空列表");
        raises(UOE, () -> empty.add(null));
        raises(UOE, () -> empty.clear());
        raises(UOE, () -> empty.remove("x"));
        booker.book("A", D, T0900, T1000, 1, "u1");
        eq(empty.size(), 0, "空列表也是快照");
    }

    // ---------------------------------------------------------------- 补充：重复系列、取消后重订、非整点开放时间

    static void test_basic_weekly_series() {
        SlotBooker booker = new SlotBooker(LocalTime.of(13, 0), LocalTime.of(18, 0), 15);
        booker.addResource("D1", 3);
        LocalDate thu = LocalDate.of(2026, 2, 26);
        List<SlotBooker.Booking> s1 = booker.bookWeekly("D1", thu, LocalTime.of(14, 0), LocalTime.of(14, 45), 1, "dr", 3);
        eq(descs(s1), List.of("D1 2026-02-26 [14:00, 14:45) x1 dr", "D1 2026-03-05 [14:00, 14:45) x1 dr",
                "D1 2026-03-12 [14:00, 14:45) x1 dr"), "跨月的每周重复");
        List<SlotBooker.Booking> s2 = booker.bookWeekly("D1", thu, LocalTime.of(14, 30), LocalTime.of(15, 0), 2, "dr2", 2);
        eq(dates(s2), List.of("2026-02-26", "2026-03-05"), "与第一个系列重叠，但座位够");
        booker.book("D1", thu.plusDays(7), LocalTime.of(14, 0), LocalTime.of(14, 30), 1, "x");
        rejected(SlotBooker.Rules.RejectReason.CAPACITY, () -> booker.bookWeekly("D1", thu.plusDays(7),
                LocalTime.of(14, 0), LocalTime.of(15, 0), 2, "dr3", 1));
        rejected(SlotBooker.Rules.RejectReason.CAPACITY, () -> booker.bookWeekly("D1", thu.plusDays(7),
                LocalTime.of(14, 0), LocalTime.of(15, 0), 1, "dr3", 1));
        eq(booker.cancel(s2.get(1).getId()), true, "取消系列里的第二次");
        List<SlotBooker.Booking> s3 = booker.bookWeekly("D1", thu.plusDays(7), LocalTime.of(14, 0), LocalTime.of(15, 0),
                1, "dr3", 1);
        eq(dates(s3), List.of("2026-03-05"), "只展开一周");
        eq(descs(booker.listBookings("D1", thu.plusDays(7))),
                List.of("D1 2026-03-05 [14:00, 14:45) x1 dr", "D1 2026-03-05 [14:00, 14:30) x1 x",
                        "D1 2026-03-05 [14:00, 15:00) x1 dr3"),
                "同时开始的按创建先后排");
        eq(descs(booker.listBookings("D1", thu)),
                List.of("D1 2026-02-26 [14:00, 14:45) x1 dr", "D1 2026-02-26 [14:30, 15:00) x2 dr2"), "第一周不受影响");
        eq(booker.findFirstAvailable("D1", thu.plusDays(7), LocalTime.of(14, 0), 15, 1), Optional.of(LocalTime.of(14, 30)),
                "03-05 的 14:00~14:30 已满");
        eq(booker.findFirstAvailable("D1", thu.plusDays(7), LocalTime.of(14, 0), 15, 2), Optional.of(LocalTime.of(14, 45)),
                "要 2 座要等到 14:45");
    }

    static void test_edge_cancel_rebook_order_and_find() {
        SlotBooker booker = std();
        String a = booker.book("A", D, T1000, T1030, 1, "a").getId();
        booker.book("A", D, T1000, T1030, 1, "b");
        eq(booker.cancel(a), true, "取消先创建的那条");
        String c = booker.book("A", D, T1000, T1030, 1, "c").getId();
        eq(descs(booker.listBookings("A", D)),
                List.of("A 2026-05-06 [10:00, 10:30) x1 b", "A 2026-05-06 [10:00, 10:30) x1 c"), "重新预约的排在后面");
        rejected(SlotBooker.Rules.RejectReason.CAPACITY, () -> booker.book("A", D, T1000, T1030, 1, "d"));
        eq(booker.findFirstAvailable("A", D, T1000, 30, 1), Optional.of(T1030), "两个座都被占，1 座也要等到 10:30");
        eq(booker.findFirstAvailable("A", D, T1000, 30, 2), Optional.of(T1030), "要 2 座得等到 10:30");
        eq(booker.cancel(c), true, "取消后创建的那条");
        eq(booker.findFirstAvailable("A", D, T1000, 30, 1), Optional.of(T1000), "取消后立刻能查到空位");
        eq(booker.findFirstAvailable("A", D, T1000, 30, 2), Optional.of(T1030), "还剩 b 占着的 1 座");
        eq(booker.cancel(a), false, "已经取消过的再取消返回 false");
        eq(descs(booker.listBookings("A", D)), List.of("A 2026-05-06 [10:00, 10:30) x1 b"), "只剩 b");
    }

    static void test_edge_odd_hours_and_slots() {
        SlotBooker booker = new SlotBooker(LocalTime.of(23, 0), LocalTime.of(23, 56), 7);
        booker.addResource("N", 1);
        booker.book("N", D, LocalTime.of(23, 7), LocalTime.of(23, 14), 1, "a");
        raises(IAE, () -> booker.book("N", D, LocalTime.of(23, 8), LocalTime.of(23, 15), 1, "b"));
        booker.book("N", D, LocalTime.of(23, 49), LocalTime.of(23, 56), 1, "c");
        raises(IAE, () -> booker.book("N", D, LocalTime.of(23, 56), LocalTime.MAX, 1, "d"));
        raises(IAE, () -> booker.book("N", D, LocalTime.of(22, 56), LocalTime.of(23, 0), 1, "d"));
        eq(booker.findFirstAvailable("N", D, LocalTime.of(23, 0), 21, 1), Optional.of(LocalTime.of(23, 14)), "23:14 起有连续 21 分钟");
        eq(booker.findFirstAvailable("N", D, LocalTime.of(23, 8), 21, 1), Optional.of(LocalTime.of(23, 14)), "23:08 起也是 23:14");
        eq(booker.findFirstAvailable("N", D, LocalTime.of(23, 0), 35, 1), Optional.of(LocalTime.of(23, 14)), "23:14~23:49 正好 35 分钟");
        eq(booker.findFirstAvailable("N", D, LocalTime.of(23, 0), 42, 1), Optional.empty(), "没有连续 42 分钟");
        eq(booker.findFirstAvailable("N", D, LocalTime.of(23, 15), 28, 1), Optional.of(LocalTime.of(23, 21)), "23:21~23:49 正好 28 分钟");
        eq(booker.findFirstAvailable("N", D, LocalTime.of(23, 15), 35, 1), Optional.empty(), "23:21 起的 35 分钟会压到最后一个已占的槽");
        eq(booker.findFirstAvailable("N", D, LocalTime.of(23, 0), 7, 1), Optional.of(LocalTime.of(23, 0)), "23:00~23:07 是最后一个空档之前的第一个槽");
        booker.book("N", D.plusYears(5), LocalTime.of(23, 49), LocalTime.of(23, 56), 1, "e");
        eq(booker.findFirstAvailable("N", D.plusDays(1), LocalTime.of(23, 0), 56, 1), Optional.of(LocalTime.of(23, 0)),
                "第二天的同一时段是空的");
        eq(descs(booker.listBookings("N", D.plusYears(5))), List.of("N 2031-05-06 [23:49, 23:56) x1 e"), "很多年以后的日期");
    }

    // ---------------------------------------------------------------- 预约人冲突、改期、跨天查找

    static void test_basic_owner_conflict() {
        SlotBooker booker = std();
        booker.book("A", D, T0900, T1000, 1, "tom");
        rejected(SlotBooker.Rules.RejectReason.OWNER_CONFLICT, () -> booker.book("A", D, T0930, T1030, 1, "tom"));
        rejected(SlotBooker.Rules.RejectReason.OWNER_CONFLICT, () -> booker.book("B", D, T0930, T1030, 1, "tom"));
        rejected(SlotBooker.Rules.RejectReason.OWNER_CONFLICT, () -> booker.book("C", D, T0930, T1000, 3, "tom"));
        booker.book("B", D, T1000, T1100, 1, "tom");
        booker.book("B", D, T1100, T1130, 1, "tom");
        booker.book("A", D, T0900, T1000, 1, "jerry");
        booker.book("B", D.plusDays(1), T0900, T1000, 1, "tom");
        eq(booker.listBookings("B", D).size(), 2, "首尾相接的两条都建上了");
        // 取消之后冲突消失
        String id = booker.book("C", D, T1130, T1200, 1, "tom").getId();
        rejected(SlotBooker.Rules.RejectReason.OWNER_CONFLICT, () -> booker.book("A", D, T1130, T1200, 1, "tom"));
        eq(booker.cancel(id), true, "取消 tom 在 C 上的预约");
        booker.book("A", D, T1130, T1200, 1, "tom");
        // 黑名单排在预约人冲突前面
        booker.addBlackoutDate(D.plusDays(1));
        rejected(SlotBooker.Rules.RejectReason.BLACKOUT, () -> booker.book("A", D.plusDays(1), T0900, T1000, 1, "tom"));
    }

    static void test_basic_reschedule() {
        SlotBooker booker = std();
        String id = booker.book("B", D, T0900, T1000, 1, "tom").getId();
        SlotBooker.Booking moved = booker.reschedule(id, D, T0930, T1030);
        eq(moved.getId(), id, "改期后编号不变");
        eq(desc(moved), "B 2026-05-06 [09:30, 10:30) x1 tom", "改期后的内容");
        eq(descs(booker.listBookings("B", D)), List.of("B 2026-05-06 [09:30, 10:30) x1 tom"), "新旧时段重叠：自己占的座位不算");
        eq(booker.findFirstAvailable("B", D, T0900, 30, 1), Optional.of(T0900), "旧时段空出来了");
        booker.book("B", D, T1030, T1130, 1, "ann");
        rejected(SlotBooker.Rules.RejectReason.CAPACITY, () -> booker.reschedule(id, D, T1000, T1100));
        eq(descs(booker.listBookings("B", D)),
                List.of("B 2026-05-06 [09:30, 10:30) x1 tom", "B 2026-05-06 [10:30, 11:30) x1 ann"), "被拒绝时原预约不变");
        booker.book("A", D, T1130, T1200, 1, "tom");
        rejected(SlotBooker.Rules.RejectReason.OWNER_CONFLICT, () -> booker.reschedule(id, D, T1130, T1200));
        booker.addBlackoutDate(D.plusDays(1));
        rejected(SlotBooker.Rules.RejectReason.BLACKOUT, () -> booker.reschedule(id, D.plusDays(1), T0900, T1000));
        eq(booker.listBookings("B", D.plusDays(1)), List.of(), "被拒绝时不会留下预约");
        SlotBooker.Booking other = booker.reschedule(id, D.plusDays(2), T0900, T1000);
        eq(desc(other), "B 2026-05-08 [09:00, 10:00) x1 tom", "改到别的日期");
        eq(descs(booker.listBookings("B", D)), List.of("B 2026-05-06 [10:30, 11:30) x1 ann"), "原日期上只剩 ann 的");
        eq(descs(booker.listBookings("B", D.plusDays(2))), List.of("B 2026-05-08 [09:00, 10:00) x1 tom"), "新日期上有了它");
        eq(booker.cancel(id), true, "改期后仍可按原编号取消");
        raises(IAE, () -> booker.reschedule(id, D, T0900, T1000));
        raises(IAE, () -> booker.reschedule("no-such", D, T0900, T1000));
        raises(IAE, () -> booker.reschedule(null, D, T0900, T1000));
        raises(IAE, () -> booker.reschedule(" ", D, T0900, T1000));
        // 参数校验与 book 相同；不合法时原预约不变
        String a2 = booker.book("B", D, T1130, T1200, 1, "zed").getId();
        raises(IAE, () -> booker.reschedule(a2, null, T0900, T1000));
        raises(IAE, () -> booker.reschedule(a2, D, null, T1000));
        raises(IAE, () -> booker.reschedule(a2, D, T0900, null));
        raises(IAE, () -> booker.reschedule(a2, D, LocalTime.of(9, 10), T1000));
        raises(IAE, () -> booker.reschedule(a2, D, T1130, LocalTime.of(12, 30)));
        raises(IAE, () -> booker.reschedule(a2, D, T1130, T1130));
        eq(descs(booker.listBookings("B", D)),
                List.of("B 2026-05-06 [10:30, 11:30) x1 ann", "B 2026-05-06 [11:30, 12:00) x1 zed"), "参数不合法时原预约不变");
    }

    static void test_edge_reschedule_keeps_order() {
        SlotBooker booker = std();
        String first = booker.book("A", D, T1000, T1030, 1, "a").getId();
        booker.book("A", D, T0900, T0930, 1, "b");
        booker.reschedule(first, D, T0900, T0930);
        eq(descs(booker.listBookings("A", D)),
                List.of("A 2026-05-06 [09:00, 09:30) x1 a", "A 2026-05-06 [09:00, 09:30) x1 b"), "改期不改变创建先后");
        booker.reschedule(first, D.plusDays(1), T0900, T0930);
        eq(descs(booker.listBookings("A", D)), List.of("A 2026-05-06 [09:00, 09:30) x1 b"), "原日期只剩 b");
        eq(descs(booker.listBookings("A", D.plusDays(1))), List.of("A 2026-05-07 [09:00, 09:30) x1 a"), "改过去的日期上有了它");
    }

    static void test_basic_find_earliest() {
        SlotBooker booker = std();
        eq(booker.findEarliest("B", D, LocalTime.of(10, 31), 30, 1, 1), Optional.of(D.atTime(T1100)), "当天就有：取整规则同 findFirstAvailable");
        booker.book("B", D, T0900, T1200, 1, "u");
        eq(booker.findEarliest("B", D, T0900, 60, 1, 1), Optional.empty(), "只看今天：今天全满");
        eq(booker.findEarliest("B", D, T0900, 60, 1, 2), Optional.of(D.plusDays(1).atTime(T0900)), "第二天从 open 开始找");
        booker.book("B", D.plusDays(1), T0900, T1000, 1, "u");
        booker.addBlackoutDate(D.plusDays(2));
        eq(booker.findEarliest("B", D, T1000, 120, 1, 3), Optional.of(D.plusDays(1).atTime(T1000)), "第二天从 open 找，而不是从 notBefore 找");
        eq(booker.findEarliest("B", D, T0900, 60, 1, 2), Optional.of(D.plusDays(1).atTime(T1000)), "第二天 10:00");
        eq(booker.findEarliest("B", D, T0900, 60, 1, 3), Optional.of(D.plusDays(1).atTime(T1000)), "黑名单日期被跳过");

        SlotBooker b2 = std();
        b2.addBlackoutDate(D);
        b2.addBlackoutDate(D.plusDays(1));
        eq(b2.findEarliest("B", D, T0930, 60, 1, 2), Optional.empty(), "两天都在黑名单");
        eq(b2.findEarliest("B", D, T0930, 60, 1, 3), Optional.of(D.plusDays(2).atTime(T0900)), "第三天从 open 开始");

        SlotBooker b3 = std();
        eq(b3.findEarliest("B", D, LocalTime.of(8, 0), 30, 1, 1), Optional.of(D.atTime(T0900)), "notBefore 早于 open");
        eq(b3.findEarliest("B", D, T1130, 60, 1, 1), Optional.empty(), "当天放不下");
        eq(b3.findEarliest("B", D, T1130, 60, 1, 2), Optional.of(D.plusDays(1).atTime(T0900)), "顺延到第二天");
        eq(b3.findEarliest("B", D, T0900, 60, 1, SlotBooker.Rules.MAX_SEARCH_DAYS), Optional.of(D.atTime(T0900)), "maxDays 取上限");
        eq(b3.findEarliest("B", D, T0900, 240, 1, 5), Optional.empty(), "时长超过开放时长");
        raises(IAE, () -> b3.findEarliest("B", D, T0900, 60, 1, 0));
        raises(IAE, () -> b3.findEarliest("B", D, T0900, 60, 1, SlotBooker.Rules.MAX_SEARCH_DAYS + 1));
        raises(IAE, () -> b3.findEarliest("B", null, T0900, 60, 1, 1));
        raises(IAE, () -> b3.findEarliest("B", D, null, 60, 1, 1));
        raises(IAE, () -> b3.findEarliest("B", D, T0900, 45, 1, 1));
        raises(IAE, () -> b3.findEarliest("B", D, T0900, 60, 2, 1));
        raises(IAE, () -> b3.findEarliest("nope", D, T0900, 60, 1, 1));
    }

    static void test_edge_weekly_owner_conflict() {
        SlotBooker booker = new SlotBooker(T0900, T1200, 30);
        booker.addResource("P", 1);
        booker.addResource("Q", 2);
        LocalDate monday = LocalDate.of(2026, 5, 4);
        booker.book("Q", monday.plusDays(7), T0900, T1000, 1, "sam");
        rejected(SlotBooker.Rules.RejectReason.OWNER_CONFLICT,
                () -> booker.bookWeekly("P", monday, T0900, T1000, 1, "sam", 3));
        eq(booker.listBookings("P", monday).size(), 0, "整体失败：第 1 次也不留下");
        eq(booker.listBookings("P", monday.plusDays(14)).size(), 0, "第 3 次也不留下");
        List<SlotBooker.Booking> ok = booker.bookWeekly("P", monday, T1000, T1100, 1, "sam", 3);
        eq(dates(ok), List.of("2026-05-04", "2026-05-11", "2026-05-18"), "和已有预约不重叠的时段可以");
        rejected(SlotBooker.Rules.RejectReason.OWNER_CONFLICT, () -> booker.book("Q", monday, T0930, T1030, 1, "sam"));
        rejected(SlotBooker.Rules.RejectReason.OWNER_CONFLICT,
                () -> booker.bookWeekly("Q", monday, T0930, T1030, 1, "sam", 1));
    }

    // ---------------------------------------------------------------- 随机对照

    /** 一次随机生成的预约请求：多数形状合法，少数故意不合法。 */
    static final class Req {
        String res;
        String owner;
        LocalDate date;
        LocalTime start;
        LocalTime end;
        int seats;

        String text() {
            return "book(" + res + ", " + date + ", " + start + ", " + end + ", " + seats + ", " + owner + ")";
        }
    }

    static Req randomReq(Random rng) {
        Req q = new Req();
        int r = rng.nextInt(20);
        q.res = r == 0 ? "ghost" : r == 1 ? " " : RES[rng.nextInt(RES.length)];
        q.date = rng.nextInt(50) == 0 ? null : BASE.plusDays(rng.nextInt(6));
        int k = rng.nextInt(EDGES);
        int shape = rng.nextInt(100);
        if (shape < 70) {
            q.start = edge(k);
            q.end = edge(k + 1 + rng.nextInt(4));
        } else if (shape < 80) {
            q.start = edge(k).plusSeconds(1 + rng.nextInt(59));
            q.end = edge(k + 1);
        } else if (shape < 90) {
            q.start = edge(k);
            q.end = q.start.plusMinutes(1 + rng.nextInt(40));
        } else {
            q.start = O.minusMinutes(1 + rng.nextInt(30));
            q.end = q.start.plusMinutes(SLOT * (1 + rng.nextInt(3)));
        }
        int s = rng.nextInt(10);
        q.seats = s < 7 ? 1 + rng.nextInt(3) : s == 7 ? 0 : s == 8 ? SlotBooker.Rules.MAX_SEATS + 1 : -1;
        q.owner = rng.nextInt(25) == 0 ? (rng.nextInt(2) == 0 ? null : "  ") : "u" + rng.nextInt(6);
        return q;
    }

    /** 对照实现只允许抛 Bad / No。 */
    static Throwable runOracle(Op<?> op) {
        try {
            op.run();
            return null;
        } catch (Oracle.Bad | Oracle.No e) {
            return e;
        }
    }

    /** 对照实现 RejectedException.reason 的编码 → 枚举。 */
    static final SlotBooker.Rules.RejectReason[] REASONS = {SlotBooker.Rules.RejectReason.CAPACITY,
        SlotBooker.Rules.RejectReason.BLACKOUT, SlotBooker.Rules.RejectReason.OWNER_CONFLICT};

    /** 两边的「抛异常情况」必须一致：都不抛 / 都抛参数不合法 / 都被拒绝且原因相同。 */
    static void sameOutcome(Throwable real, Throwable oracle, String what) {
        if (real == null || oracle == null) {
            check(real == null && oracle == null, what + "：一边成功一边失败：实现抛 " + real + "，对照抛 " + oracle);
            return;
        }
        if (oracle instanceof Oracle.Bad) {
            check(real instanceof IllegalArgumentException, what + "：应抛 IllegalArgumentException，实际抛 " + real);
        } else {
            check(real instanceof SlotBooker.RejectedException, what + "：应抛 RejectedException，实际抛 " + real);
            eq(((SlotBooker.RejectedException) real).getReason(), REASONS[((Oracle.No) oracle).reason], what + "：拒绝原因");
        }
    }

    /** listBookings / bookWeekly 的结果与对照实现逐条一致：先按编号对应，再比内容。 */
    static void sameList(String what, List<SlotBooker.Booking> real, List<Oracle.B> oracle,
                         Map<String, String> oracleIdOf) {
        eq(real.size(), oracle.size(), what + "：条数");
        for (int i = 0; i < oracle.size(); i++) {
            SlotBooker.Booking g = real.get(i);
            Oracle.B w = oracle.get(i);
            check(g != null && w.id.equals(oracleIdOf.get(g.getId())), what + "：第 " + (i + 1) + " 条的编号对不上");
            eq(desc(g), w.res + " " + w.date + " [" + w.start + ", " + w.end + ") x" + w.seats + " " + w.owner,
                    what + "：第 " + (i + 1) + " 条的内容");
        }
    }

    static void test_edge_random_matches_oracle() {
        SlotBooker booker = new SlotBooker(O, C, SLOT);
        Oracle oracle = new Oracle(O, C, SLOT);
        for (int i = 0; i < RES.length; i++) {
            booker.addResource(RES[i], CAPS[i]);
            oracle.addResource(RES[i], CAPS[i]);
        }
        Random rng = new Random(20261126L);
        List<String> realIds = new ArrayList<>();
        Map<String, String> oracleIdOf = new HashMap<>();
        int booked = 0;
        int invalid = 0;
        int rejected = 0;
        int rescheduled = 0;
        for (int step = 0; step < 1200; step++) {
            int op = rng.nextInt(100);
            if (op < 34) {
                Req q = randomReq(rng);
                Box<SlotBooker.Booking> got = new Box<>();
                Throwable err = run(() -> got.value = booker.book(q.res, q.date, q.start, q.end, q.seats, q.owner));
                Box<String> oid = new Box<>();
                Throwable oerr = runOracle(
                        () -> oid.value = oracle.book(q.res, q.date, q.start, q.end, q.seats, q.owner));
                sameOutcome(err, oerr, "第 " + step + " 步 " + q.text());
                if (err == null) {
                    check(got.value != null, "预约成功必须返回预约对象");
                    check(got.value.getId() != null && !got.value.getId().isEmpty(), "编号不能为空");
                    check(oracleIdOf.put(got.value.getId(), oid.value) == null, "编号不能重复使用：" + got.value.getId());
                    realIds.add(got.value.getId());
                    booked++;
                } else if (oerr instanceof Oracle.Bad) {
                    invalid++;
                } else {
                    rejected++;
                }
            } else if (op < 54) {
                String id = realIds.isEmpty() || rng.nextInt(20) == 0 ? null : realIds.get(rng.nextInt(realIds.size()));
                Box<Boolean> got = new Box<>();
                Throwable err = run(() -> got.value = booker.cancel(id));
                Box<Boolean> want = new Box<>();
                Throwable oerr = runOracle(() -> want.value = oracle.cancel(id == null ? null : oracleIdOf.get(id)));
                sameOutcome(err, oerr, "第 " + step + " 步 cancel(" + id + ")");
                if (err == null) {
                    eq(got.value, want.value, "第 " + step + " 步 cancel(" + id + ") 的返回值");
                }
            } else if (op < 72) {
                String res = rng.nextInt(20) == 0 ? "ghost" : RES[rng.nextInt(RES.length)];
                LocalDate date = rng.nextInt(40) == 0 ? null : BASE.plusDays(rng.nextInt(6));
                LocalTime notBefore = rng.nextInt(10) < 7 ? edge(rng.nextInt(EDGES))
                        : LocalTime.of(7 + rng.nextInt(12), rng.nextInt(60), rng.nextInt(60));
                int duration = rng.nextInt(10) < 8 ? SLOT * (1 + rng.nextInt(8)) : rng.nextInt(240) - 40;
                int seats = rng.nextInt(5) == 0 ? 0 : 1 + rng.nextInt(3);
                Box<Optional<LocalTime>> got = new Box<>();
                Throwable err = run(() -> got.value = booker.findFirstAvailable(res, date, notBefore, duration, seats));
                Box<LocalTime> want = new Box<>();
                Throwable oerr = runOracle(() -> want.value = oracle.find(res, date, notBefore, duration, seats));
                String what = "第 " + step + " 步 find(" + res + ", " + date + ", " + notBefore + ", " + duration + ", "
                        + seats + ")";
                sameOutcome(err, oerr, what);
                if (err == null) {
                    eq(got.value, want.value == null ? Optional.empty() : Optional.of(want.value), what + " 的结果");
                }
            } else if (op < 80) {
                String id = realIds.isEmpty() || rng.nextInt(25) == 0 ? null : realIds.get(rng.nextInt(realIds.size()));
                Req q = randomReq(rng);
                Box<SlotBooker.Booking> got = new Box<>();
                Throwable err = run(() -> got.value = booker.reschedule(id, q.date, q.start, q.end));
                Throwable oerr = runOracle(() -> oracle.reschedule(id == null ? null : oracleIdOf.get(id), q.date, q.start, q.end));
                String what = "第 " + step + " 步 reschedule(" + id + ", " + q.date + ", " + q.start + ", " + q.end + ")";
                sameOutcome(err, oerr, what);
                if (err == null) {
                    rescheduled++;
                    Oracle.B w = oracle.byId(oracleIdOf.get(id));
                    eq(desc(got.value), w.res + " " + w.date + " [" + w.start + ", " + w.end + ") x" + w.seats + " " + w.owner,
                            what + "：改期后的内容");
                    eq(got.value.getId(), id, what + "：改期后编号不变");
                }
            } else if (op < 86) {
                String res = rng.nextInt(20) == 0 ? "ghost" : RES[rng.nextInt(RES.length)];
                LocalDate from = rng.nextInt(40) == 0 ? null : BASE.plusDays(rng.nextInt(4));
                LocalTime notBefore = rng.nextInt(10) < 7 ? edge(rng.nextInt(EDGES)) : LocalTime.of(7, rng.nextInt(60));
                int duration = rng.nextInt(10) < 8 ? SLOT * (1 + rng.nextInt(8)) : rng.nextInt(240) - 40;
                int seats = 1 + rng.nextInt(3);
                int maxDays = rng.nextInt(12) == 0 ? rng.nextInt(4) - 1 : 1 + rng.nextInt(8);
                Box<Optional<LocalDateTime>> got = new Box<>();
                Throwable err = run(
                        () -> got.value = booker.findEarliest(res, from, notBefore, duration, seats, maxDays));
                Box<LocalDateTime> want = new Box<>();
                Throwable oerr = runOracle(
                        () -> want.value = oracle.findEarliest(res, from, notBefore, duration, seats, maxDays));
                String what = "第 " + step + " 步 findEarliest(" + res + ", " + from + ", " + notBefore + ", " + duration + ", "
                        + seats + ", " + maxDays + ")";
                sameOutcome(err, oerr, what);
                if (err == null) {
                    eq(got.value, want.value == null ? Optional.empty() : Optional.of(want.value), what + " 的结果");
                }
            } else if (op < 91) {
                Req q = randomReq(rng);
                q.date = rng.nextInt(25) == 0 ? null : BASE.plusDays(rng.nextInt(4));
                int weeks = rng.nextInt(20) == 0 ? rng.nextInt(4) - 1 : 1 + rng.nextInt(5);
                Box<List<SlotBooker.Booking>> got = new Box<>();
                Throwable err = run(
                        () -> got.value = booker.bookWeekly(q.res, q.date, q.start, q.end, q.seats, q.owner, weeks));
                Box<List<String>> want = new Box<>();
                Throwable oerr = runOracle(
                        () -> want.value = oracle.weekly(q.res, q.date, q.start, q.end, q.seats, q.owner, weeks));
                String what = "第 " + step + " 步 bookWeekly(" + q.text() + ", " + weeks + ")";
                sameOutcome(err, oerr, what);
                if (err == null) {
                    List<Oracle.B> made = new ArrayList<>();
                    for (int i = 0; i < want.value.size(); i++) {
                        made.add(oracle.byId(want.value.get(i)));
                        oracleIdOf.put(got.value.get(i).getId(), want.value.get(i));
                        realIds.add(got.value.get(i).getId());
                    }
                    sameList(what, got.value, made, oracleIdOf);
                    booked += made.size();
                } else if (oerr instanceof Oracle.Bad) {
                    invalid++;
                } else {
                    rejected++;
                }
            } else if (op < 98) {
                String res = rng.nextInt(15) == 0 ? "ghost" : RES[rng.nextInt(RES.length)];
                LocalDate date = rng.nextInt(15) == 0 ? null : BASE.plusDays(rng.nextInt(8) - 1);
                Box<List<SlotBooker.Booking>> got = new Box<>();
                Throwable err = run(() -> got.value = booker.listBookings(res, date));
                Box<List<Oracle.B>> want = new Box<>();
                Throwable oerr = runOracle(() -> want.value = oracle.list(res, date));
                String what = "第 " + step + " 步 listBookings(" + res + ", " + date + ")";
                sameOutcome(err, oerr, what);
                if (err == null) {
                    sameList(what, got.value, want.value, oracleIdOf);
                }
            } else {
                LocalDate date = rng.nextInt(20) == 0 ? null : BASE.plusDays(rng.nextInt(40));
                Box<Boolean> got = new Box<>();
                Throwable err = run(() -> got.value = booker.addBlackoutDate(date));
                Box<Boolean> want = new Box<>();
                Throwable oerr = runOracle(() -> want.value = oracle.addBlackoutDate(date));
                sameOutcome(err, oerr, "第 " + step + " 步 addBlackoutDate(" + date + ")");
                if (err == null) {
                    eq(got.value, want.value, "第 " + step + " 步 addBlackoutDate 的返回值");
                }
            }
            if (step % 5 == 0) {
                for (String res : RES) {
                    for (int day = -1; day <= 34; day++) {
                        LocalDate date = BASE.plusDays(day);
                        sameList("全量对照 " + res + " " + date, booker.listBookings(res, date), oracle.list(res, date),
                                oracleIdOf);
                    }
                }
            }
        }
        check(booked > 60, "随机数据里成功的预约太少了：" + booked);
        check(invalid > 150, "随机数据里参数不合法的请求太少了：" + invalid);
        check(rejected > 20, "随机数据里被拒绝的请求太少了：" + rejected);
        check(rescheduled > 8, "随机数据里改期成功的太少了：" + rescheduled);
        check(invalid > 30, "随机数据里参数不合法的请求太少了：" + invalid);
        check(rejected > 15, "随机数据里被拒绝的请求太少了：" + rejected);
    }

    /** 不变量：列表有序、内容与预约时一致、每个槽位不超容量、有效预约总数守恒。 */
    static void checkInvariants(SlotBooker booker, Map<String, SlotBooker.Booking> known, Map<String, Integer> seqById,
                                int expectedActive, String when) {
        int total = 0;
        List<SlotBooker.Booking> everywhere = new ArrayList<>();
        for (int r = 0; r < RES.length; r++) {
            for (int day = -1; day <= 46; day++) {
                LocalDate date = BASE.plusDays(day);
                List<SlotBooker.Booking> list = booker.listBookings(RES[r], date);
                everywhere.addAll(list);
                int[] used = new int[EDGES - 1];
                int prevStart = -1;
                int prevSeq = -1;
                for (SlotBooker.Booking b : list) {
                    SlotBooker.Booking k = known.get(b.getId());
                    check(k != null, when + "：listBookings 返回了没预约过的编号 " + b.getId());
                    eq(desc(b), desc(k), when + "：返回的预约内容应与预约时一致");
                    check(RES[r].equals(b.getResourceId()) && date.equals(b.getDate()), when + "：资源或日期对不上");
                    int startMin = (int) Duration.between(O, b.getStart()).toMinutes();
                    int endMin = (int) Duration.between(O, b.getEnd()).toMinutes();
                    int seq = seqById.get(b.getId());
                    check(startMin > prevStart || (startMin == prevStart && seq > prevSeq),
                            when + "：应按开始时间升序，开始时间相同的先创建的在前");
                    prevStart = startMin;
                    prevSeq = seq;
                    for (int s = startMin / SLOT; s < endMin / SLOT; s++) {
                        used[s] += b.getSeats();
                    }
                }
                for (int s = 0; s < used.length; s++) {
                    check(used[s] <= CAPS[r],
                            when + "：" + RES[r] + " " + date + " 第 " + s + " 个槽位占了 " + used[s] + " 座，超过容量 "
                                    + CAPS[r]);
                }
                total += list.size();
            }
        }
        eq(total, expectedActive, when + "：有效预约总数应等于「预约成功次数 − 取消成功次数」");
        for (int i = 0; i < everywhere.size(); i++) {
            for (int j = i + 1; j < everywhere.size(); j++) {
                SlotBooker.Booking a = everywhere.get(i);
                SlotBooker.Booking b = everywhere.get(j);
                boolean sameOwner = a.getOwner().equals(b.getOwner()) && a.getDate().equals(b.getDate());
                boolean overlaps = a.getStart().isBefore(b.getEnd()) && b.getStart().isBefore(a.getEnd());
                check(!sameOwner || !overlaps, when + "：同一个人同一天的预约不能重叠：" + desc(a) + " 与 " + desc(b));
            }
        }
    }

    static void test_edge_random_invariants() {
        SlotBooker booker = new SlotBooker(O, C, SLOT);
        for (int i = 0; i < RES.length; i++) {
            booker.addResource(RES[i], CAPS[i]);
        }
        Random rng = new Random(7L);
        Map<String, SlotBooker.Booking> known = new HashMap<>();
        Map<String, Integer> seqById = new HashMap<>();
        List<String> allIds = new ArrayList<>();
        int active = 0;
        int weeklyOk = 0;
        int peak = 0;
        for (int step = 0; step < 2000; step++) {
            int op = rng.nextInt(100);
            if (op < 45) {
                Req q = randomReq(rng);
                Box<SlotBooker.Booking> got = new Box<>();
                Throwable err = run(() -> got.value = booker.book(q.res, q.date, q.start, q.end, q.seats, q.owner));
                if (err == null) {
                    check(got.value != null, "预约成功必须返回预约对象");
                    check(known.put(got.value.getId(), got.value) == null, "编号不能重复：" + got.value.getId());
                    seqById.put(got.value.getId(), allIds.size());
                    allIds.add(got.value.getId());
                    active++;
                }
            } else if (op < 68) {
                String id = allIds.isEmpty() ? null : allIds.get(rng.nextInt(allIds.size()));
                Box<Boolean> got = new Box<>();
                Throwable err = run(() -> got.value = booker.cancel(id));
                if (err == null && got.value) {
                    active--;
                }
            } else if (op < 78) {
                String id = allIds.isEmpty() ? null : allIds.get(rng.nextInt(allIds.size()));
                Req q = randomReq(rng);
                Box<SlotBooker.Booking> got = new Box<>();
                Throwable err = run(() -> got.value = booker.reschedule(id, q.date, q.start, q.end));
                if (err == null) {
                    known.put(got.value.getId(), got.value);
                }
            } else if (op < 83) {
                Req q = randomReq(rng);
                q.date = rng.nextInt(20) == 0 ? null : BASE.plusDays(rng.nextInt(15));
                int weeks = rng.nextInt(20) == 0 ? 0 : 1 + rng.nextInt(5);
                Box<List<SlotBooker.Booking>> got = new Box<>();
                Throwable err = run(
                        () -> got.value = booker.bookWeekly(q.res, q.date, q.start, q.end, q.seats, q.owner, weeks));
                if (err == null) {
                    for (SlotBooker.Booking b : got.value) {
                        check(known.put(b.getId(), b) == null, "编号不能重复：" + b.getId());
                        seqById.put(b.getId(), allIds.size());
                        allIds.add(b.getId());
                    }
                    active += got.value.size();
                    weeklyOk++;
                }
            } else if (op < 90) {
                booker.addBlackoutDate(BASE.plusDays(rng.nextInt(46) - 1));
            } else {
                run(() -> booker.findFirstAvailable(RES[rng.nextInt(RES.length)], BASE.plusDays(rng.nextInt(40)),
                        edge(rng.nextInt(EDGES)), SLOT * (1 + rng.nextInt(6)), 1 + rng.nextInt(3)));
            }
            peak = Math.max(peak, active);
            if (step % 5 == 0) {
                checkInvariants(booker, known, seqById, active, "第 " + step + " 步后");
            }
        }
        checkInvariants(booker, known, seqById, active, "结束后");
        check(peak > 20, "过程中应一度有较多有效预约：" + peak);
        check(weeklyOk > 10, "成功的每周重复预约太少了：" + weeklyOk);
    }

    // ---------------------------------------------------------------- 性能

    /** 测试自己按占用表找最早的空位：返回起点的槽位下标，找不到返回 -1。 */
    static int expectedFirst(int[] used, int offset, int notBeforeSlot, int count, int seats, int capacity) {
        for (int t = Math.max(0, notBeforeSlot); t + count <= 28; t++) {
            boolean ok = true;
            for (int s = t; ok && s < t + count; s++) {
                ok = used[offset + s] + seats <= capacity;
            }
            if (ok) {
                return t;
            }
        }
        return -1;
    }

    /** 6 万次预约 + 6 万次取消 + 16 万次查询（40 个资源 × 250 天）；期望值来自测试自己记的占用表。 */
    static void test_perf_large_booking_book() {
        final int slot = 30;
        final int perDay = 28;
        final int resources = 40;
        final int days = 250;
        final int cells = resources * days;
        LocalTime open = LocalTime.of(8, 0);
        SlotBooker booker = new SlotBooker(open, LocalTime.of(22, 0), slot);
        for (int r = 0; r < resources; r++) {
            booker.addResource("room-" + r, 2);
        }
        LocalDate base = LocalDate.of(2026, 1, 1);
        String[] ids = new String[cells * 6];
        int[] used = new int[cells * perDay];
        for (int cell = 0; cell < cells; cell++) {
            int r = cell / days;
            int day = cell % days;
            LocalDate date = base.plusDays(day);
            for (int k = 0; k < 6; k++) {
                int at = k * 4 + (r + day) % 4;
                SlotBooker.Booking b = booker.book("room-" + r, date, open.plusMinutes((long) at * slot),
                        open.plusMinutes((long) (at + 2) * slot), 1, "u" + (cell * 6 + k));
                ids[cell * 6 + k] = b.getId();
                used[cell * perDay + at]++;
                used[cell * perDay + at + 1]++;
            }
        }
        long checksum = 0;
        int[] notBeforeSlots = {0, 1, 2, 5, 9, 14, 23, 26};
        int[] durations = {30, 60, 90, 120, 240};
        for (int round = 0; round < 2; round++) {
            if (round == 1) {
                for (int cell = 0; cell < cells; cell++) {
                    for (int k = 1; k < 6; k += 2) {
                        int at = k * 4 + (cell / days + cell % days) % 4;
                        eq(booker.cancel(ids[cell * 6 + k]), true, "取消已有的预约应返回 true");
                        used[cell * perDay + at]--;
                        used[cell * perDay + at + 1]--;
                    }
                }
            }
            for (int cell = 0; cell < cells; cell++) {
                int r = cell / days;
                int day = cell % days;
                for (int q = 0; q < notBeforeSlots.length; q++) {
                    int from = (notBeforeSlots[q] + r + day) % perDay;
                    int duration = durations[(q + day) % durations.length];
                    int seats = 1 + q % 2;
                    int want = expectedFirst(used, cell * perDay, from, duration / slot, seats, 2);
                    Optional<LocalTime> got = booker.findFirstAvailable("room-" + r, base.plusDays(day),
                            open.plusMinutes((long) from * slot), duration, seats);
                    eq(got, want < 0 ? Optional.empty() : Optional.of(open.plusMinutes((long) want * slot)),
                            "第 " + round + " 轮，room-" + r + " 第 " + day + " 天，从第 " + from + " 个槽位起找 " + duration
                                    + " 分钟、" + seats + " 座");
                    checksum += want;
                }
            }
        }
        check(checksum > 0, "校验和");
    }
}
