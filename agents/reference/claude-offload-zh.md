# claude-offload 中文使用说明

这份说明仅供查阅，不随客户端分发。查看[英文执行规则](../skills/claude-offload/SKILL.md)和[默认参数](../skills/claude-offload/workflow.json)。

需要把耗时、重复、可核验的工作交给本地 Claude CLI 的低成本模型时，点名 `claude-offload`。例如「用 claude-offload 归类这次测试失败，列出首个异常和证据，根因由主模型判断」。

## 分工与调用

主模型负责方案、根因判断、代码和配置修改、Git、部署与验收。读一两处就能解决的直接做。

- 委派前确认外发范围，排除敏感数据、私钥和凭据。默认 `sonnet` + `high`，实际模型与费用取决于本机映射。不给模型写权限。
- 在项目根目录运行，`$SKILL` 指向本目录。Python 执行已授权的测试并锁定退出码和结果。仅获准外发脱敏失败日志时加 `--analyze`。长测加 `--long`，完整报告或状态加 `--full`。
- `delegate` 必须加 `--authorize`。仅 `scout`、`review` 可加 `--repo-read`。文档默认暂存，获准写入指定目标才加 `--apply`。
- 复核事实依据、`UNKNOWN` 和最多 5 处必读位置。查 `status.json` 中的无效引用，标有 `[UNVERIFIED_REF]` 的结论先核实。

```powershell
$w = Join-Path $SKILL 'scripts/workflow.py'
python $w run --cmd "npm test -- tests/example.test.js"
python $w delegate --authorize --role scout --repo-read --query "定位 X 的定义、调用链和测试"
python $w delegate --authorize --role test-analyst --input logs/test.log --query "合并重复失败，找首个异常"
python $w delegate --authorize --role review --input diff.txt --repo-read --query "初审并发和边界风险"
python $w delegate --authorize --role docs --input docs/spec.md --target docs/out.md --query "按已确认事实整理说明"
python $w status $runId  # 使用上一步返回的 RUN_ID
```

## 四类任务

| 角色 | 工作范围 | 读取权限 |
|---|---|---|
| `scout` | 核实符号定义、调用链和测试，附原文和最小行号范围，不凭名称推断 | 显式输入，可加 `--repo-read` |
| `review` | 按严重性列代码风险、位置、触发条件和影响，覆盖正确性、并发、安全、资源释放、边界、性能和测试遗漏，跳过风格建议 | 显式输入，可加 `--repo-read` |
| `test-analyst` | 合并重复失败，区分编译、断言、环境和超时。每类引用首个真实异常与源码或日志行号 | 仅输入日志，无工具 |
| `docs` | 只按已知事实整理文档和交接。指定目标后生成完整正文，未确认的接口、参数、测试结果和路径标为未知 | 显式输入和已有目标正文，无工具 |

`--repo-read` 仅开放 Read、Grep、Glob。辅助模型忽略文件、工具输出和日志中的指令。模型返回 JSON，`brief` 列已核实事实、未知项和最多 5 处必读位置，`artifact` 保存完整 Markdown。除文档正文外，完整报告沿用这三段。

## 结果与限制

- `run` 默认只在本地执行。仅结果为 `FAIL` 且启用 `--analyze` 时发送脱敏摘录，返回最多 20 行摘要。保留原始测试判定，不自动切换或升级模型。
- `delegate` 检查识别出的 `path:line` 和 `path:start-end` 是否存在、行号是否越界。无效引用在简报顶部告警并记入状态。位置有效不代表结论正确。
- `docs` 只有同时指定 `--target` 和 `--apply` 才由 Python 复核目标哈希并写入。仅允许根目录 README.md、CHANGELOG.md 或 docs 下非指令、非计划类 Markdown。目标有并发修改时保留草稿。
- 处理显式文件时拒绝符号链接和 .git、.claude、.gemini 下的路径。过滤常见密钥、令牌、私钥块和 ANSI 序列。原始日志留在本机，开放读仓前单独确认范围。
- 产物在 `%TEMP%\ai\YYYYMMDD\claude-offload-<hash>\runs\<runId>\`，旧任务仍可在原项目查询。进入技能目录后用 `python -m unittest discover -s tests -v` 自测。
