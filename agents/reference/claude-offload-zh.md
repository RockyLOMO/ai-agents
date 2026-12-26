# claude-offload 中文速查

仅供查阅，不同步到客户端。[英文规则](../skills/claude-offload/SKILL.md) · [默认配置](../skills/claude-offload/workflow.json)

直接说「用 claude-offload 排查这批失败日志，列出首个异常和依据」。不用加授权参数。

| 任务 | 默认行为 |
|---|---|
| `scout` | 追踪定义、调用链和测试，列出最小阅读范围。 |
| `test-analyst` | 合并重复失败，区分编译、断言、环境和超时，引用原始异常。 |
| `review` | 按严重性列出有代码依据的风险、位置、触发条件和影响。 |
| `docs` | 生成完整草稿，保存在运行目录的 `artifact.md`。主模型复核并写入项目。 |
| `run` | Python 在本地执行指定测试。只有失败时才自动发送脱敏摘录，模型只分析日志，不能改判。 |

四个委派角色默认都能读取、搜索项目文件，不能写项目或执行命令。由本地 Claude CLI 调用 `sonnet`，默认 `high`，实际模型与费用取决于本机映射。读到的源码可能发给模型服务，不经过脚本的日志脱敏。勿开放含敏感数据的项目。测试命令本身可能写文件。

## 常用命令

在项目根目录执行，`$SKILL` 指向技能目录，`$runId` 使用命令返回的 RUN_ID。

```powershell
$w = Join-Path $SKILL 'scripts/workflow.py'
python $w run --cmd "npm test -- tests/example.test.js"
python $w delegate --role scout --query "定位 X 的定义、调用链和测试"
python $w delegate --role test-analyst --input logs/test.log --query "合并重复失败，找首个异常"
python $w delegate --role review --input diff.txt --query "初审并发和边界风险"
python $w delegate --role docs --query "按已确认事实整理交接草稿"
python $w status $runId
```

## 仅在需要时使用

- 限制读仓用 `--no-repo-read`，只给指定材料。测试不调用模型用 `--no-analyze`。
- `--long` 将测试超时从 120 秒延长到 1800 秒，`--full` 展开报告或状态。两项均与权限无关。
- `delegate --role docs --target` 只提供目标上下文，旧的 `--apply` 已移除。方案、根因判断、项目改动、Git、部署和验收由主模型负责。

查看 `status.json` 中的无效引用。简报包含事实依据、未知项和最多 5 处必读位置，标记 `[UNVERIFIED_REF]` 的结论须核实。产物在 `%TEMP%\ai\YYYYMMDD\claude-offload-<hash>\runs\<runId>\`，原项目可查询历史任务。
