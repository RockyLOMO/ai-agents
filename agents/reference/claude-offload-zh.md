# claude-offload 中文速查

仅供查阅，不同步到客户端。[英文入口](../skills/claude-offload/SKILL.md) · [默认配置](../skills/claude-offload/workflow.json)

直接说「用 claude-offload 合并这批重复失败，列出首个异常和依据」。简单查询自己做，方案、根因判断、改动、Git、部署和验收由主模型负责。

| 委派角色 | 交付内容 |
|---|---|
| `scout` | 定义、调用链、测试和最小阅读范围 |
| `test-analyst` | 按编译、断言、环境、超时归类去重，引用首个异常 |
| `review` | 按严重性列出风险、位置、触发条件和影响 |
| `docs` | 完整草稿，主模型复核后写入项目 |

四个角色默认只读，可用 Read、Grep、Glob，不执行命令。Claude CLI 默认调用 `sonnet`（high），实际模型和费用取决于本机映射。源码可能未经脱敏发给模型服务，避开敏感数据。

在项目根目录执行，`$w` 指向技能目录下的 `scripts/workflow.py`，`$runId` 用当前项目返回的 RUN_ID。

```sh
python "$w" delegate --role review --query "检查并发风险" --input diff.txt
python "$w" run --cmd "npm test -- tests/example.test.js"
python "$w" status "$runId"
```

- `--input` 可重复。仅 `docs` 可用 `--target` 提供上下文，原文件不变。
- `run` 由 Python 本地执行，命令可能写文件。只有 FAIL 自动发送脱敏摘录，模型无工具权限，结果以退出码为准。加 `--no-analyze` 可完全留在本地。
- `--long` 将超时从 120 秒延至 1800 秒。`run` 和 `status` 加 `--full` 可看详情。

简报列出事实、未知项和最多 5 处必读位置。对照 `artifact.md` 复核结论，尤其是 `[UNVERIFIED_REF]`。`status.json` 记录去重后的有效引用数和无效明细。产物在 `%TEMP%\ai\YYYYMMDD\claude-offload-<hash>\runs\<runId>\`。
