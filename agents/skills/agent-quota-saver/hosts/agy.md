# AGY Desktop
默认 semi-auto；普通流水线由宿主等待**整条**命令完成（如支持事件则只注册一次）；不得定时轮询。独立后台冷交接 `pipeline --detach` 仅在已确认宿主不杀后台进程时使用；不登记旧会话完成事件。READY 后执行 `resume RUN --host agy --clipboard`，旧会话停止写入并 release，新窗口粘贴后 claim。显式 full-auto 可按 context-policy 建议执行宿主支持的 Compact；实际完成才 compact-record。IsDaemon、schedule、缓存生命周期因版本而异，不猜参数。无可靠上下文数值使用里程碑。宿主内部唤醒无法由脚本保证为零。
