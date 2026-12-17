# Long Pipeline
把主模型不需要参与判断的阶段合并为一条命令；包括构建/上传/发布等待/就绪/API/E2E/压测/辅助分析及交接。Python 可在后台轮询远端，**主模型零周期轮询**。`pipeline` 与 `batch` 共用执行器。

## 配置契约
- 根字段：`taskId`（稳定 ID）、`profile`、`projectType`（library/backend/frontend/fullstack/infrastructure/generic）、`environment`（local/test/staging/production，必须按真实环境填写）、`stages`、`handoffInputs`、`analysisInputs`、`previousRun`、`existingDeployment`（默认 false）。不在 spec 放密码、Token、Cookie、真实用户数据或云密钥；使用系统凭据管理及环境变量，适配器只输出清理后的证据。
- 阶段 `id`、`type`、`cmd`、`dependsOn`、`timeout`、`expectedSeconds`（可选实际预估）、`blocking`、`shell`、`long`、`gates`、`difficulty`。编译 build、publish、deploy、migration、wait-job、readiness 默认阻塞；unit-test、integration-test、e2e-test、benchmark 失败默认独立。明确所有必需依赖；`blocking:true` 停剩余普通阶段，独立 cleanup（无依赖、非阻塞）仍运行，必须由主模型确认其安全性。取消/杀进程时 cleanup 不保证执行。`analysis`/`report` 类型可执行主模型预写的命令；额外模型集中分析在批末自动执行（仅授权）。
- 发布/上传/迁移前明确用户授权；`--allow-deploy`，生产再 `--allow-production`，迁移再 `--allow-migration`。这些是类型门禁，不是 OS 沙箱，禁止把发布隐藏在普通命令里。不可擅自提交、回滚、删除真实数据。生产测试自身的任何副作用也必须单独确认。远端作业可能在本地超时后仍运行，应查询已有作业 ID，不盲重发。
- `wait-job`: `argv` 为只读查询命令的参数数组，不使用 shell；退出 0 成功、75 未完成、其他非零终态失败，查询超时会在总 timeout 内继续等待。部署步骤保存远端 job ID 到 `QUOTA_PIPELINE_DIR` 下，查询适配器读取它；不要把 job ID/凭据从日志返回主模型。`interval` 默认5s、`probeTimeout` 10s、总 timeout 1800s。若发布命令同步等远端完成，可省略 wait-job。主模型编写 Jenkins/GitHub Actions/GitLab/K8s 专用适配器，Skill 不假设任一发布 API。
- `readiness`: `url`（HTTP(S)，无用户密码/query/fragment，默认校验 TLS，不跟随跳转）、`versionField`（JSON 点路径）、`expectedVersion`（不可变制品版本，字符串）、可选 `healthField` / `healthValue`（JSON 精确相等），默认连续3次成功、interval 5s、probeTimeout 10s、timeout 300s。远端探测在独立有界进程执行；HTTP 2xx 和指定 JSON 字段必须同时匹配。发布后测试必须依赖覆盖本次全部发布及远程等待的版本就绪阶段。多实例部署仍需项目适配器验证每个实例；单 URL 无法证明全体已切换。认证型就绪检查由主模型编写适配器，不能通过 URL 填密钥。
- 重新测试已发布版本：显式 `existingDeployment:true`，不再包含 deploy，先查询已有作业（如必要），然后再次验证真实目标版本，再执行失败/受影响 API。是否复用由主模型核实制品身份、代码、环境和测试影响；不会自动继承旧 PASS，不会自动重复发布。`previousRun` 仅比较测试定义及状态。
- 每个阶段独立 runId、原始日志落盘、门禁使用 `QUOTA_METRICS_FILE`（兼容 `AGY_METRICS_FILE`）、`QUOTA_RUN_ID`/`QUOTA_RUN_DIR`（旧 AGY 变量仍在）。共享流水线目录 `QUOTA_PIPELINE_DIR` 用于非敏感制品标识及作业状态；项目脚本不可覆盖控制文件。完整失败日志默认不外发；`--authorize` 只用于已经确认可分享、经过脱敏的指定输入，正则不能保证清除所有敏感数据。

## 批量验收

阶段默认串行，共享构建目录或端口的场景按依赖顺序排列。默认最多 64 个阶段；每阶段有独立运行 ID 和超时，门禁在执行前快照。用稳定的任务 ID 和不同的运行 ID 重试。旧格式示例见 [batch.json](../examples/batch.json)。
- 冷交接在 `handoffInputs` 列出主模型确认的计划与约束。按需用 `analysisInputs` 指定辅助分析材料；外发仅限本次授权范围。批内子测试使用本地报告，获授权时批末集中分析失败。
- 工作区变化会使原本通过的结果降为 INCONCLUSIVE。Git 指纹不可验证时，主模型需独立核对源码与证据。deep-debug 的各批次用 `debug-ledger.md` 串联排查记录。
- 冷交接使用 `--detach`；全自动使用 `--mode full-auto`，两者互斥。用 `status ID --full` 查批次、子运行及证据位置。交接与恢复见[桌面交接](handoff.md)。

## 用法
`pipeline-plan --spec ...` 本地预检，不执行命令、不调用模型；给出所有阶段 timeout 之和；全部填写 expectedSeconds 时还给出阶段预估和。另加辅助模型及清理时间，将总耗时用于 context-policy。预检也需相同发布授权标志，不能用预检替代用户授权。

`pipeline --spec ... --run-id ID [--authorize] [--allow-deploy]`。普通任务等待整个批次完成一次；冷交接 `--detach`，Claude supervisor 用 yield-pipeline 而非自行等待。阻塞性失败直接阻塞，独立失败全部收集，完整结果不进入主模型。最后主模型核对证据和技术验收，再委托文档。`PASS` 仅说明预设门禁通过；无 Git 证据标记 UNVERIFIED，不得自动接力。

参考 `examples/backend-pipeline.json`（模板，不能直接跑真实部署）、`examples/existing-deployment.json`（无需重复发布的模板）。
