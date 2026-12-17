# 时段预约 `SlotBooker`（号源 / 会议室）

实现一个纯内存的时段预约簿 `SlotBooker`（`public class SlotBooker`，单文件、默认包）：会议室、医生号源这类「资源」按天开放，用户预约其中一段连续时间，系统保证同一资源在同一时刻被占用的座位数不超过容量，并且同一个人同一时间只能有一个预约。

起始代码给出了全部方法签名，以及三个已经写好的嵌套类：`Rules`（常量 + 枚举）、`Booking`（一次预约，不可变）、`RejectedException`。**签名和这三个嵌套类不能改**（可以另加私有的辅助方法、常量、内部类）。不需要考虑并发。

## 模型

- 一个 `SlotBooker` 管理若干**资源**（用 `resourceId` 区分），每个资源有固定的**座位数**（容量）。
- 每天的开放时间都是 `[open, close)`。从 `open` 起、每 `slotMinutes` 分钟为一个**槽位**；**槽位边界**指 `open`、`open + slotMinutes`、`open + 2 × slotMinutes` …… 这些时刻（`close` 也是边界）。时刻是否落在边界上按 `LocalTime` 的完整值判断：带秒或纳秒的时刻（如 `09:00:30`）不在边界上。
- 一次预约占用某资源在某一天（`date`）的 `[start, end)`，占 `seats` 个座位，归属预约人 `owner`。时间区间一律**左闭右开**：`[09:00, 10:00)` 和 `[10:00, 11:00)` 不重叠（首尾相接是允许的），和 `[09:59, 10:59)` 重叠。
- **容量按槽位逐个判断**：同一资源、同一天，任何一个槽位上所有有效预约的座位数之和都不能超过容量。不同资源之间、不同日期之间互不影响。
- **预约人不能分身**：同一个 `owner` 在同一天的有效预约在时间上不能重叠，哪怕是在不同的资源上。
- 下文说「抛 `IllegalArgumentException`」（简称 IAE）指 `java.lang.IllegalArgumentException`；「被拒绝」指抛 `SlotBooker.RejectedException`，原因用 `getReason()` 取。**参数不合法一律优先**：只要参数不合法就抛 IAE，即使这个日期同时在黑名单里。
- 任何抛了异常的调用都不能留下痕迹（不占座位）。

## 1. 构造方法 `SlotBooker(LocalTime open, LocalTime close, int slotMinutes)`

抛 IAE 的情况：任一参数为 `null`；`open` 或 `close` 不是整分钟（秒或纳秒不为 0）；`open` 不早于 `close`（相等或倒挂）；`slotMinutes < Rules.MIN_SLOT_MINUTES`；`open` 到 `close` 的分钟数不是 `slotMinutes` 的整数倍。

## 2. `void addResource(String resourceId, int seats)`

注册一个容量为 `seats` 的资源。抛 IAE：`resourceId` 为 `null` 或空白串（`String.isBlank()`）；`seats < 1` 或 `seats > Rules.MAX_SEATS`；`resourceId` 已经注册过。

## 3. `boolean addBlackoutDate(LocalDate date)`

把 `date` 加入黑名单（不可预约的日期，对所有资源生效）。`date` 为 `null` 抛 IAE。返回 `true` 表示这次新加入，`false` 表示它原本就在黑名单里。加入黑名单**不影响已有的预约**（不会取消它们，已占的座位也不会释放）。

## 4. `Booking book(String resourceId, LocalDate date, LocalTime start, LocalTime end, int seats, String owner)`

1. 参数不合法，抛 IAE：
   - `resourceId` 为 `null`、空白或没有注册过；`date`、`start`、`end` 为 `null`；`owner` 为 `null` 或空白；
   - `seats < 1`，或 `seats` 超过该资源的容量；
   - `start` 不早于 `end`（相等或倒挂）；
   - `start` 早于 `open`，或 `end` 晚于 `close`；
   - `start` 或 `end` 不在槽位边界上。
2. 参数合法之后，**按下面的顺序**判断，命中即抛 `RejectedException`：
   - `date` 在黑名单里：`getReason()` 为 `Rules.RejectReason.BLACKOUT`；
   - 容量不够（见「模型」）：`Rules.RejectReason.CAPACITY`；
   - `owner` 在 `date` 这天已经有时间重叠的有效预约（任何资源）：`Rules.RejectReason.OWNER_CONFLICT`。
3. 都没命中才预约成功：返回新建的 `Booking`，各字段与入参一致。`getId()` 返回的编号非空、在整个 `SlotBooker` 里唯一，预约被取消后这个编号也不会再分配给别的预约（编号的格式不限）。

## 5. `boolean cancel(String bookingId)`

`bookingId` 为 `null` 抛 IAE。返回 `true` 表示取消成功：`bookingId` 对应一个有效预约，它从此不再占用座位、也不会再出现在 `listBookings` 里。返回 `false` 表示没有这个编号，或者它对应的预约早已取消。不抛「找不到」的异常。

## 6. `Optional<LocalTime> findFirstAvailable(String resourceId, LocalDate date, LocalTime notBefore, int durationMinutes, int seats)`

在 `date` 这一天、该资源上，找**最早的**一个起点 `t`，使得 `[t, t + durationMinutes 分钟)` 放得下 `seats` 个座位。`t` 必须是槽位边界、不早于 `notBefore`，整个区间落在 `[open, close)` 内，并且区间内每个槽位都放得下。

1. 参数不合法，抛 IAE：`resourceId` 为 `null`、空白或没有注册过；`date` 或 `notBefore` 为 `null`；`durationMinutes <= 0` 或不是 `slotMinutes` 的整数倍；`seats < 1` 或超过该资源的容量。
2. `date` 在黑名单里：返回 `Optional.empty()`。
3. `notBefore` 早于或等于 `open` 时从 `open` 开始找；`notBefore` 不在边界上时，从它**之后**的第一个边界开始找；`notBefore` 正好在边界上时，它自己就可以当起点。
4. 找不到就返回 `Optional.empty()`，包括：`durationMinutes` 比整段开放时间还长；`notBefore` 已经到了 `close` 或更晚。

## 7. `List<Booking> listBookings(String resourceId, LocalDate date)`

返回该资源在 `date` 这一天的**全部有效预约**（不含已取消的），按 `start` 升序；`start` 相同的，先创建的排在前面（改期不改变创建先后）。没有预约时返回空列表。

返回的列表是**不可修改的快照**：对它调用 `add` / `set` / `remove` / `clear` 这类修改方法会抛 `UnsupportedOperationException`；之后新增或取消预约不会改变已经拿到的列表。

抛 IAE：`resourceId` 为 `null`、空白或没有注册过；`date` 为 `null`。

## 8. `List<Booking> bookWeekly(String resourceId, LocalDate firstDate, LocalTime start, LocalTime end, int seats, String owner, int weeks)`

每周重复预约：从 `firstDate` 起、每隔 7 天一次、共 `weeks` 次，每次都在 `[start, end)` 占 `seats` 个座位。返回新建的预约，按日期升序排列；返回的列表同样不可修改。

1. 参数校验与 `book` 相同（`date` 换成 `firstDate`），另外 `weeks < 1` 或 `weeks > Rules.MAX_WEEKS` 也抛 IAE。
2. 落在黑名单里的日期**直接跳过**：不预约，也不算失败。
3. 剩下的每一次都要过一遍 `book` 的三道业务检查，并且要么**全部成功**，要么**一条都不建**：按日期先后看第一个放不下的那次，抛 `RejectedException`，原因是它的原因（`CAPACITY` 或 `OWNER_CONFLICT`）；这次调用不能留下任何预约，包括日期靠前、本来能成功的那几次。
4. 所有日期都在黑名单里时返回空列表。

## 9. `Booking reschedule(String bookingId, LocalDate newDate, LocalTime newStart, LocalTime newEnd)`

把 `bookingId` 对应的有效预约改到 `newDate` 的 `[newStart, newEnd)`。座位数、资源、`owner` 都取自原预约，不能改。

1. 抛 IAE：`bookingId` 为 `null` 或空白；编号不存在，或者它对应的预约已经取消；`newDate`、`newStart`、`newEnd` 为 `null`；其余校验与 `book` 相同（起止相等或倒挂、超出开放时间、不在槽位边界上）。
2. 业务检查与 `book` 相同、顺序也相同（黑名单 → 座位 → 预约人冲突），但**这条预约自己原来占的座位不算**：新旧时段重叠时也能改。被拒绝时抛 `RejectedException`，原预约保持不变，仍占着原来的时段。
3. 成功：原时段空出来，预约改占新时段；编号不变。返回改期后的 `Booking`。之后用原编号 `cancel` 取消的就是这个改期后的预约。

## 10. `Optional<LocalDateTime> findEarliest(String resourceId, LocalDate fromDate, LocalTime notBefore, int durationMinutes, int seats, int maxDays)`

从 `fromDate` 当天起、连续看 `maxDays` 个自然日，返回最早的可用起点的日期和时刻；找不到返回 `Optional.empty()`。

1. 抛 IAE：参数校验与 `findFirstAvailable` 相同（`date` 换成 `fromDate`），另外 `maxDays < 1` 或 `maxDays > Rules.MAX_SEARCH_DAYS` 也抛 IAE。
2. 第一天（`fromDate`）从 `notBefore` 开始找，取整规则与 `findFirstAvailable` 相同；之后的每一天从 `open` 开始找。
3. 黑名单日期直接跳过。

## 示例

除特别说明外都用下面这个预约簿（`d` = 2026-05-06，`d2` = 2026-05-07）：

```java
SlotBooker booker = new SlotBooker(LocalTime.of(9, 0), LocalTime.of(12, 0), 30);   // 每天 09:00 ~ 12:00，槽位 30 分钟
booker.addResource("A", 2);
booker.addResource("B", 1);
booker.addResource("C", 3);
```

**预约与取消**（按顺序执行）

| 调用 | 结果 |
|---|---|
| `book("B", d, 09:00, 10:00, 1, "u1")` | 成功 |
| `book("B", d, 10:00, 11:00, 1, "u1")` | 成功（与上一条首尾相接） |
| `book("B", d, 10:00, 11:00, 1, "u2")` | 抛 `RejectedException`，`getReason()` = `CAPACITY` |
| `book("B", d, 11:00, 11:30, 2, "u2")` | 抛 `IllegalArgumentException`（座位数超过容量 1） |
| `book("A", d, 09:00, 10:00, 2, "u3")` | 成功 |
| `book("A", d, 09:30, 10:30, 1, "u4")` | 抛 `RejectedException`，`CAPACITY`（09:30 ~ 10:00 已满） |
| `book("A", d, 10:00, 10:30, 1, "u4")` | 成功 |
| `book("A", d, 10:15, 10:45, 1, "u4")` | 抛 `IllegalArgumentException`（不在槽位边界上） |
| `book("A", d, 11:30, 12:30, 1, "u4")` | 抛 `IllegalArgumentException`（超出开放时间） |
| `listBookings("A", d)` | 2 条：`09:00 ~ 10:00` 占 2 座（u3）、`10:00 ~ 10:30` 占 1 座（u4） |
| `cancel(第 5 行返回的预约的编号)` | `true` |
| 再 `cancel` 同一个编号 | `false` |
| `book("A", d, 09:00, 10:00, 2, "u4")` | 成功（座位已经释放） |

**找最早可用时段**（换一个新的预约簿，先 `book("B", d, 09:30, 10:30, 1, "u1")`）

| 调用 | 结果 |
|---|---|
| `findFirstAvailable("B", d, 09:00, 30, 1)` | `Optional[09:00]` |
| `findFirstAvailable("B", d, 09:00, 60, 1)` | `Optional[10:30]` |
| `findFirstAvailable("B", d, 10:00, 30, 1)` | `Optional[10:30]` |
| `findFirstAvailable("B", d, 10:31, 30, 1)` | `Optional[11:00]` |
| `findFirstAvailable("B", d, 11:30, 60, 1)` | `Optional.empty()`（只剩 30 分钟） |

**跨天查找**（换一个新的预约簿）

| 调用 | 结果 |
|---|---|
| `findEarliest("B", d, 10:31, 30, 1, 1)` | `Optional[2026-05-06T11:00]` |
| `book("B", d, 09:00, 12:00, 1, "u1")` 之后，`findEarliest("B", d, 09:00, 60, 1, 1)` | `Optional.empty()`（只看今天，今天全满） |
| `findEarliest("B", d, 09:00, 60, 1, 2)` | `Optional[2026-05-07T09:00]`（第二天从 `open` 开始找） |

**黑名单**（换一个新的预约簿）

| 调用 | 结果 |
|---|---|
| `addBlackoutDate(d2)` | `true` |
| `addBlackoutDate(d2)` | `false` |
| `book("B", d2, 09:00, 10:00, 1, "u1")` | 抛 `RejectedException`，`getReason()` = `BLACKOUT` |
| `findFirstAvailable("B", d2, 09:00, 60, 1)` | `Optional.empty()` |
| `book("B", d, 09:00, 09:30, 1, "u1")` | 成功（黑名单只影响 `d2`） |

**预约人不能分身**（换一个新的预约簿，按顺序执行）

| 调用 | 结果 |
|---|---|
| `book("A", d, 09:00, 10:00, 1, "tom")` | 成功 |
| `book("A", d, 09:30, 10:30, 1, "tom")` | 抛 `RejectedException`，`OWNER_CONFLICT`（座位够，但同一人同一时段不能订两次） |
| `book("B", d, 09:30, 10:30, 1, "tom")` | 抛 `RejectedException`，`OWNER_CONFLICT`（换一个资源也不行） |
| `book("B", d, 10:00, 11:00, 1, "tom")` | 成功（与已有预约首尾相接） |
| `book("A", d, 09:00, 10:00, 1, "jerry")` | 成功（别人不受影响） |

**改期**（换一个新的预约簿，按顺序执行）

| 调用 | 结果 |
|---|---|
| `id = book("B", d, 09:00, 10:00, 1, "tom")` 的编号 | |
| `reschedule(id, d, 09:30, 10:30)` | 成功：编号还是 `id`，现在占 09:30 ~ 10:30（新旧时段重叠也没关系） |
| `book("B", d, 10:30, 11:30, 1, "ann")` | 成功 |
| `reschedule(id, d, 10:00, 11:00)` | 抛 `RejectedException`，`CAPACITY`；tom 的预约仍在 09:30 ~ 10:30 |
| `book("A", d, 11:30, 12:00, 1, "tom")` | 成功 |
| `reschedule(id, d, 11:30, 12:00)` | 抛 `RejectedException`，`OWNER_CONFLICT`（tom 这个时段在 A 上已有预约） |
| `addBlackoutDate(d2)` 之后，`reschedule(id, d2, 09:00, 10:00)` | 抛 `RejectedException`，`BLACKOUT` |
| `reschedule(id, 2026-05-08, 09:00, 10:00)` | 成功：改到 05-08；`listBookings("B", d)` 里只剩 ann 那一条 |

**每周重复**（换一个预约簿）

```java
SlotBooker weekly = new SlotBooker(LocalTime.of(9, 0), LocalTime.of(12, 0), 60);   // 每天 09:00 ~ 12:00，槽位 60 分钟
weekly.addResource("W", 1);
weekly.addBlackoutDate(LocalDate.of(2026, 5, 11));
```

| 调用 | 结果 |
|---|---|
| `bookWeekly("W", 2026-05-04, 09:00, 10:00, 1, "u9", 4)` | 返回 3 条预约，日期依次是 2026-05-04、2026-05-18、2026-05-25（05-11 在黑名单里，被跳过） |
| `book("W", 2026-05-12, 09:00, 10:00, 1, "boss")` | 成功 |
| `bookWeekly("W", 2026-05-05, 09:00, 10:00, 1, "u9", 3)` | 抛 `RejectedException`，`CAPACITY`（05-12 那一次与 boss 的预约冲突），并且 05-05 上不会留下任何预约 |

## 性能要求

评测有一个性能用例：40 个资源 × 250 天，共 6 万次预约、3 万次取消、16 万次 `findFirstAvailable`，上限 20 秒。按「资源 + 日期」组织数据（例如每个资源每一天记一张各槽位占用座位数的表）的写法不到 1 秒；每次操作都把整本预约簿扫一遍的写法会超时。

## 要求

- 不允许读写文件、访问网络、调用外部进程。
- 不要留调试输出、被注释掉的废代码、未使用的导入；代码应能干净地通过 `javac -Xlint:all` 的编译。
