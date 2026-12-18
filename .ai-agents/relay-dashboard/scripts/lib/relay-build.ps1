# relay-build.ps1 — 一份 build 有哪些文件、怎么复制（PowerShell 版；node 脚本用 lib\relay-build.mjs，规则相同）。
# 规则：build = 入口 relay-retry-proxy.mjs + core\ 目录下的全部 *.mjs（按文件名排序）。入口用相对路径 import .\core\*.mjs，
# 所以复制时必须连 core\ 一起、保持相对位置。旧的单文件 build（2026-12-16h 及更早）没有 core\，照样适用。
# 用法：. "$PSScriptRoot\lib\relay-build.ps1"；然后 Copy-RelayBuild -To <目录>

function Get-RelayBuildDir { return (Resolve-Path (Join-Path $PSScriptRoot '..\..\..\..\relay-dashboard')).Path }   # 开发母本所在的目录（仓库里的 relay-dashboard\）：lib → scripts → relay-dashboard → .ai-agents → 仓库根

function Get-RelayBuildFiles([string]$From = (Get-RelayBuildDir)) {
    $out = @('relay-retry-proxy.mjs')
    $core = Join-Path $From 'core'
    if (Test-Path $core) { $out += @(Get-ChildItem $core -Filter '*.mjs' -File | Sort-Object Name | ForEach-Object { 'core\' + $_.Name }) }
    return $out
}

# 复制一份 build 到 $To：入口存成 $EntryName（默认 relay-retry-proxy.mjs），core\ 原样放到 $To\core\。
# -Append 接在入口内容的最后（测试副本追加的假时钟）；-Transform 可以改写入口的内容。返回入口的完整路径
function Copy-RelayBuild {
    param([Parameter(Mandatory = $true)][string]$To, [string]$From = (Get-RelayBuildDir), [string]$EntryName = 'relay-retry-proxy.mjs', [string]$Append = '', [scriptblock]$Transform)
    New-Item -ItemType Directory -Force $To | Out-Null
    $utf8 = [Text.UTF8Encoding]::new($false)
    foreach ($rel in (Get-RelayBuildFiles $From)) {
        $src = Join-Path $From $rel
        if ($rel -eq 'relay-retry-proxy.mjs') {
            $text = [IO.File]::ReadAllText($src)
            if ($Transform) { $text = & $Transform $text }
            $dst = Join-Path $To $EntryName
            [IO.File]::WriteAllText($dst, $text + $Append, $utf8)
        } else {
            $dst = Join-Path $To $rel
            New-Item -ItemType Directory -Force (Split-Path -Parent $dst) | Out-Null
            Copy-Item $src $dst -Force
        }
    }
    return (Join-Path $To $EntryName)
}
