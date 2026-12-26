# agent-quota-saver

精简版辅助模型省额度工具：统一通过本地 `claude` CLI 的 `--model sonnet --effort high`（具体底层模型由本机 Claude CLI 映射决定）执行可核验的杂活，减少幻觉对主模型效率的反噬。

## 核心特性

- **单一模型档位**：全部辅助调用固定 `sonnet` + `--effort high`，去除 `haiku` 路由、自动升级和复杂 profile。
- **4 个高频角色**：
  - `scout`：跨仓文件/符号/调用链与测试映射定位（只读 `Read,Grep,Glob`）。
  - `test-analyst`：失败日志去重、首个异常提取与行号定位（无工具，只读输入日志）。
  - `review`：基于真实 diff 的证据型风险初审（只读 `Read,Grep,Glob`）。
  - `docs`：基于显式输入生成事实文档/交接（无工具；`--apply` 仅允许写入 `README.md`、`CHANGELOG.md` 和非指令类 `docs/*.md`，写入前校验目标哈希防并发覆盖）。
- **防幻觉硬校验**：
  - `run` 由 Python 确定性执行命令并锁定退出码 / `PASS` / `FAIL`，模型只负责压缩失败日志。
  - `delegate` 本地核验输出中的所有 `path:line` / `path:start-end` 引用，文件不存在或行号越界会自动标注 `[UNVERIFIED_REF]` 并在简报顶部告警。
- **安全与隔离**：
  - 输入与输出自动脱敏（密钥、Token、私钥块、ANSI 控制符），拒绝符号链接和受保护目录（`.git`/`.claude`/`.gemini`）。
  - 产物落在 `%TEMP%\ai\YYYYMMDD\agent-quota-saver-<hash>\runs\<runId>\`，不污染项目工作区。

## 运行自测

```powershell
python -m unittest discover -s D:\projs\ai-agents\agents\skills\agent-quota-saver\tests -v
```
