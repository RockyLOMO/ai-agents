# test_recent.ps1 - tests for the query page /__relay_proxy_recent (isolated copy + mock upstream; the live proxy is not touched).
$ErrorActionPreference = 'Continue'
$t = Join-Path ([IO.Path]::GetTempPath().TrimEnd('\')) 'ai\relay-retry-proxy\dev'; New-Item -ItemType Directory -Force $t | Out-Null   # 工作目录：临时文件、测试副本、日志
$mockDir = $PSScriptRoot
. "$PSScriptRoot\lib\relay-build.ps1"   # Copy-RelayBuild：复制代理的一份 build（入口 + core\），母本路径也在这里解析
$utf8 = [Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding = $utf8; $OutputEncoding = $utf8   # curl.exe 的 stdout 按 UTF-8 解码（默认按系统代码页会把中文后面的 \" 吃掉）
$script:pass = 0; $script:fail = 0
$ClientOk = 'client-ok'; $Stranger = 'stranger'
$User = 'tester'; $Pw = 's3cret'                  # 注意：PowerShell 变量不分大小写，不能叫 $Pass（会和计数器 $script:pass 撞名）
$hash = [BitConverter]::ToString([Security.Cryptography.SHA256]::HashData([Text.Encoding]::UTF8.GetBytes($User + ':' + $Pw))).Replace('-', '').ToLower()
$Au = @('-u', "${User}:${Pw}")                 # 管理端点的口令（2026-12-17 起一律要：本机也没有豁免，没配口令 = 管理端点关闭）
$PageUrl = 'http://127.0.0.1:8420/__relay_proxy_recent'

function Check($label, $cond, $detail) {
    if ($cond) { $script:pass++; "PASS  $label" } else { $script:fail++; "FAIL  $label"; "      detail: " + ([string]$detail).Substring(0, [Math]::Min(420, ([string]$detail).Length)) }
}
function Get-TestProcs { $c = Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object { $_.CommandLine -match 'mock_chain|ai\\relay-retry-proxy' }; return @($c) }
function Stop-TestProcs { Get-TestProcs | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -Confirm:$false }; Start-Sleep -Milliseconds 600 }
function Stop-Proxy { Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object { $_.CommandLine -match 'ai\\relay-retry-proxy\\dev' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -Confirm:$false }; Start-Sleep -Milliseconds 600 }
function Start-Proxy { Start-Process node -ArgumentList "`"$t\relay-retry-proxy.mjs`"" -WindowStyle Hidden -RedirectStandardError "$t\proxy-stderr.txt" -RedirectStandardOutput "$t\proxy-stdout.txt" | Out-Null; Start-Sleep -Seconds 2 }   # stderr / stdout 留在文件里：代理没起来时看得到原因
function Set-Mock($q) { curl.exe -s --noproxy '*' -m 3 "http://127.0.0.1:4018/__set?$q" | Out-Null }
function Get-Health { curl.exe -s --noproxy '*' -m 3 @Au http://127.0.0.1:8420/__relay_proxy_health | ConvertFrom-Json }
function Mock { curl.exe -s --noproxy '*' -m 3 http://127.0.0.1:4018/__state | ConvertFrom-Json }
function Get-Recent { curl.exe -s --noproxy '*' -m 5 @Au 'http://127.0.0.1:8420/__relay_proxy_recent?json=1' | ConvertFrom-Json }
function Get-Html([string]$tab) { $u = $PageUrl; if ($tab) { $u += "?tab=$tab" }; return ((curl.exe -s --noproxy '*' -m 5 @Au $u) -join "`n") }
function Page([string[]]$extra, [string]$url = 'http://127.0.0.1:8420/__relay_proxy_recent?json=1') {
    foreach ($f in 'page.hdr', 'page.out') { if (Test-Path "$t\$f") { Remove-Item "$t\$f" -Force } }
    $code = curl.exe -s --noproxy '*' -m 8 -w '%{http_code}' -D "$t\page.hdr" -o "$t\page.out" @extra $url
    $h = ''; $b = ''; if (Test-Path "$t\page.hdr") { $h = [IO.File]::ReadAllText("$t\page.hdr", [Text.Encoding]::UTF8) }; if (Test-Path "$t\page.out") { $b = [IO.File]::ReadAllText("$t\page.out", [Text.Encoding]::UTF8) }
    return [pscustomobject]@{ Code = "$code"; Hdr = $h; Body = $b }
}
function Send([string]$json, [string]$ClientKey, [int]$MaxTime = 30) {
    foreach ($f in 'hdr.txt', 'body.txt') { if (Test-Path "$t\$f") { Remove-Item "$t\$f" -Force } }
    [IO.File]::WriteAllText("$t\req.json", $json, $utf8)
    $ca = @('-s', '--noproxy', '*', '-m', "$MaxTime", '-D', "$t\hdr.txt", '-o', "$t\body.txt", '-w', '%{http_code}', '-H', 'content-type: application/json', '--data-binary', "@$t\req.json")
    if ($ClientKey) { $ca += @('-H', "Authorization: Bearer $ClientKey", '-H', "x-api-key: $ClientKey") }
    $ca += 'http://127.0.0.1:8420/v1/messages?beta=true'
    $code = curl.exe @ca
    return [pscustomobject]@{ Code = "$code"; Exit = $LASTEXITCODE }
}
function Send-M4([string]$ClientKey, [int]$MaxTime = 30) { Send '{"model":"minimax-m4","stream":true,"max_tokens":64,"messages":[{"role":"user","content":"hi"}]}' $ClientKey $MaxTime }
function Send-Glm([string]$ClientKey, [int]$MaxTime = 30) { Send '{"model":"glm-5.4","stream":true,"max_tokens":64,"messages":[{"role":"user","content":"hi"}]}' $ClientKey $MaxTime }
function New-Cfg($count, $user, $hash) {
    $o = [ordered]@{ upstream = 'http://127.0.0.1:4018'; port = 8420; host = '127.0.0.1'; max_concurrent = 0; retry_waits_ms = @(300, 600); fallbacks = @{ 'minimax-m4' = @('glm-5.4', 'kimi-k3') }; fallback_error_pattern = '2056|Token Plan|使用上限|公平使用'; fallback_cooldown_ms = 6000; fallback_probe_ms = 3000; key_pool_file = ($t.Replace('\', '/') + '/keys.json'); key_probes_per_level = 6; recent_page_count = $count; recent_page_user = $user; recent_page_pass_sha256 = $hash }
    [IO.File]::WriteAllText("$t\relay-proxy.config.json", ($o | ConvertTo-Json -Depth 5), $utf8)
}
function Reload-Keys { (Get-Item "$t\keys.json").LastWriteTime = Get-Date; Start-Sleep -Seconds 3; Reset-Cool }   # 触发 key 池热加载，再用管理接口清空熔断（2026-12-17 起热加载按稳定 ID 保留熔断，不再顺带清）
function Reset-Cool { curl.exe -s --noproxy '*' -m 5 -X POST -H 'content-type: application/json' -d '{}' @Au 'http://127.0.0.1:8420/__relay_proxy_recent?reset=1' | Out-Null }
# 24h 用量按 10 分钟分桶：测试副本在脚本末尾追加了一段"Date.now() 改读同目录的 now.txt"，这里把时钟拨到指定时刻（没有 now.txt = 真实时间）
function Set-Now([DateTime]$at) { [IO.File]::WriteAllText("$t\now.txt", [string]([DateTimeOffset]::new($at).ToUnixTimeMilliseconds()), $utf8) }
function Clear-Now { if (Test-Path "$t\now.txt") { Remove-Item "$t\now.txt" -Force } }
function Set-AllKeys($mode) { foreach ($k in 'k1', 'k2', 'k3', 'k4') { Set-Mock "key=$k&mode=$mode" } }
function Bkt($u, [DateTime]$at) { $ms = [DateTimeOffset]::new($at).ToUnixTimeMilliseconds(); return @($u.buckets | Where-Object { $_.at -eq $ms })[0] }   # 取起点正好是这一刻的那一格

$keys4 = '{"group_weights":{"a":2,"b":4,"c":4},"keys":[{"key":"k1","group":"a"},{"key":"k2","group":"a"},{"key":"k3","group":"b"},{"key":"k4","group":"c"}],"allow":["client-ok"]}'
$keys5 = '{"group_weights":{"a":2,"b":4,"c":4},"keys":[{"key":"k1","group":"a"},{"key":"k2","group":"a"},{"key":"k3","group":"b"},{"key":"k4","group":"c"},{"key":"k5","group":"c"}],"allow":["client-ok"]}'
# 4 个 key 分三组：a = k1、k2（权重 2），b = k3（4），c = k4（4）
[IO.File]::WriteAllText("$t\keys.json", $keys4, $utf8)
New-Cfg 5 $User $hash
$fake = "`n// TEST ONLY（测试脚本追加）：Date.now() 改成读同目录的 now.txt（没有这个文件 = 真实时间），用来测按 10 分钟分桶的 24h 用量`ntry { const __real = Date.now; Date.now = () => { try { const v = Number(fs.readFileSync(path.join(__dirname, 'now.txt'), 'utf8')); return v > 0 ? v : __real(); } catch { return __real(); } }; } catch { }`n"

"=== setup ==="
Stop-TestProcs
Clear-Now
$null = Copy-RelayBuild -To $t -Append $fake
Start-Process node -ArgumentList "`"$mockDir\mock_chain.mjs`" 4018" -WindowStyle Hidden | Out-Null
Start-Proxy
Set-Mock 'glm=up'; Set-Mock 'kimi=up'; Set-Mock 'm4=down'
$h = Get-Health
Check 'S1 proxy up: build 2026-12-24f, 4 keys in 3 groups, health shows recent max=5 count=0, usage 0' ($h.ok -and $h.build -eq '2026-12-24f' -and @($h.keyPool.keys).Count -eq 4 -and $h.recent.max -eq 5 -and $h.recent.count -eq 0 -and $h.usage.hours -eq 24 -and $h.usage.step_min -eq 10 -and $h.usage.calls -eq 0 -and $h.usage.failed -eq 0) ($h | ConvertTo-Json -Compress -Depth 4)

"=== R1 带口令打开页面（2026-12-17 起本机也要口令；R9 测不带口令 / 没配口令）==="
$p = Page $Au $PageUrl
Check 'R1a 本机 GET 页面：200，HTML，四个 tab 的名字都在、默认停在"用量"（有走势图），顶行写明"近 24h 数据"，还没有记录时提示"还没有记录"' ($p.Code -eq '200' -and $p.Hdr -match '(?im)^content-type:\s*text/html' -and $p.Body -match '分组负载' -and $p.Body -match '>调用</a>' -and $p.Body -match '>会话</a>' -and $p.Body -match '用量</a>' -and $p.Body -match '近 24h 数据' -and $p.Body -match '<svg' -and $p.Body -match '还没有记录' -and $p.Hdr -match '(?im)^cache-control:\s*no-store') "code=$($p.Code) hdr=$($p.Hdr -replace "`r?`n", ' | ')"
$j = Get-Recent
$ga = @($j.groups | Where-Object { $_.group -eq 'a' })[0]
Check 'R1b JSON：三组权重 2/4/4（占比 20/40/40%），成员 #1 #2 / #3 / #4，顺序同配置' (@($j.groups).Count -eq 3 -and $j.groups[0].group -eq 'a' -and $j.groups[1].group -eq 'b' -and $j.groups[2].group -eq 'c' -and $ga.weight -eq 2 -and [math]::Abs($ga.share - 0.2) -lt 0.001 -and (($ga.keys | ForEach-Object { $_.label }) -join ',') -eq '#1(…k1),#2(…k2)' -and (($j.groups[2].keys | ForEach-Object { $_.label }) -join ',') -eq '#4(…k4)') ($j.groups | ConvertTo-Json -Compress -Depth 4)
Check 'R1c JSON 里不出现 key 明文' (-not ((curl.exe -s --noproxy '*' -m 5 @Au 'http://127.0.0.1:8420/__relay_proxy_recent?json=1') -join '' -match '"key"\s*:\s*"k[1-5]"')) 'found plain key'
Check 'R1d JSON：usage 有 144 个 10 分钟格（共 24 小时）、还没有调用、没有失败的' (@($j.usage.buckets).Count -eq 144 -and $j.usage.step_min -eq 10 -and $j.usage.hours -eq 24 -and $j.usage.total -eq 0 -and $j.usage.cost -eq 0 -and $j.usage.failed -eq 0 -and @($j.usage.series).Count -eq 0 -and $j.usage.price -eq 0.01) ($j.usage | ConvertTo-Json -Compress -Depth 4)
Check 'R1e 还没有任何系列时：两张图各 144 格的读数都只有一行（时间 + 合计 0 次），不留空行' (@([regex]::Matches($p.Body, '<text class="ro" x="42" y="27"><tspan x="42">\d+/\d+ \d\d:\d\d(（进行中）)?  合计 0 次</tspan></text>')).Count -eq 288 -and -not $p.Body.Contains('dy="15"></tspan>')) "oneLine=$(@([regex]::Matches($p.Body, '<text class="ro" x="42" y="27"><tspan x="42">')).Count)"

'=== T 四个 tab：默认"用量"，其次"调用"，然后"会话"，最后"分组负载" ==='
$on = '<a class="on" href="?tab='
$tu = Page $Au $PageUrl
Check 'T1 不带参数 = 默认 tab：只有走势图和图例，没有最近记录表、分组表' ($tu.Code -eq '200' -and $tu.Body.Contains("${on}usage`">用量</a>") -and $tu.Body.Contains('<svg') -and $tu.Body -notmatch 'tr class="r"' -and $tu.Body -notmatch 'tr class="gr"') "code=$($tu.Code)"
$tr = Page $Au "$PageUrl`?tab=recent"
Check 'T2 ?tab=recent：只有"最近记录"（这时还没有记录，显示"还没有记录"），没有走势图、分组表' ($tr.Code -eq '200' -and $tr.Body.Contains("${on}recent`">调用</a>") -and $tr.Body.Contains('还没有记录') -and -not $tr.Body.Contains('<svg') -and $tr.Body -notmatch 'tr class="gr"') "code=$($tr.Code)"
$tg = Page $Au "$PageUrl`?tab=groups"
Check 'T3 ?tab=groups：只有分组负载表' ($tg.Code -eq '200' -and $tg.Body.Contains("${on}groups`">分组负载</a>") -and $tg.Body -match 'tr class="gr"' -and -not $tg.Body.Contains('<svg') -and $tg.Body -notmatch 'tr class="r"') "code=$($tg.Code)"
$tb = Page $Au "$PageUrl`?tab=bogus"; $tx = Page $Au "$PageUrl`?tab=recentx"
Check 'T4 tab 参数不认识（bogus / recentx）时回到默认' ($tb.Body.Contains("${on}usage`">") -and -not $tb.Body.Contains("${on}recent`">") -and $tx.Body.Contains("${on}usage`">") -and $tx.Body.Contains('<svg')) ''
$order = @([regex]::Matches($tu.Body, '<a(?: class="on")? href="\?tab=(\w+)">([^<]*)</a>') | ForEach-Object { $_.Groups[1].Value + '=' + $_.Groups[2].Value })
$js = @([regex]::Matches($tu.Body, '(?s)<script>(.*?)</script>') | ForEach-Object { $_.Groups[1].Value } | Where-Object { $_.Contains('?ajax=1') })[0]
Check 'T5 tab 的顺序是 用量 → 调用 → 会话 → 分组负载 → 设置；tab 都是普通链接（网址里带 ?tab=）；页面不再整页刷新（没有 5 秒的 meta refresh），改成一段内联脚本按刷新间隔（默认 10 秒，2026-12-16h）取 ?ajax=1；没有脚本时退回 <noscript> 里的 30 秒整页刷新；页面一共两段脚本：记 build 的一行引导 + 主脚本' ((($order -join ',') -eq 'usage=用量,recent=调用,sessions=会话,groups=分组负载,settings=设置') -and ([regex]::Matches($tu.Body, '<script>')).Count -eq 2 -and $tu.Body.Contains('<script>window.__rb="2026-12-24f";window.__ri=10</script>') -and -not $tu.Body.Contains('http-equiv="refresh" content="5"') -and $tu.Body.Contains('<noscript><meta http-equiv="refresh" content="30"></noscript>') -and $js.Contains("'?ajax=1&tab='") -and $js.Contains('history.pushState') -and $tu.Body.Contains('<div id="head">') -and $tu.Body.Contains('<nav id="tabs" class="tabs">') -and $tu.Body.Contains('<div id="pane">') -and $tr.Body.Contains('href="?tab=usage"') -and $tg.Body.Contains('href="?tab=recent"') -and $tg.Body.Contains('href="?tab=groups"') -and $tg.Body.Contains('href="?tab=settings"')) ($order -join ',')
[IO.File]::WriteAllText("$t\page-inline.js", $js, $utf8); $jc = & node --check "$t\page-inline.js" 2>&1; $jx = $LASTEXITCODE
Check 'T5b 页面里的脚本能通过 node --check；里面没有反引号和美元号加花括号（它嵌在服务端脚本的模板字符串里）' ($jx -eq 0 -and -not $js.Contains([string][char]96) -and -not $js.Contains('${')) (($jc -join ' ') + ' len=' + $js.Length)

"=== A 页面脚本用的接口 ?ajax=1：返回拼好的三段 HTML（JSON） ==="
function Get-Ajax([string]$tab) { $u = 'http://127.0.0.1:8420/__relay_proxy_recent?ajax=1'; if ($tab) { $u += "&tab=$tab" }; return (((curl.exe -s --noproxy '*' -m 5 @Au $u) -join '') | ConvertFrom-Json) }
$a = Get-Ajax ''
Check 'A1 ?ajax=1：JSON 有 tab / build / refreshS / notes / head / tabs / pane 七项（refreshS = 刷新间隔、notes = 有备注的会话，2026-12-16h），tab=usage；head 是标题 + 状态行，tabs 是四个 tab 的链接（选中的是用量），pane 是走势图和图例；三段里没有 <script>、<html>' ((@($a.PSObject.Properties | ForEach-Object { $_.Name }) -join ',') -eq 'tab,build,refreshS,notes,head,tabs,pane' -and $a.refreshS -eq 10 -and $a.tab -eq 'usage' -and $a.head.Contains('<h1>relay-hub 中转看板</h1><div class="stats">') -and $a.head.Contains('（每 10 秒自动刷新）') -and $a.head.Contains('刷新于') -and $a.tabs.Contains('<a class="on" href="?tab=usage">用量</a>') -and ([regex]::Matches($a.tabs, 'href="\?tab=')).Count -eq 4 -and $a.pane.Contains('<svg') -and $a.pane.Contains('class="ut"') -and -not ($a.head + $a.tabs + $a.pane).Contains('<script') -and -not ($a.head + $a.tabs + $a.pane).Contains('<html')) ((@($a.PSObject.Properties | ForEach-Object { $_.Name }) -join ',') + ' tab=' + $a.tab + ' paneLen=' + $a.pane.Length)
$tf = Page $Au $PageUrl; $a = Get-Ajax ''
$hPage = [regex]::Match($tf.Body, '(?s)<div id="head">(.*?)</div><span id="err"').Groups[1].Value; $rxTime = '刷新于 <b>[0-9:]+</b>'
Check 'A2 ajax 给的 head、tabs、pane 和整页里的三段一致（脚本换上去的内容和首屏相同；首屏的头部时间另算）' (($hPage -replace $rxTime, 'T') -eq ($a.head -replace $rxTime, 'T') -and $hPage.Contains('刷新于 <b>') -and $tf.Body.Contains('<nav id="tabs" class="tabs">' + $a.tabs + '</nav>') -and $tf.Body.Contains('<div id="pane">' + $a.pane + '</div>')) ('headEq=' + (($hPage -replace $rxTime, 'T') -eq ($a.head -replace $rxTime, 'T')) + ' pageHead=[' + $hPage + '] ajaxHead=[' + $a.head + ']')
$a = Get-Ajax 'recent'
Check 'A3 ?ajax=1&tab=recent：tab=recent，选中的是"调用"，pane 是记录（没有记录时提示"还没有记录"），没有走势图' ($a.tab -eq 'recent' -and $a.tabs.Contains('<a class="on" href="?tab=recent">') -and ($a.pane.Contains('tr class="r"') -or $a.pane.Contains('还没有记录')) -and -not $a.pane.Contains('<svg')) ('tab=' + $a.tab)
$a = Get-Ajax 'groups'
Check 'A4 ?ajax=1&tab=groups：tab=groups，pane 是分组表' ($a.tab -eq 'groups' -and $a.tabs.Contains('<a class="on" href="?tab=groups">') -and $a.pane.Contains('tr class="gr"') -and -not $a.pane.Contains('<svg')) ('tab=' + $a.tab)
$a = Get-Ajax 'bogus'; $a0 = Get-Ajax ''
Check 'A5 ?ajax=1 的 tab 参数不认识 / 不带：都是 usage' ($a.tab -eq 'usage' -and $a0.tab -eq 'usage' -and $a.pane.Contains('<svg')) ('tab=' + $a.tab + '/' + $a0.tab)
$pa = Page $Au "$PageUrl`?ajax=1&tab=recent"
Check 'A6 ajax 的响应头是 application/json + no-store，带版本头' ($pa.Code -eq '200' -and $pa.Hdr -match '(?im)^content-type:\s*application/json' -and $pa.Hdr -match '(?im)^cache-control:\s*no-store' -and $pa.Hdr -match '(?im)^x-relay-proxy:\s*2026-12-24f' -and $pa.Body -match '"tab"\s*:\s*"recent"') "code=$($pa.Code) hdr=$($pa.Hdr -replace "`r?`n", ' | ')"
$pj = Page $Au "$PageUrl`?ajax=1&json=1"
Check 'A7 同时带 ajax=1 和 json=1：按数据 JSON 处理（有 build，没有 pane）' ($pj.Code -eq '200' -and $pj.Body -match '"build"\s*:\s*"2026-12-24f"' -and $pj.Body -notmatch '"pane"') "code=$($pj.Code)"
$a8 = Get-Ajax ''
Check 'A8 ajax 的 JSON 带 build = 当前版本：页面脚本拿它和载入时记的 window.__rb 比，不一样就整页重载（换版后旧样式配新 HTML 的兜底）；引导脚本和主脚本里的判断都在' ($a8.build -eq '2026-12-24f' -and $tf.Body.Contains('window.__rb="2026-12-24f"') -and $js.Contains('d.build !== window.__rb') -and $js.Contains('location.reload()')) ('build=' + $a8.build)

"=== R2 只留最近 N 条，新的在前 ==="
$null = 1..8 | ForEach-Object { $null = Send-Glm $ClientOk }
$tr2 = Page $Au "$PageUrl`?tab=recent"
$j = Get-Recent
$sorted = $true; for ($i = 1; $i -lt @($j.recent).Count; $i++) { if ($j.recent[$i].at -gt $j.recent[$i - 1].at) { $sorted = $false } }
$tags = @($j.recent | ForEach-Object { $_.key })
Check 'R2a 发 8 个请求后只留 5 条，全部 200、模型 glm-5.4、新的在前' (@($j.recent).Count -eq 5 -and @($j.recent | Where-Object { $_.status -ne 200 -or $_.model -ne 'glm-5.4' -or $_.via }).Count -eq 0 -and $sorted) ($j.recent | ForEach-Object { "$($_.status) $($_.model) $($_.key)" }) -join ' | '
Check 'R2b 每条都带 key 的"序号(末 4 位)"和组' (@($j.recent | Where-Object { $_.key -notmatch '^#\d\(\*k[1-4]\)$' -or $_.group -notmatch '^[abc]$' }).Count -eq 0) ($tags -join ',')

Check 'T6 发过请求后，"最近记录"tab 里是记录表（每行左侧色条 = 组的颜色），仍然没有走势图、分组表' ($tr2.Code -eq '200' -and $tr2.Body -match 'tr class="r"' -and $tr2.Body.Contains('--gc:#') -and -not $tr2.Body.Contains('<svg') -and $tr2.Body -notmatch 'tr class="gr"') "code=$($tr2.Code)"
$ju = Get-Recent; $hr0 = Get-Html; $hg0 = Get-Html 'groups'; $gp = $ju.palettes.groups
$okT7 = @($ju.usage.series).Count -ge 1
foreach ($s in $ju.usage.series) { if ($s.group -ne '(own)' -and -not ($hr0.Contains("<path class=`"ln`" stroke=`"$($gp.($s.group))`" ") -and $hr0.Contains("<i class=`"sl`" style=`"background:$($gp.($s.group))`">"))) { $okT7 = $false } }   # 有调用的每个组：一条线 + 图例一项，同一个颜色
$okT7 = $okT7 -and $hg0.Contains("<span class=`"g`" style=`"background:$($gp.a)`">a</span>")
Check 'T7 同一个组在三个 tab 里是同一个固定颜色：走势图的线、"用量"图例、"分组负载"的组徽章' $okT7 ((@($ju.usage.series) | ForEach-Object { $_.group }) -join ',')

"=== R3 兜底：minimax-m4 额度错误 → 同一请求换 key 再换模型，由 glm-5.4 回答 ==="
$r = Send-M4 $ClientOk
$j = Get-Recent
$x = @($j.recent)[0]
Check 'R3 记为 200 + 兜底：model=minimax-m4，via=glm-5.4，原因"额度错误 2056"，换过 key' ($r.Code -eq '200' -and $x.model -eq 'minimax-m4' -and $x.via -eq 'glm-5.4' -and $x.status -eq 200 -and $x.reason -eq '额度错误 2056' -and $x.switches -ge 1) ($x | ConvertTo-Json -Compress)
Reload-Keys

"=== R4 错误：整条链都不可用 → 客户端拿到 429 ==="
Set-Mock 'glm=down'; Set-Mock 'kimi=down'
$r = Send-M4 $ClientOk
$j = Get-Recent
$x = @($j.recent)[0]
Check 'R4a 记为错误：status=429，没有 via，原因写的是额度错误' ($r.Code -eq '429' -and $x.status -eq 429 -and -not $x.via -and $x.reason -match '^额度错误') "code=$($r.Code) " + ($x | ConvertTo-Json -Compress)
Check 'R4b 分组表里 key 的状态不再是 active（写出暂不用于哪个模型）' (@($j.groups | ForEach-Object { $_.keys } | Where-Object { $_.state -match '暂不用于' }).Count -ge 3) (($j.groups | ForEach-Object { $_.keys } | ForEach-Object { "$($_.label)=$($_.state)" }) -join ' ')
$html = Get-Html 'groups'
Check 'R4c "分组负载"页：不可用的 key 标签带 off（划掉），状态一栏写出暂不用于哪个模型' ($html -match 'class="k off"' -and $html -match '暂不用于 minimax-m4') (($html -split "`n" | Where-Object { $_ -match 'class="st"' }) -join ' | ')
Set-Mock 'glm=up'; Set-Mock 'kimi=up'
Reload-Keys

"=== R5 不由池子接管的请求：key / 组留空 ==="
$r = Send-Glm $Stranger
$x = @((Get-Recent).recent)[0]
Check 'R5 客户端自带凭证：200，记录里 key 和组都是空' ($r.Code -eq '200' -and $x.key -eq '' -and $x.group -eq '' -and $x.model -eq 'glm-5.4' -and $x.status -eq 200) ($x | ConvertTo-Json -Compress)

"=== R6 不是 /v1/messages 的请求不记 ==="
$n0 = @((Get-Recent).recent).Count
$null = curl.exe -s --noproxy '*' -m 5 -o NUL http://127.0.0.1:8420/v1/models
Start-Sleep -Milliseconds 300
Check 'R6 GET /v1/models 不进最近记录' (@((Get-Recent).recent).Count -eq $n0) "before=$n0 after=$(@((Get-Recent).recent).Count)"

"=== R7 模型名里的 HTML 会被转义 ==="
$null = Send '{"model":"<b>x</b>","stream":true,"max_tokens":16,"messages":[{"role":"user","content":"hi"}]}' $ClientOk
$html = Get-Html 'recent'
Check 'R7 页面里有 &lt;b&gt;x&lt;/b&gt;，没有原样的 <b>x</b>' ($html -match '&lt;b&gt;x&lt;/b&gt;' -and $html -notmatch '<b>x</b>') ($html -split "`n" | Where-Object { $_ -match 'b&gt;x|<b>x' } | Select-Object -First 1)

"=== C 固定配色：组、key、模型的颜色写死在代码里 ==="
$j = Get-Recent
$pal = @($j.palettes.keys); $gp = $j.palettes.groups; $mp = $j.palettes.models
$kcVals = @('k1', 'k2', 'k3', 'k4' | ForEach-Object { $j.colors.keys.$_ })
Check 'C1 主盘 12 色（互不相同）；组 a–l 依次就是主盘的 12 个；本次的组用的就是自己的固定颜色' ($pal.Count -eq 12 -and @($pal | Sort-Object -Unique).Count -eq 12 -and @($gp.PSObject.Properties).Count -eq 12 -and $gp.a -eq $pal[0] -and $gp.b -eq $pal[1] -and $gp.c -eq $pal[2] -and $gp.d -eq $pal[3] -and $gp.l -eq $pal[11] -and $j.colors.groups.a -eq $gp.a -and $j.colors.groups.b -eq $gp.b -and $j.colors.groups.c -eq $gp.c) (($pal -join ' ') + ' | ' + ($j.colors.groups | ConvertTo-Json -Compress))
Check 'C2 池里 4 个 key 分到 4 种互不相同的颜色，都取自主盘（JSON 里按末 4 位给）' (($kcVals | Sort-Object -Unique).Count -eq 4 -and @($kcVals | Where-Object { $pal -notcontains $_ }).Count -eq 0 -and (@($j.colors.keys.PSObject.Properties | ForEach-Object { $_.Name }) -join ',') -eq 'k1,k2,k3,k4') ($kcVals -join ' ')
$null = Send '{"model":"MiniMax-M3.1-Flash","stream":true,"max_tokens":16,"messages":[{"role":"user","content":"hi"}]}' $ClientOk
$j = Get-Recent; $mp = $j.palettes.models
$mcVals = @($mp.PSObject.Properties | ForEach-Object { $_.Value })
Check 'C3 4 个常用模型各有写死的颜色，互不相同；模型名不分大小写（MiniMax-M3.1-Flash 用同一个颜色）' ($mcVals.Count -eq 4 -and ($mcVals | Sort-Object -Unique).Count -eq 4 -and $j.colors.models.'glm-5.4' -eq $mp.'glm-5.4' -and $null -eq $mp.'minimax-m4' -and $pal -contains $j.colors.models.'minimax-m4' -and $j.colors.models.'MiniMax-M3.1-Flash' -eq $mp.'minimax-m3.1-flash') (($mp | ConvertTo-Json -Compress) + ' | ' + ($j.colors.models | ConvertTo-Json -Compress))
[IO.File]::WriteAllText("$t\keys.json", $keys5, $utf8); Reload-Keys
$j5 = Get-Recent
$same = @('k1', 'k2', 'k3', 'k4' | ForEach-Object { $j5.colors.keys.$_ -eq $j.colors.keys.$_ })
$vals5 = @('k1', 'k2', 'k3', 'k4', 'k5' | ForEach-Object { $j5.colors.keys.$_ })
Check 'C4 池里加了 key 后：原来 4 个 key 的颜色不变，新 key 的颜色跟它们都不一样' (@($same | Where-Object { -not $_ }).Count -eq 0 -and $j5.colors.keys.k5 -and ($vals5 | Sort-Object -Unique).Count -eq 5) (($vals5 -join ' ') + ' | same=' + ($same -join ','))
[IO.File]::WriteAllText("$t\keys.json", $keys4, $utf8); Reload-Keys
$j = Get-Recent; $hr = Get-Html 'recent'; $hg = Get-Html 'groups'
$ell = [string][char]0x2026                                   # 分组表里的 key 写成 "#1(…k1)"，最近记录 / 响应头里是纯 ASCII 的 "#1(*k1)"
$seenG = @($j.recent | Where-Object { $_.group } | ForEach-Object { $_.group } | Sort-Object -Unique)
$rows = @($j.recent | Where-Object { $_.key } | Sort-Object key -Unique)
$seenM = @($j.recent | ForEach-Object { $_.model; $_.via } | Where-Object { $_ } | Sort-Object -Unique)   # 最近记录里显示出来的模型（2026-12-14 以前取的是 colors.models 的全部：kimi-k3 没在任何一行里出现，只是碰巧和某个 key 同色才通过；key 标签加上 title 后露馅）
$okC5 = $seenG.Count -ge 1 -and $rows.Count -ge 1; $why = @()
foreach ($g in $seenG) { if (-not $hr.Contains("--gc:$($gp.$g)")) { $okC5 = $false; $why += "stripe:$g" } }
foreach ($r0 in $rows) {
    $m = [regex]::Match($r0.key, '^#(\d+)\(\*(\w+)\)$'); $n = $m.Groups[1].Value; $tail = $m.Groups[2].Value; $c = $j.colors.keys.$tail
    if (-not $c) { $okC5 = $false; $why += "nocolor:$tail"; continue }
        if (-not [regex]::IsMatch($hr, '<span class="k" style="border-color:' + [regex]::Escape($c) + ';color:' + [regex]::Escape($c) + '"(?: title="[^"]*")?>' + [regex]::Escape($r0.key) + '</span>')) { $okC5 = $false; $why += "row:$($r0.key)" }   # 2026-12-14 起最近记录里的 key 标签多了 title（中转分组和模型清单）
    $chip = "border-color:$c;color:$c`">"
    if (-not $hg.Contains("$chip#$n($ell$tail)</span>")) { $okC5 = $false; $why += "table:#$n" }   # 同一个 key 在"最近记录"和"分组负载"两个 tab 里必须是同一个颜色
}
foreach ($mname in $seenM) { $c = $j.colors.models.$mname; if (-not $hr.Contains("color:$c`">")) { $okC5 = $false; $why += "model:$mname" } }
Check 'C5 页面：最近记录每一行左侧色条 = 所在组的固定颜色；key 在"最近记录"（*k1）和"分组负载"（…k1）里是同一个颜色；模型名用自己的固定颜色' $okC5 "groups=$($seenG -join ',') keys=$(($rows | ForEach-Object { $_.key }) -join ',') models=$($seenM -join ',') why=$($why -join ' ')"
Check 'C6 "分组负载"页：组徽章是实心色块；池里的 key 现在都可用，没有带 off 的标签；状态一栏写"全部可用"' ($hg.Contains("<span class=`"g`" style=`"background:$($gp.a)`">a</span>") -and $hg -notmatch 'class="k off"' -and ([regex]::Matches($hg, '全部可用')).Count -eq 3) (($hg -split "`n" | Where-Object { $_ -match 'tr class="gr"' }) -join ' | ')

"=== R8 经入口访问（Host 不是本机）：要口令 ==="
$remote = @('-H', 'Host: new-api.gaojihealth.cn')
$p = Page $remote
Check 'R8a 带非本机 Host、没带口令：401，并要求 Basic Auth' ($p.Code -eq '401' -and $p.Hdr -match '(?im)^www-authenticate:\s*Basic') "code=$($p.Code) hdr=$($p.Hdr -replace "`r?`n", ' | ')"
$p = Page ($remote + @('-u', "${User}:wrong"))
Check 'R8b 口令错：401' ($p.Code -eq '401') "code=$($p.Code)"
$p = Page $remote "$PageUrl`?tab=recent"
Check 'R8b2 没带口令时，带 ?tab=… 也一样是 401（tab 不是绕过口令的办法）' ($p.Code -eq '401') "code=$($p.Code)"
$p = Page $remote "$PageUrl`?ajax=1"
Check 'R8b3 没带口令时 ?ajax=1 是 401' ($p.Code -eq '401') "code=$($p.Code)"
$p = Page $remote "$PageUrl`?ajax=1&tab=groups"
Check 'R8b4 没带口令时 ?ajax=1&tab=groups 是 401' ($p.Code -eq '401') "code=$($p.Code)"
$p = Page ($remote + @('-u', "${User}:${Pw}")) "$PageUrl`?ajax=1&tab=recent"
Check 'R8b5 口令对时 ?ajax=1&tab=recent：200，JSON 里 tab=recent、有 pane' ($p.Code -eq '200' -and $p.Body -match '"tab"\s*:\s*"recent"' -and $p.Body -match '"pane"\s*:') "code=$($p.Code)"
$p = Page ($remote + @('-u', "${User}:${Pw}"))
Check 'R8c 口令对：200，JSON 里有 recentMax' ($p.Code -eq '200' -and $p.Body -match '"recentMax"\s*:\s*5') "code=$($p.Code) body=$($p.Body.Substring(0, [Math]::Min(80, $p.Body.Length)))"
$p = Page ($remote + @('-u', "${User}:${Pw}")) "$PageUrl`?tab=groups"
Check 'R8d 口令对、要网页：返回 HTML（"分组负载"tab，带表格）' ($p.Code -eq '200' -and $p.Body -match '<tr class="gr"' -and $p.Body.Contains("${on}groups`">")) "code=$($p.Code)"
$p = Page ($remote + @('-u', "${User}:${Pw}")) $PageUrl
Check 'R8e 口令对、不带 tab：默认"用量"tab，带走势图' ($p.Code -eq '200' -and $p.Body.Contains('<svg') -and $p.Body.Contains("${on}usage`">")) "code=$($p.Code)"

"=== R9 没配口令时，管理端点整个关闭（2026-12-17 起：本机也没有豁免，管理路径一律不转给上游）==="
New-Cfg 2 '' ''
Start-Sleep -Seconds 3
$hits0 = @((Mock).hits).Count
$p = Page $remote
Check 'R9a 清掉口令后，非本机 Host 的请求由代理回 403（管理端点关闭，说明里写明没配口令），不转给上游（mock 的请求数没变）' ($p.Code -eq '403' -and $p.Body -match '没有配置口令' -and @((Mock).hits).Count -eq $hits0) "code=$($p.Code) body=$($p.Body.Substring(0, [Math]::Min(60, $p.Body.Length)))"
$p = Page @() $PageUrl
Check 'R9b 本机、不带口令：同样是 403（关闭），不转给上游' ($p.Code -eq '403' -and $p.Body -match '没有配置口令' -and @((Mock).hits).Count -eq $hits0) "code=$($p.Code) body=$($p.Body.Substring(0, [Math]::Min(60, $p.Body.Length)))"
$p = Page @('-H', 'Host: localhost') 'http://127.0.0.1:8420/__relay_proxy_health'
Check 'R9c Host 写成 localhost、不带口令、要 health：403（Host 头是客户端说了算的，不当豁免条件）' ($p.Code -eq '403' -and $p.Body -match '没有配置口令' -and @((Mock).hits).Count -eq $hits0) "code=$($p.Code) body=$($p.Body.Substring(0, [Math]::Min(60, $p.Body.Length)))"
New-Cfg 2 $User $hash
Start-Sleep -Seconds 3
$p = Page @() $PageUrl
Check 'R9d 配上口令以后，本机不带口令：401 并要求 Basic Auth（本机也不例外）' ($p.Code -eq '401' -and $p.Hdr -match '(?im)^www-authenticate:\s*Basic') "code=$($p.Code) hdr=$($p.Hdr -replace "`r?`n", ' | ')"
$j = Get-Recent
Check 'R9e 恢复口令后能看了：上一步 recent_page_count 热加载成 2 已经生效，已有的记录随之裁到 2 条' ($j.recentMax -eq 2 -and @($j.recent).Count -eq 2) "max=$($j.recentMax) count=$(@($j.recent).Count)"
$p = Page $Au $PageUrl; $p2 = Page $Au "$PageUrl`?tab=recent"
Check 'R9f 带口令的网页能打开（tab 名固定为"调用"，条数写在标题里变成"最近 2 条"）' ($p.Code -eq '200' -and $p.Body -match '分组负载' -and $p.Body.Contains('href="?tab=recent">调用</a>') -and $p2.Body.Contains('最近 2 条 · 新的在前')) "code=$($p.Code)"

"=== U 用量（把时钟拨到指定时刻来测；用量只在内存里，先重启一次从零开始） ==="
Set-Mock 'glm=up'; Set-Mock 'kimi=up'; Set-Mock 'm4=down'; Set-AllKeys up
Stop-Proxy; Clear-Now; Start-Proxy
$T0 = [DateTime]::new(2026, 12, 10, 10, 0, 0)                 # 本地时间 2026-12-10 10:00
$ms0 = [DateTimeOffset]::new($T0).ToUnixTimeMilliseconds()
$T6 = $T0.AddHours(-3).AddMinutes(-10); $T11 = $T0.AddHours(1)   # 06:50 那一格的起点、11:00 那一格的起点
Set-Now ($T0.AddMinutes(-181))                                # 06:59 → 落在 06:50 这一格
$null = Send-Glm $ClientOk; $null = Send-Glm $ClientOk
Set-Now $T0                                                  # 10:00
$null = 1..3 | ForEach-Object { $null = Send-Glm $ClientOk }
Set-Now ($T0.AddMinutes(61))                                 # 11:01 → 11:00 这一格（进行中）
$null = Send-Glm $ClientOk
$u = (Get-Recent).usage
$nz = @($u.buckets | Where-Object { $_.n })
$b6 = Bkt $u $T6; $b10 = Bkt $u $T0; $b11 = Bkt $u $T11
Check 'U1a 144 个 10 分钟格（共 24 小时），新的在右：06:50 那格 2 次、10:00 那格 3 次、11:00 那格（进行中）1 次，合计 6 次 ≈ $0.06；按组记，三组之和 = 6' (@($u.buckets).Count -eq 144 -and $u.step_min -eq 10 -and $u.hours -eq 24 -and $nz.Count -eq 3 -and $b6.n -eq 2 -and $b10.n -eq 3 -and $b11.n -eq 1 -and $u.total -eq 6 -and $u.cost -eq 0.06 -and $u.price -eq 0.01 -and $u.failed -eq 0 -and (($u.series | Measure-Object calls -Sum).Sum -eq 6) -and ((@($u.series | ForEach-Object { $_.group })) -join ',') -eq 'a,b,c') ((((($nz | ForEach-Object { "$($_.at):$($_.n)" }) -join ' | ')) + ' | ' + ($u.series | ConvertTo-Json -Compress)))
Check 'U1b 每格的起点是 10 分钟整（本地时间）：最后一格是 11:00，相邻两格差 10 分钟，第一格是前一天 11:10' ($u.buckets[143].at -eq ($ms0 + 3600000) -and $u.buckets[142].at -eq ($ms0 + 3000000) -and $u.buckets[0].at -eq ($ms0 + 3600000 - 143 * 600000) -and $b6.at -eq ($ms0 - 3 * 3600000 - 10 * 60000) -and $b10.at -eq $ms0) (($u.buckets | Select-Object -First 2 | ForEach-Object { $_.at }) -join ',')
Set-Mock 'glm=down'; Set-Mock 'kimi=down'
$r = Send-M4 $ClientOk
$u = (Get-Recent).usage
Check 'U2 整条链都不可用（客户端拿到 429）：不算任何组的调用，记到"没成功"' ($r.Code -eq '429' -and $u.total -eq 6 -and $u.failed -eq 1) "code=$($r.Code) total=$($u.total) failed=$($u.failed)"
Set-Mock 'glm=up'; Set-Mock 'kimi=up'; Reload-Keys
$r = Send-M4 $ClientOk
$x = @((Get-Recent).recent)[0]; $u = (Get-Recent).usage
Check 'U3 兜底成功的调用算 1 次，记在最后应答的那个组' ($r.Code -eq '200' -and $x.via -eq 'glm-5.4' -and $u.total -eq 7 -and @($u.series | Where-Object { $_.group -eq $x.group })[0].calls -ge 1) ($u.series | ConvertTo-Json -Compress)
$m3 = @($u.models | Where-Object { $_.model -eq 'glm-5.4' })[0]
Check 'U3b 模型走势图的数据：兜底成功的调用记在实际应答的模型上（glm-5.4），"其中兜底" +1；minimax-m4 没成功过，不出现' ($m3 -and $m3.calls -eq 7 -and $m3.fallbacks -eq 1 -and @($u.models).Count -eq 1 -and (Bkt $u $T11).m.'glm-5.4' -eq 2 -and (Bkt $u $T11).fb.'glm-5.4' -eq 1) ($u.models | ConvertTo-Json -Compress)
$null = Send-Glm $Stranger
$u = (Get-Recent).usage
$own = @($u.series | Where-Object { $_.group -eq '(own)' })
Check 'U4 客户端自带凭证成功的调用：不算任何组，单独记成一项（名字 (own)，排在最后）' ($u.total -eq 8 -and $own.Count -eq 1 -and $own[0].calls -eq 1 -and @($u.series)[-1].group -eq '(own)' -and (Bkt $u $T11).n -eq 3 -and (Bkt $u $T11).g.'(own)' -eq 1) ($u.series | ConvertTo-Json -Compress)
$u = (Get-Recent).usage
Check 'U4b 自带凭证的调用也记在模型上：按模型合计 8 = 按组合计 8（按组的那份含自带凭证 1 次）' ((($u.models | Measure-Object calls -Sum).Sum -eq 8) -and (($u.series | Measure-Object calls -Sum).Sum -eq 8)) ($u.models | ConvertTo-Json -Compress)
Set-AllKeys slowstream
$r = Send '{"model":"glm-5.4","stream":true,"max_tokens":16,"messages":[{"role":"user","content":"hi"}]}' $ClientOk 1
Start-Sleep -Milliseconds 500
$x = @((Get-Recent).recent)[0]; $u = (Get-Recent).usage
Check 'U5 上游已经开始应答（200）后客户端断开（curl 1 秒超时）：记为中断 499，但算 1 次调用' ($r.Exit -eq 28 -and $x.status -eq 499 -and $u.total -eq 9 -and $u.failed -eq 1) "exit=$($r.Exit) status=$($x.status) total=$($u.total) failed=$($u.failed)"
Set-AllKeys slowm4down
Reload-Keys                                                   # 时钟是停着的，上一步 M4 的"按模型熔断"不会自己过期：清一下，保证这次真的发到上游
$c0 = $u.total; $f0 = $u.failed
$r = Send-M4 $ClientOk 1
Start-Sleep -Milliseconds 500
$x = @((Get-Recent).recent)[0]; $u = (Get-Recent).usage
Check 'U6 上游还没应答客户端就断了（curl 1 秒超时）：记为中断 499，不算调用，记到"没成功"' ($r.Exit -eq 28 -and $x.status -eq 499 -and $u.total -eq $c0 -and $u.failed -eq ($f0 + 1)) "exit=$($r.Exit) status=$($x.status) total=$($u.total) before=$c0 failed=$($u.failed) before=$f0"
Set-AllKeys up
$html = Get-Html
$cut = $html.IndexOf('<h3>按模型'); $h1 = $html.Substring(0, $cut); $h2m = $html.Substring($cut)   # 页面现在是两张图：上面"按组"，下面"按模型"
$cols = ([regex]::Matches($h1, '<g class="x">')).Count; $ros = ([regex]::Matches($h1, 'class="ro"')).Count
$lns = @([regex]::Matches($h1, '<path class="ln" stroke="#[0-9a-f]{6}" d="M[^"]*"'))
$lastKeys = @($u.buckets[143].g.PSObject.Properties).Count
$legend = "<i class=`"sl`" style=`"background:$($gp.a)`"></i></td><td>a</td>"
Check 'U7 走势图页面：144 格悬停区（每格一段读数）；a / b / c / 自带凭证各一条线（每条 143 个点）；最后一格（进行中）的半透明收尾段 = 最后一格里有调用的项数；标题写"另有 2 次没成功"；图例里合计 9 次 $0.09' ($cols -eq 144 -and $ros -eq 144 -and $lns.Count -eq 4 -and @($lns | Where-Object { ([regex]::Matches($_.Value, 'L')).Count -ne 142 }).Count -eq 0 -and $lastKeys -ge 2 -and ([regex]::Matches($h1, 'class="ln part"')).Count -eq $lastKeys -and ([regex]::Matches($h1, 'class="pt"')).Count -eq $lastKeys -and $html -match '用量<span>每 10 分钟一个点' -and $html -match '另有 2 次没成功' -and $html -match '<td class="n">9</td><td class="n">\$0\.09</td>' -and $html.Contains($legend) -and $html.Contains('<td>自带凭证</td>')) "cols=$cols ros=$ros lines=$($lns.Count) lastKeys=$lastKeys parts=$(([regex]::Matches($html, 'class="ln part"')).Count)"
$ax = @([regex]::Matches($h1, '<text class="ax" x="28" y="[^"]*" text-anchor="end">([^<]+)</text>') | ForEach-Object { $_.Groups[1].Value })   # 纵轴标签的 x = 左边距 34 − 6
$pk = ($u.series | Measure-Object peak -Maximum).Maximum          # 单个组在一格里的最大次数
$exp = if ($pk -le 1) { 1 } elseif ($pk -le 2) { 2 } elseif ($pk -le 5) { 5 } else { 10 }   # 纵轴上限取 1 / 2 / 5 × 10ⁿ
$expLabels = if ($exp % 2 -eq 0) { "$exp,$($exp / 2)" } else { "$exp" }                     # 上限是偶数时标一半，是 5 时不标 2.5
$tot = ($u.buckets | Measure-Object n -Maximum).Maximum
$lbl = "U7b 纵轴按`"单个组一格里最多几次`"定（不是按一格的合计），刻度是整数：单组峰值 $pk → 上限 $exp；一格合计最多 $tot 次"
Check $lbl (($ax -join ',') -eq $expLabels -and $exp -lt $tot -and $pk -ge 1 -and $tot -ge 1) "labels=$($ax -join ',') expected=$expLabels peak=$pk totalMax=$tot"
$peaks = @($u.series | ForEach-Object { "$($_.group)=$($_.peak)" })
Check 'U7c 图例的"峰值 / 10 分钟"：每项的峰值 = 它在任意一格里的最大次数（都 ≥ 1），页面图例里有这一列；它前面是"并发"一栏（2026-12-16d 起，页头的"实时并发"挪来的：正在用的 key × 在途数，表头带说明），页头不再有"实时并发"' (@($u.series | Where-Object { $_.peak -lt 1 }).Count -eq 0 -and $html.Contains('峰值 / 10 分钟') -and $html.Contains('<th title="当前并发：这个组里正在用的 key 和各自的在途请求数（× 后面的数）；排队、退避和后台探测不计">并发</th><th class="n">峰值 / 10 分钟</th>') -and -not $html.Contains('实时并发') -and ($u.series | ForEach-Object { "<td class=`"lv`">(?:<span class=`"lk`">.*?</span></span>)*</td><td class=`"n`">$($_.peak)</td></tr>" } | Where-Object { -not [regex]::IsMatch($html, $_) }).Count -eq 0) ($peaks -join ' ')
$mcols = ([regex]::Matches($h2m, '<g class="x">')).Count; $mros = ([regex]::Matches($h2m, 'class="ro"')).Count
$mlns = @([regex]::Matches($h2m, '<path class="ln" stroke="#dafe35" d="M[^"]*"'))        # glm-5.4 的固定颜色
$mm = @($u.models)[0]
Check 'U7d 模型走势图：另一张图（144 格悬停区 + 读数）；只有 glm-5.4 一条线（它的固定颜色，143 个点，进行中那一格的收尾段 + 空心点）；小标题"按组""按模型"；图例多一列"其中兜底"，glm-5.4 这一行：9 次、100%、并发空（这时没有在途请求）、兜底 1、计费 tokens 120（输入 80 + 输出 40）、速率空、峰值 4' ($mcols -eq 144 -and $mros -eq 144 -and $mlns.Count -eq 1 -and ([regex]::Matches($mlns[0].Value, 'L')).Count -eq 142 -and ([regex]::Matches($h2m, 'class="ln part"')).Count -eq 1 -and ([regex]::Matches($h2m, 'class="pt"')).Count -eq 1 -and $html.Contains('<h3>按组') -and $html.Contains('<h3>按模型') -and $h2m.Contains('<th class="n">其中兜底</th>') -and $mm.model -eq 'glm-5.4' -and $mm.calls -eq 9 -and $mm.peak -eq 4 -and $h2m.Contains("<i class=`"sl`" style=`"background:#dafe35`"></i></td><td>glm-5.4</td>") -and $h2m.Contains('<td class="n">9</td><td class="n">$0.09</td><td class="n">100%</td><td class="n"></td><td class="n">1</td><td class="n" title="近 24 小时共 120 = 输入 80（非缓存读 80 = 输入 80 + 写缓存 0；缓存读 0）+ 输出 40">120</td><td class="n"></td><td class="n">4</td></tr>')) "mcols=$mcols mros=$mros lines=$($mlns.Count) parts=$(([regex]::Matches($h2m, 'class="ln part"')).Count) models=$($u.models | ConvertTo-Json -Compress)"
Check 'U7e token 用量（从上游应答的 usage 里读）：mock 的流里 message_start 带 input 10、message_delta 带 output 5，8 个走完的流式应答 → glm-5.4 的 tokens = { read: 0, create: 0, input: 80, output: 40 }；中途中断的那一次（流里没有 usage）没有 token；JSON 顶层 usage.tokens 是同样的合计；"按模型"图例的表头是"并发""其中兜底""计费 tokens""实际速率"四列（"并发"是 2026-12-16d 从页头挪来的：此刻在途的请求数，这时没有 → 留空、合计 0）' ($mm.tokens -and $mm.tokens.read -eq 0 -and $mm.tokens.create -eq 0 -and $mm.tokens.input -eq 80 -and $mm.tokens.output -eq 40 -and $u.tokens.read -eq 0 -and $u.tokens.create -eq 0 -and $u.tokens.input -eq 80 -and $u.tokens.output -eq 40 -and $h2m.Contains('<th class="n">占比</th><th class="n" title="当前并发：此刻正在发往上游的请求数，记在实际应答的模型上；排队、退避和后台探测不计">并发</th><th class="n">其中兜底</th><th class="n" title="近 24 小时计费的 token 总数 = 输入（非缓存读 + 缓存读）+ 输出；悬停看明细。各部分单价不同，这里是 token 数、不是费用">计费 tokens</th><th class="n" title="端到端平均实际速率（tokens/s）：总输出 token ÷ 总耗时（含排队、限流重试、上传与首字节等待）">实际速率</th><th class="n">峰值 / 10 分钟</th>') -and $h2m.Contains('<td class="n">9</td><td class="n">$0.09</td><td class="n">100%</td><td class="n">0</td><td class="n"></td><td class="n" title="近 24 小时共 120 = 输入 80（非缓存读 80 = 输入 80 + 写缓存 0；缓存读 0）+ 输出 40">120</td><td class="n"></td><td class="n"></td></tr>')) ($u.tokens | ConvertTo-Json -Compress)
Set-Now ($T0.AddMinutes(1470))                               # 第二天 10:30：窗口 = 昨天 10:40 … 今天 10:30
$u = (Get-Recent).usage
$nz8 = @($u.buckets | Where-Object { $_.n -or $_.failed })
Check 'U8a 过了一夜（第二天 10:30）：昨天 06:50、10:00 两格出了窗口，11:00 那一格（4 次 + 2 次没成功）还在，挪到了最左边附近' ($u.total -eq 4 -and $u.failed -eq 2 -and $nz8.Count -eq 1 -and (Bkt $u $T11).n -eq 4 -and (Bkt $u $T11).failed -eq 2 -and $u.buckets[143].n -eq 0 -and @($u.models).Count -eq 1 -and $u.models[0].calls -eq 4 -and $u.models[0].fallbacks -eq 1) (($nz8 | ForEach-Object { "$($_.at):$($_.n)/$($_.failed)" }) -join ' | ')
Set-Now ($T0.AddMinutes(1501))                               # 第二天 11:01：昨天 11:00 那一格出了 24 小时窗口（它和今天 11:00 是同一个槽位）
$u = (Get-Recent).usage
Check 'U8b 满 24 小时的格子自动作废（今天 11:00 又轮到同一个槽位，昨天的数据不能漏出来）：合计 0，图例为空' ($u.total -eq 0 -and $u.failed -eq 0 -and $u.buckets[143].n -eq 0 -and @($u.series).Count -eq 0 -and @($u.models).Count -eq 0) ($u | ConvertTo-Json -Compress -Depth 4)
$null = Send-Glm $ClientOk
$u = (Get-Recent).usage
Check 'U8c 重新开始记：新的 11:00 那格 1 次，合计 1' ($u.total -eq 1 -and (Bkt $u $T11.AddDays(1)).n -eq 1 -and $u.cost -eq 0.01 -and @($u.models).Count -eq 1 -and $u.models[0].calls -eq 1) ($u | ConvertTo-Json -Compress -Depth 4)
New-Cfg 5 $User $hash
Start-Sleep -Seconds 3
$u = (Get-Recent).usage; $h = Get-Health
Check 'U9 改配置热加载（条数 2→5、恢复口令）不清空 24h 用量；健康检查里也有 calls=1、step_min=10' ($u.total -eq 1 -and $h.usage.calls -eq 1 -and $h.usage.failed -eq 0 -and $h.usage.step_min -eq 10 -and (Get-Recent).recentMax -eq 5) "total=$($u.total) health=$(($h.usage | ConvertTo-Json -Compress))"
Reload-Keys
$u = (Get-Recent).usage
Check 'U10 换 key 池（热加载）也不清空 24h 用量' ($u.total -eq 1) "total=$($u.total)"
Clear-Now

"=== M 模型走势图：几个模型各一条线、顺序固定、颜色写死；模型因 503 被整级跳过时图例里标出来 ==="
Set-Mock 'm4=up'; Set-Mock 'glm=up'; Set-Mock 'kimi=up'; Set-Mock 'm3f=up'; Set-AllKeys up; Reload-Keys
$null = Send-M4 $ClientOk; $null = Send-Glm $ClientOk; $null = Send-M4 $ClientOk
$null = Send '{"model":"MiniMax-M3.1-Flash","stream":true,"max_tokens":64,"messages":[{"role":"user","content":"hi"}]}' $ClientOk
$null = Send '{"model":"some-other-model","stream":true,"max_tokens":64,"messages":[{"role":"user","content":"hi"}]}' $ClientOk
$j = Get-Recent; $u = $j.usage; $names = @($u.models | ForEach-Object { $_.model }); $cols = @($u.models | ForEach-Object { $j.colors.models.($_.model) })
$pal = @($j.palettes.keys)
Check ('M1 JSON usage.models：{0} —— 兜底链上的在前（minimax-m4、它的兜底 glm-5.4），其余按调用次数；calls 之和 = 总数' -f ($names -join '、')) (($names -join ',') -eq 'minimax-m4,glm-5.4,minimax-m3.1-flash,some-other-model' -and ($u.models | Measure-Object calls -Sum).Sum -eq $u.total -and $u.models[0].calls -eq 2 -and $u.models[1].fallbacks -eq 0) ($u.models | ConvertTo-Json -Compress)
Check 'M2 颜色：常用 2 个模型是写死的颜色；没见过的模型从 12 色主盘里取一个没人用、色盲模拟下也分得开的' ($pal -contains $cols[0] -and $cols[1] -eq $j.palettes.models.'glm-5.4' -and $cols[2] -eq $j.palettes.models.'minimax-m3.1-flash' -and $pal -contains $cols[3] -and @($cols | Sort-Object -Unique).Count -eq 4 -and @('0,4','2,10','3,11','4,10','5,8','6,9','9,11' | Where-Object { $pal[$_.Split(',')[0]] -in $cols -and $pal[$_.Split(',')[1]] -in $cols }).Count -eq 0) ($cols -join ' ')
$html = Get-Html; $cut = $html.IndexOf('<h3>按模型'); $h2m = $html.Substring($cut)
Check 'M3 页面：模型那张图里 4 条线，颜色和图例的色条一一对应；读数里带着"（兜底 n）"的位置' (@([regex]::Matches($h2m, '<path class="ln" stroke="#[0-9a-f]{6}" d="M')).Count -eq 4 -and @($cols | Where-Object { -not $h2m.Contains("<path class=`"ln`" stroke=`"$_`" ") -or -not $h2m.Contains("<i class=`"sl`" style=`"background:$_`"></i></td><td>") }).Count -eq 0 -and $h2m.Contains('<td>some-other-model</td>')) (($cols | ForEach-Object { "$_=" + $h2m.Contains("<path class=`"ln`" stroke=`"$_`" ") }) -join ' ')
Set-Mock 'm4=offen'
$r = Send-M4 $ClientOk
$u = (Get-Recent).usage; $html = Get-Html
$m4row = @($u.models | Where-Object { $_.model -eq 'minimax-m4' })[0]; $glrow = @($u.models | Where-Object { $_.model -eq 'glm-5.4' })[0]
Check 'M4 minimax-m4 回 503（整级暂不请求）：图例里它那一行标出"503 暂不请求"；这次调用记在 glm-5.4 上、"其中兜底" +1' ($r.Code -eq '200' -and $m4row.state -eq '503 暂不请求' -and $glrow.state -eq '' -and $glrow.fallbacks -eq 1 -and $html.Contains('<span class="ms er">503 暂不请求</span>') -and $html.Contains('<td>minimax-m4<span class="ms er">503 暂不请求</span></td>')) (($u.models | ForEach-Object { "$($_.model)=$($_.calls)/$($_.fallbacks)/$($_.state)" }) -join ' ')
Set-Mock 'm4=up'

"=== L 排版（11c）：两张图并排、图例在各自的图下面；图高跟着窗口走（--lh / --ch）；读数一行放不下就折行；横轴隔两小时一个刻度 ==="
# 多发几个模型（名字长的），让"按模型"的读数一行放不下
foreach ($m in 'some-other-model-2', 'a-much-longer-model-name-used-to-make-the-readout-wrap', 'x') { $null = Send ('{"model":"' + $m + '","stream":true,"max_tokens":64,"messages":[{"role":"user","content":"hi"}]}') $ClientOk }
$html = Get-Html; $j = Get-Recent; $u = $j.usage
$css = [regex]::Match($html, '(?s)<style>(.*?)</style>').Groups[1].Value; $js = @([regex]::Matches($html, '(?s)<script>(.*?)</script>') | ForEach-Object { $_.Groups[1].Value } | Where-Object { $_.Contains('?ajax=1') })[0]
$secs = @([regex]::Matches($html, '(?s)<section class="u"><h3>(按组|按模型)<span>[^<]*</span></h3><svg viewBox="0 0 660 290" role="img" aria-label="[^"]*">.*?</svg><table class="ut">.*?</table></section>'))
Check 'L1 用量 tab：<div class="uu"> 里两个 <section class="u">，每个都是 小标题 → 走势图（viewBox 660 × 290）→ 图例表 的顺序（按组、按模型）；图例紧跟在图的后面；页面里只有这两张走势图、两张图例表（额度限制里的小条不是走势图）' ($secs.Count -eq 2 -and $secs[0].Groups[1].Value -eq '按组' -and $secs[1].Groups[1].Value -eq '按模型' -and @([regex]::Matches($html, '<section class="u">')).Count -eq 2 -and @([regex]::Matches($html, '<svg viewBox="0 0 660 290"')).Count -eq 2 -and @([regex]::Matches($html, '<table class="ut">')).Count -eq 2 -and @([regex]::Matches($html, '</svg><table class="ut">')).Count -eq 2 -and [regex]::IsMatch($html, '<div class="uu">\s*<section class="u"><h3>按组') -and [regex]::IsMatch($html, '</table></section>\s*<section class="u"><h3>按模型') -and @([regex]::Matches($html, '(?s)</table></section>\s*</div>')).Count -eq 1 -and -not $html.Contains('viewBox="0 0 1000 330"')) "secs=$($secs.Count) svgs=$(@([regex]::Matches($html, '<svg viewBox="0 0 660 290"')).Count)"
$cssNeed = '.uu{display:grid;grid-template-columns:1fr 1fr;gap:0 28px;align-items:start}', '.u{display:grid;justify-items:center;--ch:max(200px,calc(100vh - 160px - var(--lh,190px) - var(--qh,60px)))}', '.u h3{justify-self:stretch;margin-top:2px}', '.u svg{display:block;width:100%;max-width:calc(var(--ch)*2.2759);margin:0 auto}', '@media (max-width:1040px){.uu{grid-template-columns:minmax(0,1fr)}}', '.u .ax{fill:var(--dim);font-size:11px}', '.u .ro{fill:var(--fg);font-size:12px;font-weight:600;', '.gl{stroke:var(--line);stroke-width:1;vector-effect:non-scaling-stroke}', 'stroke-linecap:round;vector-effect:non-scaling-stroke}', '.pt{fill:var(--bg);stroke-width:2;vector-effect:non-scaling-stroke}', '.nt{color:var(--dim);margin-left:6px}'
$cssMissing = @($cssNeed | Where-Object { -not $css.Contains($_) })
Check 'L2 样式：两张图各占一半（1fr 1fr，不到 1040px 改成上下排）；图的高度的上限 --ch = max(200px, 100vh − 160px − 图例高度 − 额度限制那一块的高度)，图按 660 : 290 的比例跟着缩（max-width = 高度 × 2.2759）；坐标轴 11、读数 12；线和格线不随缩放变粗；旧的"图在左、图例在右"规则已经不在' ($cssMissing.Count -eq 0 -and -not $css.Contains('minmax(320px,1fr) auto') -and -not $css.Contains('max-width:860px')) ($cssMissing -join ' | ')
$jsOk = $js.Contains('function fit()') -and $js.Contains("pane.querySelectorAll('table.ut')") -and $js.Contains("pane.style.setProperty('--lh', h + 'px')") -and $js.Contains("pane.querySelector('.q')") -and $js.Contains("pane.style.setProperty('--qh', qh + 'px')") -and $js.Contains('pane.innerHTML = d.pane; last.pane = d.pane;') -and [regex]::IsMatch($js, 'pane\.innerHTML = d\.pane; last\.pane = d\.pane;[\s\S]{0,200}?\bfit\(\);') -and [regex]::IsMatch($js, "[^\n]*\n\s*fit\(\);[^\n]*\n\s*tick\(\);\s*\n\s*\}\)\(\);\s*$")   # 2026-12-16h：fit() 上面一行不再固定是 "});" 结尾（设置对话框的那几行排在它前面），只要求 fit(); tick(); 是脚本最后两句
Check 'L3 页面脚本：fit() 量两张图例里较高的一张、写进 --lh（高度没变不重设），图下面"额度限制"那一块的高度写进 --qh；每次换了 pane 的内容就调一次；脚本一上来（第一次取数之前）也先量一次首屏' $jsOk ''
$cut = $html.IndexOf('<h3>按模型'); $h1 = $html.Substring(0, $cut); $h2m = $html.Substring($cut)
$hits = @([regex]::Matches($h1, '<g class="x"><rect class="hit" x="([\d.]+)" y="(\d+)" width="([\d.]+)" height="(\d+)"'))
$hx = @($hits | ForEach-Object { [double]$_.Groups[1].Value })
Check 'L4 悬停区：每张图 144 格，从 x=34 到 652（画布 660 − 左 34 − 右 8 = 618 宽，每格 4.3），高 258（上 14 下 18）' ($hits.Count -eq 144 -and $hx[0] -eq 34.0 -and [math]::Abs($hx[143] + 4.3 - 652) -lt 0.2 -and $hits[0].Groups[2].Value -eq '14' -and $hits[0].Groups[4].Value -eq '258' -and @([regex]::Matches($h2m, '<g class="x"><rect class="hit" ')).Count -eq 144) "n=$($hits.Count) x0=$($hx[0]) xlast=$($hx[143])"
$xl = @([regex]::Matches($h1, '<text class="ax" x="([\d.]+)" y="286" text-anchor="middle">([^<]+)</text>') | ForEach-Object { [pscustomobject]@{ x = [double]$_.Groups[1].Value; t = $_.Groups[2].Value } })
$nowL = [regex]::Match($h1, '<text class="ax now" x="[\d.]+" y="286" text-anchor="end">([^<]+)</text>').Groups[1].Value
$curHour = (Get-Date).Hour
$hourL = @($xl | Where-Object { $_.t -match '^\d\d$' })
Check 'L5 横轴：刻度写在底边（y=286），隔两小时一个（都是和"现在"同一奇偶的点），相邻两个至少隔 50；最后是"现在"这一格的时刻 HH:MM（进行中）' ($xl.Count -ge 10 -and $xl.Count -le 13 -and @($hourL | Where-Object { ([int]$_.t - $curHour) % 2 -ne 0 }).Count -eq 0 -and @($xl | Where-Object { $_.t -notmatch '^\d\d$' -and $_.t -notmatch '^\d+/\d+$' }).Count -eq 0 -and @(0..($xl.Count - 2) | Where-Object { $xl[$_ + 1].x - $xl[$_].x -lt 50 }).Count -eq 0 -and $nowL -match '^\d\d:[0-5]0$') "labels=$(($xl | ForEach-Object { $_.t }) -join ' ') now=$nowL"
$nowX = [double]([regex]::Match($h1, '<text class="ax now" x="([\d.]+)"').Groups[1].Value)
Check 'L5b 最右边那个整点刻度离"现在"的时刻（HH:MM 右对齐写在最后一格右边，占约 28 个单位）至少 34 个单位，不会叠在一起' ((($xl | Measure-Object x -Maximum).Maximum) -le ($nowX - 4 - 34)) "lastHourX=$(($xl | Measure-Object x -Maximum).Maximum) nowX=$nowX"
# 把时钟拨到 18:50 / 19:50：整点那一格正好是倒数第 6 格。这个整点的刻度不能标（会和"18:50"叠在一起），隔两小时的前一个照标
$axOf = { param($html) $g = $html.Substring(0, $html.IndexOf('<h3>按模型')); @([regex]::Matches($g, '<text class="ax( now)?" x="([\d.]+)" y="286" text-anchor="(middle|end)">([^<]+)</text>') | ForEach-Object { [pscustomobject]@{ x = [double]$_.Groups[2].Value; a = $_.Groups[3].Value; t = $_.Groups[4].Value } }) }
$d0 = Get-Date; $ax = @{}
foreach ($hm in @(@(18, 50), @(19, 50))) { Set-Now ([DateTime]::new($d0.Year, $d0.Month, $d0.Day, $hm[0], $hm[1], 0)); $ax["$($hm[0]):$($hm[1])"] = @(& $axOf (Get-Html)) }
Clear-Now
$a18 = $ax['18:50']; $a19 = $ax['19:50']
$gapsOk = { param($a) $m = @($a | Where-Object { $_.a -eq 'middle' }); @(0..($m.Count - 2) | Where-Object { $m[$_ + 1].x - $m[$_].x -lt 50 }).Count -eq 0 }   # 相邻两个刻度至少隔 50（两小时 = 12 格 × 4.3）
$has = { param($a, $t) @($a | Where-Object { $_.a -eq 'middle' -and $_.t -eq $t }).Count }
$midL = @($a18 | Where-Object { $_.a -eq 'middle' -and $_.t -match '^\d+/\d+$' })
Check 'L5c 时钟拨到 18:50（双数点）：不标 18 点整，标 16 点整；0 点写日期，它两边的 22 点、02 点（都是双数）照标；"现在"写 18:50；相邻刻度都隔 50 以上、都在 x ≤ 602 以内' ((& $has $a18 '18') -eq 0 -and (& $has $a18 '16') -eq 1 -and $midL.Count -eq 1 -and (& $has $a18 '22') -eq 1 -and (& $has $a18 '02') -eq 1 -and @($a18 | Where-Object { $_.a -eq 'end' -and $_.t -eq '18:50' }).Count -eq 1 -and (& $gapsOk $a18) -and (($a18 | Where-Object { $_.a -eq 'middle' } | Measure-Object x -Maximum).Maximum -le 602)) (($a18 | ForEach-Object { "$($_.t)@$($_.x)" }) -join ' ')
Check 'L5d 时钟拨到 19:50（单数点）：不标 19 点整；0 点的日期照标，但离它只有一小时的 23 点、1 点不标了（不然挤成一团）；标 21 点、17 点、03 点；"现在"写 19:50；相邻刻度都隔 50 以上' ((& $has $a19 '19') -eq 0 -and (& $has $a19 '23') -eq 0 -and (& $has $a19 '01') -eq 0 -and @($a19 | Where-Object { $_.a -eq 'middle' -and $_.t -match '^\d+/\d+$' }).Count -eq 1 -and (& $has $a19 '21') -eq 1 -and (& $has $a19 '17') -eq 1 -and (& $has $a19 '03') -eq 1 -and @($a19 | Where-Object { $_.a -eq 'end' -and $_.t -eq '19:50' }).Count -eq 1 -and (& $gapsOk $a19) -and (($a19 | Where-Object { $_.a -eq 'middle' } | Measure-Object x -Maximum).Maximum -le 602)) (($a19 | ForEach-Object { "$($_.t)@$($_.x)" }) -join ' ')
# 0 点落在"现在"左边 80 分钟内的时候（00:50、01:50）：日期不标，它两边的点照常标
foreach ($hm in @(@(0, 50), @(1, 50))) { Set-Now ([DateTime]::new($d0.Year, $d0.Month, $d0.Day, $hm[0], $hm[1], 0)); $ax["$($hm[0]):$($hm[1])"] = @(& $axOf (Get-Html)) }
Clear-Now
$a00 = $ax['0:50']; $a01 = $ax['1:50']
Check 'L5e 时钟拨到 00:50（双数点）：0 点那一格离"现在"太近，不标日期；标 22 点；"现在"写 00:50' (@($a00 | Where-Object { $_.a -eq 'middle' -and $_.t -match '^\d+/\d+$' }).Count -eq 0 -and (& $has $a00 '22') -eq 1 -and (& $has $a00 '00') -eq 0 -and @($a00 | Where-Object { $_.a -eq 'end' -and $_.t -eq '00:50' }).Count -eq 1 -and (& $gapsOk $a00)) (($a00 | ForEach-Object { "$($_.t)@$($_.x)" }) -join ' ')
Check 'L5f 时钟拨到 01:50（单数点）：标 0 点的日期；23 点不标（离它一小时），1 点整离"现在"太近也不标；标 21 点、03 点；"现在"写 01:50' (@($a01 | Where-Object { $_.a -eq 'middle' -and $_.t -match '^\d+/\d+$' }).Count -eq 1 -and (& $has $a01 '23') -eq 0 -and (& $has $a01 '01') -eq 0 -and (& $has $a01 '21') -eq 1 -and (& $has $a01 '03') -eq 1 -and @($a01 | Where-Object { $_.a -eq 'end' -and $_.t -eq '01:50' }).Count -eq 1 -and (& $gapsOk $a01)) (($a01 | ForEach-Object { "$($_.t)@$($_.x)" }) -join ' ')
function TW([string]$s) { $w = 0.0; foreach ($ch in $s.ToCharArray()) { if ([int]$ch -gt 0x2e7f) { $w += 12 } else { $w += 6.8 } }; return $w }   # 和代理里 textW 同一个估法：汉字 12、其余 6.8
$ros = @([regex]::Matches($h2m, '(?s)<g class="x"><rect[^>]*><text class="ro" x="42" y="27">(.*?)</text></g>'))
$linesLast = @([regex]::Matches($ros[143].Groups[1].Value, '<tspan x="42"(?: dy="\d+")?>(.*?)</tspan>') | ForEach-Object { $_.Groups[1].Value })
$b = $u.buckets[143]
$want = @($u.models | ForEach-Object { $_.model + ' ' + [int]$b.m.($_.model) + $(if ($b.fb.($_.model)) { '（兜底 ' + $b.fb.($_.model) + '）' } else { '' }) })
if ($b.failed) { $want += "没成功 $($b.failed)" }
$widest = ($linesLast | ForEach-Object { TW $_ } | Measure-Object -Maximum).Maximum
$greedy = $true; for ($i = 2; $i -lt $linesLast.Count; $i++) { $first = ($linesLast[$i] -split ' · ')[0]; if ((TW $linesLast[$i - 1]) + 3 + (TW $first) -le 590) { $greedy = $false } }   # 第 1 行是时间，数据行从第 2 行起
Check ('L6 读数折行：最后一格（进行中）的读数共 {0} 行 —— 第 1 行是时间 + 合计；其余各行用" · "连起来 = {1} 个模型各自的次数，一项不少、顺序不变；每行 estimated 宽度 ≤ 590（最宽 {2:n0}），而且每一行都是塞不下了才换的' -f $linesLast.Count, $u.models.Count, $widest) ($u.models.Count -ge 7 -and $linesLast.Count -ge 3 -and $linesLast[0] -match '^\d+/\d+ \d\d:\d\d（进行中）  合计 \d+ 次$' -and $linesLast[0].EndsWith("合计 $($b.n) 次") -and (($linesLast[1..($linesLast.Count - 1)] -join ' · ') -eq ($want -join ' · ')) -and $widest -le 590 -and (TW ($want -join ' · ')) -gt 590 -and $greedy) "lines=[$($linesLast -join ' ⏎ ')]"
$linesEmpty = @([regex]::Matches($ros[0].Groups[1].Value, '<tspan x="42"(?: dy="\d+")?>(.*?)</tspan>') | ForEach-Object { $_.Groups[1].Value })
$wantZero = @($u.models | ForEach-Object { $_.model + ' 0' }) -join ' · '
Check 'L7 这一格没有调用也没有失败的：第 1 行是时间 + 合计 0 次（不带"进行中"）；数据行连起来就是各模型的 0 次，没有"没成功"' ($linesEmpty.Count -ge 2 -and $linesEmpty[0] -match '^\d+/\d+ \d\d:\d\d  合计 0 次$' -and (($linesEmpty[1..($linesEmpty.Count - 1)] -join ' · ') -eq $wantZero) -and -not ($linesEmpty -join ' ').Contains('没成功')) ($linesEmpty -join ' ⏎ ')

"=== N 组备注（keys.json 的 group_notes）：只用于显示、不参与选 key；改完热加载；没有 key 的组不列出来 ==="
$notesCfg = '{"group_weights":{"a":2,"b":4,"c":4},"group_notes":{"a":"rocky","b":"  hxj  ","c":"mse","d":"zy","e":"czc","x":123,"y":"   ","z":"0123456789012345678901234567890123456789","w":"<b>\"q\"&</b>"},"keys":[{"key":"k1","group":"a"},{"key":"k2","group":"a"},{"key":"k3","group":"b"},{"key":"k4","group":"c"},{"key":"k9","group":"w"}],"allow":["client-ok"]}'
[IO.File]::WriteAllText("$t\keys.json", $notesCfg, $utf8)
Reload-Keys
$h = Get-Health
$gn = @($h.keyPool.groupNotes.PSObject.Properties | ForEach-Object { "$($_.Name)=$($_.Value)" }) | Sort-Object
Check 'N1 健康检查 keyPool.groupNotes：只收非空字符串（x=123、y 全是空格 不要），两头空格去掉，最长 20 个字；池子 5 个 key 照常加载' (($gn -join '|') -eq 'a=rocky|b=hxj|c=mse|d=zy|e=czc|w=<b>"q"&</b>|z=01234567890123456789' -and @($h.keyPool.keys).Count -eq 5) ($gn -join ' | ')
$log = [IO.File]::ReadAllText("$t\relay-proxy.log", $utf8)
Check 'N2 加载日志里带上组备注（按 keys.json 里的顺序）' ($log -match '；组备注 \{"a":"rocky","b":"hxj","c":"mse","d":"zy","e":"czc","z":"01234567890123456789","w":"<b>\\"q\\"&</b>"\}；备用凭证 1 个') (($log -split "`n" | Where-Object { $_ -match 'key 池已加载' } | Select-Object -Last 1) -replace '.*个 key —— ', '')
$g = Get-Html 'groups'; $j = Get-Recent
Check 'N3 "分组负载"页：表头"组 · 备注"；有 key 的 4 个组（a / b / c / w）各一行，d、e 没有 key 不列；备注跟在组徽章后面，也放在徽章的 title 里' ($g.Contains('<th>组 · 备注</th>') -and @([regex]::Matches($g, 'tr class="gr"')).Count -eq 4 -and $g.Contains('<td><span class="g" style="background:#e94287" title="rocky">a</span><span class="nt">rocky</span></td>') -and $g.Contains('title="hxj">b</span><span class="nt">hxj</span>') -and $g.Contains('title="mse">c</span><span class="nt">mse</span>') -and -not $g.Contains('>zy<') -and -not $g.Contains('>czc<')) ''
Check 'N4 备注里的 HTML 会被转义（< > " & 都不原样出现；页面顶上的 <b> 是版本号那几个，不算）' ($g.Contains('title="&lt;b&gt;&quot;q&quot;&amp;&lt;/b&gt;">w</span><span class="nt">&lt;b&gt;&quot;q&quot;&amp;&lt;/b&gt;</span>') -and -not $g.Contains('<b>"q"') -and -not $g.Contains('title="<')) ''
$html = Get-Html
Check 'N5 用量页"按组"图例：组名后面跟备注；JSON 的 groups[].note 和 usage.series[].note 都有' ($html.Contains('<td>a<span class="nt">rocky</span></td>') -and $html.Contains('<td>b<span class="nt">hxj</span></td>') -and (($j.groups | ForEach-Object { "$($_.group)=$($_.note)" }) -join ',') -eq 'a=rocky,b=hxj,c=mse,w=<b>"q"&</b>') ''
$rc = Get-Html 'recent'
Check 'N6 "最近 N 条"里每行的组徽章也带 title=备注（鼠标停上去能看到）' (@([regex]::Matches($rc, 'tr class="r"')).Count -gt 0 -and @([regex]::Matches($rc, 'tr class="r" style="--gc:#[0-9a-f]{6}">.*?</tr>') | Where-Object { $_.Value -match 'class="g"' -and $_.Value -notmatch ' title="(?:rocky|hxj|mse|&lt;b&gt;&quot;q&quot;&amp;&lt;/b&gt;)">' }).Count -eq 0) ''
Set-Mock 'm4=up'
$before = @{}; $j.usage.series | ForEach-Object { $before[$_.group] = $_.calls }
$okN = 0; $null = 1..11 | ForEach-Object { $r = Send-M4 $ClientOk; if ($r.Code -eq '200') { $okN++ } }
$delta = @{}; (Get-Recent).usage.series | ForEach-Object { $delta[$_.group] = $_.calls - [int]$before[$_.group] }
$deltaText = ($delta.GetEnumerator() | Sort-Object Name | ForEach-Object { "$($_.Name)=$($_.Value)" }) -join ' '
Check "N7 备注不影响选 key：11 个请求全部 200，按组分到 a=2 b=4 c=4 w=1（w 没配权重按 1 算），和没有备注时一样" ($okN -eq 11 -and $deltaText -eq 'a=2 b=4 c=4 w=1') "ok=$okN delta=$deltaText"
[IO.File]::WriteAllText("$t\keys.json", '{"group_weights":{"a":2,"b":4,"c":4},"keys":[{"key":"k1","group":"a"},{"key":"k2","group":"a"},{"key":"k3","group":"b"},{"key":"k4","group":"c"}],"allow":["client-ok"]}', $utf8)   # 去掉 group_notes（也去掉 w 组那个 key）
Reload-Keys
$h = Get-Health; $html = Get-Html; $g = Get-Html 'groups'; $j = Get-Recent
Check 'N8 去掉 group_notes 再热加载：健康检查里 groupNotes 为空，页面里一处备注都没有，表头回到"组"，JSON 里 note 都是空串' (@($h.keyPool.groupNotes.PSObject.Properties).Count -eq 0 -and -not $html.Contains('class="nt"') -and -not [regex]::IsMatch($html, '<span class="g" style="[^"]*" title="') -and $g.Contains('<th>组</th>') -and @($j.groups | Where-Object { $_.note -ne '' }).Count -eq 0 -and @($j.usage.series | Where-Object { $_.note -ne '' }).Count -eq 0) "notes=$($h.keyPool.groupNotes | ConvertTo-Json -Compress)"

"=== K 每个 key 在中转那边的分组和能用的模型清单（2026-12-14）：代理在池子加载后自己问中转（每个 key 两个不产生 token 的小请求），只放内存、只用于显示；启动和上一次热加载时已经问过这 4 个 key ==="
Start-Sleep -Milliseconds 800                                  # 热加载后 20 ms 才开始问；这里都是问过的 key，不会再发请求
$h = Get-Health; $j = Get-Recent; $g = Get-Html 'groups'; $rc = Get-Html 'recent'
$names12 = 'glm-5.3, glm-5.3-flash, glm-5.3-flashx, glm-5.4, kimi-for-coding, Kimi-K2.6, kimi-k2.7, kimi-k3, minimax-m3, minimax-m3-highspeed, MiniMax-M3.1, MiniMax-M3.1-Flash'
$kq = @($h.keyPool.keys)
Check 'K1 健康检查：4 个 key 都有 relayGroup（mock 没给分组名时，503 的报文里写的就是 key 自己的名字 k1…k4）、models 是 mock 的 12 个模型、infoAt 有值；JSON 的 groups[].keys[] 里也是这三项' ($kq.Count -eq 4 -and (($kq | ForEach-Object { $_.label + '=' + $_.relayGroup + '/' + @($_.models).Count + '/' + [bool]$_.infoAt }) -join ' ') -eq '#1(…k1)=k1/12/True #2(…k2)=k2/12/True #3(…k3)=k3/12/True #4(…k4)=k4/12/True' -and $kq[0].models[0] -eq 'glm-5.3' -and $kq[0].models[11] -eq 'MiniMax-M3.1-Flash' -and @($j.groups | ForEach-Object { $_.keys } | Where-Object { -not $_.relayGroup -or @($_.models).Count -ne 12 -or -not $_.infoAt }).Count -eq 0) (($kq | ForEach-Object { $_.label + '=' + $_.relayGroup + '/' + @($_.models).Count + '/' + [bool]$_.infoAt }) -join ' ')
# 注意：这一段里不能再用 $t 当循环变量（它是工作目录；2026-12-14 覆盖过一次，后面全挂）。提示文字用 $tip。
$okK2 = $g.Contains('<th>key（序号 · 末 4 位）· 中转分组</th>') -and $rc.Contains('<th title="组（key 池里的分组，颜色 = 组的固定颜色）- 这个 key 在中转那边的分组（鼠标停在中转分组上可看可用模型清单）；没有中转分组的只显示组">组 - 中转分组</th>'); $why = @()
foreach ($k in $kq) {
    $n = $k.label.Substring(0, 2); $tip = "中转分组 $($k.relayGroup) · 12 个模型：$names12"
    if (-not $g.Contains("$($k.label)</span><span class=`"rg`" title=`"$tip`">$($k.relayGroup)</span>")) { $okK2 = $false; $why += "groups:$n" }
}
$rcKeys = @($j.recent | Where-Object { $_.key } | ForEach-Object { $_.key } | Sort-Object -Unique)   # 最近记录里出现过的 key（"#1(*k1)" 这种写法）
foreach ($tag in $rcKeys) {
    $kx = @($kq | Where-Object { $_.label.StartsWith($tag.Substring(0, $tag.IndexOf('('))) })[0]; $tip = "中转分组 $($kx.relayGroup) · 12 个模型：$names12"
    if (-not $rc.Contains(" title=`"$tip`">$tag</span>")) { $okK2 = $false; $why += "recentChip:$tag" }
    if (-not $rc.Contains("<span class=`"rgc`" title=`"$tip`">$($kx.relayGroup)</span></td>")) { $okK2 = $false; $why += "recentRg:$tag" }
}
if (@($j.recent | Where-Object { $_.key -and -not $_.relayGroup }).Count -gt 0) { $okK2 = $false; $why += 'json:missingRg' }
if (-not $rcKeys.Count) { $okK2 = $false; $why += 'recent:none' }
Check 'K2 页面："分组负载"里每个 key 标签后面跟着它的中转分组（表头写明），鼠标停上去是"中转分组 X · 12 个模型：…"；"最近 N 条"里组和中转分组合成一格"组 - 中转分组"（2026-12-16d）且 JSON 带 relayGroup，key 标签和中转分组都带着同样的提示' $okK2 (($why -join ' ') + ' groups=' + ((@([regex]::Matches($g, '<span class="rg"[^>]*>[^<]*</span>')) | ForEach-Object { $_.Value -replace ' title="[^"]*"', '' }) -join ' ') + ' recentKeys=' + ($rcKeys -join ','))
Set-Mock 'rg=k3:huyi'; Set-Mock 'mlist=k4:glm-5.2,glm-5.1'
Stop-Proxy; Start-Proxy                                           # 重启后重新问一遍：k3 的分组改成了 huyi；k4 现在是"限定了模型范围"的令牌（清单只有 2 个，读分组的探测是 403）
$h = Get-Health; $g = Get-Html 'groups'
$kq = @($h.keyPool.keys)
Check 'K3 中转那边改了分组、或者令牌限定了模型范围：重启后问到的是新的 —— #3 = huyi（模型还是 12 个）；#4 的清单只有 glm-5.2、glm-5.1，分组读不到（探测是 403），页面写"—"、提示里说明读不到' ($kq.Count -eq 4 -and $kq[2].relayGroup -eq 'huyi' -and @($kq[2].models).Count -eq 12 -and -not $kq[3].relayGroup -and ((@($kq[3].models) -join ',')) -eq 'glm-5.2,glm-5.1' -and $kq[0].relayGroup -eq 'k1' -and $g.Contains('title="中转分组 huyi · 12 个模型：') -and $g.Contains('<span class="rg" title="中转分组还没读到（令牌限定了模型范围时读不到）">无</span>')) (($kq | ForEach-Object { "$($_.label)=$($_.relayGroup)/$(@($_.models).Count)" }) -join ' ')
[IO.File]::WriteAllText("$t\keys.json", '{"group_weights":{"b":4},"keys":[{"key":"k3","group":"b"}],"allow":["client-ok"]}', $utf8); Reload-Keys; $null = Send-Glm $ClientOk
[IO.File]::WriteAllText("$t\keys.json", '{"group_weights":{"c":4},"keys":[{"key":"k4","group":"c"}],"allow":["client-ok"]}', $utf8); Reload-Keys; $null = Send-Glm $ClientOk
$null = Send-Glm $Stranger
[IO.File]::WriteAllText("$t\keys.json", $keys4, $utf8); Reload-Keys
$jK = Get-Recent; $rcK = Get-Html 'recent'; $rOwn = $jK.recent[0]; $rK4 = $jK.recent[1]; $rK3 = $jK.recent[2]
Check 'K3b "最近 N 条"的"组 - 中转分组"格覆盖三种情形：k3（正常）显示 huyi（带模型清单提示）、k4（限定范围读不到）只显示组（格子带读不到提示）、自带凭证显示"无"；JSON 的 recent[].relayGroup 依次是 空串 / 空串 / huyi' ($rK3.relayGroup -eq 'huyi' -and $rK4.relayGroup -eq '' -and $rOwn.relayGroup -eq '' -and $rcK.Contains("<span class=`"rgc`" title=`"中转分组 huyi · 12 个模型：$names12`">huyi</span></td>") -and $rcK.Contains('<td title="中转分组还没读到（令牌限定了模型范围时读不到）"><span class="g"') -and $rcK.Contains('<td><span class="dim">客户端自带</span></td><td><span class="dim">无</span></td>')) (($jK.recent[0..2] | ForEach-Object { "$($_.key)|rg=$($_.relayGroup)" }) -join ' ')
Set-Mock 'rg=k3:k3'; Set-Mock 'mlist=k4:'
[IO.File]::WriteAllText("$t\keys.json", $keys5, $utf8); Reload-Keys; Start-Sleep -Milliseconds 1200    # 热加载进来一个新 key（k5）：只有它是没问过的
$h = Get-Health
Check 'K4 热加载加进来一个新 key：代理不用重启就会去问它 —— #5 的 relayGroup = k5（mock 没给它分组名）、12 个模型；原来 4 个的信息还在' (@($h.keyPool.keys).Count -eq 5 -and $h.keyPool.keys[4].relayGroup -eq 'k5' -and @($h.keyPool.keys[4].models).Count -eq 12 -and $h.keyPool.keys[0].relayGroup -eq 'k1') (($h.keyPool.keys | ForEach-Object { "$($_.label)=$($_.relayGroup)/$(@($_.models).Count)" }) -join ' ')
[IO.File]::WriteAllText("$t\keys.json", $keys4, $utf8); Reload-Keys

"=== Q 额度限制（近 24 小时哪个组 / key / 模型被额度 / 限额拒过）：只在内存里，先重启一次从零开始；池子里先只放 k1 一个 key，时钟停在 2026-12-12 15:00（停着的时钟 = 熔断不会自己过期） ==="
[IO.File]::WriteAllText("$t\keys.json", '{"group_weights":{"a":2},"keys":[{"key":"k1","group":"a"}],"allow":["client-ok"]}', $utf8)
Set-Mock 'glm=up'; Set-Mock 'kimi=up'; Set-Mock 'm4=down'; Set-Mock 'm3f=up'; Set-AllKeys up
$TQ = [DateTime]::new(2026, 12, 12, 15, 0, 0); $msQ = [DateTimeOffset]::new($TQ).ToUnixTimeMilliseconds()
Set-Now $TQ
Stop-Proxy; Start-Proxy
$j = Get-Recent; $h = Get-Health; $html = Get-Html
Check 'Q1 还没有额度错误：JSON 的 usage.quota = { total: 0, rows: [] }；健康检查 quota = { calls: 0, combos: 0 }；用量页两张图的下面多一块"额度限制"（.uu 的后面），写着"没有额度限制错误"，没有项' ($j.usage.quota.total -eq 0 -and @($j.usage.quota.rows).Count -eq 0 -and $h.quota.calls -eq 0 -and $h.quota.combos -eq 0 -and [regex]::IsMatch($html, '(?s)</table></section>\s*</div>\s*<section class="q"><h3>额度限制<span>[^<]*</span></h3><div class="qz">没有额度限制错误</div></section>') -and @([regex]::Matches($html, '<section class="q">')).Count -eq 1 -and -not $html.Contains('class="qi"') -and -not $html.Contains('共 0 次')) (($j.usage.quota | ConvertTo-Json -Compress) + ' | ' + ($h.quota | ConvertTo-Json -Compress))

Set-Mock 'key=k1&mode=limited'
$r = Send-Glm $ClientOk; $q = (Get-Recent).usage.quota; $rows = @($q.rows)
Check 'Q2 这个 key 自身的限额（429「请求数限制」）也记：k1 报错后被熔断，池里没有别的 key，30 秒回探的那一次又被拒 —— { 组 a, #1(*k1), relayGroup=k1, glm-5.4, calls: 2, codes: { 限额: 2 }, msgs 只留最新 1 条含原文, last: 报错那一刻, slots: [[15:00 这一格, 2]] }；客户端最后拿到 429；报文里没有 4 位错误码就写"限额"' ($r.Code -eq '429' -and $q.total -eq 2 -and $rows.Count -eq 1 -and $rows[0].group -eq 'a' -and $rows[0].key -eq '#1(*k1)' -and $rows[0].relayGroup -eq 'k1' -and $rows[0].model -eq 'glm-5.4' -and $rows[0].calls -eq 2 -and $rows[0].codes.'限额' -eq 2 -and @($rows[0].codes.PSObject.Properties).Count -eq 1 -and $rows[0].last -eq $msQ -and $rows[0].slots.Count -eq 1 -and $rows[0].slots[0][0] -eq $msQ -and $rows[0].slots[0][1] -eq 2 -and @($rows[0].msgs).Count -eq 1 -and $rows[0].msgs[0].code -eq '限额' -and $rows[0].msgs[0].msg -match '您已达到请求数限制') ($q | ConvertTo-Json -Compress -Depth 5)
$r = Send-M4 $ClientOk; $q = (Get-Recent).usage.quota; $rows = @($q.rows)
Check 'Q3 k1 还在熔断里：一个 minimax-m4 请求在三级上各回探一次、都被限额拒 —— minimax-m4 1 次、glm-5.4 又 2 次 → 3、kimi-k3 1 次，共 5 次；三项都是 #1(*k1)，按模型在兜底链上的顺序排；客户端拿到 429' ($r.Code -eq '429' -and $q.total -eq 5 -and $rows.Count -eq 3 -and (($rows | ForEach-Object { $_.model }) -join ',') -eq 'minimax-m4,glm-5.4,kimi-k3' -and @($rows | Where-Object { $_.key -ne '#1(*k1)' -or $_.group -ne 'a' }).Count -eq 0 -and (($rows | ForEach-Object { "$($_.model)=$($_.calls)/$($_.codes.'限额')" }) -join ',') -eq 'minimax-m4=1/1,glm-5.4=3/3,kimi-k3=1/1') ($q | ConvertTo-Json -Compress -Depth 5)
Reload-Keys; Set-Mock 'key=k1&mode=up'
$r = Send-M4 $ClientOk; $j = Get-Recent; $q = $j.usage.quota; $rows = @($q.rows); $x = @($j.recent)[0]; $m4r = $rows[0]
Check 'Q4 额度类 429：minimax-m4 报 2056（池里只有 k1，换不了 key）→ 同一请求改由 glm-5.4 回答；也记。同一个 key × 模型先后报了两种错，合成一项：codes = { 限额: 1, 2056: 1 }、calls: 2、msgs 只留最新 1 条（2056 Token Plan 原文）；共 6 次' ($r.Code -eq '200' -and $x.via -eq 'glm-5.4' -and $x.reason -eq '额度错误 2056' -and $q.total -eq 6 -and $rows.Count -eq 3 -and $m4r.model -eq 'minimax-m4' -and $m4r.relayGroup -eq 'k1' -and $m4r.calls -eq 2 -and $m4r.codes.'2056' -eq 1 -and $m4r.codes.'限额' -eq 1 -and @($m4r.codes.PSObject.Properties).Count -eq 2 -and $m4r.last -eq $msQ -and @($m4r.msgs).Count -eq 1 -and $m4r.msgs[0].code -eq '2056' -and $m4r.msgs[0].msg -match 'Token Plan 用量上限') ($q | ConvertTo-Json -Compress -Depth 5)
$html = Get-Html; $m4c = $j.colors.models.'minimax-m4'; $k1c = $j.colors.keys.k1; $gac = $j.colors.groups.a
$items = @([regex]::Matches($html, '(?s)<div class="qi" tabindex="0" role="button" data-qid="[^"]*" data-q="([^"]*)" aria-label="([^"]*)">(.*?)</div>')); $it = $items[0].Groups[3].Value
Check 'Q4b 页面：一项 = 组徽章 · key（key 的颜色）· 中转分组（.qrg）· 模型（模型的固定颜色）· 错误码 × 次数 · 最近一次 15:00 · 最右那一根小条；data-q 只留最新 1 条报错原文（Token Plan，不含旧的限额原文），aria-label 带完整摘要含中转分组；页面有 #qpop 对话框容器；另外两个 tab 没有这一块' ($items.Count -eq 3 -and $m4c -eq $j.colors.models.'minimax-m4' -and $items[0].Groups[2].Value -eq '组 a · #1(*k1) · k1 · minimax-m4：2056 ×1 · 限额 ×1；共 2 次，最近 15:00' -and $items[0].Groups[1].Value.Contains('Token Plan 用量上限') -and -not $items[0].Groups[1].Value.Contains('您已达到请求数限制') -and $html.Contains('<div id="qpop" class="qpop" role="dialog" hidden></div>') -and $it.Contains("<span class=`"qw`"><span class=`"g`" style=`"background:$gac`">a</span></span><span class=`"k`" style=`"border-color:$k1c;color:$k1c`">#1(*k1)</span><span class=`"qrg`">k1</span><span class=`"mn`" style=`"color:$m4c`"><span class=`"dot`">●</span>minimax-m4</span><span class=`"qe`">2056 ×1 · 限额 ×1</span><span class=`"qt`">15:00</span><svg class=`"qs`" viewBox=`"0 0 72 12`" fill=`"$m4c`" aria-hidden=`"true`"><line x1=`"0`" x2=`"72`" y1=`"11.5`" y2=`"11.5`"/><rect x=`"69.5`" y=`"5`" width=`"2`" height=`"6`"/></svg>") -and $items[1].Groups[3].Value.Contains('>glm-5.4</span><span class="qe">限额 ×3</span><span class="qt">15:00</span>') -and $items[1].Groups[3].Value.Contains('<rect x="69.5" y="2" width="2" height="9"/>') -and $items[2].Groups[3].Value.Contains('>kimi-k3</span><span class="qe">限额 ×1</span>') -and $items[2].Groups[3].Value.Contains('<rect x="69.5" y="8" width="2" height="3"/>') -and [regex]::IsMatch($html, '(?s)<h3>额度限制<span>[^<]*共 6 次[^<]*</span></h3><div class="ql"><div class="qi" ') -and -not (Get-Html 'recent').Contains('class="qi"') -and -not (Get-Html 'groups').Contains('class="qi"')) $items[0].Value
[IO.File]::WriteAllText("$t\quota-items.txt", (($items | ForEach-Object { $_.Groups[3].Value }) -join "`n"), $utf8)   # 排版不对时拿来对照

$t0 = $q.total
Reload-Keys; Set-Mock 'key=k1&mode=invalid'; $r1 = Send-Glm $ClientOk                                   # 401 令牌无效
Reload-Keys; Set-Mock 'key=k1&mode=banned'; $r2 = Send-Glm $ClientOk                                   # 403 用户已被封禁
Reload-Keys; Set-Mock 'key=k1&mode=up'; Set-Mock 'glm=offcn'; $r3 = Send-Glm $ClientOk                 # 503 分组下无可用渠道
Set-Mock 'glm=up'
$r5 = curl.exe -s --noproxy '*' -m 15 -o NUL -w '%{http_code}' http://127.0.0.1:8420/always403        # 403 并发限流（本地退避耗尽后转成 429）
$q = (Get-Recent).usage.quota
Check 'Q5 这些不算额度限制，一次都不记：401 令牌无效、403 用户被封禁、503 无可用渠道、403 并发限流 —— 总数还是 6，还是那 3 项' ($r1.Code -eq '401' -and $r2.Code -eq '403' -and $r3.Code -eq '503' -and $r5 -eq '429' -and $q.total -eq $t0 -and @($q.rows).Count -eq 3) "codes=$($r1.Code)/$($r2.Code)/$($r3.Code)/$r5 total=$($q.total) before=$t0"

Reload-Keys; Set-Mock 'glm=other429'                                                                  # 429 [1302] 账户速率限制（2026-12-14f 起 = key 自身限流，也记）
$r4 = Send-Glm $ClientOk
$q = (Get-Recent).usage.quota; $rows = @($q.rows); $glmRow = @($rows | Where-Object { $_.model -eq 'glm-5.4' })[0]
$h = Get-Health
Check 'Q5b 1302 速率限制（key 自身限流）也记：k1 熔断后没有别的 key，回探那一次又被拒（和 Q2 一样 1 个请求 = 2 次）→ glm-5.4 那一项 codes 多了"限额 1302 ×2"，共 8 次、还是 3 项；k1 在健康检查里熔断；客户端拿到 429' ($r4.Code -eq '429' -and $q.total -eq ($t0 + 2) -and $rows.Count -eq 3 -and $glmRow.codes.'限额' -eq 3 -and $glmRow.codes.'限额 1302' -eq 2 -and $glmRow.calls -eq 5 -and $h.keyPool.keys[0].state -match '^cooling') ($glmRow | ConvertTo-Json -Compress -Depth 4)

Set-Mock 'glm=up'                                                                                     # Q5b 把全局 glm 设成了 1302，复位
Reload-Keys; Set-Mock 'm4=down'; Set-Mock 'kimi=up'
$r = Send-M4 $Stranger; $q = (Get-Recent).usage.quota; $rows = @($q.rows); $own = @($rows | Where-Object { -not $_.key })
$html = Get-Html; $items = @([regex]::Matches($html, '(?s)<div class="qi" tabindex="0" role="button" data-qid="[^"]*" data-q="([^"]*)" aria-label="([^"]*)">(.*?)</div>')); $last = $items[$items.Count - 1]
Check 'Q6 客户端自带凭证的请求报额度错误（minimax-m4 2056，随后由 glm-5.4 回答）：也记，组、key 和中转分组留空（JSON 里是空串），排在最后；共 9 次' ($r.Code -eq '200' -and $q.total -eq 9 -and $rows.Count -eq 4 -and $own.Count -eq 1 -and $rows[3].key -eq '' -and $own[0].group -eq '' -and $own[0].relayGroup -eq '' -and $own[0].model -eq 'minimax-m4' -and $own[0].codes.'2056' -eq 1 -and @($own[0].msgs).Count -eq 1) ($q | ConvertTo-Json -Compress -Depth 5)
Check 'Q6b 页面：自带凭证那一项排在最后，组的位置是"—"、key 的位置写"自带凭证"、中转分组是"—"；aria-label 以"客户端自带凭证"开头' ($items.Count -eq 4 -and $last.Groups[2].Value.StartsWith('客户端自带凭证 · minimax-m4：2056 ×1；共 1 次') -and $last.Groups[3].Value.StartsWith('<span class="qw"><span class="dim">无</span></span><span class="dim">自带凭证</span><span class="qrg">无</span>')) $last.Value

[IO.File]::WriteAllText("$t\keys.json", $keys4, $utf8); Reload-Keys                                         # 换回 4 个 key 的池子（热加载不清空已记的）
Set-Mock 'glm=down'; Set-Mock 'kimi=up'
$r = Send-M4 $ClientOk; $j = Get-Recent; $q = $j.usage.quota; $rows = @($q.rows); $x = @($j.recent)[0]
$grpOf = @{}; $j.groups | ForEach-Object { $gn = $_.group; $_.keys | ForEach-Object { $grpOf[$_.label.Substring(0, 2)] = $gn } }   # "#1" → 它所在的组
$s2056 = @($rows | Where-Object { $_.key -and $_.model -eq 'minimax-m4' }); $r1308 = @($rows | Where-Object { $_.key -and $_.model -eq 'glm-5.4' -and $_.codes.'1308' })
$seq = ($rows | ForEach-Object { $gi = if ($_.group) { [array]::IndexOf(@('a', 'b', 'c'), $_.group) + 1 } else { 99 }; $ki = if ($_.key) { [int]($_.key.Substring(1, $_.key.IndexOf('(') - 1)) } else { 99 }; "$gi|$ki|$([array]::IndexOf(@('minimax-m4', 'glm-5.4', 'kimi-k3'), $_.model))" }) -join ','
Check 'Q7 换回 4 个 key、minimax-m4 和 glm-5.4 都报额度错误：同一个请求在每一级把 4 个 key 各试一次（2056 ×4、1308 ×4），最后由 kimi-k3 回答；8 次都记了（共 17 次，k1 的两项里还带着之前的限额和 1302）。每项的组 = 这个 key 所在的组；顺序固定 = 组（配置顺序 a、b、c）→ key 序号 → 模型（兜底链上的顺序），自带凭证最后' ($r.Code -eq '200' -and $x.via -eq 'kimi-k3' -and $q.total -eq 17 -and $rows.Count -eq 10 -and $s2056.Count -eq 4 -and (($s2056 | ForEach-Object { $_.codes.'2056' } | Measure-Object -Sum).Sum) -eq 5 -and $r1308.Count -eq 4 -and @($r1308 | Where-Object { $_.codes.'1308' -ne 1 }).Count -eq 0 -and @($rows | Where-Object { $_.key -and $_.group -ne $grpOf[$_.key.Substring(0, 2)] }).Count -eq 0 -and $seq -eq '1|1|0,1|1|1,1|1|2,1|2|0,1|2|1,2|3|0,2|3|1,3|4|0,3|4|1,99|99|0') "total=$($q.total) rows=$($rows.Count) m4=$($s2056.Count)/$(($s2056 | ForEach-Object { $_.codes.'2056' } | Measure-Object -Sum).Sum) g1308=$($r1308.Count) seq=$seq"

Set-Now ($TQ.AddHours(23)); $q = (Get-Recent).usage.quota
$html = Get-Html; $items = @([regex]::Matches($html, '(?s)<div class="qi" tabindex="0" role="button" data-qid="[^"]*" data-q="[^"]*" aria-label="[^"]*">(.*?)</div>')); $rects = @([regex]::Matches($html, '<rect x="([\d.]+)" y="(\d+)" width="2" height="(\d+)"/>'))
Check 'Q8a 过了 23 小时（第二天 14:00）：15:00 那一格还在窗口里，10 项、17 次都还在；页面上的时刻不是今天的，带上日期（12/12 15:00）；小条都在最左那一小时（x = 0.5），高度按"所有项里最多的那一小时"算：k1 × glm-5.4 那一小时 6 次 → 9，k1 × minimax-m4 那一小时 3 次 → 5，其余 1 次的 → 2；一项里有几种错误时按次数从多到少排（k1 × glm-5.4：限额 ×3 · 限额 1302 ×2 · 1308 ×1）' ($q.total -eq 17 -and @($q.rows).Count -eq 10 -and $items.Count -eq 10 -and @($items | Where-Object { -not $_.Groups[1].Value.Contains('<span class="qt">12/12 15:00</span>') }).Count -eq 0 -and $rects.Count -eq 10 -and @($rects | Where-Object { $_.Groups[1].Value -ne '0.5' }).Count -eq 0 -and @($rects | Where-Object { $_.Groups[3].Value -eq '9' }).Count -eq 1 -and @($items | Where-Object { $_.Groups[1].Value.Contains('<span class="qe">限额 ×3 · 限额 1302 ×2 · 1308 ×1</span><span class="qt">12/12 15:00</span>') }).Count -eq 1 -and @($items | Where-Object { $_.Groups[1].Value.Contains('<span class="qe">2056 ×2 · 限额 ×1</span>') }).Count -eq 1 -and @($rects | Where-Object { $_.Groups[3].Value -eq '5' }).Count -eq 1 -and @($rects | Where-Object { $_.Groups[3].Value -eq '2' }).Count -eq 8 -and @($items | Where-Object { $_.Groups[1].Value.Contains('#1(*k1)') -and $_.Groups[1].Value.Contains('>glm-5.4</span>') -and $_.Groups[1].Value.Contains('<rect x="0.5" y="2" width="2" height="9"/>') }).Count -eq 1) "total=$($q.total) items=$($items.Count) rects=$(($rects | ForEach-Object { $_.Groups[3].Value }) -join ',')"
Set-Now ($TQ.AddHours(24).AddMinutes(10)); $q = (Get-Recent).usage.quota
Check 'Q8b 过了 24 小时 10 分：15:00 那一格出了窗口，全部作废（total 0、没有项）；页面回到"没有额度限制错误"' ($q.total -eq 0 -and @($q.rows).Count -eq 0 -and (Get-Html).Contains('没有额度限制错误')) ($q | ConvertTo-Json -Compress)
Set-Now ($TQ.AddHours(24)); Reload-Keys; Set-Mock 'glm=up'                                # 正好 24 小时后：轮到昨天 15:00 占过的那个槽位
$r = Send-M4 $ClientOk; $j = Get-Recent; $q = $j.usage.quota; $rows = @($q.rows)
$html = Get-Html; $css = [regex]::Match($html, '(?s)<style>(.*?)</style>').Groups[1].Value; $js = @([regex]::Matches($html, '(?s)<script>(.*?)</script>') | ForEach-Object { $_.Groups[1].Value } | Where-Object { $_.Contains('?ajax=1') })[0]
$items = @([regex]::Matches($html, '(?s)<div class="qi" tabindex="0" role="button" data-qid="[^"]*" data-q="([^"]*)" aria-label="([^"]*)">(.*?)</div>')); $m4c = $j.colors.models.'minimax-m4'
$okQ = $r.Code -eq '200' -and $q.total -eq 4 -and $rows.Count -eq 4 -and $items.Count -eq 4 -and @($rows | Where-Object { $_.model -ne 'minimax-m4' -or $_.calls -ne 1 -or $_.codes.'2056' -ne 1 -or @($_.codes.PSObject.Properties).Count -ne 1 -or @($_.msgs).Count -ne 1 }).Count -eq 0 -and @($rows | ForEach-Object { $_.key } | Sort-Object -Unique).Count -eq 4; $why = @()
for ($i = 0; $i -lt $rows.Count; $i++) {       # 每一项的 HTML 和 JSON 的那一行对得上：组徽章（组的颜色）、key（key 的颜色）、中转分组、模型（模型的固定颜色）、2056 ×1、今天 15:00、最右一根最高的条
    $r0 = $rows[$i]; $it = $items[$i].Groups[3].Value; $kx = $r0.key -replace '^#\d+\(\*(\w+)\)$', '$1'; $kc0 = $j.colors.keys.$kx; $gc0 = $j.colors.groups.($r0.group)
    $want = "<span class=`"qw`"><span class=`"g`" style=`"background:$gc0`">$($r0.group)</span></span><span class=`"k`" style=`"border-color:$kc0;color:$kc0`">$($r0.key)</span><span class=`"qrg`">$($r0.relayGroup)</span><span class=`"mn`" style=`"color:$m4c`"><span class=`"dot`">●</span>minimax-m4</span><span class=`"qe`">2056 ×1</span><span class=`"qt`">15:00</span><svg class=`"qs`" viewBox=`"0 0 72 12`" fill=`"$m4c`" aria-hidden=`"true`"><line x1=`"0`" x2=`"72`" y1=`"11.5`" y2=`"11.5`"/><rect x=`"69.5`" y=`"2`" width=`"2`" height=`"9`"/></svg>"
    if (-not $it.StartsWith($want)) { $okQ = $false; $why += "item$i" }
}
$cssNeed = '.q{display:grid}.qz{color:var(--dim);line-height:18px}', '.ql{display:grid;grid-template-columns:repeat(auto-fill,minmax(min(470px,100%),1fr));gap:1px 28px}', '.qi{display:grid;grid-template-columns:64px max-content max-content minmax(0,1fr) max-content max-content 72px;align-items:center;gap:0 5px;height:19px;padding:0 7px;background:var(--card);border-radius:6px;font-size:12px;line-height:18px;white-space:nowrap;cursor:pointer}', '.qrg{color:var(--dim);max-width:68px;overflow:hidden;text-overflow:ellipsis}', '.qpop{position:fixed;', '.qw,.qi .mn{overflow:hidden;text-overflow:ellipsis}', '.qs{display:block;width:72px;height:12px}', '.qi .k,.qi .g{margin:0}'
$cssMissing = @($cssNeed | Where-Object { -not $css.Contains($_) })
Check 'Q8c 正好 24 小时后（轮到昨天 15:00 占过的那个槽位）又来一次额度错误（4 个 key 各报一次 2056，glm-5.4 回答）：只有新的 4 次 —— 昨天占着这个槽位的旧记录和旧报错原文都被过滤/盖掉（每项 msgs 只有今天的 1 条）；10 项变 4 项，每项 1 次，时刻又是今天的 15:00' $okQ ($q | ConvertTo-Json -Compress -Depth 5)
Check 'Q9 页面结构：每一项的 HTML 和 JSON 对得上（组徽章、key、中转分组、模型用的都是各自的固定颜色，顺序也一致）；.q 是 grid 容器、清单排满一行换下一列、每项 19px 高、带 #qpop 对话框样式与交互脚本；页面脚本量 .q 的高度写进 --qh；这一块只在用量 tab' (($cssMissing.Count -eq 0) -and $okQ -and $js.Contains("pane.querySelector('.q')") -and $js.Contains("pane.style.setProperty('--qh', qh + 'px')") -and $js.Contains("function qOpen(") -and [regex]::IsMatch($html, '(?s)<section class="q"><h3>额度限制<span>[^<]*共 4 次[^<]*</span></h3><div class="ql">(<div class="qi" tabindex="0" role="button" data-qid="[^"]*" data-q="[^"]*" aria-label="[^"]*">.*?</div>){4}</div></section>') -and @([regex]::Matches($html, '<svg viewBox="0 0 660 290"')).Count -eq 2) (($cssMissing -join ' | ') + ' ' + ($why -join ' ') + ' n=' + $items.Count)
Clear-Now

"=== W token 用量（2026-12-14）：从上游应答的 usage 里读出每个模型的 缓存读 / 写进缓存 / 没走缓存的输入 / 输出，近 24 小时、记在实际应答的模型上；池子只留 k1，数字才好对 ==="
[IO.File]::WriteAllText("$t\keys.json", '{"group_weights":{"a":2},"keys":[{"key":"k1","group":"a"}],"allow":["client-ok"]}', $utf8)
Set-Mock 'glm=up'; Set-Mock 'kimi=up'; Set-Mock 'm4=down'; Set-Mock 'key=k1&mode=up'; Set-Mock 'ustart=zero'; Set-Mock 'usage=k1:100,20,2000,50'
$TW = [DateTime]::new(2026, 12, 14, 15, 0, 0); Set-Now $TW
Stop-Proxy; Start-Proxy
function TokOf($j, $m) { $x = @($j.usage.models | Where-Object { $_.model -eq $m })[0]; if ($x -and $x.tokens) { "read=$($x.tokens.read) create=$($x.tokens.create) input=$($x.tokens.input) output=$($x.tokens.output)" } else { 'none' } }
$Tot = { param($j) "read=$($j.usage.tokens.read) create=$($j.usage.tokens.create) input=$($j.usage.tokens.input) output=$($j.usage.tokens.output)" }
$r = Send '{"model":"glm-5.4","stream":false,"max_tokens":16,"messages":[{"role":"user","content":"hi"}]}' $ClientOk; $j = Get-Recent
Check 'W1 非流式应答（usage 在 JSON 末尾）：记到 glm-5.4 —— 缓存读 2000、写进缓存 20、没走缓存 100、输出 50；顶层的合计相同' ($r.Code -eq '200' -and (TokOf $j 'glm-5.4') -eq 'read=2000 create=20 input=100 output=50' -and (& $Tot $j) -eq 'read=2000 create=20 input=100 output=50') ((TokOf $j 'glm-5.4') + ' | ' + (& $Tot $j))
$r = Send-Glm $ClientOk; $j = Get-Recent
Check 'W2 流式、message_start 里的 usage 全是 0（真实中转对 glm、MiniMax 就是这样，真实数字在最后的 message_delta 里）：照样记全，再 +1 份' ($r.Code -eq '200' -and (TokOf $j 'glm-5.4') -eq 'read=4000 create=40 input=200 output=100') (TokOf $j 'glm-5.4')
Set-Mock 'ustart=full'; Set-Mock 'usplit=1'
$r = Send-Glm $ClientOk; $j = Get-Recent
Check 'W3 流式、message_start 里就有数字（kimi 就是这样），而且 message_delta 正好从 usage 中间被切成两块：同一字段取出现过的最大值、两块拼起来解析 —— 还是 +1 份' ($r.Code -eq '200' -and (TokOf $j 'glm-5.4') -eq 'read=6000 create=60 input=300 output=150') (TokOf $j 'glm-5.4')
Set-Mock 'usage=k1:3000,0,3000,10'
$r = Send '{"model":"kimi-k3","stream":true,"max_tokens":16,"messages":[{"role":"user","content":"hi"}]}' $ClientOk; $j = Get-Recent
Check 'W4 整段命中的例外（真实中转对 kimi-k3 的流就是这样：input_tokens 报得和 cache_read 一样大）：没走缓存按 0 算，只记缓存读 3000；记在 kimi-k3 上' ($r.Code -eq '200' -and (TokOf $j 'kimi-k3') -eq 'read=3000 create=0 input=0 output=10' -and (TokOf $j 'glm-5.4') -eq 'read=6000 create=60 input=300 output=150' -and (& $Tot $j) -eq 'read=9000 create=60 input=300 output=160') ((TokOf $j 'kimi-k3') + ' | ' + (& $Tot $j))
Set-Mock 'usage=k1:100,20,2000,50'; Set-Mock 'glm=down'
$r = Send-Glm $ClientOk; $j = Get-Recent
Check 'W5 失败的应答没有 usage、不记：glm-5.4 报额度错误（客户端拿到 429）之后 token 合计没变' ($r.Code -eq '429' -and (& $Tot $j) -eq 'read=9000 create=60 input=300 output=160') "code=$($r.Code) " + (& $Tot $j)
Set-Mock 'glm=up'; Reload-Keys
$r = Send-M4 $ClientOk; $j = Get-Recent
Check 'W6 被兜底的调用记在实际应答的模型上：minimax-m4 报 2056 → glm-5.4 回答，token 记到 glm-5.4，minimax-m4 没有这一项' ($r.Code -eq '200' -and (TokOf $j 'glm-5.4') -eq 'read=8000 create=80 input=400 output=200' -and @($j.usage.models | Where-Object { $_.model -eq 'minimax-m4' }).Count -eq 0) (TokOf $j 'glm-5.4')
Set-Mock 'key=k1&mode=slowstream'
$r = Send-Glm $ClientOk 1; Start-Sleep -Milliseconds 500
Set-Mock 'key=k1&mode=up'; Reload-Keys
$j = Get-Recent; $html = Get-Html; $cut = $html.IndexOf('<h3>按模型'); $h2m = $html.Substring($cut)
$mt = @($j.usage.models | Where-Object { $_.model -eq 'glm-5.4' })[0]
Check 'W7 流没走完客户端就断了（这次调用算一次，但流里没有 usage）：token 不记，合计不变；页面"按模型"图例的"计费 tokens"一列（输入 = 非缓存读 + 缓存读，再加输出；表头和格子都带说明）：glm-5.4 这一行 8.7K（= 8,680：非缓存读 480 + 缓存读 8,000 + 输出 200），kimi-k3 这一行 3.0K（= 3,010），合计 12K（= 11,690）' ($r.Exit -eq 28 -and $mt.calls -eq 5 -and $mt.tokens.read -eq 8000 -and $mt.tokens.input -eq 400 -and (& $Tot $j) -eq 'read=11000 create=80 input=400 output=210' -and $h2m.Contains('<th class="n">其中兜底</th><th class="n" title="近 24 小时计费的 token 总数 = 输入（非缓存读 + 缓存读）+ 输出；悬停看明细。各部分单价不同，这里是 token 数、不是费用">计费 tokens</th><th class="n" title="端到端平均实际速率（tokens/s）：总输出 token ÷ 总耗时（含排队、限流重试、上传与首字节等待）">实际速率</th><th class="n">峰值 / 10 分钟</th>') -and $h2m.Contains('<td class="n">1</td><td class="n" title="近 24 小时共 8,680 = 输入 8,480（非缓存读 480 = 输入 400 + 写缓存 80；缓存读 8,000）+ 输出 200">8.7K</td>') -and $h2m.Contains('<td class="n" title="近 24 小时共 3,010 = 输入 3,000（非缓存读 0 = 输入 0 + 写缓存 0；缓存读 3,000）+ 输出 10">3.0K</td>') -and $h2m.Contains('<td class="n"></td><td class="n" title="近 24 小时共 11,690 = 输入 11,480（非缓存读 480 = 输入 400 + 写缓存 80；缓存读 11,000）+ 输出 210">12K</td>') -and $h2m.Contains('<td class="n"></td></tr></table>')) (($mt | ConvertTo-Json -Compress -Depth 3) + ' exit=' + $r.Exit + ' ' + (& $Tot $j))
$rcW = Get-Html 'recent'; $rr = @($j.recent)
$wRowOk = $rr.Count -eq 5 -and $null -eq $rr[0].tokens -and $rr[0].status -eq 499 -and $rr[1].tokens.read -eq 2000 -and $rr[1].tokens.input -eq 100 -and $rr[1].tokens.create -eq 20 -and $rr[1].tokens.output -eq 50 -and $null -eq $rr[2].tokens -and $rr[2].status -eq 429 -and $rr[3].tokens.read -eq 3000 -and $rr[3].tokens.input -eq 0 -and $rr[3].tokens.create -eq 0 -and $rr[3].tokens.output -eq 10 -and $rr[4].tokens.read -eq 2000 -and $rr[4].tokens.input -eq 100
$tipGlm = '共 2,170 = 输入 2,120（非缓存读 120 = 输入 100 + 写缓存 20；缓存读 2,000）+ 输出 50'; $tipKimi = '共 3,010 = 输入 3,000（非缓存读 0 = 输入 0 + 写缓存 0；缓存读 3,000）+ 输出 10'
$wHead = $rcW.Contains('<th class="n" title="本次计费的 token 总数（来自上游应答的 usage）= 输入（非缓存读 + 缓存读）+ 输出；灰色的依次是其中的 非缓存读 / 缓存读 / 输出。各部分单价不同，这里是 token 数、不是费用">计费 tokens</th><th class="n" title="HTTP 请求体的大小（KB）：压缩前 → 实际发给上游的（gzip 后）。只是传输量，不是 token，不参与计费">请求大小</th><th class="n">首字节</th>')
$wEmpty = ([regex]::Matches($rcW, '<td><span class="b [a-z]+"(?: title="[^"]*")?>[^<]*</span></td><td class="n"></td>')).Count; $wSub = $rcW.Contains('请求大小为压缩前 → 后')   # wEmpty = 结果格后面紧跟一个空的计费 tokens 格的行数（失败、中断的那两行；16e 起模型格挪到了上游后面）
$wHtmlOk = $wHead -and $rcW.Contains('<td class="n" title="' + $tipGlm + '">2.2K<span class="dim"> · 非缓存读 120 · 缓存读 2.0K · 出 50</span></td>') -and $rcW.Contains('<td class="n" title="' + $tipKimi + '">3.0K<span class="dim"> · 非缓存读 0 · 缓存读 3.0K · 出 10</span></td>') -and $wEmpty -eq 2 -and $wSub
Check 'W7b "最近 N 条"同样带单条的"计费 tokens"一列（2026-12-16c 把"非缓存读 / 缓存读"两列并成一列，表头和单元格都有明细提示，"大小"改叫"请求大小"）：W7 中断与 W5 429 失败记 null 且留空，W6 兜底与 W3 流式是 2.2K · 非缓存读 120 · 缓存读 2.0K · 出 50（= 2,170；16e 起格子里把三部分都列出来），W4 kimi 整段命中是 3.0K · 非缓存读 0 · 缓存读 3.0K · 出 10（整段命中例外在单条记录同样生效）' ($wRowOk -and $wHtmlOk) ((($rr | ForEach-Object { "$($_.status)/$($_.model)/$(if ($_.tokens) { "$($_.tokens.input + $_.tokens.create):$($_.tokens.read):$($_.tokens.output)" } else { 'null' })" }) -join ' | ') + " head=$wHead emptyCells=$wEmpty sub=$wSub")
Set-Now ($TW.AddHours(24).AddMinutes(10)); $j = Get-Recent
Check 'W8 过了 24 小时：token 和调用次数一起出窗口（合计全 0、没有哪条线带 tokens、tps=null）；页面合计行"兜底 / 计费 tokens / 速率 / 峰值"四格空着' ((& $Tot $j) -eq 'read=0 create=0 input=0 output=0' -and $null -eq $j.usage.tps -and @($j.usage.models).Count -eq 0 -and (Get-Html).Contains('<td class="n"></td><td class="n"></td><td class="n"></td><td class="n"></td></tr></table>')) ((& $Tot $j))
Clear-Now; Set-Mock 'ustart=full'
Stop-Proxy; Start-Proxy                                        # 重启清零内存，保证 W9 无论几点跑、当前 10 分钟格都是干净的 1 次
Set-Mock 'usage=k1:100,20,2000,50'; Set-Mock 'udelay=250'
$r = Send-Glm $ClientOk; $j = Get-Recent; $rcS = Get-Html 'recent'; $usS = Get-Html; $xS = $j.recent[0]; $mS = @($j.usage.models | Where-Object { $_.model -eq 'glm-5.4' })[0]; $bLast = $j.usage.buckets[143]
$expTps = if ($xS.gen -gt 0) { [math]::Round(50 * 10000 / $xS.gen) / 10 } else { -1 }
$fmtExp = if ($xS.tps -ge 100) { [string][math]::Round($xS.tps) } else { $xS.tps.ToString('F1', [Globalization.CultureInfo]::InvariantCulture) }
$sec2 = ([math]::Round($xS.gen / 10, [MidpointRounding]::AwayFromZero) / 100).ToString('F2', [Globalization.CultureInfo]::InvariantCulture)
$tipExp = "输出 50 token ÷ ${sec2}s（生成耗时） = $($xS.tps) tok/s"
$expRealTps = if ($xS.ms -ge 50) { [math]::Round(50 * 10000 / $xS.ms, [MidpointRounding]::AwayFromZero) / 10 } else { -1 }
$fmtRealExp = if ($expRealTps -ge 100) { [string][math]::Round($expRealTps, [MidpointRounding]::AwayFromZero) } else { $expRealTps.ToString('F1', [Globalization.CultureInfo]::InvariantCulture) }
$msSec2 = ([math]::Round($xS.ms / 10, [MidpointRounding]::AwayFromZero) / 100).ToString('F2', [Globalization.CultureInfo]::InvariantCulture)
$realTipExp = "输出 50 token ÷ ${msSec2}s（总耗时，含排队/限流重试/首字节等待） = $expRealTps tok/s"
$msSec1 = ([math]::Round($xS.ms / 100, [MidpointRounding]::AwayFromZero) / 10).ToString('F1', [Globalization.CultureInfo]::InvariantCulture)
$avgTipExp = "总输出 50 token ÷ ${msSec1}s（总耗时，含等待/重试） = $expRealTps tok/s"
Set-Mock 'glm=down'; $rFail = Send-Glm $ClientOk; Set-Mock 'glm=up'; Reload-Keys; $jF = Get-Recent
Check 'W9 API速率与实际速率（tok/s，真实时钟）：流式延迟 250ms 输出 50 token → ① "最近 N 条"显示「API速率」与「实际速率」("<数> tok/s" + 悬停公式)；② 图表 tab "按模型"图例与顶层 usage.tps / buckets[143].tps 改按实际速率（输出 ÷ 总耗时 ms）计算，图例格和走势图当前格读数都出现 "<数> tok/s"；③ 429 失败记录 tps=null、gen=0' ($r.Code -eq '200' -and $xS.gen -ge 180 -and $xS.gen -lt 2000 -and $xS.tps -eq $expTps -and $rcS.Contains('<th class="n" title="上游 API 输出生成速率（tokens/s）：流式按第一个内容块到流结束的生成耗时算；非流式或单包按本次耗时算">API速率</th>') -and $rcS.Contains("<td class=`"n`" title=`"$tipExp`">$fmtExp<span class=`"dim`"> tok/s</span></td>") -and $rcS.Contains('<th class="n" title="端到端实际速率（tokens/s）：输出 token ÷ 总耗时（含排队、限流重试、上传与首字节等待）">实际速率</th>') -and $rcS.Contains("<td class=`"n`" title=`"$realTipExp`">$fmtRealExp<span class=`"dim`"> tok/s</span></td>") -and $mS.tps -eq $expRealTps -and $mS.tpsOut -eq 50 -and $mS.tpsMs -eq $xS.ms -and $j.usage.tps -eq $expRealTps -and $bLast.tps.'glm-5.4' -eq $expRealTps -and $usS.Contains("<td class=`"n`" title=`"$avgTipExp`">$fmtRealExp<span class=`"dim`"> tok/s</span></td>") -and $usS.Contains("glm-5.4 1（$fmtRealExp tok/s）") -and $rFail.Code -eq '429' -and $null -eq $jF.recent[0].tps -and $jF.recent[0].gen -eq 0) "gen=$($xS.gen) ms=$($xS.ms) tps=$($xS.tps)/$expTps realTps=$expRealTps mTps=$($mS.tps) bTps=$($bLast.tps.'glm-5.4') usAvg=$($usS.Contains($avgTipExp)) usRo=$($usS.Contains("glm-5.4 1（$fmtRealExp tok/s）")) realCol=$($rcS.Contains($realTipExp))"
Set-Mock 'glm=err500'
$r500 = Send-Glm $ClientOk; Set-Mock 'glm=up'
$j5 = Get-Recent; $rc5 = Get-Html 'recent'; $x500 = $j5.recent[0]; $xOk = @($j5.recent | Where-Object { $_.status -eq 200 })[0]
Check 'W10 上游 500 透传也抓报错原文：recent[0].status=500 且 err 带 Client.Timeout 原文（成功行 err 为空串）；"最近 N 条"页 500 行带 data-q（含报错原文）、"错误 ▾" 徽章与 "点击看报错" 提示' ($r500.Code -eq '500' -and $x500.status -eq 500 -and $x500.err -match 'Client\.Timeout exceeded while awaiting headers' -and $xOk.err -eq '' -and $rc5.Contains('Client.Timeout exceeded while awaiting headers') -and $rc5.Contains('title="点击查看报错原文">错误 ▾</span>') -and $rc5.Contains('<span class="code">500</span> <span class="ehint">点击看报错</span>')) "code=$($r500.Code) err=$($x500.err)"
[IO.File]::WriteAllText("$t\keys.json", $keys4, $utf8)

"=== 收尾 ==="
Stop-TestProcs
"PASS=$($script:pass) FAIL=$($script:fail)"
if ($script:fail -gt 0) { exit 1 }
