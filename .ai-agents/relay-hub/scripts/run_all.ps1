# run_all.ps1 — 在 PowerShell 工具里把全部套件按顺序跑一遍（PowerShell 套件必须在 PowerShell 里跑、一个接一个：它们共用端口）。
# 顺序同 测试套件.md：test_chain → test_keys → test_perf → test_recent → test_ajax → test_persist → test_sessions → test_upstreams → test_sticky → test_force → test_settings → test_model_switch → test_release_routing → test_resources → test_routing_core → test_go_free → test_chat（2026-12-29a 新增对话与看板路径套件）→ test_latency_dash（2027-01-02a 看板延迟与首字节分段）。
# 跑的时候别同时开别的重活（无头 Edge、本地镜像）：test_recent 的 W9 按真实时钟量输出速率，被抢了 CPU 会偏。
# 用法: pwsh -NoLogo -NoProfile -File .\run_all.ps1 [-Only test_recent.ps1,test_ajax.mjs] [-OutDir <目录>]
#   -Only    只跑这几个（逗号分隔；默认全部）
#   -OutDir  每个套件的完整输出落到这里（suite_<名字>.out），默认 %TEMP%\ai\relay-retry-proxy\dev\suites
# 屏幕上只打印每个套件的 FAIL 行、最后的 PASS= 行和 PowerShell 自己的报错；退出码 = 没过的套件数。
param([string[]]$Only = @(), [string]$OutDir = '')
Set-Location $PSScriptRoot
$Only = @($Only | ForEach-Object { $_ -split ',' } | ForEach-Object { $_.Trim() } | Where-Object { $_ })   # pwsh -File 把 "a,b" 当成一个字符串传进来：这里按逗号拆开
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
if (-not $OutDir) { $OutDir = Join-Path $env:TEMP 'ai\relay-retry-proxy\dev\suites' }
New-Item -ItemType Directory -Force $OutDir | Out-Null
$all = 'test_chain.ps1', 'test_keys.ps1', 'test_perf.ps1', 'test_recent.ps1', 'test_ajax.mjs', 'test_persist.mjs', 'test_sessions.mjs', 'test_upstreams.mjs', 'test_sticky.mjs', 'test_force.mjs', 'test_settings.mjs', 'test_model_switch.mjs', 'test_release_routing.mjs', 'test_resources.mjs', 'test_routing_core.mjs', 'test_go_free.mjs', 'test_chat.mjs', 'test_latency_dash.mjs'
$list = if ($Only.Count) { @($all | Where-Object { $Only -contains $_ }) } else { $all }
if (-not $list.Count) { "no suite selected"; exit 1 }
$bad = 0
foreach ($s in $list) {
    if (-not (Test-Path ".\$s")) { "=== $s MISSING"; $bad++; continue }
    $name = $s -replace '\.(ps1|mjs)$', ''
    $sw = [Diagnostics.Stopwatch]::StartNew()
    if ($s.EndsWith('.ps1')) { pwsh -NoLogo -NoProfile -File ".\$s" 2>&1 | Out-File -Encoding utf8 "$OutDir\suite_$name.out" }
    else { node $s 2>&1 | Out-File -Encoding utf8 "$OutDir\suite_$name.out" }
    $rc = $LASTEXITCODE
    if ($rc -ne 0) { $bad++ }
    "=== $s exit=$rc ($([int]$sw.Elapsed.TotalSeconds)s)"
    Get-Content "$OutDir\suite_$name.out" -Encoding utf8 | Select-String '^FAIL|^PASS|Exception|not recognized|Cannot find|Error:' | ForEach-Object { $_.Line.Substring(0, [Math]::Min(400, $_.Line.Length)) }
}
"=== ALL SUITES DONE failed=$bad"
exit $bad
