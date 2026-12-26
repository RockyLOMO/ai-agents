---
name: claude-offload
description: 用户点名或要求把耗时、重复、可核验的杂活交给本地 Claude CLI 的低成本模型时使用，适合跑测、长日志归类、跨文件检索、大型 diff 初审和文档整理。
---

# Claude CLI 杂活委派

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
