# Win10 fastsh 安装指南（Claude Code CLI、Antigravity Desktop、Codex Desktop）

> v2.0｜参考 fastsh v1.4.2｜目标：保留执行加速，优先保证正确性。
> 本文可直接交给本地 Agent 执行。命令适用于 Windows PowerShell 5.1+。

## 1. 安装约束

- 安装目录固定为 `D:\home\.app\ai\fastsh`，供当前用户的 Claude Code CLI、Antigravity Desktop 和 Codex Desktop 共用（所有项目）。
- **不得中断任何正在运行的 Agent 或任务**；不关闭客户端、托盘进程，不终止进程、不主动重连 MCP、不重启系统。仅保存配置，待 Agent 自然退出、下次启动时加载；正在使用的旧程序不得覆盖。
- 不修改 Windows 现有系统配置；不安装服务、不设置开机启动、不修改全局 PATH、系统权限或 UAC 策略。暂不安装 RTK。
- fastsh 由对应客户端启动为本地 stdio MCP 子进程，继承启动者的 Windows 用户访问令牌。不默认提权，不限制正常用户可访问的工作目录；保留各客户端原有工具及审批设置。
- 默认启用内置命令、缓存及独立命令批量执行；禁用强制 Hook、主动输出摘要及 fastsh 输出字节限制。

## 2. 下载与安装

使用当前登录用户的普通 PowerShell。官方发布页：<https://github.com/QwinkleTee/fastsh/releases>。

从同一发行版本下载 `fastsh-windows-x86_64.exe` 与 `SHA256SUMS.txt` 到 Downloads（如位置不同，调整 `$download`）。先校验，再复制，不运行 fastsh 的全自动安装器，避免它使用默认安装目录或配置其他客户端。

```powershell
$ErrorActionPreference = 'Stop'
$dir = 'D:\home\.app\ai\fastsh'
$fastsh = Join-Path $dir 'fastsh.exe'
$download = Join-Path $env:USERPROFILE 'Downloads'
$src = Join-Path $download 'fastsh-windows-x86_64.exe'
$sums = Join-Path $download 'SHA256SUMS.txt'
$entry = @(Get-Content -LiteralPath $sums | Where-Object {
    $_ -match '^\s*[0-9a-fA-F]{64}\s+\*?fastsh-windows-x86_64\.exe\s*$'
})
if ($entry.Count -ne 1) { throw '校验清单异常，停止安装' }
$expected = [regex]::Match($entry[0], '[0-9a-fA-F]{64}').Value
if ((Get-FileHash -LiteralPath $src -Algorithm SHA256).Hash -ne $expected) {
    throw 'SHA256 不匹配，停止安装'
}
New-Item -ItemType Directory -Path $dir -Force | Out-Null
if (Test-Path -LiteralPath $fastsh) {
    if ((Get-FileHash -LiteralPath $fastsh -Algorithm SHA256).Hash -ne $expected) {
        throw '已有不同版本，保留原程序；待自然退出后另行升级'
    }
} else {
    Copy-Item -LiteralPath $src -Destination $fastsh
}
& $fastsh --version
claude --version
```

若下载文件未签名，SHA256 仅验证与发行清单一致，不等于签名认证。目录无写权限时停止该步骤，由用户确认后仅对必要的文件复制操作提权，不用管理员终端注册 MCP。

## 3. 注册本地 stdio MCP

### Claude Code CLI

在普通 PowerShell 中执行。先检查 `claude mcp get fastsh`；如已有同名配置，核对路径和参数，相同则跳过，不同则记录冲突并待相关会话自然结束后处理；不要删除正在使用的配置。备份现有用户 MCP 配置（通常为 `~/.claude.json`，自定义 `CLAUDE_CONFIG_DIR` 时按实际位置），只保存在本机，不覆盖其他配置。

```powershell
$fastsh = 'D:\home\.app\ai\fastsh\fastsh.exe'
claude mcp add --scope user --env FASTSH_MAX_OUTPUT_BYTES=0 --env FASTSH_DISABLE_HOOK=1 --transport stdio fastsh -- "$fastsh" mcp
```

环境变量直接写入 MCP 配置，避免修改整个 Windows 用户环境。`FASTSH_MAX_OUTPUT_BYTES=0` 取消 fastsh 自身输出上限，`FASTSH_DISABLE_HOOK=1` 禁用 fastsh Hook；宿主 MCP 输出限制仍然存在。

不要运行 `fastsh install`，不要添加强制 Hook 或全量免审批权限。若此前已有 fastsh Hook，先记录，等相关任务自然完成后仅移除 fastsh 自己的拦截规则。

### Codex Desktop

先用 `codex mcp get fastsh` 检查同名项，配置一致则跳过，有冲突则保留原项。备份当前用户的 `~/.codex/config.toml`（自定义 CODEX_HOME 时使用实际目录）。缺少时运行：

```powershell
codex mcp add fastsh --env FASTSH_MAX_OUTPUT_BYTES=0 --env FASTSH_DISABLE_HOOK=1 -- 'D:\home\.app\ai\fastsh\fastsh.exe' mcp
codex mcp get fastsh
```

### Antigravity Desktop

本机使用 `~/.gemini/config/mcp_config.json`。其他机器可从 Customizations → Installed → MCP Servers 复制配置路径。先备份该文件，把以下条目合并到顶层 `mcpServers` 对象，保留其他键；空文件可用下例初始化。已有同名项且配置一致时跳过，有冲突时保留原项。

```json
{
  "mcpServers": {
    "fastsh": {
      "command": "D:\\home\\.app\\ai\\fastsh\\fastsh.exe",
      "args": ["mcp"],
      "env": { "FASTSH_MAX_OUTPUT_BYTES": "0", "FASTSH_DISABLE_HOOK": "1" }
    }
  }
}
```

## 4. 客户端使用规则

Codex Desktop 使用 `~/.codex/AGENTS.md`，Antigravity Desktop 使用 `~/.gemini/GEMINI.md`。仅在缺少规则时追加下方两条，可用「当 fastsh MCP 可用时」限定其生效范围。

新增 `~/.claude/rules/fastsh.md`（若设置了 `CLAUDE_CONFIG_DIR`，使用实际配置目录下的 `rules/fastsh.md`）。已有文件则合并，保留其他规则。若宿主会热加载规则且当前任务可能受影响，将该规则变更延至该任务自然完成；不要求退出或中断。

```markdown
# fastsh 使用规则
- 除复杂 Shell 命令外，优先使用 fastsh，并明确 `cwd`。
- 默认 `compact=false`，输出上限设为 `0`（工具支持时）。代码、差异、审查、错误和结构化数据保留原文，长输出落完整日志后分页读取。
```

## 5. 用户权限与 UAC

- 普通权限启动客户端时，fastsh 及常规子进程继承同一用户的有效权限，可正常使用该用户有权访问的文件、网络及程序。若客户端本身已提权，fastsh 也可能继承管理员令牌，因此日常使用普通用户启动。
- Windows 不会对每次访问拒绝自动弹 UAC。需要管理员权限时，先明确操作、参数和影响，由用户批准后，通过原生 PowerShell `Start-Process -Verb RunAs` 启动**单独的**必要进程；UAC 是否弹窗取决于系统现有策略。用户拒绝或取消则停止该操作。不得把任意命令包装成自动提权入口，不让整个 fastsh MCP 常驻管理员权限。
- fastsh 的 `--root` 不是 OS 沙箱；外部命令具有进程令牌允许的权限。宿主要求隔离时回退受控原生工具。

## 6. 下次自然启动后验收

桌面端自然启动后，在 MCP 设置页确认 fastsh 已连接，并以显式 cwd 执行一次只读命令。

无需现在重启 Agent。待下一次自然启动 Claude Code 后执行 `/mcp`，确认 fastsh 已连接；必要时在独立普通 PowerShell 执行 `claude mcp get fastsh` 检查配置。

| 验收 | 通过标准 |
| --- | --- |
| 进程与路径 | fastsh 由对应客户端启动，EXE 位于指定目录，用户身份与对应客户端一致 |
| 输出 | 普通文件读取及超过 16KB 的输出与原生命令一致；若宿主截断，使用原始日志文件分页读取 |
| 缓存 | 外部修改文件、切换 Git 分支后读取最新内容；异常时在该 MCP 的 env 增加 `FASTSH_NO_CACHE=1`，下次自然启动生效 |
| 兼容性 | 中文路径、退出码、错误信息、搜索结果与原生命令核对；不一致则使用原版命令 |
| 性能 | 相同目录、相同任务分别测量原生与 fastsh 的短命令和搜索耗时，重复 5 次比较中位数；不以性能为由忽略输出差异 |

## 7. 回滚

Codex 用 `codex mcp remove fastsh`；Antigravity 只删除其 `mcpServers.fastsh` 项。仅撤回目标客户端本次新增的规则。其余客户端仍在使用时保留共享 EXE。

不影响现有任务。相关会话自然结束后执行 `claude mcp remove --scope user fastsh`（仅移除本次新增项），删除本次新增规则或恢复原规则中的对应部分。确认所有客户端均已移除注册且无进程使用该 EXE 后再删除 `D:\home\.app\ai\fastsh` 中本次安装的文件。保留其他配置及既有文件，不整份覆盖用户配置备份。

参考：[fastsh 配置文档](https://github.com/QwinkleTee/fastsh/blob/v1.4.2/docs/AGENT_SETUP.md) · [Claude Code MCP](https://code.claude.com/docs/en/mcp) · [Windows UAC](https://learn.microsoft.com/en-us/windows/win32/secbp/running-with-administrator-privileges/)。fastsh 当前版本的兼容性、输出完整性及实际性能以验收结果为准。
