# claude-offload 中文速查

仅供查阅，不同步到客户端。[英文入口](../skills/claude-offload/SKILL.md) · [默认参数](../skills/claude-offload/scripts/workflow.py)

直接描述任务和期望结果。主模型负责方案、根因判断、改动、Git、部署和验收。

在项目根目录执行，`$w` 指向技能目录的 `scripts/workflow.py`，`$runId` 使用当前项目返回的 RUN_ID。

```sh
python "$w" delegate "梳理 NPC 调用链，标出重复实现和行号"
python "$w" delegate "按严重性审查并发风险" --input diff.txt --effort max
python "$w" run "npm test" --timeout 1800
python "$w" status "$runId"
```

- `delegate` 和 `run` 均可传 `--effort high`（默认）或 `--effort max`，只影响本次 Sonnet 调用。实际模型、档位支持和费用取决于本机 Claude CLI 与服务配置。
- `delegate` 只用 Read、Grep、Glob，不能写文件或执行命令。`--input` 可重复。读取的源码可能未经脱敏发给服务，避开敏感数据。
- `run` 由 Python 本地执行，命令可能写文件。只有 FAIL 自动发送脱敏摘录，模型无工具权限，结果以退出码为准。`--no-analyze` 跳过模型。默认超时 120 秒，传 `--timeout` 可指定秒数。失败或超时设置 ≥ 1800 秒时保留原始日志。
- `status` 按自动生成的 ID 返回摘要。打开 `runDir` 下的 `report.txt` 查看测试报告，`status.json` 中的 `claudeCalls` 统计 CLI 成功启动次数。

简报含事实、未知项和最多 5 处必读位置。完整结果见 `artifact.md`，标记 `[UNVERIFIED_REF]` 的引用须复核。`status.json` 记录去重后的有效引用数和无效明细。产物在 `%TEMP%\ai\YYYYMMDD\claude-offload-<hash>\runs\<runId>\`。
