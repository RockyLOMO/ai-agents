# 分批验收

主模型 写 batch JSON，测试执行器只运行其中确定的命令。默认串行（避免共享 Maven target、端口、CPU 资源互相干扰）。每个场景独立 run ID、硬超时、指标文件；所有门禁在批次开始前快照。独立失败不会中断下一场景；`blocking:true` 的失败会阻塞剩余全部场景，`dependsOn` 只阻塞依赖它的场景（依赖必须出现在前面）。所有必需场景都 PASS 才可能批次 PASS；阻塞、缺指标、超时、命令失败均不可跳过。Git 工作区发生变化会将原本 PASS 降为 INCONCLUSIVE；无 Git/无法指纹时明确 UNVERIFIED，主模型 不得仅依据测试 PASS 作最终验收。

## 规范
- `taskId`: 整个实施计划稳定 ID，不要每轮重建。可选 `profile`=feature/bugfix/deep-debug；首次写入任务状态，后续继承；--profile 显式选择。复杂度升级可同一 batch 加 --failed-attempts / --debug-seconds / --complex-symptom，无需额外调度。`stages`: 1–64 个阶段（可配置）。每项 id、cmd 必填；shell 可为 bash/powershell；long 默认 false；timeout 秒数；gates 为项目相对路径；dependsOn 为前置阶段 ID；blocking 默认为 false；difficulty=auto/simple/complex。
- `handoffInputs`: 主模型 自己写的计划、关键决策和约束文件。冷交接必须给出。程序记录 hash，Claude 仅整理，不写原文件。`analysisInputs`: 可选精确源码/证据路径；只有 `--authorize` 才发送给模型；过大/疑似敏感则跳过。没有授权也能正常跑测试和本地交接。
- `previousRun`: 同 taskId 上一次完成的批次 ID。比较场景定义与状态，定义变化标记 CHANGED_SPEC，不能把 NOW_PASS 当作某个 Bug 已证明解决；没有自动跳测或缓存旧门禁。
- `--authorize`：允许本批脱敏日志和指定输入外发。默认关闭，脱敏非安全保证。批次中不单独调用 Haiku；最后至多一次自动失败分析，单简单快测 Haiku，多失败/长测/门禁/complex 或 deep-debug Sonnet。交接输入获授权时在测试前另用 Haiku（bugfix）或 Sonnet（其余）摘要。均无模型写工具，失败则保留确定性结果。
- 每个子测试硬超时，Claude 180s/600s，通知最多15s；整体最大时长约为所有阶段超时之和，加上交接和异常分析各自的模型超时及少量本地清理开销。不以 主模型 定时唤醒实现超时。进程脱离、远端工作仍需自行硬超时。

## 操作
从项目根运行：
```
python "$SKILL/scripts/workflow.py" batch --spec .agent-workflow/batch.json --run-id z1-z4-r1
```
普通批次由宿主工具等待一次完成；只有明确冷交接才加 `--detach`。全自动加 `--mode full-auto`（不能 detach）。全部结果在 `.agent-workflow/runs/<ID>/status.json`、子 run 和 `test-handoff.md`。主模型 不逐个读取。默认输出约2400字节短简报；结果过多优先读 resume.md 或单独证据。`status ID --full` 看完整结构化状态；仅按需使用，不轮询。

`examples/batch.json` 是纯演示而非 rxlib 实际命令。rxlib 应以真实 Maven 模块/测试类和压测命令替换。建议阶段为 compile（blocking）、相关单测（blocking 视情况）、plain/daily/weak/game 独立场景、综合回归。门禁条件提前确定。构建输出目录加入现有 Git ignore（不覆盖用户配置），避免生成文件被误视为源码变化。测试环境、外部依赖、ignored 文件、子模块等需人工核验，指纹不是完整可复现性证明。

各 Profile 的测试范围由 主模型 按影响与风险确定，不自动缩减已有门禁。deep-debug 每批次写 debug-ledger.md，链接上轮及 主模型 确认的排查记录；未授权时仍有本地确定性台账。
