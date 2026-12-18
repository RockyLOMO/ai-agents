# test_keys.ps1 - key pool tests for relay-retry-proxy (weighted sharing + failover), isolated copy + mock; production untouched.
$ErrorActionPreference = 'Continue'
$t = Join-Path ([IO.Path]::GetTempPath().TrimEnd('\')) 'ai\relay-retry-proxy\test'; New-Item -ItemType Directory -Force $t | Out-Null   # 工作目录：临时文件、测试副本、日志。脚本自己和 mock_chain.mjs 在本目录（$PSScriptRoot）
$kf = "$t\keys-test"
New-Item -ItemType Directory -Force $kf | Out-Null
. "$PSScriptRoot\lib\relay-build.ps1"   # Copy-RelayBuild：复制代理的一份 build（入口 + core\），母本路径也在这里解析
$utf8 = [Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding = $utf8; $OutputEncoding = $utf8
$script:pass = 0; $script:fail = 0
$ClientOk = 'client-ok'          # 在 allow 里：可以进来，由池子代出 key
$Stranger = 'stranger'           # 不在 keys / allow 里

function Check($label, $cond, $detail) {
    if ($cond) { $script:pass++; "PASS  $label" } else { $script:fail++; "FAIL  $label"; "      detail: " + ([string]$detail).Substring(0, [Math]::Min(360, ([string]$detail).Length)) }
}
function Get-TestProcs { $c = Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object { $_.CommandLine -match 'mock_chain|ai\\relay-retry-proxy' }; return @($c) }
function Stop-TestProcs { Get-TestProcs | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -Confirm:$false }; Start-Sleep -Milliseconds 500 }
function Get-State { curl.exe -s --noproxy '*' -m 3 http://127.0.0.1:4018/__state | ConvertFrom-Json }
function Set-Mock($q) { curl.exe -s --noproxy '*' -m 3 "http://127.0.0.1:4018/__set?$q" | Out-Null }
function Clear-Hits { curl.exe -s --noproxy '*' -m 3 http://127.0.0.1:4018/__clear | Out-Null }
function KeyHits { @((Get-State).keyHits) }
$Auth = @('-u', 'admin:kit-pass-2026')            # 管理端点的口令（2026-12-17 起一律要：本机也没有豁免；假口令在 scripts/lib/relay-test-kit.mjs 里）
function Reset-Cool { curl.exe -s --noproxy '*' -m 5 -X POST -H 'content-type: application/json' -d '{}' @Auth 'http://127.0.0.1:8419/__relay_proxy_recent?reset=1' | Out-Null }   # 清空熔断：改用管理接口（热加载按稳定 ID 保留熔断，不再顺带清）
function Get-Health { curl.exe -s --noproxy '*' -m 3 @Auth http://127.0.0.1:8419/__relay_proxy_health | ConvertFrom-Json }
function Reset-Pool { Set-Mock 'm4=up'; Set-Mock 'glm=up'; Set-Mock 'kimi=up'; foreach ($k in 'k1', 'k2', 'k3', 'k4', 'k5', 'k6', 'k7', 'stranger') { Set-Mock "key=$k&mode=up"; Set-Mock "noacc=${k}:x:off" }; Reload-Keys; Clear-Hits }   # 顺带取消各 key 的「令牌无权访问模型」
function Reload-Keys { (Get-Item "$kf\keys.json").LastWriteTime = Get-Date; Start-Sleep -Seconds 3; Reset-Cool; Clear-Hits }   # 触发 key 池热加载，再用管理接口清空熔断
function Send([string]$json, [string]$ClientKey) {
    foreach ($f in 'hdr.txt', 'body.txt') { if (Test-Path "$t\$f") { Remove-Item "$t\$f" -Force } }
    [IO.File]::WriteAllText("$t\req.json", $json, $utf8)
    $ca = @('-s', '--noproxy', '*', '-m', '30', '-D', "$t\hdr.txt", '-o', "$t\body.txt", '-w', '%{http_code}', '-H', 'content-type: application/json', '--data-binary', "@$t\req.json")
    if ($ClientKey) { $ca += @('-H', "Authorization: Bearer $ClientKey", '-H', "x-api-key: $ClientKey") }
    $ca += 'http://127.0.0.1:8419/v1/messages?beta=true'
    $code = curl.exe @ca
    $hdr = ''; $body = ''
    if (Test-Path "$t\hdr.txt") { $hdr = [IO.File]::ReadAllText("$t\hdr.txt", [Text.Encoding]::UTF8) }
    if (Test-Path "$t\body.txt") { $body = [IO.File]::ReadAllText("$t\body.txt", [Text.Encoding]::UTF8) }
    $keyIdx = $null; if ($hdr -match '(?im)^x-relay-proxy-key:\s*#(\d+)') { $keyIdx = [int]$Matches[1] }
    $model = ''; if ($hdr -match '(?im)^x-relay-proxy-model:\s*(\S+)') { $model = $Matches[1] }
    return [pscustomobject]@{ Code = "$code"; Hdr = $hdr; Body = $body; Key = $keyIdx; Model = $model }
}
function Send-M4([string]$ClientKey) { Send '{"model":"minimax-m4","stream":true,"max_tokens":64,"messages":[{"role":"user","content":"hi"}]}' $ClientKey }
function Send-Glm([string]$ClientKey) { Send '{"model":"glm-5.4","stream":true,"max_tokens":64,"messages":[{"role":"user","content":"hi"}]}' $ClientKey }

# 6 个 key，权重与线上一致：5 / 4 / 4 / 8 / 3 / 3（总 27）
$KEYS6 = '{"keys":[{"key":"k1","weight":5},{"key":"k2","weight":4},{"key":"k3","weight":4},{"key":"k4","weight":8},{"key":"k5","weight":3},{"key":"k6","weight":3}],"allow":["client-ok"]}'
[IO.File]::WriteAllText("$kf\keys.json", $KEYS6, $utf8)
$CFG = '{"upstream":"http://127.0.0.1:4018","port":8419,"host":"127.0.0.1","max_concurrent":0,"retry_waits_ms":[500,1000],"fallbacks":{"minimax-m4":["glm-5.4","kimi-k3"]},"fallback_error_pattern":"2056|Token Plan|使用上限|公平使用","fallback_cooldown_ms":6000,"fallback_probe_ms":3000,"key_pool_file":"' + ($kf.Replace('\', '/') + '/keys.json') + '","key_probes_per_level":2,"recent_page_user":"admin","recent_page_pass_sha256":"f3a6fd484104d4e42f42651b4fd06b3091ab1deaba23d94148ca7744d45a4ef5"}'
[IO.File]::WriteAllText("$kf\relay-proxy.config.json", $CFG, $utf8)

"=== setup ==="
Stop-TestProcs
$null = Copy-RelayBuild -To $kf
Start-Process node -ArgumentList "`"$PSScriptRoot\mock_chain.mjs`" 4018" -WindowStyle Hidden | Out-Null
Start-Process node -ArgumentList "`"$kf\relay-retry-proxy.mjs`"" -WindowStyle Hidden | Out-Null
Start-Sleep -Seconds 2
$h = Get-Health
Check 'S1 proxy up, 6 keys loaded with weights 5/4/4/8/3/3, 1 allow credential' ($h.ok -and @($h.keyPool.keys).Count -eq 6 -and $h.keyPool.keys[3].weight -eq 8 -and $h.keyPool.keys[4].weight -eq 3 -and $h.keyPool.allowCount -eq 1) ($h.keyPool | ConvertTo-Json -Compress)
"      health 里的 key（只有序号和末 4 位，不含 key 本身）: " + (($h.keyPool.keys | ForEach-Object { "$($_.label) w=$($_.weight)" }) -join '  ')

"=== K1 按权重分担 ==="
Set-Mock 'm4=up'; Clear-Hits
$codes = @(); $null = 1..27 | ForEach-Object { $r = Send-M4 $ClientOk; $codes += $r.Code }
$dist = @{}; KeyHits | ForEach-Object { if ($_ -match '@k(\d)$') { $dist[$Matches[1]] = 1 + [int]$dist[$Matches[1]] } }
$distText = (1..6 | ForEach-Object { "k$_=" + [int]$dist["$_"] }) -join ' '
Check 'K1 27 个请求按 5/4/4/8/3/3 分担，全部 200，全部由池子出 key' (($codes | Where-Object { $_ -ne '200' }).Count -eq 0 -and $distText -eq 'k1=5 k2=4 k3=4 k4=8 k5=3 k6=3') "dist=$distText codes=$(($codes | Select-Object -Unique) -join ',')"

"=== K2 key 失效（401）→ 同一请求切下一个 key，之后不再用它 ==="
Set-Mock 'key=k4&mode=invalid'; Clear-Hits
$r = Send-M4 $ClientOk
$kh = KeyHits
Check 'K2a 同一请求内 k4(401) → k1，拿到 200' ($r.Code -eq '200' -and ($kh -join ',') -eq 'minimax-m4@k4,minimax-m4@k1') "code=$($r.Code) hits=$($kh -join ',')"
$h = Get-Health
Check 'K2b k4 进入熔断（约 60 分钟）' ($h.keyPool.keys[3].state -match '^cooling 60min$') ($h.keyPool.keys | ForEach-Object { "$($_.label)=$($_.state)" }) -join ' '
Clear-Hits
$null = 1..22 | ForEach-Object { $null = Send-M4 $ClientOk }
$kh = KeyHits
Check 'K2c 之后 22 个请求全部由其余 5 个 key 按权重承担（5/4/4/3/3），k4 一次都没用' ((@($kh | Where-Object { $_ -match '@k4$' }).Count -eq 0) -and (@($kh | Where-Object { $_ -match '^minimax-m4@' }).Count -eq 22)) "hits=$($kh.Count) k4=$( @($kh | Where-Object { $_ -match '@k4$' }).Count )"

"=== K3 某个 key 对某个模型额度用尽 → 只为这个模型换 key，不切模型 ==="
Reset-Pool
Set-Mock 'key=k1&mode=m4down'
$codes = @(); $null = 1..27 | ForEach-Object { $r = Send-M4 $ClientOk; $codes += $r.Code }
$kh = KeyHits
$k1Tries = @($kh | Where-Object { $_ -eq 'minimax-m4@k1' }).Count
Check 'K3 27 个请求全部 200 且都由 M4 回答（没切到 glm），k1 只被试了 1~2 次就熔断' (($codes | Where-Object { $_ -ne '200' }).Count -eq 0 -and (@($kh | Where-Object { $_ -notmatch '^minimax-m4@' }).Count -eq 0) -and $k1Tries -ge 1 -and $k1Tries -le 2) "k1Tries=$k1Tries nonM4=$( @($kh | Where-Object { $_ -notmatch '^minimax-m4@' }).Count ) codes=$(($codes | Select-Object -Unique) -join ',')"

"=== K4 M4 对所有 key 都报额度错误 → 每个请求最多试 2 个 key 就换模型 ==="
Reset-Pool
Set-Mock 'm4=down'
$r1 = Send-M4 $ClientOk; $n1 = KeyHits
$r2 = Send-M4 $ClientOk; $n2 = @(KeyHits | Select-Object -Skip $n1.Count)
$r3 = Send-M4 $ClientOk; $n3 = @(KeyHits | Select-Object -Skip ($n1.Count + $n2.Count))
$r4 = Send-M4 $ClientOk; $n4 = @(KeyHits | Select-Object -Skip ($n1.Count + $n2.Count + $n3.Count))
Check 'K4a 第 1 个请求：M4 上试 2 个 key 后切 glm，200' ($r1.Code -eq '200' -and $r1.Model -eq 'glm-5.4' -and $n1.Count -eq 3 -and (@($n1 | Where-Object { $_ -match '^minimax-m4@' }).Count -eq 2)) "code=$($r1.Code) model=$($r1.Model) hits=$($n1 -join ',')"
Check 'K4b 第 2、3 个请求各再用 2 个 key 试 M4，然后切 glm（6 个 key 被逐个探完）' ($n2.Count -eq 3 -and $n3.Count -eq 3 -and (@(($n1 + $n2 + $n3) | Where-Object { $_ -match '^minimax-m4@' } | Select-Object -Unique).Count -eq 6)) "n2=$($n2 -join ',') n3=$($n3 -join ',')"
Check 'K4c 第 4 个请求：M4 上已没有可用 key，直接走 glm，不再多试' ($r4.Code -eq '200' -and $n4.Count -eq 1 -and $n4[0] -match '^glm-5.4@') "hits=$($n4 -join ',')"

"=== K5 某个 key 的分组下没有这个模型（503）→ 只对这个模型跳过它 ==="
Reset-Pool
Set-Mock 'key=k4&mode=nomodel'
Clear-Hits
$r = Send-Glm $ClientOk; $kh = KeyHits
Check 'K5a glm-5.4 请求：k4 回 503 → 同一请求换 k1，200' ($r.Code -eq '200' -and ($kh -join ',') -eq 'glm-5.4@k4,glm-5.4@k1') "code=$($r.Code) hits=$($kh -join ',')"
Clear-Hits
Reload-Keys                                        # 平滑加权的轮询状态是全局的：清一下，让下面 27 次正好是一个完整周期
$null = 1..27 | ForEach-Object { $null = Send-M4 $ClientOk }
$k4m4 = @((KeyHits) | Where-Object { $_ -eq 'minimax-m4@k4' }).Count
Check 'K5b M4 请求照常使用 k4（权重 8，27 次里正好 8 次）' ($k4m4 -eq 8) "k4m4=$k4m4"

"=== K6 用户被封禁（403）→ 换 key；并发限流 403 仍然走重试 ==="
Reset-Pool
Set-Mock 'key=k4&mode=banned'
Clear-Hits
$r = Send-M4 $ClientOk; $kh = KeyHits
Check 'K6a k4 回 403 用户已被封禁 → 同一请求换 k1，200' ($r.Code -eq '200' -and ($kh -join ',') -eq 'minimax-m4@k4,minimax-m4@k1') "code=$($r.Code) hits=$($kh -join ',')"
$h = Get-Health
Check 'K6b k4 熔断约 30 分钟' ($h.keyPool.keys[3].state -eq 'cooling 30min') ($h.keyPool.keys | ForEach-Object { "$($_.label)=$($_.state)" }) -join ' '

"=== K7 凭证门槛：不在 keys / allow 里的客户端，不接管、也绝不动用池里的 key ==="
Reset-Pool
Set-Mock 'm4=down'
Clear-Hits
$r = Send-M4 $Stranger; $kh = KeyHits
Check 'K7a 陌生凭证：用自己的 key 走兜底链，响应里没有 x-relay-proxy-key' ($r.Code -eq '200' -and ($kh -join ',') -eq 'minimax-m4@stranger,glm-5.4@stranger' -and $r.Key -eq $null -and $r.Hdr -notmatch 'x-relay-proxy-key') "code=$($r.Code) hits=$($kh -join ',') key=$($r.Key)"
Clear-Hits
$r = Send '{"model":"minimax-m4","stream":true,"max_tokens":64,"messages":[{"role":"user","content":"hi"}]}' ''
$kh = KeyHits
Check 'K7b 完全不带凭证的请求：原样转给上游（由中转自己去拒），不动用池里的 key' (($kh | Where-Object { $_ -match '@k[1-6]$' }).Count -eq 0 -and $r.Hdr -notmatch 'x-relay-proxy-key') "hits=$($kh -join ',')"

"=== K8 整条链、所有 key 都不可用 → 每个请求只试 1 次就把错误带回，不会死循环 ==="
Reset-Pool
Set-Mock 'm4=down'; Set-Mock 'glm=down'; Set-Mock 'kimi=down'      # 整条链 M4 → glm → kimi 都报额度错误
Clear-Hits
$rs = @(); $null = 1..3 | ForEach-Object { $rs += Send-M4 $ClientOk }
$nAfter3 = (KeyHits).Count
$sw = [Diagnostics.Stopwatch]::StartNew(); $r4 = Send-M4 $ClientOk; $sw.Stop()
$n4 = @(KeyHits | Select-Object -Last 1)
Check 'K8 前 3 个请求每个 429（每一级各试 2 个 key：M4 + glm + kimi 共 6 次，6 个 key 被逐个探完）' (($rs | Where-Object { $_.Code -ne '429' }).Count -eq 0 -and $nAfter3 -eq 18) "codes=$(($rs | ForEach-Object Code) -join ',') hits=$nAfter3"
Check 'K8b 第 4 个请求：立即 429 返回，不打上游（2026-12-17 起不再"强制试最后一级"；回的是最近一次的上游报错，带 Retry-After = 最早恢复的 key 的秒数）' ($r4.Code -eq '429' -and (KeyHits).Count -eq 18 -and $sw.ElapsedMilliseconds -lt 5000 -and $r4.Hdr -match '(?im)^retry-after:\s*[1-6]\s*$') "code=$($r4.Code) hits=$((KeyHits).Count) ms=$($sw.ElapsedMilliseconds) hdr=$(($r4.Hdr -split "`r?`n" | Where-Object { $_ -match '^(?i)retry-after' }) -join ' | ')"

"=== K9 429 [1302] 速率限制 = key 自身限流 → 同一请求换 key 试同一个模型（2026-12-14f 起，用户定的：限流兜底到别的 key 的同一个模型） ==="
Reset-Pool
Set-Mock 'key=k4&mode=rate'
Clear-Hits
$r = Send-Glm $ClientOk; $kh = KeyHits
Check 'K9a glm-5.4 在 k4 上报 1302 速率限制：同一请求换 k1 试同一个模型 glm-5.4，200，不切模型（没有 x-relay-proxy-model）' ($r.Code -eq '200' -and ($kh -join ',') -eq 'glm-5.4@k4,glm-5.4@k1' -and $r.Model -eq '' -and $r.Key -eq 1) "code=$($r.Code) model=$($r.Model) key=$($r.Key) hits=$($kh -join ',')"
$h = Get-Health
Check 'K9b k4 被熔断（key 整体熔断，不只是这个模型）' ($h.keyPool.keys[3].state -match '^cooling') (($h.keyPool.keys | ForEach-Object { "$($_.label)=$($_.state)" }) -join ' ')
Reset-Pool
Set-Mock 'm4=other429'
Clear-Hits
$r = Send-M4 $ClientOk; $kh = KeyHits
$uniq = @($kh | ForEach-Object { ($_ -split '@')[1] } | Select-Object -Unique)
Check 'K9c 所有 key 都被限流（m4=other429，全局 1302）：6 个 key 各试一次 + 回探一次都 1302 后，按兜底链回探 glm-5.4 成功（200、x-relay-proxy-model=glm-5.4）——限流是"换 key"问题，key 都熔了才轮到换模型' ($r.Code -eq '200' -and $r.Model -eq 'glm-5.4' -and ($kh -join ',') -eq 'minimax-m4@k4,minimax-m4@k1,minimax-m4@k2,minimax-m4@k3,minimax-m4@k5,minimax-m4@k6,minimax-m4@k4,glm-5.4@k1' -and $uniq.Count -eq 6) "code=$($r.Code) model=$($r.Model) hits=$($kh -join ',')"
$h = Get-Health
Check 'K9d 6 个 key 全部进入熔断（健康检查可见）' (@($h.keyPool.keys | Where-Object { $_.state -notmatch '^cooling' }).Count -eq 0) (($h.keyPool.keys | ForEach-Object { "$($_.label)=$($_.state)" }) -join ' ')

"=== K10 key 池文件热加载 ==="
Reset-Pool
[IO.File]::WriteAllText("$kf\keys.json", $KEYS6.Replace('"weight":3}],"allow"', '"weight":3},{"key":"k7","weight":1}],"allow"'), $utf8)
Start-Sleep -Seconds 3; Clear-Hits
$h = Get-Health
Check 'K10a keys.json 加了一个 key → 3 秒内加载到 7 个' (@($h.keyPool.keys).Count -eq 7) (($h.keyPool.keys | ForEach-Object { "$($_.label) w=$($_.weight)" }) -join ' ')
$null = 1..28 | ForEach-Object { $null = Send-M4 $ClientOk }
$k7 = @((KeyHits) | Where-Object { $_ -match '@k7$' }).Count
Check 'K10b 新 key 立即参与分担（权重 1，28 次里 1 次）' ($k7 -eq 1) "k7=$k7"
[IO.File]::WriteAllText("$kf\keys.json", $KEYS6, $utf8)
Start-Sleep -Seconds 3; Clear-Hits

"=== N1 kimi 只是临时兜底：M4 恢复后最迟一个回探周期就切回 ==="
Reset-Pool
Set-Mock 'm4=down'; Set-Mock 'glm=down'                       # kimi 正常
Clear-Hits
$r1 = Send-M4 $ClientOk; $h1 = @(KeyHits)
Check 'N1a 第 1 个请求：M4 试 2 个 key、glm 试 2 个 key 都失败后由 kimi 兜底，200' ($r1.Code -eq '200' -and $r1.Model -eq 'kimi-k3' -and $h1.Count -eq 5 -and $h1[0] -match '^minimax-m4@' -and $h1[2] -match '^glm-5.4@' -and $h1[4] -match '^kimi-k3@') "code=$($r1.Code) model=$($r1.Model) hits=$($h1 -join ',')"
$null = 1..2 | ForEach-Object { $null = Send-M4 $ClientOk }      # 第 2、3 个请求把剩下的 key 也试完（每个请求每级 2 个）
Clear-Hits
$r4 = Send-M4 $ClientOk; $h4 = @(KeyHits)
Check 'N1b 6 个 key 都试过之后（回探间隔 3s 内）：不再多试，直接 kimi，上游只打 1 次' ($r4.Code -eq '200' -and $r4.Model -eq 'kimi-k3' -and $h4.Count -eq 1 -and $h4[0] -match '^kimi-k3@') "code=$($r4.Code) model=$($r4.Model) hits=$($h4 -join ',')"
Start-Sleep -Seconds 4                                          # 过了回探间隔（3s）
Set-Mock 'm4=up'                                                # M4 恢复
Clear-Hits
$r3 = Send-M4 $ClientOk; $h3 = @(KeyHits)
Check 'N1c M4 恢复后：下一个请求先回去探 M4，成功即由 M4 回答，不再用 kimi' ($r3.Code -eq '200' -and $r3.Model -eq '' -and $h3.Count -eq 1 -and $h3[0] -match '^minimax-m4@') "code=$($r3.Code) model=$($r3.Model) hits=$($h3 -join ',')"
Clear-Hits
$r4b = Send-M4 $ClientOk; $h4b = @(KeyHits)
Check 'N1d 之后的请求稳定用 M4' ($r4b.Code -eq '200' -and $r4b.Model -eq '' -and $h4b.Count -ge 1 -and @($h4b | Where-Object { $_ -notmatch '^minimax-m4@' }).Count -eq 0) "code=$($r4b.Code) model=$($r4b.Model) hits=$($h4b -join ',')"

"=== N2 回探会轮换 key：6 个 key 里只有 1 个能用 M4，几个回探周期内找到它并切回 ==="
Reset-Pool
Set-Mock 'm4=down'; Set-Mock 'glm=down'
Clear-Hits
$null = 1..3 | ForEach-Object { $null = Send-M4 $ClientOk }      # 6 个 key 在 M4 上各试一遍，全部失败
Set-Mock 'key=k6&mode=m4up'                                      # 现在只有 k6 能用 M4
$servedByM4At = 0
foreach ($i in 1..4) { Start-Sleep -Seconds 4; Clear-Hits; $r = Send-M4 $ClientOk; $hh = @(KeyHits); if ($r.Model -eq '' -and $hh[-1] -eq 'minimax-m4@k6') { $servedByM4At = $i; break } }
Check 'N2a 最迟第 4 个回探周期就由 M4（k6）回答' ($servedByM4At -ge 1 -and $servedByM4At -le 4) "servedByM4At=$servedByM4At"
Clear-Hits
$r = Send-M4 $ClientOk; $hn = @(KeyHits)
Check 'N2b 找到之后稳定用 M4（不再碰 kimi）；熔断到期的 key 会被再试一次，失败就换到能用的 k6' ($r.Code -eq '200' -and $r.Model -eq '' -and $hn[-1] -eq 'minimax-m4@k6' -and @($hn | Where-Object { $_ -notmatch '^minimax-m4@' }).Count -eq 0) "code=$($r.Code) model=$($r.Model) hits=$($hn -join ',')"

"=== N3 glm 在某个 key 上不可用 → 换别的 key 继续用 glm，不落到 kimi ==="
Reset-Pool
Set-Mock 'm4=down'; Set-Mock 'key=k4&mode=glmdown'
Clear-Hits
$ms = @(); $null = 1..8 | ForEach-Object { $r = Send-M4 $ClientOk; $ms += $r.Model }
$kh = KeyHits
Check 'N3 8 个请求全部由 glm-5.4 回答；kimi 一次没用；k4 在 glm 上失败后不再被用来请求 glm' ((@($ms | Where-Object { $_ -ne 'glm-5.4' }).Count -eq 0) -and (@($kh | Where-Object { $_ -match '^kimi-k3@' }).Count -eq 0) -and (@($kh | Where-Object { $_ -eq 'glm-5.4@k4' }).Count -le 1)) "models=$(($ms | Select-Object -Unique) -join ',') k4OnGlm=$( @($kh | Where-Object { $_ -eq 'glm-5.4@k4' }).Count ) kimi=$( @($kh | Where-Object { $_ -match '^kimi-k3@' }).Count )"

"=== N4 不经过 key 池的客户端：同样的优先级与回探规则 ==="
Reset-Pool
Set-Mock 'm4=down'; Set-Mock 'glm=down'
Clear-Hits
$r1 = Send-M4 $Stranger; $h1 = @(KeyHits)
Check 'N4a M4、glm 都失败：由 kimi 兜底，200，上游 3 次，用的都是客户端自己的 key' ($r1.Code -eq '200' -and $r1.Model -eq 'kimi-k3' -and $h1.Count -eq 3 -and $h1[-1] -eq 'kimi-k3@stranger' -and $r1.Key -eq $null) "code=$($r1.Code) model=$($r1.Model) hits=$($h1 -join ',')"
Clear-Hits
$r2 = Send-M4 $Stranger; $h2 = @(KeyHits)
Check 'N4b 回探间隔内：直接 kimi，上游只打 1 次' ($r2.Code -eq '200' -and $h2.Count -eq 1 -and $h2[0] -eq 'kimi-k3@stranger') "code=$($r2.Code) hits=$($h2 -join ',')"
Start-Sleep -Seconds 4; Set-Mock 'm4=up'; Clear-Hits
$r3 = Send-M4 $Stranger
Check 'N4c M4 恢复后用客户端自己的 key 探 M4，成功' ($r3.Code -eq '200' -and $r3.Model -eq '' -and ((KeyHits) -join ',') -eq 'minimax-m4@stranger') "code=$($r3.Code) model=$($r3.Model) hits=$((KeyHits) -join ',')"

"=== G 分组：a 组（1 个 key）: b 组（5 个 key）= 70 : 30，b 组内随机 ==="
# keys.json 切到分组布局；配置把"同一模型上最多试几个 key"放宽到 6（两者都是热加载）
$KEYS_G = '{"group_weights":{"a":70,"b":30},"keys":[{"key":"k4","group":"a"},{"key":"k1","group":"b"},{"key":"k2","group":"b"},{"key":"k3","group":"b"},{"key":"k5","group":"b"},{"key":"k6","group":"b"}],"allow":["client-ok"]}'
[IO.File]::WriteAllText("$kf\keys.json", $KEYS_G, $utf8)
[IO.File]::WriteAllText("$kf\relay-proxy.config.json", $CFG.Replace('"key_probes_per_level":2', '"key_probes_per_level":6'), $utf8)
Start-Sleep -Seconds 4
Reset-Pool
$h = Get-Health
Check 'G0 key 池重载为两组（a:70 / b:30），6 个 key 都可用' (@($h.keyPool.keys).Count -eq 6 -and $h.keyPool.keys[0].group -eq 'a' -and $h.keyPool.keys[1].group -eq 'b' -and $h.keyPool.groupWeights.a -eq 70 -and $h.keyPool.groupWeights.b -eq 30) ($h.keyPool | ConvertTo-Json -Compress -Depth 4)
Clear-Hits
$null = 1..100 | ForEach-Object { $null = Send-Glm $ClientOk }
$kh = @(KeyHits)
$a = @($kh | Where-Object { $_ -eq 'glm-5.4@k4' }).Count
$b = @($kh | Where-Object { $_ -match '^glm-5.4@k[12356]$' }).Count
$distinctB = @($kh | Where-Object { $_ -match '^glm-5.4@k[12356]$' } | Select-Object -Unique).Count
Check 'G1 100 个 glm 请求：a 组正好 70 次、b 组正好 30 次（7:3）' ($kh.Count -eq 100 -and $a -eq 70 -and $b -eq 30) "a=$a b=$b total=$($kh.Count)"
Check 'G2 b 组内部随机分担（5 个 key 里至少 4 个被用到）' ($distinctB -ge 4) "distinctB=$distinctB"
Reset-Pool
Set-Mock 'key=k4&mode=glmdown'                                    # a 组的 key 对 glm 不可用
Clear-Hits
$codes = @{}; $null = 1..40 | ForEach-Object { $r = Send-Glm $ClientOk; $codes["$($r.Code)"] = 1 + [int]$codes["$($r.Code)"] }
$kh = @(KeyHits); $aHits = @($kh | Where-Object { $_ -eq 'glm-5.4@k4' }).Count
Check 'G3 a 组对 glm 不可用：只在第一次被试 1 次，之后 100% 由 b 组承担，全部 200' (($codes.Keys -join ',') -eq '200' -and $aHits -le 1 -and $kh.Count -ge 40) "codes=$(($codes.GetEnumerator() | ForEach-Object { "$($_.Name)=$($_.Value)" }) -join ',') aHits=$aHits hits=$($kh.Count)"
Reset-Pool
foreach ($k in 'k1', 'k2', 'k3', 'k5', 'k6') { Set-Mock "key=$k&mode=glmdown" }   # b 组全部对 glm 不可用
Clear-Hits
$codes = @{}; $null = 1..30 | ForEach-Object { $r = Send-Glm $ClientOk; $codes["$($r.Code)"] = 1 + [int]$codes["$($r.Code)"] }
$kh = @(KeyHits); $aHits = @($kh | Where-Object { $_ -eq 'glm-5.4@k4' }).Count
Check 'G4 b 组全部对 glm 不可用：100% 由 a 组承担，全部 200' (($codes.Keys -join ',') -eq '200' -and $aHits -ge 25) "codes=$(($codes.GetEnumerator() | ForEach-Object { "$($_.Name)=$($_.Value)" }) -join ',') aHits=$aHits hits=$($kh.Count)"

"=== 自适应试 key：失败回得快就在同一个模型上多试几个，力争一次请求内找到能用的 key ==="
Reset-Pool
foreach ($k in 'k1', 'k2', 'k3', 'k4', 'k5') { Set-Mock "key=$k&mode=m4down" }      # 6 个 key 里只有 k6 能用 M4
Clear-Hits
$r = Send-M4 $ClientOk; $kh = @(KeyHits)
$m4hits = @($kh | Where-Object { $_ -match '^minimax-m4@' }).Count
Check 'G5 只有一个 key 能用 M4：同一个请求内就把它找到并用 M4 回答（不落到 glm / kimi）' ($r.Code -eq '200' -and $r.Model -eq '' -and $kh[-1] -eq 'minimax-m4@k6' -and $m4hits -le 6 -and @($kh | Where-Object { $_ -notmatch '^minimax-m4@' }).Count -eq 0) "code=$($r.Code) model=$($r.Model) hits=$($kh -join ',')"
Clear-Hits
$n = 0; while ($n -lt 40 -and @('k1', 'k2', 'k3', 'k4', 'k5' | Where-Object { (KeyHits) -notcontains "minimax-m4@$_" }).Count -gt 0) { $null = Send-M4 $ClientOk; $n++ }   # 发现阶段：第一个请求按随机顺序试 key，可能只碰到一两个不可用的（2026-12-10 抓到：k4 失败后直接换到 k6 就成功了），剩下的要各被试一次才进熔断
Clear-Hits
$r = Send-M4 $ClientOk
Check 'G5b 之后稳定用 M4（k6）' ($r.Code -eq '200' -and $r.Model -eq '' -and ((KeyHits) -join ',') -eq 'minimax-m4@k6') "code=$($r.Code) model=$($r.Model) hits=$((KeyHits) -join ',') discovery=$n"
Reset-Pool
foreach ($k in 'k1', 'k2', 'k3', 'k4') { Set-Mock "key=$k&mode=invalid" }      # 候选只剩 k5（快失败）和 k6（慢失败：9 秒后才回 429）
Set-Mock 'key=k5&mode=m4down'; Set-Mock 'key=k6&mode=slowm4down'
Clear-Hits
$r = Send-M4 $ClientOk; $kh = @(KeyHits); $durs = @((Get-State).keyHitMs)
$lastM4 = -1; for ($i = 0; $i -lt $kh.Count; $i++) { if ($kh[$i] -match '^minimax-m4@') { $lastM4 = $i } }
Check 'G6 慢失败（9 秒）之后不再在同一个模型上换 key：慢失败的那次一定是 M4 上最后一次尝试，随后由 glm 回答' ($r.Code -eq '200' -and $r.Model -eq 'glm-5.4' -and $kh[$lastM4] -eq 'minimax-m4@k6' -and $durs[$lastM4] -ge 8500 -and $lastM4 -lt ($kh.Count - 1)) "code=$($r.Code) model=$($r.Model) hits=$($kh -join ',') ms=$($durs -join ',')"
"=== 按整体判断模型可用性：M4 只走能用的 key；全都不能用就整体切 glm-5.4 ==="
Reset-Pool
foreach ($k in 'k1', 'k2', 'k3', 'k5', 'k6') { Set-Mock "key=$k&mode=m4down" }      # 只有 k4 能用 M4
$first = Send-M4 $ClientOk                                                   # 第一个请求就在 M4 上回答（找到 k4 或先在别的 key 上失败后换到 k4）
$n = 0; while ($n -lt 80 -and @('k1', 'k2', 'k3', 'k5', 'k6' | Where-Object { (KeyHits) -notcontains "minimax-m4@$_" }).Count -gt 0) { $null = Send-M4 $ClientOk; $n++ }   # 发现阶段：不可用的 key 各被试一次，之后进入熔断
Clear-Hits
$null = 1..20 | ForEach-Object { $null = Send-M4 $ClientOk }                  # 稳定阶段：只剩 k4 可用
$kh = @(KeyHits)
Check 'G7 6 个 key 里只有 1 个能用 M4：M4 的流量全部落在它身上（第一个请求就用 M4 回答；发现阶段过后 20 个请求全部只走 k4，由 M4 回答）' ($first.Code -eq '200' -and $first.Model -eq '' -and $kh.Count -eq 20 -and @($kh | Where-Object { $_ -ne 'minimax-m4@k4' }).Count -eq 0) "first=$($first.Code)|$($first.Model) n=$($kh.Count) used=$(($kh | Select-Object -Unique) -join ',')"
Reset-Pool
foreach ($k in 'k1', 'k2', 'k3', 'k4') { Set-Mock "key=$k&mode=m4down" }        # 只有 k5、k6 能用 M4
$first = Send-M4 $ClientOk
$n = 0; while ($n -lt 80 -and @('k1', 'k2', 'k3', 'k4' | Where-Object { (KeyHits) -notcontains "minimax-m4@$_" }).Count -gt 0) { $null = Send-M4 $ClientOk; $n++ }   # 发现阶段
Clear-Hits
$null = 1..20 | ForEach-Object { $null = Send-M4 $ClientOk }
$kh = @(KeyHits); $used = @($kh | ForEach-Object { ($_ -split '@')[1] } | Select-Object -Unique)
Check 'G8 有 2 个 key 能用 M4：这 2 个分担全部 M4 流量（20 个请求都由 M4 回答，只用过这 2 个 key）' ($first.Code -eq '200' -and $first.Model -eq '' -and $kh.Count -eq 20 -and $used.Count -eq 2 -and @($used | Where-Object { $_ -ne 'k5' -and $_ -ne 'k6' }).Count -eq 0) "first=$($first.Code)|$($first.Model) n=$($kh.Count) used=$($used -join ',')"
Reset-Pool
Set-Mock 'm4=down'                                                           # 所有 key 都用不了 M4
Clear-Hits
$ms = @(); $null = 1..12 | ForEach-Object { $r = Send-M4 $ClientOk; $ms += "$($r.Code)|$($r.Model)" }
$kh = @(KeyHits)
Check 'G9 M4 在所有 key 上都不可用：整体切到 glm-5.4，全部 200，不碰 kimi' ((@($ms | Select-Object -Unique) -join ',') -eq '200|glm-5.4' -and @($kh | Where-Object { $_ -match '^kimi-k3@' }).Count -eq 0) "results=$(($ms | Select-Object -Unique) -join ',') kimi=$( @($kh | Where-Object { $_ -match '^kimi-k3@' }).Count )"
[IO.File]::WriteAllText("$kf\keys.json", $KEYS6, $utf8)
[IO.File]::WriteAllText("$kf\relay-proxy.config.json", $CFG, $utf8)

"=== 503 也兜底（池子）：M4 的上游通道下线，所有 key 都回 503（英文报文）==="
Start-Sleep -Seconds 4                                                   # 上面把配置写回去了，等热加载
Reset-Pool
Set-Mock 'm4=offen'                                                      # 每个 key 报的分组名默认各不相同（= key 自己的名字），模拟"所有分组都没有渠道"
Clear-Hits
$r = Send-M4 $ClientOk; $kh = @(KeyHits); $m4 = @($kh | Where-Object { $_ -match '^minimax-m4@' }); $used = @($m4 | ForEach-Object { ($_ -split '@')[1] })
Check 'P1 第 1 个请求：两个不同的 key（不同分组）都回 503 后不再试第 3 个，直接改用 glm-5.4；客户端 200' ($r.Code -eq '200' -and $r.Model -eq 'glm-5.4' -and $m4.Count -eq 2 -and $m4[0] -ne $m4[1] -and $kh.Count -eq 3 -and $kh[2] -match '^glm-5.4@') "code=$($r.Code) model=$($r.Model) hits=$($kh -join ',')"
Clear-Hits
$r = Send-M4 $ClientOk; $kh = @(KeyHits)
Check 'P2 第 2 个请求：直接 glm-5.4，不再去碰 M4（整级暂不请求，不多传一次）' ($r.Code -eq '200' -and $kh.Count -eq 1 -and $kh[0] -match '^glm-5.4@') "code=$($r.Code) hits=$($kh -join ',')"
$h = Get-Health
Check 'P3 健康检查：M4 因 503 被跳过（down503），在用 glm-5.4；每个 key 都有中转分组（2026-12-14 起代理启动时自己问中转，这里问到的和 503 报文里学到的都是 key 自己的名字）' ((($h.fallbackOpen.'minimax-m4'.skip) -join ',') -eq 'minimax-m4' -and $h.fallbackOpen.'minimax-m4'.using -eq 'glm-5.4' -and (($h.fallbackOpen.'minimax-m4'.down503) -join ',') -eq 'minimax-m4' -and @($h.keyPool.keys | Where-Object { $_.relayGroup }).Count -eq @($h.keyPool.keys).Count) (($h.keyPool.keys | ForEach-Object { "$($_.label)=$($_.relayGroup)" }) -join ' ')
Start-Sleep -Seconds 3.5                                                 # 过了回探间隔
Clear-Hits
$r = Send-M4 $ClientOk; $kh = @(KeyHits); $m4 = @($kh | Where-Object { $_ -match '^minimax-m4@' })
Check 'P4 过了回探间隔：放一个请求回去试 M4（用一个还没熔断的 key），还是 503 → 同一个请求由 glm-5.4 回答，只多试这一次' ($r.Code -eq '200' -and $r.Model -eq 'glm-5.4' -and $m4.Count -eq 1 -and $kh.Count -eq 2 -and $used -notcontains (($m4[0] -split '@')[1])) "code=$($r.Code) model=$($r.Model) hits=$($kh -join ',') firstUsed=$($used -join ',')"
Clear-Hits
$r = Send-M4 $ClientOk; $kh = @(KeyHits)
Check 'P5 回探失败后 3 秒内不再去试：又是直接 glm-5.4' ($r.Code -eq '200' -and $kh.Count -eq 1 -and $kh[0] -match '^glm-5.4@') "code=$($r.Code) hits=$($kh -join ',')"
Set-Mock 'm4=up'; Start-Sleep -Seconds 3.5
Clear-Hits
$r = Send-M4 $ClientOk; $kh = @(KeyHits)
Check 'P6 M4 恢复：回探成功，这个请求就是 M4 回答的' ($r.Code -eq '200' -and $r.Model -eq '' -and $kh.Count -eq 1 -and $kh[0] -match '^minimax-m4@') "code=$($r.Code) model=$($r.Model) hits=$($kh -join ',')"
$h = Get-Health
Check 'P7 整级解除：之前因 503 被熔断的 key 也都恢复可用' (-not $h.fallbackOpen.'minimax-m4' -and @($h.keyPool.keys | Where-Object { $_.state -ne 'active' }).Count -eq 0) (($h.keyPool.keys | ForEach-Object { "$($_.label)=$($_.state)" }) -join ' ')

"=== 503：只是某一个分组的 key 没有这个模型（中文报文；k1 / k2 / k3 同在中转分组 gA）—— 不算整个模型下线，照旧用别的 key ==="
[IO.File]::WriteAllText("$kf\relay-proxy.config.json", $CFG.Replace('"key_probes_per_level":2', '"key_probes_per_level":6'), $utf8)   # 和线上一致：同一模型上最多试 6 个 key
Start-Sleep -Seconds 4
foreach ($k in 'k1', 'k2', 'k3') { Set-Mock "rg=${k}:gA"; Set-Mock "key=$k&mode=nom4cn" }
Clear-Hits
$ms = @{}; $null = 1..27 | ForEach-Object { $r = Send-M4 $ClientOk; $ms["$($r.Code)|$($r.Model)"] = 1 + [int]$ms["$($r.Code)|$($r.Model)"] }
$kh = @(KeyHits); $ga = @($kh | Where-Object { $_ -match '^minimax-m4@k[123]$' })
Check 'Q1 27 个请求全部 200、全部由 M4 回答（没落到 glm）；gA 的 3 个 key 在被发现时各失败一次，之后不再用' ((($ms.Keys -join ',') -eq '200|') -and $ga.Count -eq 3 -and @($ga | Select-Object -Unique).Count -eq 3 -and $kh.Count -eq 30) "results=$(($ms.GetEnumerator() | ForEach-Object { "$($_.Name)=$($_.Value)" }) -join ',') ga=$($ga -join ',') hits=$($kh.Count)"
$h = Get-Health
Check 'Q2 没有按"整个模型不可用"处理（fallbackOpen 里没有 minimax-m4）；学到的中转分组：k1 / k2 / k3 = gA' (-not $h.fallbackOpen.'minimax-m4' -and @($h.keyPool.keys | Where-Object { $_.relayGroup -eq 'gA' }).Count -eq 3) (($h.keyPool.keys | ForEach-Object { "$($_.label)=$($_.relayGroup)" }) -join ' ')

"=== 503：第二个分组也没有渠道 → 按整个模型不可用处理；回探成功就恢复 ==="
Set-Mock 'key=k5&mode=nom4en'                                             # k5 自己是一个分组，也没有渠道
$tries = 0
do { Clear-Hits; $r = Send-M4 $ClientOk; $kh = @(KeyHits); $tries++ } while ($tries -lt 12 -and -not ($kh -contains 'minimax-m4@k5'))
Check ('R1 轮到 k5 的那个请求（第 {0} 个）：k5 回 503，加上刚才的 gA，两个不同的分组都没渠道 → 不再试别的 key，直接改用 glm-5.4' -f $tries) ($tries -le 12 -and $r.Code -eq '200' -and $r.Model -eq 'glm-5.4' -and $kh.Count -eq 2 -and $kh[0] -eq 'minimax-m4@k5' -and $kh[1] -match '^glm-5.4@') "tries=$tries code=$($r.Code) model=$($r.Model) hits=$($kh -join ',')"
Clear-Hits
$r = Send-M4 $ClientOk; $kh = @(KeyHits)
$h = Get-Health
Check 'S2 紧接着的请求直接 glm-5.4；健康检查 down503 = minimax-m4' ($r.Code -eq '200' -and $kh.Count -eq 1 -and $kh[0] -match '^glm-5.4@' -and (($h.fallbackOpen.'minimax-m4'.down503) -join ',') -eq 'minimax-m4') "hits=$($kh -join ',') open=$($h.fallbackOpen | ConvertTo-Json -Compress -Depth 4)"
Start-Sleep -Seconds 3.5
Clear-Hits
$r = Send-M4 $ClientOk; $kh = @(KeyHits)
$h = Get-Health
Check 'S3 过了回探间隔：用一个没熔断的 key（k4 / k6）回去试，M4 正常 → 这个请求就是 M4 回答的，整级解除' ($r.Code -eq '200' -and $r.Model -eq '' -and $kh.Count -eq 1 -and $kh[0] -match '^minimax-m4@k[46]$' -and -not $h.fallbackOpen.'minimax-m4') "code=$($r.Code) model=$($r.Model) hits=$($kh -join ',') open=$($h.fallbackOpen | ConvertTo-Json -Compress -Depth 4)"
[IO.File]::WriteAllText("$kf\relay-proxy.config.json", $CFG, $utf8)
foreach ($k in 'k5') { Set-Mock "key=$k&mode=up" }
Set-Mock 'm4=up'

"=== 403「令牌无权访问模型 X」：英文报文 This token has no access to model（2026-12-11 直连一个只开了几个模型的令牌时见到的），中文是「该令牌无权访问模型 X」——只熔断这个 key × 这个模型，同一请求换 key；别的模型照常用它 ==="
Reset-Pool                                                              # 池子 = KEYS6（k1 ~ k6，权重 5 / 4 / 4 / 8 / 3 / 3），全部 up；配置刚写回 $CFG（key_probes_per_level: 2）
Set-Mock 'noacc=k4:minimax-m4:en'; Clear-Hits                           # k4（权重最大）的令牌没开 minimax-m4
$codes = @{}; $null = 1..27 | ForEach-Object { $r = Send-M4 $ClientOk; $codes["$($r.Code)|$($r.Model)"] = 1 + [int]$codes["$($r.Code)|$($r.Model)"] }
$kh = @(KeyHits); $i4 = [array]::IndexOf($kh, 'minimax-m4@k4')
Check 'T1 27 个 M4 请求全部 200（客户端一次都没见到 403）；k4 对 minimax-m4 只被试了 1 次，紧跟的那一次是换 key 后的 M4' ($codes.Count -eq 1 -and $codes['200|'] -eq 27 -and $i4 -eq 0 -and $kh.Count -eq 28 -and $kh[1] -match '^minimax-m4@k[12356]$' -and @($kh | Where-Object { $_ -match '@k4$' }).Count -eq 1) (($codes.GetEnumerator() | ForEach-Object { "$($_.Key)=$($_.Value)" }) -join ' ') + " hits=$($kh.Count) at=$i4 next=$($kh[$i4 + 1])"
$j = curl.exe -s --noproxy '*' -m 5 @Auth 'http://127.0.0.1:8419/__relay_proxy_recent?json=1' | ConvertFrom-Json
$k4 = @($j.groups[0].keys | Where-Object { $_.label -eq '#4(…k4)' })[0]
$log = [IO.File]::ReadAllText("$kf\relay-proxy.log", $utf8)
Check 'T2 页面上 k4 的状态是「暂不用于 minimax-m4（30 分钟）」；日志：key 切换 #4(…k4)：上游 403「… This token has no access to model minimax-m4 …」；30 分钟内不用它请求 minimax-m4' ($k4.state -eq '暂不用于 minimax-m4（30 分钟）' -and $k4.usable -eq $false -and $log -match 'key 切换 #4\(…k4\)：上游 403「\{"error":\{"code":"","message":"This token has no access to model minimax-m4","type":"new_api_error"\}\}」；30 分钟内不用它请求 minimax-m4') "state=$($k4.state) usable=$($k4.usable)"
Clear-Hits
$g = @(); $null = 1..6 | ForEach-Object { $g += Send-Glm $ClientOk }
Check 'T3 同一个 k4 请求别的模型（glm-5.4）照常：6 个请求全部 200，其中轮到 k4 的那几个是它直接应答的（不换 key、不兜底）' (@($g | Where-Object { $_.Code -ne '200' -or $_.Model -ne '' }).Count -eq 0 -and @($g | Where-Object { $_.Key -eq 4 }).Count -ge 1) (($g | ForEach-Object { "$($_.Code)/$($_.Key)/$($_.Model)" }) -join ' ')
Set-Mock 'm4=down'; Set-Mock 'noacc=k4:glm-5.4:en'; Clear-Hits             # M4 整体额度错误（兜底到 glm-5.4），而 k4 的令牌也没开 glm-5.4
$codes = @{}; $null = 1..27 | ForEach-Object { $r = Send-M4 $ClientOk; $codes["$($r.Code)|$($r.Model)"] = 1 + [int]$codes["$($r.Code)|$($r.Model)"] }
$kh = @(KeyHits)
Check 'T5 M4 额度错误 → 兜底到 glm-5.4，轮到 k4 时它对 glm-5.4 也无权访问：换 key 后还是 glm-5.4，27 个请求全部 200；k4 在 glm-5.4 上也只白试了 1 次' ($codes.Count -eq 1 -and $codes['200|glm-5.4'] -eq 27 -and @($kh | Where-Object { $_ -match '@k4$' }).Count -le 1 -and @($kh | Where-Object { $_ -match '^glm-5\.4@' }).Count -ge 27) (($codes.GetEnumerator() | ForEach-Object { "$($_.Key)=$($_.Value)" }) -join ' ') + " k4hits=$(@($kh | Where-Object { $_ -match '@k4$' }).Count) hits=$($kh.Count)"
Set-Mock 'm4=up'; Set-Mock 'noacc=stranger:minimax-m4:en'; Clear-Hits
$r = Send-M4 $Stranger; $kh = @(KeyHits)
Check 'T6 自带凭证的客户端拿到同样的 403：原样透传（池子不替它换 key，也不兜底），上游只收到 1 次' ($r.Code -eq '403' -and $r.Body -match 'This token has no access to model minimax-m4' -and ($kh -join ',') -eq 'minimax-m4@stranger') "code=$($r.Code) hits=$($kh -join ',')"
Reset-Pool; Set-Mock 'noacc=k2:glm-5.4:cn'; Clear-Hits                  # 中文报文「该令牌无权访问模型 X」
$codes = @{}; $tries = 0
do { Clear-Hits; $r = Send-Glm $ClientOk; $tries++; $kh = @(KeyHits) } while ($tries -lt 6 -and -not ($kh -contains 'glm-5.4@k2'))
$log = [IO.File]::ReadAllText("$kf\relay-proxy.log", $utf8)
Check ('T7 中文报文「该令牌无权访问模型 glm-5.4」（k2）：同样处理 —— 轮到 k2 的那个请求（第 {0} 个）换 key 后 200；日志写「30 分钟内不用它请求 glm-5.4」' -f $tries) ($r.Code -eq '200' -and $r.Model -eq '' -and $tries -le 6 -and $kh.Count -eq 2 -and $kh[0] -eq 'glm-5.4@k2' -and $kh[1] -match '^glm-5\.4@k[13456]$' -and $log -match '该令牌无权访问模型 glm-5\.4.*；30 分钟内不用它请求 glm-5\.4') "tries=$tries code=$($r.Code) hits=$($kh -join ',')"
Reset-Pool; Set-Mock 'key=k4&mode=banneden'; Clear-Hits                 # 英文的「User has been banned」
$codes = @{}; $null = 1..27 | ForEach-Object { $r = Send-M4 $ClientOk; $codes["$($r.Code)|$($r.Model)"] = 1 + [int]$codes["$($r.Code)|$($r.Model)"] }
$kh = @(KeyHits); $h = Get-Health
Check 'T8 英文的「User has been banned」（k4）：整个 key 熔断 30 分钟（健康检查 cooling 30min），27 个请求全部 200，k4 只被试了 1 次' ($codes.Count -eq 1 -and $codes['200|'] -eq 27 -and @($kh | Where-Object { $_ -match '@k4$' }).Count -eq 1 -and $h.keyPool.keys[3].state -eq 'cooling 30min') (($codes.GetEnumerator() | ForEach-Object { "$($_.Key)=$($_.Value)" }) -join ' ') + " k4=$(@($kh | Where-Object { $_ -match '@k4$' }).Count) state=$($h.keyPool.keys[3].state)"
Reset-Pool

"=== 回归 ==="
$r = curl.exe -s --noproxy '*' -m 20 -w ' [HTTP %{http_code}]' http://127.0.0.1:8419/flaky
Check 'R1 403-concurrent retry still works' ("$r" -match '\{"ok":true,"hit":3\} \[HTTP 200\]') "$r"
$r = curl.exe -s --noproxy '*' -N -m 10 http://127.0.0.1:8419/sse
Check 'R2 SSE passthrough intact' (@($r | Select-String 'data:').Count -eq 3) ($r -join ' ')

"=== summary ==="
"PASS=$script:pass FAIL=$script:fail"
Stop-TestProcs
"test processes stopped"
if ($script:fail -gt 0) { exit 1 } else { exit 0 }
