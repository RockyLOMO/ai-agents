# claude-offload

把耗时的事实整理交给本地 Claude CLI。用 [SKILL.md](SKILL.md) 中的命令调用，默认参数见 [workflow.json](workflow.json)。`sonnet` 是本机别名，默认 `high`，不自动切换或升级模型。

| 入口 | 数据与权限 |
|---|---|
| `run` | Python 本地跑命令。仅 `FAIL` 且指定 `--analyze` 时发送脱敏摘录，模型无权改判。 |
| `scout`、`review` | 显式输入文件，可用 `--repo-read` 开放 Read、Grep、Glob。 |
| `test-analyst` | 只看输入日志，不给工具。 |
| `docs` | 仅处理显式材料及已有目标正文。模型无工具。Python 在 `--target` 配合 `--apply` 时复核哈希，仅可写根目录 README.md、CHANGELOG.md 或 docs 下非指令、非计划类 Markdown。 |

`delegate` 校验识别出的 `path:line` 和 `path:start-end` 是否存在且行号有效，异常在简报顶部告警并记入状态。引用有效不代表结论正确。

脚本处理显式文件时拒绝符号链接及 .git、.claude、.gemini 下的路径。会过滤常见密钥、令牌、私钥块及 ANSI 序列。原始日志留在本机，开放读仓前确认可读范围。

产物位于 `%TEMP%\ai\YYYYMMDD\claude-offload-<hash>\runs\<runId>\`，旧任务仍可在原项目查询。从本目录运行 `python -m unittest discover -s tests -v` 自测。
