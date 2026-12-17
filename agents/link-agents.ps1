#requires -Version 5.1
<#
.SYNOPSIS
    把当前 OS 用户的 <用户目录>\.agents 指向本脚本所在目录（目录联接 / junction）。

.DESCRIPTION
    本脚本在 D:\projs\ai-agents\agents。项目根是上一级 ai-agents。联接只覆盖这一层
    （AGENTS.md、skills、sync.bat），不覆盖整个仓库。之后各代理读写 ~\.agents 时，
    读写的就是这个 agents 目录。

    联接位置上原有的东西这样处理，全程不删除任何有内容的目录：
      不存在           直接创建联接。
      已指向本项目      什么都不做（可重复执行）。
      指向别处的联接    重新指向本项目；换下来的旧联接只删链接本身，原目标内容不动。
      空目录           删除空目录，创建联接。
      普通目录         1) 把「旧目录里有、项目里没有」的文件复制进项目（不覆盖项目已有文件）；
                       2) 旧目录改名为 .agents.bak-<时间戳>；
                       3) 创建联接。创建失败时会把旧目录改回原名。
    两边都有但内容不同的文件保留项目版本并列出来，旧版本留在改名后的目录里，需要的话自己合并。
    旧目录里的 .git 不合并。

.PARAMETER Check
    只报告当前状态和将要做的事，不做任何修改。退出码 0 = 已经指向本项目，2 = 还没有。

.PARAMETER Yes
    不询问确认，直接执行。标准输入不是终端时必须带这个开关。

.PARAMETER Unlink
    撤销联接：只删除联接本身（项目目录不动），再把最新的 .agents.bak-<时间戳> 改回 .agents。
    改回来的是切换当时的内容；切换之后在项目里做的改动不会带回旧目录。

.PARAMETER LinkPath
    要指向项目的目录，默认 <当前用户目录>\.agents。

.EXAMPLE
    PS> .\link-agents.ps1 -Check
    查看当前状态和计划。

.EXAMPLE
    PS> .\link-agents.ps1
    显示计划，确认后执行。

.EXAMPLE
    PS> .\link-agents.ps1 -Yes
    不询问，直接执行（新机器 clone 之后运行一次即可）。

.EXAMPLE
    PS> .\link-agents.ps1 -Unlink
    撤销联接并恢复切换前的目录。

.NOTES
    退出码：0 = 完成 / 本来就指向本项目；1 = 失败或未确认；2 = 仅 -Check 且还没指向本项目。
    不要 dot-source 这个脚本（里面有 exit）。执行策略不允许运行脚本时，用
    pwsh -ExecutionPolicy Bypass -File .\link-agents.ps1 调用。
    删联接用 rmdir <联接> 或本脚本的 -Unlink，不要用 Remove-Item -Recurse。
#>
[CmdletBinding()]
param(
    [switch]$Check,
    [switch]$Yes,
    [switch]$Unlink,
    [string]$LinkPath
)

Set-StrictMode -Version 2.0
$ErrorActionPreference = 'Stop'
$ReparsePoint = [IO.FileAttributes]::ReparsePoint

function Show-Status([string]$Message) { Write-Host $Message -ForegroundColor Cyan }
function Show-Result([string]$Message) { Write-Host $Message -ForegroundColor Green }
function Show-Alert([string]$Message) { Write-Host $Message -ForegroundColor Yellow }
function Show-Failure([string]$Message) { Write-Host $Message -ForegroundColor Red }

function Get-LinkTarget([string]$Path) {
    # $Path 是链接（联接 / 符号链接）时返回它指向的绝对路径（不带末尾反斜杠），否则返回 $null
    $item = Get-Item -LiteralPath $Path -Force
    if (-not ($item.Attributes -band $ReparsePoint)) { return $null }
    $target = @($item.Target) | Where-Object { $_ } | Select-Object -First 1
    if (-not $target) { return $null }
    if (-not [IO.Path]::IsPathRooted($target)) { $target = Join-Path (Split-Path -Parent $Path) $target }
    return $target.TrimEnd('\')
}

function Resolve-RealPath([string]$Path) {
    # 从 $Path 逐级往上找链接并换成它的真实目标；不是经由链接到达的路径原样返回
    $p = $Path.TrimEnd('\')
    $rest = ''
    while ($p) {
        $t = Get-LinkTarget $p
        if ($t) {
            if ($rest) { return (Join-Path $t $rest).TrimEnd('\') }
            return $t
        }
        $leaf = Split-Path -Leaf $p
        if ($rest) { $rest = $leaf + '\' + $rest } else { $rest = $leaf }
        $p = Split-Path -Parent $p
    }
    return $Path.TrimEnd('\')
}

function Test-IsGitPath([string]$RelativePath) {
    return ($RelativePath -eq '.git' -or $RelativePath.StartsWith('.git\'))
}

function Get-Tree([string]$Root) {
    # 列出 $Root 下的文件（相对路径 -> FileInfo）和目录（相对路径）；不跟随链接
    $files = @{}
    $dirs = New-Object System.Collections.Generic.List[string]
    $stack = New-Object System.Collections.Stack
    $stack.Push($Root)
    $len = $Root.Length + 1
    while ($stack.Count -gt 0) {
        foreach ($e in ([IO.DirectoryInfo]$stack.Pop()).EnumerateFileSystemInfos()) {
            if ($e.Attributes -band $ReparsePoint) { continue }
            $rel = $e.FullName.Substring($len)
            if ($e -is [IO.DirectoryInfo]) { $dirs.Add($rel); $stack.Push($e.FullName) } else { $files[$rel] = $e }
        }
    }
    [pscustomobject]@{ Files = $files; Dirs = $dirs }
}

function Get-FileDigest([string]$Path) {
    # 文件的 SHA256。用 .NET 而不是 Get-FileHash：后者是脚本模块里的函数，Windows PowerShell 5.1
    # 从 pwsh 7 里被程序拉起时继承了 pwsh 的 PSModulePath，会找不到它。
    $sha = [Security.Cryptography.SHA256]::Create()
    try {
        $stream = [IO.File]::OpenRead($Path)
        try { return [BitConverter]::ToString($sha.ComputeHash($stream)) }
        finally { $stream.Close() }
    }
    finally { $sha.Dispose() }
}

function New-Junction([string]$Link, [string]$Target) {
    # mklink /J 创建联接，不需要管理员。按原始命令行传参，路径里的空格不会被 PowerShell 重新转义。
    $psi = New-Object System.Diagnostics.ProcessStartInfo
    $psi.FileName = $env:ComSpec
    $psi.Arguments = '/d /c mklink /J "' + $Link + '" "' + $Target + '"'
    $psi.UseShellExecute = $false
    $psi.CreateNoWindow = $true
    $psi.RedirectStandardOutput = $true
    $psi.RedirectStandardError = $true
    $p = [Diagnostics.Process]::Start($psi)
    $out = $p.StandardOutput.ReadToEnd() + $p.StandardError.ReadToEnd()
    $p.WaitForExit()
    if ($p.ExitCode -ne 0) { throw "mklink 失败（退出码 $($p.ExitCode)）：$($out.Trim())" }
}

function Remove-Link([string]$Path) {
    # 非递归删除，只去掉链接本身，它指向的目录里的文件不受影响
    if (-not (Get-LinkTarget $Path)) { throw "拒绝删除：$($Path) 不是链接" }
    [IO.Directory]::Delete($Path, $false)
}

function Test-Inside([string]$Child, [string]$Parent) {
    # $Child 是否等于 $Parent 或位于 $Parent 之内（不区分大小写）
    return $Child.Equals($Parent, [StringComparison]::OrdinalIgnoreCase) -or
        $Child.StartsWith($Parent + '\', [StringComparison]::OrdinalIgnoreCase)
}

function Confirm-Plan {
    if ($Check) { Show-Status '-Check：只做了检查，没有修改任何东西。'; exit 2 }
    if ($Yes) { return }
    if ([Console]::IsInputRedirected) { throw '标准输入不是终端，没法询问确认；直接执行请加 -Yes。没有修改任何东西。' }
    $answer = Read-Host '继续？[Y/N]'
    if ($answer -notmatch '^(y|yes)$') { Show-Alert '已取消，没有修改任何东西。'; exit 1 }
}

try {
    if ($env:OS -ne 'Windows_NT') { throw '这个脚本只支持 Windows。' }
    if (-not $PSScriptRoot) { throw '请以脚本文件的方式运行，例如：pwsh -File .\link-agents.ps1' }

    # 项目目录 = 脚本所在目录；经由联接运行（例如 ~\.agents\link-agents.ps1）时取联接的真实目标
    $target = [IO.Path]::GetFullPath((Resolve-RealPath $PSScriptRoot)).TrimEnd('\')
    if ($target.Length -le 3) { throw "项目目录不能是磁盘根目录：$($target)" }
    if ($target.StartsWith('\\')) { throw "项目目录必须在本地磁盘上（联接不能指向网络路径）：$($target)" }

    # 联接位置 = 当前 OS 用户的 .agents
    if (-not $LinkPath) {
        $profileDir = [Environment]::GetFolderPath('UserProfile')
        if (-not $profileDir) { $profileDir = $env:USERPROFILE }
        if (-not $profileDir) { throw '取不到当前用户的目录，请用 -LinkPath 指定。' }
        $LinkPath = Join-Path $profileDir '.agents'
    }
    $link = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($LinkPath).TrimEnd('\')
    $linkParent = Split-Path -Parent $link
    $linkName = Split-Path -Leaf $link

    if (Test-Inside $target $link) { throw "项目目录在 $($link) 里面，联接会指向自己。请在项目的真实目录里运行本脚本。" }
    if (Test-Inside $link $target) { throw "$($link) 在项目目录里面，联接会指向自己。请检查 -LinkPath。" }

    # 联接位置现在的状态：missing / dir（普通目录）/ link（联接或符号链接）
    $item = Get-Item -LiteralPath $link -Force -ErrorAction SilentlyContinue
    $state = 'missing'
    $current = $null
    if ($item) {
        if (-not $item.PSIsContainer) { throw "$($link) 是一个文件而不是目录，请先手动处理它。" }
        $current = Get-LinkTarget $link
        if ($current) { $state = 'link' } else { $state = 'dir' }
    }

    $stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
    $backupName = $linkName + '.bak-' + $stamp
    $oldLinkName = $linkName + '.old-' + $stamp

    if ($Unlink) {
        if ($state -ne 'link') { Show-Result "无需撤销：$($link) 不是链接。"; exit 0 }
        $backup = Get-ChildItem -LiteralPath $linkParent -Directory -Force -Filter ($linkName + '.bak-*') |
            Where-Object { -not ($_.Attributes -band $ReparsePoint) } |
            Sort-Object Name -Descending | Select-Object -First 1
        Show-Status "将删除联接本身：$($link)（它指向的 $($current) 不动）。"
        if ($backup) {
            Show-Status "然后把备份改回来：$($backup.Name)  ->  $($linkName)"
        }
        else {
            Show-Alert '没有找到备份目录；撤销后这个位置就是空的，原来的内容需要自己放回去。'
        }
        Confirm-Plan
        Remove-Link $link
        if ($backup) {
            try { Rename-Item -LiteralPath $backup.FullName -NewName $linkName }
            catch { throw "联接已删除，但备份改回原名失败。请手动把 $($backup.FullName) 改名为 $($linkName)。（$($_.Exception.Message)）" }
            Show-Result "已撤销联接，并恢复切换前的目录：$($link)"
        } else {
            Show-Result "已撤销联接：$($link)"
        }
        exit 0
    }

    $old = $null
    $toCopy = @(); $conflicts = @(); $newDirs = @()
    $skippedGit = 0; $isEmpty = $false

    if ($state -eq 'link' -and $current -eq $target) {
        Show-Result "已经指向本项目，不用处理：$($link)  ->  $($target)"
        exit 0
    }

    Show-Status "项目目录：$($target)"
    Show-Status "联接位置：$($link)（当前用户 $($env:USERNAME)）"

    if ($state -eq 'link') {
        Show-Status "状态：已是指向别处的联接（$($current)），将改为指向项目目录。"
    }
    elseif ($state -eq 'dir') {
        $old = Get-Tree $link
        $new = Get-Tree $target
        $isEmpty = ($old.Files.Count -eq 0 -and $old.Dirs.Count -eq 0)
        if ($isEmpty) {
            Show-Status "状态：$($link) 是空目录，将删除它并创建联接。"
        }
        else {
            $newDirSet = New-Object 'System.Collections.Generic.HashSet[string]' -ArgumentList ([StringComparer]::OrdinalIgnoreCase)
            foreach ($d in $new.Dirs) { [void]$newDirSet.Add($d) }
            foreach ($rel in @($old.Files.Keys)) {
                if (Test-IsGitPath $rel) { $skippedGit++; continue }
                if (-not $new.Files.ContainsKey($rel)) { $toCopy += $rel; continue }
                $oldFile = $old.Files[$rel]; $newFile = $new.Files[$rel]
                if ($newFile.Length -ne $oldFile.Length -or (Get-FileDigest $oldFile.FullName) -ne (Get-FileDigest $newFile.FullName)) {
                    $conflicts += $rel
                }
            }
            $newDirs = @($old.Dirs | Where-Object { -not (Test-IsGitPath $_) -and -not ($newDirSet.Contains($_)) })
            Show-Status "状态：$($link) 是普通目录，将改名为 $($backupName)，然后创建联接。"
            Show-Status "  旧目录里有、项目里没有的文件：$($toCopy.Count) 个，复制进项目（不覆盖项目已有的文件）。"
            Show-Status "  两边都有但内容不同：$($conflicts.Count) 个，保留项目版本，旧版本在 $($backupName) 里。"
            $conflicts | Select-Object -First 20 | ForEach-Object { Show-Alert "      $($_)" }
            if ($conflicts.Count -gt 20) { Show-Alert "      ……另有 $($conflicts.Count - 20) 个" }
        }
        if ($skippedGit -gt 0) { Show-Alert "  旧目录里的 .git（$($skippedGit) 个文件）不合并，留在 $($backupName)。" }
    }
    else {
        Show-Status "状态：$($link) 不存在，直接创建联接。"
    }
    Confirm-Plan

    $aside = ''      # 联接位置上原有的东西被挪到了哪里；创建联接失败时据此还原
    $asidePath = $null
    if ($state -eq 'dir' -and $isEmpty) {
        [IO.Directory]::Delete($link, $false)      # 只删得掉空目录
        $aside = 'empty'
    }
    elseif ($state -eq 'dir') {
        # 1) 旧目录里有、项目里没有的文件补进项目。这一步出任何错都发生在改名之前，.agents 保持原样。
        try {
            foreach ($d in $newDirs) { [void][IO.Directory]::CreateDirectory((Join-Path $target $d)) }
            foreach ($rel in $toCopy) {
                $to = Join-Path $target $rel
                [void][IO.Directory]::CreateDirectory((Split-Path -Parent $to))
                [IO.File]::Copy($old.Files[$rel].FullName, $to, $false)
            }
        }
        catch { throw "把旧目录的文件复制进项目时失败（$($_.Exception.Message)）。$($link) 没有改动，处理好后重新运行。" }
        if ($toCopy.Count -gt 0) { Show-Result "已把 $($toCopy.Count) 个文件复制进项目目录。" }
        # 2) 旧目录改名备份
        try { Rename-Item -LiteralPath $link -NewName $backupName }
        catch { throw "把 $($link) 改名失败，多半是有程序正在使用它（终端的当前目录在里面、编辑器、同步工具等）。$($link) 没有改动，关闭后重新运行。" }
        $aside = 'backup'
    }
    elseif ($state -eq 'link') {
        Rename-Item -LiteralPath $link -NewName $oldLinkName     # 只给联接本身改名，它指向的目录不动
        $aside = 'oldlink'
    }
    if ($aside -eq 'backup') { $asidePath = Join-Path $linkParent $backupName }
    if ($aside -eq 'oldlink') { $asidePath = Join-Path $linkParent $oldLinkName }

    # 3) 创建联接；失败就把原来的东西放回去
    try { New-Junction $link $target }
    catch {
        $cause = $_.Exception.Message
        $restored = ''
        try {
            if ($aside -eq 'backup' -or $aside -eq 'oldlink') {
                Rename-Item -LiteralPath $asidePath -NewName $linkName
                $restored = '原来的目录已经放回原处。'
            }
            elseif ($aside -eq 'empty') {
                [void][IO.Directory]::CreateDirectory($link)
                $restored = '原来的空目录已经建回来。'
            }
        }
        catch {
            if ($asidePath) { $restored = "原来的东西现在叫 $($asidePath)，请手动把它改回 $($linkName)。" }
            else { $restored = '原来的空目录没有建回来，需要的话请手动创建。' }
        }
        throw "创建联接失败：$($cause) $($restored)"
    }
    if ($aside -eq 'oldlink') { Remove-Link $asidePath }

    $now = Get-LinkTarget $link
    if ($now -ne $target) { throw "校验失败：$($link) 指向的是 '$($now)'，应该是 '$($target)'。" }
    if ($aside -eq 'backup') { Show-Result "旧目录已改名为：$($asidePath)" }
    Show-Result "完成：$($link)  ->  $($target)"
    if (Test-Path -LiteralPath (Join-Path $target '.stfolder') -PathType Container) {
        Show-Alert '提示：项目里有 Syncthing 的标记目录 .stfolder。联接之后 Syncthing 经由 .agents 同步的是整个项目目录，.git 和本脚本也会被同步过去；不想要的话加 .stignore，或在 Syncthing 里移除这个目录。'
    }
    exit 0
}
catch {
    Show-Failure "失败：$($_.Exception.Message)"
    exit 1
}
