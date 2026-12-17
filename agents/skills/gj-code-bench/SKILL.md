---
name: gj-code-bench
description: Benchmark and rank the coding ability of the models available on the company relay (new-api), quality first — each model writes code for a real task, hidden unit tests run in a local sandbox; covers Python/Java algorithms, spec implementation, debugging, refactoring and code review, with thinking on and time not scored. Use when the user asks to 代码能力排名/哪个模型写代码好/给模型立标/模型代码能力 bench/新模型上线要不要换主力编程模型/coding benchmark, or when the relay's model list changes and the coding ranking needs re-measuring.
---

# gj-code-bench — 中转模型「代码能力」立标

给公司中转上可用的模型出一套真实的编码题，拿回代码在本机受限环境里跑**隐藏用例**，按通过率排名。**质量优先**：模型的思考打开、输出上限给足、不限回答时间；耗时只列出来，不参与排名。

## 最新排名（2026-11-26 首次立标）

（出分后填入；表格由 `bench.py report` 生成。）

## 测什么

| 题型 | 考什么 | 判分 |
|---|---|---|
| 算法 `algo` | 按题面实现函数，含边界与性能用例 | 隐藏用例通过率 |
| 规格实现 `spec` | 按 Javadoc / docstring 式的规格实现工具类或函数，规则多、有坑（溢出、精度、舍入、闰年、并发） | 隐藏用例通过率 |
| 修 Bug `debug` | 给一段带缺陷的代码和一部分可见测试，修到全部通过 | 隐藏用例（含只对隐藏用例暴露的缺陷和回归用例）通过率 |
| 重构 `refactor` | 行为不变的前提下消除坏味道 | 回归用例 + 结构规则（方法长度、嵌套深度、圈复杂度、重复块、魔数…）通过率 |
| 审查 `review` | 在带行号的代码里找出所有埋好的缺陷 | F1（定位对 + 说对才算找到） |

Python 与 Java 各占一半左右，业务背景贴近电商 / 医疗后端的日常：金额分摊、价税分离、日期区间、预约冲突、对账解析、缓存与限流。

## 怎么打分

- **代码题**：综合 = 90% × 隐藏用例通过率 + 10% × 规范分。规范分查的是通用红线（未使用的导入、裸 except / 空 catch、函数里的调试输出、`== None`、可变默认参数、编译警告、过长 / 过深 / 过复杂的方法、重复代码块），每中一条扣 10%。
- **审查题**：综合 = F1 = 2 × 找到的缺陷数 ÷（缺陷总数 + 报告项数）。漏报、误报、重复上报都会拉低。
- **排名**按「每题每轮综合分」的均值；同时列出用例通过率、规范分、全过率、各题型分项、失败次数（调用失败 / 截断 / 格式或编译问题）、平均耗时。
- 代码根本没跑起来（语法错、编译错、用了被禁止的 API、没交代码、导入即抛异常）综合记 0。

## 怎么跑

```bash
B=~/.claude/skills/gj-code-bench/bench.py
python $B list                                        # 列出题目
python $B selftest                                    # 沙箱 + 判分器自检，不调模型
python $B calibrate                                   # 参考答案必须满分、错误答案必须扣分，不调模型
python $B debug <题号> [--file 回答文件]               # 逐用例看某份回答的结果
python $B run --rounds 3 --tag v1                     # 全部模型 × 全部题 × 3 轮；中断后重跑同一命令会自动补测
python $B report --tag v1                             # 排名表 + 逐题矩阵
python $B rescore --tag v1                            # 判分规则改了之后，用已保存的回答重新判分，不调模型
```

- 结果在 `%TEMP%\ai\<日期>\gj-code-bench\results-<tag>.jsonl`，每行一条（模型 × 题 × 轮），含原始回答 `text`，所以判分规则可以事后重算。
- 模型的回答、抽出的代码、逐用例结果都在 `runs/<模型>/<题>_r<轮>/` 下。
- 全量跑很慢：模型开着思考，一题常要 3~15 分钟。**后台单条命令有 2 小时上限**，所以用 `--minutes 110` 让它到点自己收工，再重复执行同一条命令接着补：
  `python $B run --rounds 3 --minutes 110 --tag v1`
- 按「轮 → 模型 → 题」的顺序排队，并且按厂商分三条队列（kimi 2 个线程、glm 6 个、minimax 4 个），第一轮全部跑完才开始第二轮；kimi 不会挡住别家。
- 只跑一部分：`--models kimi-k3,glm-5.4 --tasks py-checkin-streak,java-settlement`。
- 凭证自动读 `~/.claude/settings.json` 的 `ANTHROPIC_BASE_URL` / `ANTHROPIC_AUTH_TOKEN`，走 `/v1/messages`（Claude Code 用的那条路）并显式打开 `thinking`。`minimax-m3` 在这条路上默认不思考，必须显式打开。
- 输出上限 `MAX_TOKENS = 131072`：10 个模型都能接受，glm 系再大就被 400 拒；长规格题开着思考能烧掉 6 万以上 token，给小了会把答案截断。

## 题目格式（出题规范）

### 目录

```
tasks/py/<题号>/      task.json  statement.md  starter.py  [visible_tests.py]  tests.py  reference.py  mutants/*.py
tasks/java/<题号>/    task.json  statement.md  starter.java [visible_tests.java] Tests.java reference.java mutants/*.java
tasks/review/<题号>/  task.json  statement.md  draft.java|py  keys.json  →（tools/gen_review.py 生成）→  code.java|py  bugs.json
```

`task.json`：`title`、`kind`（algo / spec / debug / refactor / review）、`difficulty`、`about`（出题备注：考什么、坑在哪）；Java 题另有 `file_name`、`class_name`；重构题另有 `rules`；修 Bug / 重构题另有 `visible_tests: {"file": "...", "note": "这些用例目前有 3 个失败"}`；审查题另有 `lang`。

### 题面 `statement.md`

- 中文，自包含：函数 / 类签名、入参取值范围、返回值的**精确类型和结构**、异常行为、约束（复杂度、只能用标准库 / JDK）。
- 示例表里的每个值都必须是**跑出来的**，不能手算——手算错过两次（价税分离、补签天数）。
- 示例不必覆盖所有边界；隐藏用例不能考题面没写的行为。
- Python 题返回值按严格类型比较（`1` 不等于 `1.0` 或 `True`，`list` 不等于 `tuple`），题面要写清是哪种。
- Java 题：Java 17 语法、单文件、默认包、文件名 = 公共类名、只能用 JDK 自带的类；起始代码里的签名不能改。
- 运行环境（版本、超时、内存上限、禁止读写文件 / 网络 / 外部进程）由评测器自动加在题面前面，题面不用重复。

### 隐藏用例 `tests.py` / `Tests.java`

- Python：`from harness import check, eq, raises, close`；用例是名字以 `test_basic_` / `test_edge_` / `test_perf_` 开头的函数，在函数里引用 `solution`；`eq(实际, 期望, "一句话说明")`。
- Java：`public class Tests extends Checks`，用例是 `static void test_basic_xxx()` 这类静态方法，用 `eq` / `check` / `raises(XxxException.class, () -> ...)`；不依赖 JUnit；要能干净通过 `javac -Xlint:all`。
- 每题 12~25 个用例；随机数据一律带固定种子。
- **算法题必须有「按定义枚举」的暴力对照用例**（上百个小规模随机实例），再用一个独立的第二种算法给性能用例算期望值。第一版补签题的参考答案就是被它抓出错的。
- **规格题必须有随机不变量 / 精确对照用例**（比如用 BigInteger 独立算一遍再比对）。
- 性能用例要能让 O(n²) 的写法超时（放一个平方复杂度的错误答案验证），同时给正确写法留 5 倍以上余量（正确 ≤ 3s，上限 20s）。
- 修 Bug 题：可见用例只暴露一部分缺陷，隐藏用例覆盖其余缺陷和回归。
- 重构题：隐藏用例 = 回归用例（把重构前的原始实现抄进 `tests.py` / `Tests.java` 当对照，随机输入比对）+ `rules` 结构规则。

### `rules`（重构题用，评测器把每条规则当成一个用例计分）

`max_method_lines`、`max_nesting`、`max_complexity`、`no_dup_blocks: true`、`banned_patterns: [正则]`、`must_not_contain: ["0.85", "7200"]`、`min_methods`。

- `must_not_contain` 是**全文匹配**：注释、docstring、常量定义里出现也算（Java 的字符串字面量不算）。想放行常量定义，评测器目前做不到——出题时要么在题面里写明这一点并给出合规写法（如 `99 * 100`、`new BigDecimal("85")`），要么别把能自然提成常量的数列进去。
- `min_methods` 数的是业务方法：不含构造方法、`main`、`__init__`、`test_*`。
- 题面要把这些规则的度量方式写清楚（嵌套怎么数、圈复杂度怎么数），和评测器一致——样例 `java-refactor-shipping-fee` 的规则表可以照抄。

起始代码必须违反其中每一条，参考答案必须全部满足。

### 参考答案与错误答案

- `reference.*` 必须：用例全过、通用红线零命中（校准会卡）。
- `mutants/` 至少 3 个**各不相同**的错误答案，每个都必须被扣分（校准会卡）：典型错误写法（平方复杂度、差一、精度、舍入方式、忽略返回值……）；修 Bug 题要有一个「只让可见用例通过」的错误答案。
- 难度目标：开着思考的强模型（glm-5.4 这一档）落在 50~95%。不要满分封顶，也不要靠「隐藏用例比题面更严」来加难度——难度来自规则数量和细节陷阱。

### 审查题

- `draft.java|py` 是带标记的代码草稿，缺陷所在行行尾写 `// [B1]`（Java）或 `# [B1]`（Python）；同一个标记可以标多行，第一处是缺陷主行，其余是「报在这里也算定位对」的备选行。
- `keys.json` 写每个缺陷的 `id`、`desc` 和**关键词表 `keys`**（中英文同义词，至少 4 个，包含术语英文单词）；判分时「定位对」且「issue / fix 里出现任一关键词」才算找到。
- 改完草稿或 keys 必须重新生成：`python tools/gen_review.py <draft> <任务目录> <keys.json>`，行号由脚本算，不要手数。
- **代码里只能有埋好的缺陷**：别的会导致异常的写法（判空、除零……）要么改掉，要么也埋成缺陷并写进 keys。否则模型报对了却被判误报。
- 题面用「背景约定」把类型、取值范围、调用场景讲清，用「不要报」把范围卡死：风格 / 性能、框架方法返回值没检查、幂等 / 分布式锁 / 外部调用回滚这类要改架构的问题、已声明不会发生的并发重入、不会抛异常的参数校验。
- 难题埋 15~20 处，主行两两至少隔 2 行；埋一些只有老手才看得出的（Integer 缓存、BigDecimal 标度、int 溢出、`Arrays.asList`、switch 贯穿、线程池泄漏、静态 SimpleDateFormat、`@Async` 自调用、缺 rollbackFor……）。
- 出完题拿真实回答核对一遍：误报里如果有「其实是对的、只是没埋」→ 改代码或补进缺陷表；漏报里如果是「说对了但没命中关键词」→ 补同义词。

## 评测环境与安全

- 模型代码**不在裸环境里跑**，四层防线（`sandbox.py`）：静态白名单筛查（命中危险 API 直接不执行、判 0）→ 干净环境（只给最少环境变量、独立临时目录、关闭 stdin）→ Job Object（内存上限 + 进程数上限 + 句柄关闭即杀）→ 超时。这不是操作系统级沙箱：能挡误伤和顺手乱来的代码，挡不住蓄意绕过的代码。
- Java 用 JDK 21 以 `--release 17` 编译（用了 Java 21 语法算编译不过），`-proc:none` 关注解处理器。

## 坑

- 模型的思考很长：开了 `thinking` 后一题常要 3~15 分钟、几万到十几万 token；全量跑务必放后台，并按「轮」在最外层循环，这样第一轮跑完就能出初步排名。
- **kimi 通道是瓶颈**：2026-11-26 实测并发只放得下 1 个请求（同时发 2 个必有一个 403，与中转上其他人共享），kimi 系 4 个模型一轮要 4 小时上下；glm / minimax 不受此限。
- **评测和出题不能同时进行**：subagent、本会话、评测器用的是同一个中转账户，一起跑会触发 429「账户已达到速率限制」，把出题 agent 和本会话一起打断。出题期间不要启动全量评测；全量评测期间本会话尽量少发请求。
- 判分器自己也会错：`calibrate` 和 `selftest` 必须全过再跑模型；参考答案不满分时先怀疑参考答案和手写的期望值，用暴力对照定位。
- 改了判分规则不用重跑模型：`rescore` 用保存的原始回答重算。
- 机器负载高时性能用例会漏判：`py_runner` 里超时的用例线程不会被停掉，会继续占 CPU。性能用例要给正确写法留 10 倍以上余量，并用「平方复杂度的错误答案」在校准里实测确实超时。
- `--no-think` 关不掉 glm-5.4 的思考（它默认就想），只是不再替 minimax-m3、glm-5.2 打开思考；别指望用它做快速试测。
