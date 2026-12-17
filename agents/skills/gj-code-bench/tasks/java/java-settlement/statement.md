# 结算工具类 `Settlement`

实现一个结算相关的工具类 `Settlement`（`public final class Settlement`，单文件、默认包）：三个静态方法 + 一个嵌套类 `Segment`。起始代码里给出了全部签名和 Javadoc，**签名不能改**。

## 1. 按权重分摊：`long[] splitByWeights(long total, long[] weights)`

把总额 `total`（单位：分）按权重比例拆成 `weights.length` 份，返回每一份的金额（分）。

- 参数不合法时抛 `IllegalArgumentException`：`weights` 为 `null` 或长度为 0；`total < 0`；任一权重 `< 0`。
- 设权重和为 `W`。第 `i` 份的**基础值** = `⌊ total × weights[i] / W ⌋`（向下取整，必须精确，不能有浮点误差，也不能溢出）。
- 余数 `R = total − Σ基础值`（`0 ≤ R < 份数`）。把余数逐份加 1：先给权重最大的份加，权重相同则下标小的先加，直到余数用完。
- `W == 0`（权重全是 0）时视为等权：每份权重都按 1 计算。
- 返回的数组长度等于 `weights.length`，每一份都 ≥ 0，合计恰好等于 `total`。
- 取值范围：`0 ≤ total ≤ 10^10`；`1 ≤ weights.length ≤ 5000`；`0 ≤ weights[i] ≤ 10^9`。**注意 `total × weights[i]` 会超出 `long` 的表示范围。**

| `total` | `weights` | 结果 |
|---|---|---|
| 100 | [1, 1, 1] | [34, 33, 33] |
| 100 | [5, 3, 2] | [50, 30, 20] |
| 10 | [0, 0] | [5, 5] |
| 7 | [0, 1, 0] | [0, 7, 0] |
| 10 | [3, 1, 1, 1] | [6, 2, 1, 1] |
| 5 | [1, 2, 1] | [1, 3, 1] |

## 2. 价税分离：`BigDecimal excludeTax(BigDecimal taxInclusive, BigDecimal rate)`

已知含税金额和税率（`0.13` 表示 13%），返回**不含税金额** = 含税金额 ÷ (1 + rate)。

- 结果四舍五入（`RoundingMode.HALF_UP`）保留 2 位小数；返回的 `BigDecimal` 的 `scale()` 必须是 2。
- 参数不合法时抛 `IllegalArgumentException`：任一参数为 `null`；`taxInclusive < 0`；`rate < 0` 或 `rate > 1`。
- 必须精确计算，不能经过 `double` / `float`：金额最多可有 14 位整数、2 位小数（例如 `99999999999999.99`），舍入到分的结果不能有偏差。

| 含税金额 | 税率 | 不含税金额 |
|---|---|---|
| 100.00 | 0.13 | 88.50 |
| 1.13 | 0.13 | 1.00 |
| 1.125 | 0 | 1.13 |
| 0 | 0.06 | 0.00 |
| 113 | 0 | 113.00 |

## 3. 按自然月切段：`List<Segment> splitByMonth(LocalDate start, LocalDate end)`

把闭区间 `[start, end]` 按自然月切成若干段，返回按时间升序的列表；相邻两段首尾相接、不重叠，合起来恰好是原区间。

- 参数不合法时抛 `IllegalArgumentException`：任一参数为 `null`，或 `end` 早于 `start`。
- 每一段要么是一个完整的自然月，要么是首、尾两个不满月的片段。

| 区间 | 结果（每段 起 ~ 止，天数） |
|---|---|
| 2024-02-01 ~ 2024-02-29 | [2024-02-01 ~ 2024-02-29，29 天] |
| 2024-02-10 ~ 2024-03-05 | [2024-02-10 ~ 2024-02-29，20 天]，[2024-03-01 ~ 2024-03-05，5 天] |
| 2024-12-15 ~ 2025-01-20 | [2024-12-15 ~ 2024-12-31，17 天]，[2025-01-01 ~ 2025-01-20，20 天] |
| 2026-05-05 ~ 2026-05-05 | [2026-05-05 ~ 2026-05-05，1 天] |

## 4. 嵌套类 `Segment`

```java
public static final class Segment {
    public Segment(LocalDate start, LocalDate end)
    public LocalDate getStart()
    public LocalDate getEnd()
    public int getDays()      // 含首尾两天的天数
}
```

放在 `Settlement` 里，作为静态嵌套类。

## 要求

- 不允许读写文件、访问网络、调用外部进程。
- 不要留调试输出、被注释掉的废代码、未使用的导入；代码应能干净地通过 `javac -Xlint:all` 的编译。
