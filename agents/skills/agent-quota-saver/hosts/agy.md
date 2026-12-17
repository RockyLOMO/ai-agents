# AGY Desktop
默认 semi-auto；普通流水线由宿主等待**整条**命令完成（如支持事件则只注册一次）；不得定时轮询。独立后台冷交接 `pipeline --detach` 仅在已确认宿主不杀后台进程时使用；不登记旧会话完成事件。READY 后执行 `resume RUN --host agy --clipboard`，旧会话停止写入并 release，新窗口粘贴后 claim。显式 full-auto 可按 context-policy 建议执行宿主支持的 Compact；实际完成才 compact-record。IsDaemon、schedule、缓存生命周期因版本而异，不猜参数。无可靠上下文数值使用里程碑。宿主内部唤醒无法由脚本保证为零。

本 skill 的 Claude CLI 委托入口是已加载目录下的 `scripts/workflow.py delegate`。若装有多份 skill，使用当前目录的绝对路径。优先把同节点、已授权的外围事项集中启动，AGY 可在等待整批完成时推进无依赖的核心工作。runner 管理流式空闲超时并保存会话记录。

AGY 的 `Background command is still running after 300s` 是后台进度通知。收到后继续等待完成事件。需要核对时，从项目根执行一次 `workflow.py status ID`。返回 `WAIT` 就继续等，由 Python 执行空闲超时和终止。收到中断核对指示时读取宿主终止证据。主模型只在用户明确取消时发出 `manage_task kill`。
