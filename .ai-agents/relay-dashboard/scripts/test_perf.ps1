# test_perf.ps1 - 代理"不拖慢请求"的几项（隔离的本地实例：代理 8422 + mock 上游 4018；线上不碰）：
#   发给中转的大请求体先 gzip、中转没解开时自动改回不压缩；兜底改 model 只换一个值且内容不变；到上游的连接确实复用；
#   查询页面 / 日志里记下请求体大小、gzip 后大小、首字节时间；
#   边收边压边发（P11–P18）：收和传重叠、上传途中被掐 / 客户端中途断开 / 中转不收分块 / 提前回错 / 被报额度错误时都走对、连接照样复用。
$ErrorActionPreference = 'Continue'
$t = Join-Path ([IO.Path]::GetTempPath().TrimEnd('\')) 'ai\relay-retry-proxy\dev'; New-Item -ItemType Directory -Force $t | Out-Null; $p = "$t\perf"; $mockDir = $PSScriptRoot
. "$PSScriptRoot\lib\relay-build.ps1"   # Copy-RelayBuild：复制代理的一份 build（入口 + core\），母本路径也在这里解析
$utf8 = [Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding = $utf8; $OutputEncoding = $utf8
$script:pass = 0; $script:fail = 0
$ClientOk = 'client-ok'
$PageUrl = 'http://127.0.0.1:8422/__relay_proxy_recent'
$Au = @('-u', 'admin:kit-pass-2026')              # 管理端点的口令（2026-12-17 起一律要：本机也没有豁免；假口令在 scripts/lib/relay-test-kit.mjs 里）
$unit = 'The quick brown fox jumps over the lazy dog. 中文内容占一半，用来模拟真实的对话上下文。'

function Check($label, $cond, $detail) {
    if ($cond) { $script:pass++; "PASS  $label" } else { $script:fail++; "FAIL  $label"; "      detail: " + ([string]$detail).Substring(0, [Math]::Min(500, ([string]$detail).Length)) }
}
function Get-TestProcs { $c = Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object { $_.CommandLine -match 'mock_chain|ai\\relay-retry-proxy' }; return @($c) }
function Stop-Procs { Get-TestProcs | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -Confirm:$false }; Start-Sleep -Milliseconds 600 }
function Set-Mock($q) { curl.exe -s --noproxy '*' -m 3 "http://127.0.0.1:4018/__set?$q" | Out-Null }
function Mock { curl.exe -s --noproxy '*' -m 3 http://127.0.0.1:4018/__state | ConvertFrom-Json }
function State { curl.exe -s --noproxy '*' -m 3 @Au http://127.0.0.1:8422/__relay_proxy_health | ConvertFrom-Json }
function Recent { curl.exe -s --noproxy '*' -m 5 @Au 'http://127.0.0.1:8422/__relay_proxy_recent?json=1' | ConvertFrom-Json }
function Start-Proxy { Start-Process node -ArgumentList "`"$p\relay-retry-proxy.mjs`"" -WindowStyle Hidden | Out-Null; Start-Sleep -Seconds 2 }
function Restart-Proxy { Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object { $_.CommandLine -match 'ai\\relay-retry-proxy\\dev\\perf' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -Confirm:$false }; Start-Sleep -Milliseconds 600; Start-Proxy }
function New-Cfg($extra) {
    $o = [ordered]@{ upstream = 'http://127.0.0.1:4018'; port = 8422; host = '127.0.0.1'; max_concurrent = 0; retry_waits_ms = @(300, 600); fallbacks = @{ 'minimax-m4' = @('glm-5.4', 'kimi-k3') }; fallback_error_pattern = '2056|Token Plan|使用上限|公平使用'; fallback_cooldown_ms = 6000; fallback_probe_ms = 3000; key_pool_file = ($p.Replace('\', '/') + '/keys.json'); key_probes_per_level = 6; recent_page_count = 20; recent_page_user = 'admin'; recent_page_pass_sha256 = 'f3a6fd484104d4e42f42651b4fd06b3091ab1deaba23d94148ca7744d45a4ef5' }
    foreach ($k in $extra.Keys) { $o[$k] = $extra[$k] }
    [IO.File]::WriteAllText("$p\relay-proxy.config.json", ($o | ConvertTo-Json -Depth 5), $utf8)
    Start-Sleep -Seconds 3                                   # 触发热加载
}
function Body([string]$model, [int]$repeat, [switch]$ModelLast) {
    $content = $unit * $repeat
    if ($ModelLast) { return '{"max_tokens":16,"stream":false,"messages":[{"role":"user","content":"' + $content + '"}],"model":"' + $model + '"}' }
    return '{"model":"' + $model + '","max_tokens":16,"stream":false,"messages":[{"role":"user","content":"' + $content + '"}]}'
}
function Sha1([string]$s) { [BitConverter]::ToString([Security.Cryptography.SHA256]::HashData([Text.Encoding]::UTF8.GetBytes($s))).Replace('-', '').ToLower() }
function Send([string]$text, [string]$ct = 'application/json') {
    [IO.File]::WriteAllText("$p\req.json", $text, $utf8)
    $code = curl.exe -s --noproxy '*' -m 60 -o "$p\body.out" -w '%{http_code} %{time_starttransfer}' -H "Authorization: Bearer $ClientOk" -H "x-api-key: $ClientOk" -H "content-type: $ct" --data-binary "@$p\req.json" http://127.0.0.1:8422/v1/messages?beta=true
    return [pscustomobject]@{ Code = "$code"; Out = $(if (Test-Path "$p\body.out") { [IO.File]::ReadAllText("$p\body.out", [Text.Encoding]::UTF8) } else { '' }) }
}
function SlowPost([int]$Total, [int]$First, [string]$Mode, [string]$Enc = '', [string]$Auth = 'client-ok', [string]$Sse = '') {
    # 测试客户端 slowpost.mjs：请求体分两段发（中间停 Mode 毫秒；Mode = abort 时发完第一段就断开）；返回 { status, ttfb, total, headers, body }
    $o = node "$PSScriptRoot\slowpost.mjs" 8422 $Total $First $Mode $Enc $Auth '/v1/messages?beta=true' $Sse 2>&1
    return ([string]($o -join "`n") | ConvertFrom-Json)
}
function LogLines { @(Get-Content "$p\relay-proxy.log" -Encoding UTF8) }

"=== setup ==="
Stop-Procs
New-Item -ItemType Directory -Force $p | Out-Null
foreach ($f in 'relay-proxy.log', 'relay-proxy.log.old', 'body.out') { if (Test-Path "$p\$f") { Remove-Item "$p\$f" -Force } }
$null = Copy-RelayBuild -To $p
[IO.File]::WriteAllText("$p\keys.json", '{"group_weights":{"a":2,"b":4,"c":4},"keys":[{"key":"k1","group":"a"},{"key":"k2","group":"a"},{"key":"k3","group":"b"},{"key":"k4","group":"c"}],"allow":["client-ok"]}', $utf8)
New-Cfg @{}
Start-Process node -ArgumentList "`"$mockDir\mock_chain.mjs`" 4018" -WindowStyle Hidden | Out-Null
Start-Proxy
Set-Mock 'm4=up'; Set-Mock 'glm=up'; Set-Mock 'kimi=up'; Set-Mock 'nogzip=0'; $null = curl.exe -s --noproxy '*' -m 3 http://127.0.0.1:4018/__clear
$h = State
Check 'S1 proxy up（build 里是 2026-12-16h，stream 开着）' ($h.ok -and $h.build -eq '2026-12-17a' -and $h.stream.on) ($h | ConvertTo-Json -Compress -Depth 3)

"=== P1 大的 JSON 请求体：gzip 后再发给上游，上游解开后的内容一字不差（现在第一次发是边收边压边发的分块上传） ==="
$txt = Body 'glm-5.4' 2000
$bytes = [Text.Encoding]::UTF8.GetByteCount($txt); $null = curl.exe -s --noproxy '*' -m 3 http://127.0.0.1:4018/__clear
$sw = [Diagnostics.Stopwatch]::StartNew(); $r = Send $txt; $sw.Stop()
$m = Mock
Check 'P1a 客户端拿到 200' ($r.Code -match '^200 ') "code=$($r.Code)"
Check ('P1b 上游收到的是 gzip 过的请求体：线上 {0} KB，解开后 {1} KB（不到原来的 1/5）；解开后的 sha256 和客户端发出的原文一致；模型是 glm-5.4' -f [math]::Round($m.last.wire / 1024), [math]::Round($m.last.plain / 1024)) ($m.gz -eq 1 -and $m.plain -eq 0 -and $m.last.enc -eq 'gzip' -and $m.last.plain -eq $bytes -and $m.last.wire -lt $m.last.plain / 5 -and $m.last.model -eq 'glm-5.4' -and $m.last.hash -eq (Sha1 $txt)) ("gz=$($m.gz) plain=$($m.plain) last=" + ($m.last | ConvertTo-Json -Compress) + ' clientBytes=' + $bytes + ' clientHash=' + (Sha1 $txt))
Check 'P1c 上游解开后正常处理：响应体里有 msgs=1 和 tools=0' ($r.Out -match '"ok":true' -and $r.Out -match 'msgs=1' -and $r.Out -match 'tools=0') ($r.Out.Substring(0, [Math]::Min(160, $r.Out.Length)))
Check 'P1d 上游这次看到的是分块上传：Transfer-Encoding: chunked、没有 Content-Length' ($m.last.te -eq 'chunked' -and $m.last.clen -eq '' -and $m.last.chunks -ge 1) ("te=$($m.last.te) clen=$($m.last.clen)")

"=== P2 小请求体（不到 2 KB）不压缩 ==="
$txtS = Body 'glm-5.4' 1
$bytesS = [Text.Encoding]::UTF8.GetByteCount($txtS); $null = curl.exe -s --noproxy '*' -m 3 http://127.0.0.1:4018/__clear
$r = Send $txtS; $m = Mock
Check 'P2 200；上游收到的是没压缩的请求体（线上字节数 = 原文字节数），带 Content-Length（小请求不压缩、也不边收边发）' ($r.Code -match '^200 ' -and $bytesS -lt 2048 -and $m.gz -eq 0 -and $m.plain -eq 1 -and $m.last.enc -eq '' -and $m.last.wire -eq $bytesS -and $m.last.hash -eq (Sha1 $txtS) -and $m.last.te -eq '' -and $m.last.clen -eq "$bytesS") "bytes=$bytesS gz=$($m.gz) plain=$($m.plain) last=$($m.last | ConvertTo-Json -Compress)"

"=== P3 兜底改 model：只换开头那一个值，其余内容一字不动，照样 gzip ==="
Set-Mock 'm4=down'
$txtM = Body 'minimax-m4' 3200; $txtSwap = $txtM.Replace('"model":"minimax-m4"', '"model":"glm-5.4"')
$null = curl.exe -s --noproxy '*' -m 3 http://127.0.0.1:4018/__clear
$r = Send $txtM; $m = Mock; $j = Recent; $x = @($j.recent)[0]
Check 'P3a minimax-m4 报额度错误 → 改成 glm-5.4 重发成功：客户端 200，兜底头是 glm-5.4，记录里 via=glm-5.4' ($r.Code -match '^200 ' -and $r.Out -match 'hello from glm-5.4' -and $x.via -eq 'glm-5.4' -and $x.status -eq 200) ("code=$($r.Code) via=$($x.via) " + $r.Out.Substring(0, [Math]::Min(120, $r.Out.Length)))
Check ('P3b 上游收到的最后一个请求体：模型是 glm-5.4，其余内容和"把原文里的 model 换掉"完全一致（sha256 相同），是 gzip 过的（{0} KB → {1} KB）' -f [math]::Round($m.last.plain / 1024), [math]::Round($m.last.wire / 1024)) ($m.last.model -eq 'glm-5.4' -and $m.last.hash -eq (Sha1 $txtSwap) -and $m.last.enc -eq 'gzip' -and $m.last.plain -eq [Text.Encoding]::UTF8.GetByteCount($txtSwap) -and $m.gz -ge 2) ("last=" + ($m.last | ConvertTo-Json -Compress) + ' expectedHash=' + (Sha1 $txtSwap) + " gz=$($m.gz) plain=$($m.plain)")
Set-Mock 'm4=up'

"=== P4 model 不在请求体开头：退回解析整个请求体来改，照样成功 ==="
$txtL = Body 'minimax-m4' 1500 -ModelLast
Set-Mock 'm4=down'; $null = curl.exe -s --noproxy '*' -m 3 http://127.0.0.1:4018/__clear
$r = Send $txtL; $m = Mock
Check 'P4 model 在末尾的请求体也能兜底到 glm-5.4，内容长度基本不变（差不超过 10 字节）；model 不在开头时按老路整份发（上游看到 Content-Length）' ($r.Code -match '^200 ' -and $r.Out -match 'hello from glm-5.4' -and $m.last.model -eq 'glm-5.4' -and [math]::Abs($m.last.plain - [Text.Encoding]::UTF8.GetByteCount($txtL)) -le 10 -and $m.last.te -eq '' -and $m.last.clen -ne '') "code=$($r.Code) model=$($m.last.model) plain=$($m.last.plain) orig=$([Text.Encoding]::UTF8.GetByteCount($txtL))"
Set-Mock 'm4=up'

"=== P5 中转没解开 gzip：同一个请求自动改回不压缩重发，10 分钟内不再压缩 ==="
Set-Mock 'nogzip=1'; $null = curl.exe -s --noproxy '*' -m 3 http://127.0.0.1:4018/__clear
$r = Send $txt; $m = Mock; $x = @((Recent).recent)[0]; $h = State
Check ('P5a 上游对 gzip 的请求体回 400：第一次是边收边发（分块）被拒 → 代理改回整份 gzip 重发 → 又被拒 → 改用不压缩重发；客户端只看到 200（上游一共收到 2 个 gzip 的、1 个没压缩的；gzip 和边收边发都暂停 10 分钟）') ($r.Code -match '^200 ' -and $m.gz -eq 2 -and $m.plain -eq 1 -and $m.last.enc -eq '' -and $m.last.hash -eq (Sha1 $txt) -and $x.status -eq 200 -and $h.gzip.pausedUntil -and $h.stream.pausedUntil) "code=$($r.Code) gz=$($m.gz) plain=$($m.plain) last=$($m.last | ConvertTo-Json -Compress) gzip=$($h.gzip | ConvertTo-Json -Compress) stream=$($h.stream | ConvertTo-Json -Compress)"
$r = Send $txt; $m = Mock
Check 'P5b 紧接着的下一个请求直接不压缩（gzip 已暂停），不白跑一次 400' ($r.Code -match '^200 ' -and $m.gz -eq 2 -and $m.plain -eq 2) "gz=$($m.gz) plain=$($m.plain)"
$log = [IO.File]::ReadAllText("$p\relay-proxy.log", [Text.Encoding]::UTF8)
Check 'P5c 日志里记了这两笔："中转没收分块上传的请求体（400…"和"中转没解开 gzip 压缩的请求体（400…"' ($log -match '中转没收分块上传的请求体（400' -and $log -match '中转没解开 gzip 压缩的请求体（400') (($log -split "`n" | Where-Object { $_ -match '分块|没解开' }) -join ' | ')
Set-Mock 'nogzip=0'; Restart-Proxy; $null = curl.exe -s --noproxy '*' -m 3 http://127.0.0.1:4018/__clear
$r = Send $txt; $m = Mock
Check 'P5d 代理重启后恢复压缩（上游这次又收到 gzip 的；边收边发也恢复）' ($r.Code -match '^200 ' -and $m.gz -eq 1 -and $m.plain -eq 0 -and $m.last.hash -eq (Sha1 $txt) -and $m.last.te -eq 'chunked') "gz=$($m.gz) plain=$($m.plain) te=$($m.last.te)"

"=== P6 配置开关（热加载） ==="
New-Cfg @{ upstream_gzip_level = 0 }; $null = curl.exe -s --noproxy '*' -m 3 http://127.0.0.1:4018/__clear
$r = Send $txt; $m = Mock
Check 'P6a upstream_gzip_level = 0：不压缩，不用重启' ($r.Code -match '^200 ' -and $m.gz -eq 0 -and $m.plain -eq 1 -and $m.last.wire -eq $m.last.plain) "gz=$($m.gz) plain=$($m.plain)"
New-Cfg @{ upstream_gzip_level = 6; upstream_gzip_min_bytes = 1000000 }; $null = curl.exe -s --noproxy '*' -m 3 http://127.0.0.1:4018/__clear
$r = Send $txt; $m = Mock
Check 'P6b upstream_gzip_min_bytes = 1000000：不到 1 MB 的请求体不压缩' ($r.Code -match '^200 ' -and $m.gz -eq 0 -and $m.plain -eq 1) "gz=$($m.gz) plain=$($m.plain)"
New-Cfg @{}; $null = curl.exe -s --noproxy '*' -m 3 http://127.0.0.1:4018/__clear
$r = Send $txt; $m = Mock
Check 'P6c 去掉这两项配置：回到默认（级别 6、2 KB 以上就压）' ($r.Code -match '^200 ' -and $m.gz -eq 1 -and $m.plain -eq 0) "gz=$($m.gz) plain=$($m.plain)"

"=== P7 不是 JSON 的请求体不压缩（原样转） ==="
$null = curl.exe -s --noproxy '*' -m 3 http://127.0.0.1:4018/__clear
$r = Send $txt 'text/plain'; $m = Mock
Check 'P7 content-type 不是 JSON：不压缩（gzip 计数还是 0），上游照样收到原文（带 Content-Length，不边收边发）' ($r.Code -match '^200 ' -and $m.gz -eq 0 -and $m.plain -eq 1 -and $m.last.enc -eq '' -and $m.last.hash -eq (Sha1 $txt) -and $m.last.te -eq '' -and $m.last.clen -ne '') "code=$($r.Code) gz=$($m.gz) plain=$($m.plain)"

"=== P8 到上游的连接确实复用 ==="
$r = Send $txtS; $null = curl.exe -s --noproxy '*' -m 3 http://127.0.0.1:4018/__clear
1..20 | ForEach-Object { $null = Send $txtS }
$m = Mock
Check 'P8a 连发 20 个请求，上游新建的 TCP 连接数 = 0（全都复用已有的 keep-alive 连接）' ($m.conns -eq 0 -and $m.plain -eq 20) "conns=$($m.conns) plain=$($m.plain)"
$codes = @(1..8 | ForEach-Object -Parallel { curl.exe -s --noproxy '*' -m 60 -o NUL -w '%{http_code}' -H 'Authorization: Bearer client-ok' -H 'x-api-key: client-ok' -H 'content-type: application/json' --data-binary "@$using:p\req.json" http://127.0.0.1:8422/v1/messages?beta=true } -ThrottleLimit 8)
$m = Mock
Check 'P8b 8 个请求同时发：全部 200；上游新建的连接不超过 8 条（回环上每个请求只要几毫秒，多半是排队复用同一条连接）' (@($codes | Where-Object { $_ -ne '200' }).Count -eq 0 -and $m.conns -ge 0 -and $m.conns -le 8) ("codes=" + ($codes -join ',') + " conns=$($m.conns)")
$c0 = $m.conns; $null = Send $txtS; $m = Mock
Check 'P8c 之后再单独发一个：连接数不变（复用）' ($m.conns -eq $c0) "conns=$($m.conns) before=$c0"

"=== P9 查询页面和日志里能看到大小 / gzip 后大小 / 首字节 ==="
$j = Recent; $x = @($j.recent)[0]
Check ('P9a 最近记录里带 kb（请求体 {0} KB）、gz（gzip 后 {1} KB）、read、ttfb' -f $x.kb, $x.gz) ($x.kb -eq [math]::Round($bytesS / 1024) -and $x.gz -eq 0 -and $x.read -ge 0 -and $x.ttfb -ge 0 -and $x.ttfb -le $x.ms) ($x | ConvertTo-Json -Compress)
$null = Send $txt; $j = Recent; $x = @($j.recent)[0]
Check ('P9b 刚才那个大请求：kb={0}，gz={1}（小于 kb 的 1/5），ttfb={2} ms ≤ 总耗时 {3} ms' -f $x.kb, $x.gz, $x.ttfb, $x.ms) ($x.kb -eq [math]::Round($bytes / 1024) -and $x.gz -gt 0 -and $x.gz -lt $x.kb / 5 -and $x.ttfb -ge 0 -and $x.ttfb -le $x.ms) ($x | ConvertTo-Json -Compress)
$html = ((curl.exe -s --noproxy '*' -m 5 "$PageUrl`?tab=recent") -join "`n")
Check ('P9c "最近 20 条"页有"请求大小"（2026-12-16c 起由"大小"改名）"首字节"两列，第一行写的是 {0}K →{1}K 和首字节秒数' -f $x.kb, $x.gz) ($html.Contains('<th class="n" title="HTTP 请求体的大小（KB）：压缩前 → 实际发给上游的（gzip 后）。只是传输量，不是 token，不参与计费">请求大小</th><th class="n">首字节</th><th class="n">耗时</th>') -and $html.Contains("<td class=`"n`">$($x.kb)K<span class=`"dim`"> →$($x.gz)K</span></td>")) (($html -split "`n" | Where-Object { $_ -match 'tr class="r"' } | Select-Object -First 1).Substring(0, 300))
$log = [IO.File]::ReadAllText("$p\relay-proxy.log", [Text.Encoding]::UTF8)
Check ('P9d 成功的日志行末尾带：body={0}KB(gz {1}KB) 边收边发 read=…ms ttfb=…ms' -f $x.kb, $x.gz) ([regex]::IsMatch($log, (' 200 POST /v1/messages\S* \d+ms.* body=' + $x.kb + 'KB\(gz ' + $x.gz + 'KB\) 边收边发 read=\d+ms ttfb=\d+ms'))) (($log -split "`n" | Where-Object { $_ -match 'body=' } | Select-Object -Last 1))

"=== P10 12 个 1 MB 的请求同时到（压力 + 计时） ==="
$big = Body 'glm-5.4' 11000; [IO.File]::WriteAllText("$p\big.json", $big, $utf8); $bigKb = [math]::Round([Text.Encoding]::UTF8.GetByteCount($big) / 1024)
$null = curl.exe -s --noproxy '*' -m 3 http://127.0.0.1:4018/__clear
$sw = [Diagnostics.Stopwatch]::StartNew()
$codes = @(1..12 | ForEach-Object -Parallel { curl.exe -s --noproxy '*' -m 120 -o NUL -w '%{http_code} %{time_starttransfer}' -H 'Authorization: Bearer client-ok' -H 'x-api-key: client-ok' -H 'content-type: application/json' --data-binary "@$using:p\big.json" http://127.0.0.1:8422/v1/messages?beta=true } -ThrottleLimit 12)
$sw.Stop(); $m = Mock; $j = Recent; $rows = @($j.recent | Select-Object -First 12)
$tt = @($codes | ForEach-Object { [double](($_ -split ' ')[1]) * 1000 })
Check ('P10a 12 个 {0} KB 的请求并发：全部 200，总耗时 {1} ms；首字节最慢的一个 {2} ms；上游新建连接 ≤ 12' -f $bigKb, $sw.ElapsedMilliseconds, [math]::Round(($tt | Measure-Object -Maximum).Maximum)) (@($codes | Where-Object { $_ -notmatch '^200 ' }).Count -eq 0 -and $m.gz -eq 12 -and $m.conns -le 12) ("codes=" + ($codes -join ' | ') + " conns=$($m.conns)")
Check ('P10b 这 12 条记录：kb 都是 {0}，gz 都不到 kb 的 1/5，代理自己收请求体的时间（read）中位 {1} ms、gzip + 首字节（ttfb）中位 {2} ms' -f $bigKb, ($rows.read | Sort-Object)[6], ($rows.ttfb | Sort-Object)[6]) (@($rows | Where-Object { $_.kb -ne $bigKb -or $_.gz -le 0 -or $_.gz -ge $_.kb / 5 -or $_.status -ne 200 }).Count -eq 0) (($rows | ForEach-Object { "$($_.kb)/$($_.gz)/$($_.read)/$($_.ttfb)/$($_.ms)" }) -join ' ')
$h = State
Check 'P10c 压力之后代理仍然正常' ($h.ok -and $h.inFlight -eq 0) ($h | ConvertTo-Json -Compress -Depth 2)

"=== P11 边收边压边发：客户端分两段发、中间停 1 秒，上游在停顿期间就开始收到请求体 ==="
$null = curl.exe -s --noproxy '*' -m 3 http://127.0.0.1:4018/__clear
$o = SlowPost 300000 100000 '1000'
$m = Mock; $x = @((Recent).recent)[0]
Check ('P11a 客户端 200（总用时 {0} ms）；上游看到的是分块上传（Transfer-Encoding: chunked、没有 Content-Length）、gzip 过、解开后正好 300000 字节' -f $o.total) ($o.status -eq 200 -and $m.last.te -eq 'chunked' -and $m.last.clen -eq '' -and $m.last.enc -eq 'gzip' -and $m.last.plain -eq 300000 -and $m.last.model -eq 'glm-5.4' -and $m.open -eq 0) ("status=$($o.status) last=" + ($m.last | ConvertTo-Json -Compress))
Check ('P11b 上游在它这次请求开始后 {0} ms 收到第一块、{1} ms 收完：中间隔着客户端那 1 秒的停顿（≥ 800 ms），也就是客户端还没发完、上游已经在收了' -f $m.last.firstMs, $m.last.endMs) ($m.last.firstMs -lt 400 -and $m.last.span -ge 800) ("firstMs=$($m.last.firstMs) endMs=$($m.last.endMs) span=$($m.last.span)")
Check ('P11c 代理的记录：收请求体（read）{0} ms，首字节 {1} ms —— 只比收请求体多 {2} ms（不到 400 ms），两程是重叠的' -f $x.read, $x.ttfb, ($x.ttfb - $x.read)) ($x.read -ge 900 -and $x.ttfb -ge $x.read -and ($x.ttfb - $x.read) -lt 400 -and $x.status -eq 200) ($x | ConvertTo-Json -Compress)
$o = SlowPost 300000 100000 '0' '' 'own-cred-not-in-pool' 'sse'
$m = Mock
Check 'P11d 不由池子接管的请求（客户端自己的凭证）也一样边收边发，流式应答原样转回（回的是 SSE，没有 x-relay-proxy-key 头）' ($o.status -eq 200 -and $m.last.te -eq 'chunked' -and $m.last.enc -eq 'gzip' -and $m.last.plain -eq 300000 -and $o.body -match 'event: message_start' -and $o.body -match 'content_block_delta' -and (($o.headers -join ' | ') -match 'x-relay-proxy') -and (($o.headers -join ' | ') -notmatch 'x-relay-proxy-key')) ("status=$($o.status) last=" + ($m.last | ConvertTo-Json -Compress) + ' headers=' + ($o.headers -join ' | ') + ' body=' + $o.body)

"=== P12 上传途中上游把连接掐了：按网络错误退避重试，重发的是完整请求体 ==="
$null = curl.exe -s --noproxy '*' -m 3 http://127.0.0.1:4018/__clear; Set-Mock 'drop=1'
$o = SlowPost 300000 100000 '600'
$m = Mock; $x = @((Recent).recent)[0]
Check ('P12a 上游掐断 1 次（在客户端停顿期间）；代理等客户端发完、退避 300 ms 后重发，客户端拿到 200（总用时 {0} ms）' -f $o.total) ($m.dropped -eq 1 -and $o.status -eq 200 -and $o.total -ge 600 -and $o.total -lt 4000) ("dropped=$($m.dropped) status=$($o.status) total=$($o.total) out=" + ($o | ConvertTo-Json -Compress))
Check 'P12b 重发的那一次：完整的请求体（解开后 300000 字节、模型 glm-5.4）、改成带 Content-Length 的整份 gzip 发' ($m.last.te -eq '' -and $m.last.clen -ne '' -and $m.last.enc -eq 'gzip' -and $m.last.plain -eq 300000 -and $m.last.model -eq 'glm-5.4') ($m.last | ConvertTo-Json -Compress)
Check 'P12c 记录是 200；上游没有留下没收完的请求' ($x.status -eq 200 -and $m.open -eq 0) ($x | ConvertTo-Json -Compress)
$log = [IO.File]::ReadAllText("$p\relay-proxy.log", [Text.Encoding]::UTF8)
Check 'P12d 日志里有"网络错误 … → 休眠 300ms 后重试"，成功的哪一行写着"含重试1次"' ($log -match '网络错误 \S+ /v1/messages\S* → 休眠 300ms 后重试' -and $log -match '200 POST /v1/messages\S* \d+ms.*含重试1次') (($log -split "`n" | Where-Object { $_ -match '网络错误|含重试' } | Select-Object -Last 2) -join ' | ')

"=== P13 中转不收分块上传（读完请求体才回 400）：同一个请求改回「收完再发」重发，10 分钟内不再边收边发 ==="
Set-Mock 'drop=0'; Set-Mock 'nochunked=1'; $null = curl.exe -s --noproxy '*' -m 3 http://127.0.0.1:4018/__clear
$r = Send $txt; $m = Mock; $x = @((Recent).recent)[0]
Check 'P13a 上游先收到 1 个分块的（被它回了 400），代理接着用带 Content-Length 的 gzip 请求体重发成功；客户端只看到 200，上游只处理了 1 个请求' ($r.Code -match '^200 ' -and $m.last.te -eq '' -and $m.last.clen -ne '' -and $m.last.enc -eq 'gzip' -and $m.last.hash -eq (Sha1 $txt) -and @($m.hits).Count -eq 1 -and $x.status -eq 200) ("code=$($r.Code) last=" + ($m.last | ConvertTo-Json -Compress) + ' hits=' + @($m.hits).Count)
$r = Send $txt; $m = Mock
Check 'P13b 紧接着的下一个大请求直接整份发（不白跑一次 400）' ($r.Code -match '^200 ' -and $m.last.te -eq '' -and $m.last.clen -ne '' -and @($m.hits).Count -eq 2) ("last=" + ($m.last | ConvertTo-Json -Compress) + ' hits=' + @($m.hits).Count)
$h = State
Check 'P13c 健康检查：stream.pausedUntil 不为空，gzip 没有被暂停（问题在分块，不在压缩）' ($h.stream.pausedUntil -and -not $h.gzip.pausedUntil) ($h.stream | ConvertTo-Json -Compress)
$log = [IO.File]::ReadAllText("$p\relay-proxy.log", [Text.Encoding]::UTF8)
Check 'P13d 日志里记了这一笔："中转没收分块上传的请求体（400…"，没有去动 gzip' ($log -match '中转没收分块上传的请求体（400' -and @(($log -split "`n" | Where-Object { $_ -match '没解开 gzip' })).Count -eq 1) (($log -split "`n" | Where-Object { $_ -match '分块' } | Select-Object -Last 1))
Check 'P13e 记录里原因写着"中转不收分块上传"' ($x.reason -match '分块') ($x | ConvertTo-Json -Compress)
Set-Mock 'nochunked=0'; Restart-Proxy; $null = curl.exe -s --noproxy '*' -m 3 http://127.0.0.1:4018/__clear
$r = Send $txt; $m = Mock
Check 'P13f 代理重启后恢复边收边发' ($r.Code -match '^200 ' -and $m.last.te -eq 'chunked') ("te=$($m.last.te)")

"=== P14 中转在客户端发完之前就回了错（提前回 400） ==="
Set-Mock 'nochunked=early'; $null = curl.exe -s --noproxy '*' -m 3 http://127.0.0.1:4018/__clear
$o = SlowPost 300000 100000 '800'
$m = Mock
Check ('P14a 上游提前回了 1 次 400：代理不再往上发，等客户端发完后用完整请求体重发，客户端 200（总用时 {0} ms，约等于客户端自己的停顿）' -f $o.total) ($m.rejectedEarly -eq 1 -and $o.status -eq 200 -and $o.total -ge 700 -and $o.total -lt 4000 -and $m.last.te -eq '' -and $m.last.plain -eq 300000 -and $m.last.model -eq 'glm-5.4') ("early=$($m.rejectedEarly) status=$($o.status) total=$($o.total) last=" + ($m.last | ConvertTo-Json -Compress))
Start-Sleep -Milliseconds 400; $m = Mock
Check 'P14b 那条带着半截请求体的上游连接被代理掐掉了（上游：断掉 1 次、没有没收完的请求、只处理了重发的 1 个）' ($m.abortedUp -eq 1 -and $m.open -eq 0 -and @($m.hits).Count -eq 1) ("abortedUp=$($m.abortedUp) open=$($m.open) hits=" + @($m.hits).Count)
Set-Mock 'nochunked=0'; Restart-Proxy; $null = curl.exe -s --noproxy '*' -m 3 http://127.0.0.1:4018/__clear

"=== P15 第一次（流式）发出去后上游报额度错误：同一个请求换 key 重发 ==="
Set-Mock 'quota1=glm-5.4'
$r = Send $txt; $m = Mock; $x = @((Recent).recent)[0]; $kh = @($m.keyHits)
Check ('P15a glm-5.4 第一次 429（额度错误）→ 换一个 key 重发成功：客户端 200，记录里换 key {0} 次；重发的是完整请求体（sha256 一致）、带 Content-Length' -f $x.switches) ($r.Code -match '^200 ' -and $x.status -eq 200 -and $x.switches -eq 1 -and $m.last.te -eq '' -and $m.last.clen -ne '' -and $m.last.hash -eq (Sha1 $txt) -and $m.last.model -eq 'glm-5.4' -and $kh.Count -eq 2 -and $kh[0] -ne $kh[1]) ("code=$($r.Code) last=" + ($m.last | ConvertTo-Json -Compress) + ' keyHits=' + ($kh -join ' | '))
$null = Send $txt; $x2 = @((Recent).recent)[0]
Check 'P15b 之后的请求不再被额度错误挡住（一次性开关已经用掉）' ($x2.status -eq 200 -and $x2.switches -eq 0) ($x2 | ConvertTo-Json -Compress)

"=== P16 客户端发请求体发到一半断开：上游那半截请求被掐掉，不重发、不报错 ==="
$null = curl.exe -s --noproxy '*' -m 3 http://127.0.0.1:4018/__clear
$n0 = @(LogLines).Count
$o = SlowPost 300000 100000 'abort'
Start-Sleep -Milliseconds 800
$m = Mock; $h = State
$tail = ((LogLines) | Select-Object -Skip $n0) -join "`n"
Check 'P16a 上游那条没收完的请求被代理掐断（断掉 1 次）；之后没有重发（上游处理的请求数 0、没有没收完的请求）；代理空闲、健康' ($o.aborted -and $m.abortedUp -eq 1 -and @($m.hits).Count -eq 0 -and $m.open -eq 0 -and $h.ok -and $h.inFlight -eq 0) ("o=" + ($o | ConvertTo-Json -Compress) + ' abortedUp=' + $m.abortedUp + ' open=' + $m.open + ' hits=' + @($m.hits).Count + ' inFlight=' + $h.inFlight)
Check 'P16b 日志里没有"网络错误 / 失败 / 502"（客户端断开不会被当成上游故障去重试）' (-not ($tail -match '网络错误|失败 |502')) $tail.Substring(0, [Math]::Min(300, $tail.Length))

"=== P17 边收边发的请求也复用到上游的连接；整轮下来上游没有留下没收完的请求 ==="
$null = Send $txt; $null = curl.exe -s --noproxy '*' -m 3 http://127.0.0.1:4018/__clear
1..20 | ForEach-Object { $null = Send $txt }
$m = Mock; $h = State
Check 'P17a 连发 20 个边收边发的大请求：上游新建的 TCP 连接数 = 0（发完的连接干净地放回池里复用）' ($m.conns -eq 0 -and @($m.hits).Count -eq 20 -and $m.open -eq 0 -and $m.abortedUp -eq 0) ("conns=$($m.conns) hits=" + @($m.hits).Count + " open=" + $m.open)
Check 'P17b 代理仍然正常：健康、没有在途请求、边收边发没有被暂停' ($h.ok -and $h.inFlight -eq 0 -and $h.stream.on -and -not $h.stream.pausedUntil) ($h | ConvertTo-Json -Compress -Depth 2)

"=== P18 不边收边发的几种：关掉开关、客户端自己分块发、带 Expect ==="
New-Cfg @{ upstream_stream = $false }; $null = curl.exe -s --noproxy '*' -m 3 http://127.0.0.1:4018/__clear
$r = Send $txt; $m = Mock
Check 'P18a upstream_stream = false（热加载，不用重启）：回到"收完再发"，上游看到带 Content-Length 的 gzip 请求体' ($r.Code -match '^200 ' -and $m.last.te -eq '' -and $m.last.clen -ne '' -and $m.last.enc -eq 'gzip' -and $m.last.hash -eq (Sha1 $txt) -and -not (State).stream.on) ($m.last | ConvertTo-Json -Compress)
New-Cfg @{}; $null = curl.exe -s --noproxy '*' -m 3 http://127.0.0.1:4018/__clear
$o = SlowPost 300000 100000 '200' 'chunked'
$m = Mock
Check 'P18b 开关恢复后，客户端自己用分块编码发（没有 Content-Length）→ 代理按老路：收完、整份 gzip 带 Content-Length 发给上游' ((State).stream.on -and $o.status -eq 200 -and $m.last.te -eq '' -and $m.last.clen -ne '' -and $m.last.enc -eq 'gzip' -and $m.last.plain -eq 300000) ("status=$($o.status) last=" + ($m.last | ConvertTo-Json -Compress))
$null = curl.exe -s --noproxy '*' -m 3 http://127.0.0.1:4018/__clear
$code = curl.exe -s --noproxy '*' -m 60 -o NUL -w '%{http_code}' -H "Authorization: Bearer $ClientOk" -H "x-api-key: $ClientOk" -H 'content-type: application/json' -H 'Expect: 100-continue' --data-binary "@$p\req.json" http://127.0.0.1:8422/v1/messages?beta=true
$m = Mock
Check 'P18c 带 Expect: 100-continue 的请求：按老路整份发（上游看到 Content-Length），照样 200' ("$code" -eq '200' -and $m.last.te -eq '' -and $m.last.clen -ne '' -and $m.last.model -eq 'glm-5.4') ("code=$code last=" + ($m.last | ConvertTo-Json -Compress))

"=== P19 第一次发就要改 model（联调用的 --fallback-force）+ 大请求体：等完整请求体，再整份发 ==="
Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object { $_.CommandLine -match 'ai\\relay-retry-proxy\\dev\\perf' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -Confirm:$false }
Start-Sleep -Milliseconds 600
Start-Process node -ArgumentList "`"$p\relay-retry-proxy.mjs`" --fallback-force=minimax-m4" -WindowStyle Hidden | Out-Null; Start-Sleep -Seconds 2
$null = curl.exe -s --noproxy '*' -m 3 http://127.0.0.1:4018/__clear
$txtF = Body 'minimax-m4' 2000; $txtFS = $txtF.Replace('"model":"minimax-m4"', '"model":"glm-5.4"')
$r = Send $txtF; $m = Mock
Check 'P19a 强制从 glm-5.4 发：上游只收到 1 个请求，模型是 glm-5.4、内容 = 原文改了 model（sha256 一致）、gzip 且带 Content-Length' ($r.Code -match '^200 ' -and $r.Out -match 'hello from glm-5.4' -and @($m.hits).Count -eq 1 -and $m.last.model -eq 'glm-5.4' -and $m.last.hash -eq (Sha1 $txtFS) -and $m.last.enc -eq 'gzip' -and $m.last.te -eq '' -and $m.last.clen -ne '' -and $m.open -eq 0) ("code=$($r.Code) hits=" + @($m.hits).Count + " last=" + ($m.last | ConvertTo-Json -Compress))
Restart-Proxy
$r = Send $txt; $m = Mock
Check 'P19b 去掉强制参数重启后：又回到边收边发' ($r.Code -match '^200 ' -and $m.last.te -eq 'chunked' -and $m.last.model -eq 'glm-5.4') ("te=$($m.last.te)")

"=== 收尾 ==="
Stop-Procs
"PASS=$($script:pass) FAIL=$($script:fail)"
if ($script:fail -gt 0) { exit 1 }
