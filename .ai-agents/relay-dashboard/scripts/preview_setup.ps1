# preview_setup.ps1 — 起一个预览用的代理实例（9 个假 key、4 个组，和生产一样的权重与末 4 位），灌样例流量，把三个 tab 各截一张图看排版。
# 参数（可选）: 宽,高,名字 …；不给就截 1400 宽的三个 tab + 1100 宽的用量 tab
$ErrorActionPreference = 'Continue'
$d = Join-Path ([IO.Path]::GetTempPath().TrimEnd('\')) 'ai\relay-retry-proxy\dev'; New-Item -ItemType Directory -Force $d | Out-Null; $p = "$d\preview"; $mockDir = $PSScriptRoot
. "$PSScriptRoot\lib\relay-build.ps1"   # Copy-RelayBuild：复制代理的一份 build（入口 + core\），母本路径也在这里解析
$utf8 = [Text.UTF8Encoding]::new($false)
$edge = 'C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe'
# 截图清单：参数是"宽,高,名字[,tab]"；不给就截默认的几张。if 的外面套一层 @()：只给一个参数时 if 的输出会被拆成单个哈希表，后面 $shots += 会变成"合并哈希表"而报重复键
$pvUser = 'preview'; $pvPass = 'preview-pass'   # 预览实例的管理口令（假的；2026-12-17a 起管理端点统一要 Basic Auth）
$pvBase = "http://${pvUser}:${pvPass}@127.0.0.1:8421"
$shots = @(if ($args.Count -gt 0) { @($args | ForEach-Object { $w, $h, $f, $tab = $_ -split ','; @{ w = $w; h = $h; f = $f; tab = $tab; file = "$p\shot-$f.png"; url = if ($tab) { "${pvBase}/__relay_proxy_recent?tab=$tab" } else { "$pvBase/__relay_proxy_recent" } } }) } else {
    @(@{ w = 1400; h = 620; f = 'usage'; tab = ''; url = "${pvBase}/__relay_proxy_recent" },
      @{ w = 1400; h = 1040; f = 'recent'; tab = 'recent'; url = "${pvBase}/__relay_proxy_recent?tab=recent" },
      @{ w = 1400; h = 620; f = 'groups'; tab = 'groups'; url = "${pvBase}/__relay_proxy_recent?tab=groups" },
      @{ w = 1100; h = 620; f = 'usage-1100'; tab = ''; url = "${pvBase}/__relay_proxy_recent" })
})

New-Item -ItemType Directory -Force $p | Out-Null
Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object { $_.CommandLine -match 'mock_chain.mjs" 4019|ai\\relay-retry-proxy\\dev\\preview' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -Confirm:$false }
Start-Sleep -Milliseconds 600
$fake = "`n// PREVIEW ONLY：Date.now() 改读同目录的 now.txt（没有这个文件 = 真实时间）`ntry { const __real = Date.now; Date.now = () => { try { const v = Number(fs.readFileSync(path.join(__dirname, 'now.txt'), 'utf8')); return v > 0 ? v : __real(); } catch { return __real(); } }; } catch { }`n"
$null = Copy-RelayBuild -To $p -Append $fake -Transform { param($text) $text.Replace('<meta http-equiv="refresh" content="5">', '<meta http-equiv="refresh" content="3600">') }   # 预览时不自动刷新，免得截图撞上重载
if (Test-Path "$p\now.txt") { Remove-Item "$p\now.txt" -Force }
$pvSha = [Security.Cryptography.SHA256]::Create(); $pvHash = ([BitConverter]::ToString($pvSha.ComputeHash([Text.Encoding]::UTF8.GetBytes("${pvUser}:${pvPass}")))).Replace('-', '').ToLower()
$cfg = [ordered]@{ upstream = 'http://127.0.0.1:4019'; port = 8421; host = '127.0.0.1'; max_concurrent = 0; retry_waits_ms = @(300, 600); fallbacks = @{ 'minimax-m4' = @('glm-5.4', 'kimi-k3'); 'MiniMax-M3.1-Flash' = @('glm-5.3-flash') }; fallback_error_pattern = '2056|Token Plan|使用上限|公平使用'; fallback_cooldown_ms = 300000; fallback_probe_ms = 30000; key_pool_file = ($p.Replace('\', '/') + '/keys.json'); key_probes_per_level = 6; recent_page_count = 20; recent_page_user = $pvUser; recent_page_pass_sha256 = $pvHash }
[IO.File]::WriteAllText("$p\relay-proxy.config.json", ($cfg | ConvertTo-Json -Depth 5), $utf8)
# 9 个假 key，末 4 位、组、顺序和生产的池子一致（a×5、b×2、c×1、d×1），所以分到的颜色也就是生产的颜色
$keys = @('TOK4|a', 'alCx|a', 'BGS1|a', 'pF5a|b', '9J4D|a', 'xiX7|a', 'qIzH|c', '95GL|b', 'p4AJ|d') | ForEach-Object { $t, $g = $_ -split '\|'; [ordered]@{ key = "sk-preview-00000000-$t"; group = $g } }
[IO.File]::WriteAllText("$p\keys.json", ([ordered]@{ group_weights = [ordered]@{ a = 2; b = 4; c = 4; d = 4 }; keys = @($keys); allow = @('client-ok') } | ConvertTo-Json -Depth 5), $utf8)
Start-Process node -ArgumentList "`"$mockDir\mock_chain.mjs`" 4019" -WindowStyle Hidden | Out-Null
# 给 9 个假 key 记上中转分组名（和线上的池子一一对应，见 汇总文档第 2 节），"分组与权重"里每个 key 后面显示的中转分组才像线上的（不设的话 mock 拿 key 自己顶替，代理会当成"像 key"不显示）
$rgOf = @{ 'TOK4' = 'jszt'; 'alCx' = 'zhmd'; 'BGS1' = 'huyi'; 'pF5a' = 'zhgyl'; '9J4D' = 'yunwei'; 'xiX7' = 'fuwuduan'; 'qIzH' = 'zhgyl'; '95GL' = 'huyi'; 'p4AJ' = 'huyi' }   # 末 4 位以数字开头的要加引号
Start-Sleep -Milliseconds 700
foreach ($tail in $rgOf.Keys) { $null = curl.exe -s --noproxy '*' -m 3 "http://127.0.0.1:4019/__set?rg=sk-preview-00000000-${tail}:$($rgOf[$tail])" }
Start-Process node -ArgumentList "`"$p\relay-retry-proxy.mjs`"" -WindowStyle Hidden | Out-Null
Start-Sleep -Seconds 2
node "$PSScriptRoot\preview_gen.mjs" $p
if ($LASTEXITCODE -ne 0) { "preview_gen failed: $LASTEXITCODE" }
foreach ($tab in 'usage', 'recent', 'groups') { $arr = @(curl.exe -s --noproxy '*' -m 5 -u "${pvUser}:${pvPass}" "http://127.0.0.1:8421/__relay_proxy_recent?tab=$tab"); "tab=$tab lines=$($arr.Count) chars=$(($arr -join "`n").Length)" }
# 另存一份"鼠标停在某一日格上"的静态页面：无头浏览器没法悬停，就给倒数第 4 格加上悬停样式，用来看读数的排版
$html = (curl.exe -s --noproxy '*' -m 5 -u "${pvUser}:${pvPass}" 'http://127.0.0.1:8421/__relay_proxy_recent') -join "`n"
$hits = [regex]::Matches($html, '<g class="x">')
if ($hits.Count -gt 4) { $i = $hits[$hits.Count - 4].Index; $html = $html.Substring(0, $i) + '<g class="x hov">' + $html.Substring($i + '<g class="x">'.Length); $html = $html.Replace('</style>', '.x.hov .hit{fill:rgba(255,255,255,.07)}.x.hov .ro{opacity:1}</style>'); [IO.File]::WriteAllText("$p\hover.html", $html, $utf8); $shots += @{ w = 1400; h = 620; f = 'usage-hover' } }
foreach ($s in $shots) {
    $url = if ($s.f -eq 'usage-hover') { "file:///$($p.Replace('\', '/'))/hover.html" } else { $s.url }
    $file = "$p\shot-$($s.f).png"
    if (Test-Path $file) { Remove-Item $file -Force }
    Start-Process -FilePath $edge -Wait -WindowStyle Hidden -ArgumentList @('--headless=new', '--disable-gpu', '--no-first-run', '--hide-scrollbars', "--user-data-dir=$p\edge-profile", "--screenshot=$file", "--window-size=$($s.w),$($s.h)", $url)
    if (Test-Path $file) { "shot: $file  $((Get-Item $file).Length) bytes" } else { "shot FAILED: $file" }
}
