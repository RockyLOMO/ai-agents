# test_chain.ps1 - multi-level fallback chain tests for relay-retry-proxy (isolated copy + mock; the production proxy is not touched).
$ErrorActionPreference = 'Continue'
$t = Join-Path ([IO.Path]::GetTempPath().TrimEnd('\')) 'ai\relay-retry-proxy\test'; New-Item -ItemType Directory -Force $t | Out-Null   # 工作目录（同 test_keys.ps1）
. "$PSScriptRoot\lib\relay-build.ps1"   # Copy-RelayBuild：复制代理的一份 build（入口 + core\），母本路径也在这里解析
$utf8 = [Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding = $utf8; $OutputEncoding = $utf8
$script:pass = 0; $script:fail = 0

function Check($label, $cond, $detail) {
    if ($cond) { $script:pass++; "PASS  $label" } else { $script:fail++; "FAIL  $label"; "      detail: " + ([string]$detail).Substring(0, [Math]::Min(320, ([string]$detail).Length)) }
}
function Get-TestProcs { $c = Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object { $_.CommandLine -match 'mock_chain|ai\\relay-retry-proxy' }; return @($c) }
function Stop-TestProcs { Get-TestProcs | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -Confirm:$false }; Start-Sleep -Milliseconds 500 }
$Auth = @('-u', 'admin:kit-pass-2026')   # 管理端点 2026-12-17 起一律要口令（假口令在 scripts/lib/relay-test-kit.mjs 里）
function Reset-Cool { curl.exe -s --noproxy '*' -m 5 -X POST -H 'content-type: application/json' -d '{}' @Auth 'http://127.0.0.1:8419/__relay_proxy_recent?reset=1' | Out-Null }   # 清空熔断：改用管理接口（热加载不再顺带清熔断）
function Get-State { curl.exe -s --noproxy '*' -m 3 http://127.0.0.1:4018/__state | ConvertFrom-Json }
function Set-Mock($q) { curl.exe -s --noproxy '*' -m 3 "http://127.0.0.1:4018/__set?$q" | Out-Null }
function New-Hits([int]$n0) { $h = @((Get-State).hits); if ($h.Count -gt $n0) { ($h[$n0..($h.Count - 1)]) -join ',' } else { '' } }
function Get-Health { curl.exe -s --noproxy '*' -m 3 @Auth http://127.0.0.1:8419/__relay_proxy_health | ConvertFrom-Json }
function Send([string]$json) {
    foreach ($f in 'hdr.txt', 'body.txt') { if (Test-Path "$t\$f") { Remove-Item "$t\$f" -Force } }
    [IO.File]::WriteAllText("$t\req.json", $json, $utf8)
    $code = curl.exe -s --noproxy '*' -m 20 -D "$t\hdr.txt" -o "$t\body.txt" -w '%{http_code}' -H 'content-type: application/json' --data-binary "@$t\req.json" "http://127.0.0.1:8419/v1/messages?beta=true"
    $hdr = ''; $body = ''
    if (Test-Path "$t\hdr.txt") { $hdr = [IO.File]::ReadAllText("$t\hdr.txt", [Text.Encoding]::UTF8) }
    if (Test-Path "$t\body.txt") { $body = [IO.File]::ReadAllText("$t\body.txt", [Text.Encoding]::UTF8) }
    return [pscustomobject]@{ Code = "$code"; Hdr = $hdr; Body = $body }
}
$CFG = '{"upstream":"http://127.0.0.1:4018","port":8419,"host":"127.0.0.1","max_concurrent":2,"retry_waits_ms":[500,1000],"fallbacks":{"minimax-m4":["glm-5.4","kimi-k3"],"MiniMax-M3.1-Flash":"glm-5.3-flash"},"fallback_error_pattern":"2056|Token Plan|使用上限|公平使用","fallback_cooldown_ms":6000,"recent_page_user":"admin","recent_page_pass_sha256":"f3a6fd484104d4e42f42651b4fd06b3091ab1deaba23d94148ca7744d45a4ef5"}'

"=== setup ==="
Stop-TestProcs
$null = Copy-RelayBuild -To $t
[IO.File]::WriteAllText("$t\relay-proxy.config.json", $CFG, $utf8)
Start-Process node -ArgumentList "`"$PSScriptRoot\mock_chain.mjs`" 4018" -WindowStyle Hidden | Out-Null
Start-Process node -ArgumentList "`"$t\relay-retry-proxy.mjs`"" -WindowStyle Hidden | Out-Null
Start-Sleep -Seconds 2
$h = Get-Health
Check 'S1 proxy up with the chain loaded' ($h.ok -and $h.fallbacks.'minimax-m4'[0] -eq 'glm-5.4' -and $h.fallbacks.'minimax-m4'[1] -eq 'kimi-k3' -and $h.fallbacks.'minimax-m3.1-flash'[0] -eq 'glm-5.3-flash') ($h | ConvertTo-Json -Compress -Depth 5)

$M4 = '{"model":"minimax-m4","stream":true,"max_tokens":2048,"system":[{"type":"text","text":"SYS-A"}],"tools":[{"name":"t1","description":"d","input_schema":{"type":"object"}}],"messages":[{"role":"user","content":"hi"}]}'

"=== chain: minimax-m4 -> glm-5.4 -> kimi-k3 ==="
$n0 = @((Get-State).hits).Count; $r = Send $M4
Check 'C1 M4 hits 2056 -> served by glm-5.4 in the same request' ($r.Code -eq '200' -and $r.Body -match 'hello from glm-5.4; tools=1' -and (New-Hits $n0) -eq 'minimax-m4,glm-5.4') "code=$($r.Code) hits=$(New-Hits $n0) body=$($r.Body)"
Check 'C1 response header marks glm-5.4' ($r.Hdr -match '(?im)^x-relay-proxy-model:\s*glm-5.4') $r.Hdr
$n0 = @((Get-State).hits).Count; $r = Send $M4
Check 'C2 M4 cooling -> straight to glm-5.4' ($r.Code -eq '200' -and (New-Hits $n0) -eq 'glm-5.4') "code=$($r.Code) hits=$(New-Hits $n0)"

Set-Mock 'glm=down'
Start-Sleep -Seconds 7          # M4 的 6s 熔断到期；glm 还没被触发过
$n0 = @((Get-State).hits).Count; $r = Send $M4
Check 'C3 M4 2056, glm 1308 -> served by kimi-k3 in the same request' ($r.Code -eq '200' -and $r.Body -match 'hello from kimi-k3' -and (New-Hits $n0) -eq 'minimax-m4,glm-5.4,kimi-k3' -and $r.Hdr -match 'x-relay-proxy-model: kimi-k3') "code=$($r.Code) hits=$(New-Hits $n0)"
$h = Get-Health
$rawH = curl.exe -s --noproxy '*' -m 3 @Auth http://127.0.0.1:8419/__relay_proxy_health
$null = ($rawH -match '"until":"([^"]+)"'); $until = [datetimeoffset]::Parse($Matches[1])      # 从原始 JSON 取时间，避开 ConvertFrom-Json 的日期自动转换
Check 'C4 health: M4 + glm-5.4 skipped, using kimi-k3; glm cooldown uses the reset time in the error but is capped at 30 min' ((($h.fallbackOpen.'minimax-m4'.skip) -join ',') -eq 'minimax-m4,glm-5.4' -and $h.fallbackOpen.'minimax-m4'.using -eq 'kimi-k3' -and ($until - [datetimeoffset]::UtcNow).TotalMinutes -gt 28 -and ($until - [datetimeoffset]::UtcNow).TotalMinutes -lt 31) "raw=$rawH until=$until"
$n0 = @((Get-State).hits).Count; $r = Send $M4
Check 'C5 both levels cooling -> straight to kimi-k3' ($r.Code -eq '200' -and (New-Hits $n0) -eq 'kimi-k3') "code=$($r.Code) hits=$(New-Hits $n0)"
Start-Sleep -Seconds 7          # M4 的 6s 熔断到期；glm 仍在 2 小时的熔断里
$n0 = @((Get-State).hits).Count; $r = Send $M4
Check 'C6 M4 retried first (2056 again), glm-5.4 skipped, kimi serves' ($r.Code -eq '200' -and $r.Body -match 'hello from kimi-k3' -and (New-Hits $n0) -eq 'minimax-m4,kimi-k3') "code=$($r.Code) hits=$(New-Hits $n0)"

Set-Mock 'm4=up'
Start-Sleep -Seconds 7
$n0 = @((Get-State).hits).Count; $r = Send $M4
Check 'C7 M4 recovered -> back on M4 even though glm is still cooling' ($r.Code -eq '200' -and $r.Body -match 'hello from minimax-m4' -and (New-Hits $n0) -eq 'minimax-m4' -and $r.Hdr -notmatch 'x-relay-proxy-model') "code=$($r.Code) hits=$(New-Hits $n0)"

Reset-Cool
Set-Mock 'm4=down'; Set-Mock 'kimi=down'
$n0 = @((Get-State).hits).Count; $r = Send $M4
Check 'C8a whole chain exhausted -> the last 429 is passed through' ($r.Code -eq '429' -and (New-Hits $n0) -eq 'minimax-m4,glm-5.4,kimi-k3') "code=$($r.Code) hits=$(New-Hits $n0)"
$n0 = @((Get-State).hits).Count; $r = Send $M4
Check 'C8b all levels cooling -> NOT one upstream request (2026-12-17 起不再"强制试最后一级"），the last upstream 429 is passed straight back with hits empty' ($r.Code -eq '429' -and (New-Hits $n0) -eq '') "code=$($r.Code) hits=$(New-Hits $n0)"

Reset-Cool
Set-Mock 'kimi=up'; Set-Mock 'glm=other429'; Set-Mock 'm4=down'
$n0 = @((Get-State).hits).Count; $r = Send $M4
Check 'C9 1302 rate-limit 429 without a key pool is passed through (nothing to switch to), kimi NOT attempted —— 池子里才有"换 key"这一手（2026-12-14f 起 1302 对池内请求 = 换 key）' ($r.Code -eq '429' -and $r.Body -match '1302' -and (New-Hits $n0) -eq 'minimax-m4,glm-5.4') "code=$($r.Code) hits=$(New-Hits $n0) body=$($r.Body)"

Set-Mock 'm3f=down'; Set-Mock 'glm=up'
$n0 = @((Get-State).hits).Count; $r = Send '{"model":"MiniMax-M3.1-Flash","stream":true,"max_tokens":64,"messages":[{"role":"user","content":"hi"}]}'
Check 'C10 single-target rule still works (M3.1-Flash -> glm-5.3-flash)' ($r.Code -eq '200' -and (New-Hits $n0) -eq 'minimax-m3.1-flash,glm-5.3-flash') "code=$($r.Code) hits=$(New-Hits $n0)"
Set-Mock 'glm=down'
$n0 = @((Get-State).hits).Count; $r = Send '{"model":"glm-5.4","stream":true,"max_tokens":64,"messages":[{"role":"user","content":"hi"}]}'
Check 'C11 a model outside the table keeps its own 429 (no rule = no change)' ($r.Code -eq '429' -and $r.Body -match '1308' -and (New-Hits $n0) -eq 'glm-5.4') "code=$($r.Code) hits=$(New-Hits $n0)"

[IO.File]::WriteAllText("$t\relay-proxy.config.json", $CFG.Replace('["glm-5.4","kimi-k3"]', '["kimi-k3","glm-5.4"]'), $utf8)
Start-Sleep -Seconds 3
$h = Get-Health
Check 'C12 chain order edited on disk -> picked up within 3s (hot reload)' ($h.fallbacks.'minimax-m4'[0] -eq 'kimi-k3' -and $h.fallbacks.'minimax-m4'[1] -eq 'glm-5.4') ($h | ConvertTo-Json -Compress -Depth 5)
Set-Mock 'glm=up'; Set-Mock 'kimi=down'
$n0 = @((Get-State).hits).Count; $r = Send $M4
Check 'C12b follows the new order: M4 -> kimi (down) -> glm-5.4' ($r.Code -eq '200' -and (New-Hits $n0) -eq 'minimax-m4,kimi-k3,glm-5.4' -and $r.Body -match 'hello from glm-5.4') "code=$($r.Code) hits=$(New-Hits $n0)"

"=== 503 也兜底（自带凭证的请求）：minimax-m4 在中转那头回 503（上游通道下线）==="
[IO.File]::WriteAllText("$t\relay-proxy.config.json", $CFG.Replace('"fallback_cooldown_ms":6000,', '"fallback_cooldown_ms":6000,"fallback_probe_ms":3000,'), $utf8)   # 回探间隔 3 秒；兜底链恢复成 glm-5.4 → kimi-k3（热加载不再顺带清熔断，下面单独调管理接口）
Start-Sleep -Seconds 3
Reset-Cool
Set-Mock 'm4=offen'; Set-Mock 'glm=up'; Set-Mock 'kimi=up'            # 英文报文：No available channel for model minimax-m4 under group …
$n0 = @((Get-State).hits).Count; $r = Send $M4
Check 'D1 M4 回 503（英文的 No available channel）→ 同一个请求改用 glm-5.4：客户端 200，兜底头是 glm-5.4（以前这种报文认不出来，503 被原样交回客户端）' ($r.Code -eq '200' -and $r.Body -match 'hello from glm-5.4' -and (New-Hits $n0) -eq 'minimax-m4,glm-5.4' -and $r.Hdr -match '(?im)^x-relay-proxy-model:\s*glm-5.4') "code=$($r.Code) hits=$(New-Hits $n0) hdr=$($r.Hdr)"
$n0 = @((Get-State).hits).Count; $r = Send $M4
Check 'D2 紧接着的请求直接用 glm-5.4（M4 整级暂不请求，不多传一次）' ($r.Code -eq '200' -and (New-Hits $n0) -eq 'glm-5.4') "code=$($r.Code) hits=$(New-Hits $n0)"
$h = Get-Health
Check 'D3 健康检查：M4 被跳过、在用 glm-5.4，down503 里是 minimax-m4' ((($h.fallbackOpen.'minimax-m4'.skip) -join ',') -eq 'minimax-m4' -and $h.fallbackOpen.'minimax-m4'.using -eq 'glm-5.4' -and (($h.fallbackOpen.'minimax-m4'.down503) -join ',') -eq 'minimax-m4') ($h.fallbackOpen | ConvertTo-Json -Compress -Depth 4)
Start-Sleep -Seconds 3.5                                    # 过了回探间隔
$n0 = @((Get-State).hits).Count; $r = Send $M4
Check 'D4 过了回探间隔：放一个请求回去试 M4（还是 503），同一个请求仍由 glm-5.4 回答' ($r.Code -eq '200' -and $r.Body -match 'hello from glm-5.4' -and (New-Hits $n0) -eq 'minimax-m4,glm-5.4') "code=$($r.Code) hits=$(New-Hits $n0)"
$n0 = @((Get-State).hits).Count; $r = Send $M4
Check 'D5 回探失败后 3 秒内不再去试：又是直接 glm-5.4' ($r.Code -eq '200' -and (New-Hits $n0) -eq 'glm-5.4') "code=$($r.Code) hits=$(New-Hits $n0)"
Set-Mock 'm4=up'; Start-Sleep -Seconds 3.5
$n0 = @((Get-State).hits).Count; $r = Send $M4
Check 'D6 M4 恢复：回探成功，这个请求就是 M4 回答的' ($r.Code -eq '200' -and $r.Body -match 'hello from minimax-m4' -and (New-Hits $n0) -eq 'minimax-m4' -and $r.Hdr -notmatch 'x-relay-proxy-model') "code=$($r.Code) hits=$(New-Hits $n0)"
$n0 = @((Get-State).hits).Count; $r = Send $M4
Check 'D7 整级解除：后面的请求正常用 M4' ($r.Code -eq '200' -and (New-Hits $n0) -eq 'minimax-m4' -and -not (Get-Health).fallbackOpen.'minimax-m4') "code=$($r.Code) hits=$(New-Hits $n0)"
Set-Mock 'm4=offcn'                                         # 中文报文：分组 X 下模型 minimax-m4 无可用渠道
$n0 = @((Get-State).hits).Count; $r = Send $M4
Check 'D8 中文的"分组 X 下模型 … 无可用渠道"同样兜底' ($r.Code -eq '200' -and (New-Hits $n0) -eq 'minimax-m4,glm-5.4') "code=$($r.Code) hits=$(New-Hits $n0)"
Set-Mock 'm4=offx'; Start-Sleep -Seconds 3.5                # 别的 503（不带"无可用渠道"）
$n0 = @((Get-State).hits).Count; $r = Send $M4
Check 'D9 别的 503 也兜底：回探时 M4 回 503，仍由 glm-5.4 回答' ($r.Code -eq '200' -and (New-Hits $n0) -eq 'minimax-m4,glm-5.4') "code=$($r.Code) hits=$(New-Hits $n0)"
Set-Mock 'glm=offx'; Set-Mock 'kimi=offx'; Start-Sleep -Seconds 3.5
$n0 = @((Get-State).hits).Count; $r = Send $M4
Check 'D10 整条链都回 503：把最后一个 503 原样交回（各试一次，不卡、不无限重试）' ($r.Code -eq '503' -and $r.Body -match 'mock503x' -and (New-Hits $n0) -eq 'minimax-m4,glm-5.4,kimi-k3') "code=$($r.Code) hits=$(New-Hits $n0) body=$($r.Body)"
Set-Mock 'kimi=up'; Set-Mock 'm4=up'
$n0 = @((Get-State).hits).Count; $r = Send '{"model":"glm-5.4","stream":true,"max_tokens":64,"messages":[{"role":"user","content":"hi"}]}'
Check 'D11 不在兜底链里的模型回 503：没有可退的，原样交回（试一次）' ($r.Code -eq '503' -and $r.Body -match 'mock503x' -and (New-Hits $n0) -eq 'glm-5.4') "code=$($r.Code) hits=$(New-Hits $n0)"
Set-Mock 'glm=up'

"=== regression (403 retry / 429 conversion / SSE / concurrency) ==="
$r = curl.exe -s --noproxy '*' -m 20 -w ' [HTTP %{http_code}]' http://127.0.0.1:8419/flaky
Check 'R1 403-concurrent retry still works' ("$r" -match '\{"ok":true,"hit":3\} \[HTTP 200\]') "$r"
$r = curl.exe -s --noproxy '*' -m 20 -D - -o NUL http://127.0.0.1:8419/always403
Check 'R2 exhausted retries still become 429 + Retry-After' ((($r | Select-String 'HTTP/1.1 429') -and ($r | Select-String 'retry-after: 15')) -ne $null) ($r -join ' ')
$r = curl.exe -s --noproxy '*' -N -m 10 http://127.0.0.1:8419/sse
Check 'R3 SSE passthrough intact' (@($r | Select-String 'data:').Count -eq 3) ($r -join ' ')
$ps = 1..8 | ForEach-Object { Start-Process curl.exe -ArgumentList '-s', '--noproxy', '*', '-o', 'NUL', '-w', '%{http_code}', 'http://127.0.0.1:8419/burst' -WindowStyle Hidden -PassThru -RedirectStandardOutput "$t\burst_$_.txt" }
$ps | ForEach-Object { $_.WaitForExit() }              # 8 个进程同时发起，保证请求确实重叠
$codes = (1..8 | ForEach-Object { ([IO.File]::ReadAllText("$t\burst_$_.txt")).Trim() }) -join ' '
Start-Sleep -Milliseconds 600
$peak = (Get-State).burstPeak
Check 'R4 concurrency cap still enforced (8 truly parallel requests, upstream peak = 2)' (($codes -split ' ' | Where-Object { $_ -ne '200' }).Count -eq 0 -and $peak -eq 2) "codes=$codes peak=$peak"

"=== summary ==="
"PASS=$script:pass FAIL=$script:fail"
Stop-TestProcs
"test processes stopped; production proxy untouched (HTTP status; 401 = it is up and now wants the admin password): " + (curl.exe -s --noproxy '*' -m 3 -o NUL -w '%{http_code}' http://127.0.0.1:6015/__relay_proxy_health)
if ($script:fail -gt 0) { exit 1 } else { exit 0 }
