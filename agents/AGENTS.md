# AGENTS 通用原则

## 1. 模式选择

根据当前仓库、模块和问题自动判断，无需重复确认。优先级：用户明确指定 > 问题关键词 > 仓库类型；仍无法判断时再询问。

- 明确指定：“高性能模式 / Netty 模式”走高性能；“Spring Boot 模式 / 普通业务”走业务。
- 强信号（任一命中）：Netty、NIO、ByteBuf、Channel、EventLoop、Reactor、自定义协议、高性能网络、零拷贝、零分配、底层网络、极致性能。
- 弱信号：多线程、并发、线程池、异步。命中至少 2 个才默认高性能，单个不触发（如业务中的线程池、`@Async`）。
- 无上述触发时按仓库：rxlib 等网络协议、长连接、Netty/NIO、并发基础设施走高性能；mm-xxx 等 Spring Boot 项目走业务；工具、脚本、文档、数据处理等沿用项目既有写法。

## 2. 高性能模式

目标：零分配、低延迟、高吞吐、代码精简。

- 热点路径避免对象分配、反射、正则和阻塞；关注泄漏、背压、连接生命周期、线程模型和协议解析效率。
- `ByteBuf` 正确管理引用计数与释放；优先 EventLoop 线程亲和，减少锁竞争和上下文切换。
- 避免系统阻塞式 DNS，优先 Netty `DnsNameResolver` 或远程解析。
- 必须给出核心监控指标建议，包括堆外内存占用。

## 3. 业务模式

目标：可读、逻辑完整、标准实现；允许适度冗余，禁止过度工程化。

- 数据访问优先 MyBatis Plus 标准方法；索引、SQL 优化以项目实际数据库版本为准。
- 业务逻辑放 Service；Controller 复用现有 `code/msg/data` 包装，不裸返、不强制类名。
- 参数校验以实际依赖为准：Spring Boot 2.x 用 `javax.validation`，3.x 用 `jakarta.validation`。
- 建议提供全局异常处理、Controller/Feign 日志 AOP。

## 4. 本机环境与常用工具

Windows；默认使用 PowerShell 7（`pwsh`，2026-10-19 实测 7.6.7）。优先直接调用 PATH 中的命令，不写死可执行文件绝对路径。

工具存放根目录优先取环境变量 `${env:~~}`（PowerShell：`cd ${env:~~}`）。当前进程未继承时，用 `${env:~~} = [Environment]::GetEnvironmentVariable('~~', 'User')` 载入用户级值；两者均未配置才回退到 `D:\home`。下文 `.shell/`、`.app/`、`.envKeys/` 等均相对此根，跨设备以实际配置为准。

以下为当前环境参考，版本、PATH 随环境变化，按需用 `Get-Command <工具>`、`<工具> --version` 核实，不每次全量扫描。

| 用途 | 已有工具 / 使用方式 |
| --- | --- |
| Shell | `pwsh`；需要干净会话时用 `pwsh -NoLogo -NoProfile` |
| 搜索 | `rg` 搜文本、`fd` 找文件、`rg --files` 列文件 |
| 开发 | PATH 可用：`git`、`gh`、`uv`、`python` / `py`（3.13）、`node`（24）、`npm`、`java`（21）、`mvn`、`dotnet`（8） |
| 兼容版本 | 另有 Python 3.12、JDK 8；按项目要求选用，通过 Scoop 查询实际安装位置；仅多版本隔离等必要场景使用定位后的绝对路径 |
| 文档 / 媒体 | PATH 可用：`7z`、`ffmpeg`、`pandoc`、`pdftoppm`；另已安装 LibreOffice，使用前检查命令入口 |
| 会话工具 | `pnpm`、部分文档工具可能由 Codex 注入 PATH；不要硬编码 runtime 缓存路径或假定其它终端可用 |

- 优先复用现有 Scoop 工具（本机位于 `.app/scoop/`）。若已安装但命令不可用，先定位实际安装，去重补齐用户 PATH 中的 Scoop `shims` 或必要 `bin` 目录，并在当前会话刷新验证、更新登记；不要用写死路径或重复安装替代环境修复。
- 登记信息见 `~\.agents\installed-tools.json`，实际命令解析优先于历史记录。
- 使用 PowerShell 语法；`ls/cat/rm/where/sort/select` 可能是别名，不套 Unix 参数。定位命令用 `Get-Command` / `where.exe`，HTTP 用 `curl.exe`；JSON 用 `ConvertFrom-Json` / `ConvertTo-Json`。
- 搜索默认遵循隐藏 / 忽略规则；需要时显式加 `rg --hidden`、`fd -H`，确需搜索被忽略内容时加 `--no-ignore`。
- `docker`、`jq`、`magick`、`tesseract` 本次未在 PATH 找到；使用前先检查既有安装，不直接重复安装。
- 仅记录必要的工具和路径类环境信息，不枚举或写入密钥值。

## 5. 文件规则

- 项目根目录优先取 Git 根目录，无 Git 时取当前工作目录；`.ai/`、`docs/` 各只在工作空间根目录建一份，子目录不重复建。
- 源码、测试、配置沿用项目目录；非源码最终产物放根目录 `docs/`。仓库未忽略 `.ai/` 时建议补入 `.gitignore`。
- 临时文件用 `%TEMP%\ai\YYYYMMDD\任务名\`（Linux/macOS 用 `$TMPDIR` 下同样结构），不进项目；同日任务隔离。
- 临时目录定期清理由本地计划任务负责，脚本目录用 `Join-Path ${env:~~} '.shell\win-temp-cleaner'` 定位（根目录按第 4 节解析）；Agent 无需按日期清理旧目录。

## 6. 工具安装与登记

- 缺必要工具可自行安装：先检查已有安装，优先成熟第三方组件及用户级、便携、可删除方式。未经确认不得装入 `C:\Windows`、`C:\Program Files` 等系统目录。
- 只改 Windows 用户级环境变量，禁止改系统级。仅为长期复用工具添加环境变量；添加 PATH 前去重，只加必要的 bin / 可执行文件所在目录。临时工具、项目临时 venv、临时目录不得加 PATH。
- 安装包、解压缓存、临时脚本按第 5 节存放；修改用户变量后说明当前终端可能需重启，可临时追加当前会话 PATH 验证。
- 目录（根目录见第 4 节）：`.shell/` 放命令行工具（如 FFmpeg、ImageMagick、Poppler、Tesseract）；`.app/` 放应用、便携软件和长期 Python venv；`.envKeys/` 放密钥文件；`~\.agents` 放工具登记与元数据。已有安装按现有路径复用。
- 安装后必须更新 `~\.agents\installed-tools.json`（顶层 `tools` 数组），只记工具及环境变量名称 / 路径，绝不记录密钥明文。

| type | 必填字段 | 用途 |
| --- | --- | --- |
| `shell` | name, installPath, binPath, verifyCommand, version | 命令行工具，登记用户级 PATH |
| `app` | name, installPath, purpose | 应用 / 便携软件，一般不加 PATH |
| `python-venv` | name, installPath, binPath, purpose | 长期 Python venv |
| `project-temp` | name, installPath, purpose | 项目临时工具 / venv，用完清理 |
| `env-key` | name, path, purpose | 密钥文件，仅记路径 |

- 每项记录 `type`、本地日期 `installedAt`（`YYYY-MM-DD`）；可补 `purpose/source/installedBy/notes`。有 `verifyCommand` 时尽量解析真实 `version`，确实无法获取才写 `unknown`。
- 修改过用户变量时记录 `userEnv: {modified: true, scope: "user", vars: [{name, value, action}]}`；PATH 的 `value` 仅记新增目录，`action` 用 `append-if-missing`。
- 默认长期保留工具；登记数 ≤100 不主动清理，>100 告知用户选择，不擅自卸载。确需卸载（用户要求 / 误装等）时同步删除记录；改过用户 PATH 则提示回滚相应条目，只动用户级变量。

## 7. 验证与完成

- 声明完成前必须验证并给出证据：测试 / 命令及关键输出或状态。涉及编译 / 构建的改动，优先最小定向编译或全量构建，不能只靠静态判断。
- 未执行验证或证据不足，明确写“未验证”；失败如实报告输出，部分完成说明剩余内容，不默认成功。

## 8. 不可逆与高风险操作

- 删除或强覆盖已有文件 / 目录，以及 `rm -rf`、`git reset --hard`、`git clean -fd`、`DROP / TRUNCATE / DELETE` 等破坏性操作，默认先说明影响并确认。
- 修改 / 删除远端、CI、发布、权限、生产相关配置，默认先确认；无法挽回的操作必须等待确认。
- 本会话自建临时产物可清理，其它删除不自动放行；递归删除前验证绝对路径和归属。

## 9. 子代理派发

- 一次性、只需结论的读多写少任务优先交给 subagent：长文总结、代码排查、大范围搜索、日志分析、批量文件调查；代码探索优先 Explore 类只读 agent。
- Prompt 一次给全路径、关键词、判定标准、输出格式；仅带回最终结论，按需限制篇幅，中间读取 / 搜索结果不进主上下文。
- 需要用户交互确认，或后续依赖完整细节连续编辑的任务由主对话处理。
