# preview11c.ps1 — 给 11c 的排版截图用：起一个预览实例（假 key、组 a–d、带组备注），灌样例流量，按给定的"宽,高,名字[,tab]"截几张图。
# 用法: pwsh -File preview11c.ps1 [-Gen] 1536,720,u1 1366,650,u2 …   （-Gen = 重新灌一遍样例流量，约 1 ~ 2 分钟；实例已经在跑且数据没变就不用）
# 实例和样例流量由 preview_setup.ps1 / preview_gen.mjs 那一套起，这里只多做两件事：keys.json 里加 group_notes、按参数截图。
param([switch]$Gen)
$ErrorActionPreference = 'Continue'
$d = Join-Path ([IO.Path]::GetTempPath().TrimEnd('\')) 'ai\relay-retry-proxy\dev'; $p = "$d\preview"
$utf8 = [Text.UTF8Encoding]::new($false)
$edge = 'C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe'
$alive = $false
$pvUser = 'preview'; $pvPass = 'preview-pass'
$pvHdr = @{ Authorization = 'Basic ' + [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes("${pvUser}:${pvPass}")) }
try { $alive = (Invoke-RestMethod -Uri 'http://127.0.0.1:8421/__relay_proxy_health' -TimeoutSec 3 -NoProxy -Headers $pvHdr).build } catch { }
if ($Gen -or -not $alive) {
    & pwsh -NoLogo -NoProfile -File "$PSScriptRoot\preview_setup.ps1" 1000,700,tmp 2>&1 | Select-Object -Last 4
    $alive = $true
}
$keys = Get-Content "$p\keys.json" -Raw | ConvertFrom-Json -AsHashtable
if (-not $keys.ContainsKey('group_notes') -or $keys.group_notes.Count -ne 5) {
    $keys.group_notes = [ordered]@{ a = 'rocky'; b = 'hxj'; c = 'mse'; d = 'zy'; e = 'czc' }
    [IO.File]::WriteAllText("$p\keys.json", ($keys | ConvertTo-Json -Depth 5), $utf8)
    Start-Sleep -Seconds 4          # 等 2 秒一次的热加载
}
"build=$alive  notes=" + ((Get-Content "$p\keys.json" -Raw | ConvertFrom-Json -AsHashtable).group_notes | ConvertTo-Json -Compress)
# "鼠标停在某格上"的静态页面：无头浏览器没法悬停，就给某一格加上 hov 类（和 :hover 同样式）。两个参数：第几张图（0 / 1）、倒数第几格
function Save-HoverPage([int]$chart, [int]$fromEnd, [string]$file) {
    $html = (curl.exe -s --noproxy '*' -m 8 -u "${pvUser}:${pvPass}" 'http://127.0.0.1:8421/__relay_proxy_recent') -join "`n"
    $html = $html.Replace('</style>', '.x.hov .hit{fill:rgba(255,255,255,.07)}.x.hov .ro{opacity:1}</style>')
    $ms = [regex]::Matches($html, '<g class="x">')
    $i = $ms[$chart * 144 + (144 - $fromEnd)].Index
    $html = $html.Substring(0, $i) + '<g class="x hov">' + $html.Substring($i + '<g class="x">'.Length)
    [IO.File]::WriteAllText($file, $html, $utf8)
}
$specs = @($args | Where-Object { $_ -ne '-Gen' })
$i = 0
foreach ($s in $specs) {
    $w, $h, $f, $extra = $s -split ','
    $file = "$p\shot-$f.png"
    if (Test-Path $file) { Remove-Item $file -Force }
    if ($extra) {
        $c, $from = $extra.Split(':'); Save-HoverPage ([int]$c) ([int]$from) "$p\hover-$f.html"
        $url = "file:///$($p.Replace('\', '/'))/hover-$f.html"
    } else { $url = "http://${pvUser}:${pvPass}@127.0.0.1:8421/__relay_proxy_recent" }
    Start-Process -FilePath $edge -Wait -WindowStyle Hidden -ArgumentList @('--headless=new', '--disable-gpu', '--no-first-run', '--hide-scrollbars', "--user-data-dir=$p\edge-profile-$i", "--screenshot=$file", "--window-size=$w,$h", $url)
    $i++
    if (Test-Path $file) { "shot: $f  ${w}x${h}  $((Get-Item $file).Length) bytes" } else { "shot FAILED: $f" }
}
