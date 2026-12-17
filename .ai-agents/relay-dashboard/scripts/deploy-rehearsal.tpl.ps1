[Console]::OutputEncoding = [Text.Encoding]::UTF8
$d = 'D:\relay-dashboard'; $kd = 'D:\home\.envKeys\relay-retry'; $node = 'D:\home\.app\scoop\apps\nodejs24\current\node.exe'; $tp = 'C:\Users\AnZhi\AppData\Local\Temp\relay-proxy'; $rh = "$tp\rehearsal"
$hs = (Get-FileHash "$d\relay-retry-proxy.mjs.new" -Algorithm SHA256).Hash.Substring(0, 16)
$ok = ($hs -eq '__SH__'); $why = 'legacy'; $build = ''
if ($ok -and (Test-Path "$d\manifest.new.json")) {
  try {
    $mf = Get-Content "$d\manifest.new.json" -Raw -Encoding UTF8 | ConvertFrom-Json
    $build = [string]$mf.build
    $files = @($mf.files)
    $e = @($files | Where-Object { $_.file -eq 'relay-retry-proxy.mjs' })
    if ($e.Count -ne 1 -or (Get-Item "$d\relay-retry-proxy.mjs.new").Length -ne [int64]$e[0].bytes) { $ok = $false }
    $want = @($files | Where-Object { ([string]$_.file) -like 'core/*' } | ForEach-Object { [IO.Path]::GetFileName([string]$_.file) } | Sort-Object)
    $have = @()
    if (Test-Path "$d\core.new") { $have = @(Get-ChildItem "$d\core.new" -File -Filter '*.mjs' | ForEach-Object { $_.Name } | Sort-Object) }
    if (($want -join ',') -ne ($have -join ',')) { $ok = $false }
    foreach ($f in $files) {
      $nm = [string]$f.file
      if ($ok -and $nm -like 'core/*') {
        $p = Join-Path "$d\core.new" ([IO.Path]::GetFileName($nm))
        if (-not (Test-Path $p) -or (Get-Item $p).Length -ne [int64]$f.bytes -or (Get-FileHash $p -Algorithm SHA256).Hash -ne ([string]$f.sha256).ToUpper()) { $ok = $false }
      } elseif ($ok -and $nm -ne 'relay-retry-proxy.mjs') { $ok = $false }
    }
    if ($ok) { $why = $build + ' core=' + $want.Count } else { $why = 'manifest mismatch' }
  } catch { $ok = $false; $why = 'manifest unreadable' }
} elseif ($ok -and (Test-Path "$d\core.new")) { $ok = $false; $why = 'core.new without manifest.new.json' }

"SYNC script=$hs ok=$ok build=$why staged_config_new=$(Test-Path "$d\relay-proxy.config.json.new")"
if (-not $ok) { "FILE NOT IN SYNC YET - abort rehearsal"; exit 0 }
Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object { $_.CommandLine -match 'rehearsal\\relay-retry-proxy\.mjs' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }
New-Item -ItemType Directory -Force $rh | Out-Null
Copy-Item "$d\relay-retry-proxy.mjs.new" "$rh\relay-retry-proxy.mjs" -Force
if (Test-Path "$d\core.new") { if (Test-Path "$rh\core") { Remove-Item "$rh\core" -Recurse -Force }; Copy-Item "$d\core.new" "$rh\core" -Recurse -Force }
$c = Get-Content "$d\relay-proxy.config.json" -Raw -Encoding UTF8 | ConvertFrom-Json
$cred = @(Get-Content "$kd\recent-page-password.txt" -Encoding UTF8)
$pw = ($cred[3] -replace '^[^A-Za-z0-9]+', '').Trim()
$u = [string]$c.recent_page_user
$c.port = 6026; $c.log_file = 'C:/Users/AnZhi/AppData/Local/Temp/relay-proxy/rehearsal/test.log'
$c | Add-Member -NotePropertyName persist_file -NotePropertyValue 'C:/Users/AnZhi/AppData/Local/Temp/relay-proxy/rehearsal/state.json' -Force   # 2026-12-16d: the rehearsal instance gets its OWN state file - it must never read or overwrite the live one (the directory is removed at the end)
# 2026-12-16h: is the night rule active right now, by the live config? (enabled unless set to false; window defaults to 23:00-08:59; the "to" minute included;
# from > to = across midnight; from == to = all day; local time = Beijing time on this machine, the same clock the proxy goes by)
$nOn = -not ($c.PSObject.Properties['night_opencode_enabled'] -and $c.night_opencode_enabled -eq $false)
$nFrom = [string]$(if ($c.PSObject.Properties['night_opencode_from']) { $c.night_opencode_from } else { '23:00' }); $nTo = [string]$(if ($c.PSObject.Properties['night_opencode_to']) { $c.night_opencode_to } else { '08:59' })
$fMin = [int]$nFrom.Substring(0, 2) * 60 + [int]$nFrom.Substring(3, 2); $tMin = [int]$nTo.Substring(0, 2) * 60 + [int]$nTo.Substring(3, 2); $nowMin = [int](Get-Date).ToString('HH') * 60 + (Get-Date).Minute
$nightNow = $nOn -and (($fMin -eq $tMin) -or $(if ($fMin -lt $tMin) { $nowMin -ge $fMin -and $nowMin -le $tMin } else { $nowMin -ge $fMin -or $nowMin -le $tMin }))
if (-not $nightNow) { $c | Add-Member -NotePropertyName night_opencode_enabled -NotePropertyValue $false -Force }   # 2026-12-16h: by day the night rule (default ON since 16h) is switched OFF on the rehearsal copy, so that the standard checks below can send real requests to New API; the NIGHT block at the end switches it back on
# At night the copy keeps the rule ON, exactly like the live instance right after the switch: nothing goes to New API, not even the key probes (so KEYINFO shows 0 models)
[IO.File]::WriteAllText("$rh\relay-proxy.config.json", ($c | ConvertTo-Json -Depth 6), (New-Object Text.UTF8Encoding($false)))
$o = & $node --check "$rh\relay-retry-proxy.mjs" 2>&1; $ne = $LASTEXITCODE
$coreN = 0; $coreBad = 0
if (Test-Path "$rh\core") { foreach ($f in @(Get-ChildItem "$rh\core\*.mjs" -File)) { $coreN++; $x = & $node --check $f.FullName 2>&1; if ($LASTEXITCODE -ne 0) { $coreBad++ } } }
"NODECHECK_EXIT=$ne core=$coreN coreBad=$coreBad $o"
Start-Process -FilePath $node -ArgumentList ('"{0}"' -f "$rh\relay-retry-proxy.mjs") -WindowStyle Hidden
Start-Sleep -Seconds 5
$h = (& curl.exe -s --noproxy "*" -m 5 -u "${u}:${pw}" http://127.0.0.1:6026/__relay_proxy_health) -join ''
"CFG key_error_pattern=" + $(if ($c.PSObject.Properties['key_error_pattern']) { $c.key_error_pattern } else { '(default)' }) + " key_probes=" + $c.key_probes_per_level + " group_notes_in_keys_json=" + (@((Get-Content "$kd\keys.json" -Raw -Encoding UTF8 | ConvertFrom-Json).group_notes.PSObject.Properties | ForEach-Object { $_.Name }).Count)
"NOTES health=" + $(if ($h -match '"groupNotes":\{[^}]*\}') { $Matches[0] } else { 'n/a' })
"HEALTH build=" + $(if ($h -match '"build":"([^"]+)"') { $Matches[1] }) + " gzip=" + $(if ($h -match '"gzip":\{[^}]*\}') { $Matches[0] }) + " stream=" + $(if ($h -match '"stream":\{[^}]*\}') { $Matches[0] }) + " usage=" + $(if ($h -match '"usage":\{[^}]*\}') { $Matches[0] }) + " quota=" + $(if ($h -match '"quota":\{[^}]*\}') { $Matches[0] } else { 'n/a' }) + " keyPick=" + $(if ($h -match '"keyPool":\{.*?"pick":"([a-z-]+)","holdSeconds":(\d+)') { $Matches[1] + '/' + $Matches[2] + 's' } else { 'n/a' }) + " sticky=" + $(if ($h -match '"sticky":(\{\}|\{.*?\}\})') { $Matches[1] } else { 'n/a' }) + " night=" + $(if ($h -match '"night":\{[^}]*\}') { $Matches[0] } else { 'n/a' }) + " refreshS=" + $(if ($h -match '"refreshS":(\d+)') { $Matches[1] } else { '?' })   # 2026-12-16e: keyPool.pick / holdSeconds (random or sticky + how long one key is kept) and the key each group is holding right now
"PW length=$($pw.Length) user=$u"
# 2026-12-17a: every admin endpoint requires Basic auth (same credentials, no localhost exemption): no auth -> 401, bad password -> 401,
# no recent_page_user / hash in the config -> 403. Older builds (16h) let local direct calls through without auth (the extra checks below show the difference)
$r0 = (& curl.exe -s --noproxy "*" -m 5 -o NUL -w "%{http_code} %{content_type}" http://127.0.0.1:6026/__relay_proxy_recent) -join ''
"LOCAL_NOAUTH " + $r0
$r1 = (& curl.exe -s --noproxy "*" -m 5 -o NUL -w "%{http_code}" -H "Host: new-api.gaojihealth.cn" http://127.0.0.1:6026/__relay_proxy_recent) -join ''
"REMOTE_NOAUTH " + $r1
$r2 = (& curl.exe -s --noproxy "*" -m 5 -o NUL -w "%{http_code}" -u "${u}:wrong" -H "Host: new-api.gaojihealth.cn" "http://127.0.0.1:6026/__relay_proxy_recent?tab=groups") -join ''
"REMOTE_WRONGPW " + $r2
$ra = (& curl.exe -s --noproxy "*" -m 5 -o NUL -w "%{http_code}" -H "Host: new-api.gaojihealth.cn" "http://127.0.0.1:6026/__relay_proxy_recent?ajax=1&tab=recent") -join ''
"REMOTE_AJAX_NOAUTH " + $ra
$tok = (Get-Content "$kd\keys.json" -Raw -Encoding UTF8 | ConvertFrom-Json).keys[0].key
$hmNow = (Get-Date).ToString('HHmm')   # 2026-12-16h: $nightNow was worked out above (from the live config). The blocks below send real requests to New API -> skipped at night (the NIGHT block at the end still checks the rule itself)
if ($nightNow) { "NIGHT_SKIP the real New API requests below are skipped (local time HHmm=$hmNow is inside the night window $nFrom-$nTo; the rehearsal copy keeps the rule ON, like the live instance after the switch): CALLS / GZ_REAL / GZ_BIG / M4REAL lines stay empty, KEYINFO shows 0 models" }
[IO.File]::WriteAllText("$rh\req.json", '{"model":"glm-5.4","max_tokens":64,"messages":[{"role":"user","content":"Reply with exactly: ok"}]}', (New-Object Text.UTF8Encoding($false)))
if (-not $nightNow) { $res = @(1..3 | ForEach-Object { $x = (& curl.exe -s --noproxy "*" -m 90 -o NUL -D - -w "STATUS=%{http_code}" -H "Authorization: Bearer $tok" -H "x-api-key: $tok" -H "anthropic-version: 2023-06-01" -H "content-type: application/json" --data-binary "@$rh\req.json" http://127.0.0.1:6026/v1/messages) -join "`n"; $st = if ($x -match 'STATUS=(\d+)') { $Matches[1] } else { '000' }; $kk = if ($x -match '(?im)^x-relay-proxy-key:\s*(\S+)') { $Matches[1] } else { 'no-key-header' }; "$st|$kk" }) }
"CALLS " + ($res -join '  ')
$pad = 'The quick brown fox jumps over the lazy dog. ' * 80
[IO.File]::WriteAllText("$rh\req2.json", '{"model":"glm-5.4","max_tokens":16,"messages":[{"role":"user","content":"' + $pad + 'Reply with exactly: ok"}]}', (New-Object Text.UTF8Encoding($false)))
if (-not $nightNow) { $g = (& curl.exe -s --noproxy "*" -m 90 -o "$rh\gz.out" -D - -w "STATUS=%{http_code}" -H "Authorization: Bearer $tok" -H "x-api-key: $tok" -H "anthropic-version: 2023-06-01" -H "content-type: application/json" --data-binary "@$rh\req2.json" http://127.0.0.1:6026/v1/messages) -join "`n" }
$gs = if ($g -match 'STATUS=(\d+)') { $Matches[1] } else { '000' }
$gl = @(Get-Content 'C:\Users\AnZhi\AppData\Local\Temp\relay-proxy\rehearsal\test.log' -Encoding UTF8)
"GZ_REAL status=" + $gs + " reqBytes=" + (Get-Item "$rh\req2.json").Length + " log=" + ((@($gl | Where-Object { $_ -match ' 200 POST ' }) | Select-Object -Last 1) -join '') + " fellBackToPlain=" + @($gl | Where-Object { $_ -match 'gzip' }).Count
"GZ_STREAM streamedMark=" + (@($gl | Where-Object { $_ -match '\u8FB9\u6536\u8FB9\u53D1' }).Count) + " chunkFallbackLines=" + (@($gl | Where-Object { $_ -match '\u5206\u5757' }).Count) + " non200=" + (@($gl | Where-Object { $_ -match ' [345]\d\d POST ' }).Count)
$pad2 = ('The quick brown fox jumps over the lazy dog. 0123456789 abcdefghijklmnopqrstuvwxyz ' * 900)
[IO.File]::WriteAllText("$rh\req3.json", '{"model":"glm-5.4","max_tokens":16,"messages":[{"role":"user","content":"' + $pad2 + 'Reply with exactly: ok"}]}', (New-Object Text.UTF8Encoding($false)))
if (-not $nightNow) { $g3 = (& curl.exe -s --noproxy "*" -m 90 -o "$rh\gz3.out" -D - -w "STATUS=%{http_code}" -H "Authorization: Bearer $tok" -H "x-api-key: $tok" -H "anthropic-version: 2023-06-01" -H "content-type: application/json" --data-binary "@$rh\req3.json" http://127.0.0.1:6026/v1/messages) -join "`n" }
$g3s = if ($g3 -match 'STATUS=(\d+)') { $Matches[1] } else { '000' }
$gl = @(Get-Content 'C:\Users\AnZhi\AppData\Local\Temp\relay-proxy\rehearsal\test.log' -Encoding UTF8)
"GZ_BIG status=" + $g3s + " reqBytes=" + (Get-Item "$rh\req3.json").Length + " log=" + ((@($gl | Where-Object { $_ -match ' 200 POST ' }) | Select-Object -Last 1) -join '')
# M4REAL: a real minimax-m4 request through the rehearsal instance. If the relay answers 503 for M4 the proxy must fall back to glm-5.4 in the same request (header x-relay-proxy-model).
[IO.File]::WriteAllText("$rh\req4.json", '{"model":"minimax-m4","max_tokens":16,"messages":[{"role":"user","content":"Reply with exactly: ok"}]}', (New-Object Text.UTF8Encoding($false)))
if (-not $nightNow) { $m4 = (& curl.exe -s --noproxy "*" -m 90 -o "$rh\m4.out" -D - -w "STATUS=%{http_code}" -H "Authorization: Bearer $tok" -H "x-api-key: $tok" -H "anthropic-version: 2023-06-01" -H "content-type: application/json" --data-binary "@$rh\req4.json" http://127.0.0.1:6026/v1/messages) -join "`n" }
$m4s = if ($m4 -match 'STATUS=(\d+)') { $Matches[1] } else { '000' }
$m4m = if ($m4 -match '(?im)^x-relay-proxy-model:\s*(\S+)') { $Matches[1] } else { '' }
$m4k = if ($m4 -match '(?im)^x-relay-proxy-key:\s*(\S+)') { $Matches[1] } else { 'no-key-header' }
$gl = @(Get-Content 'C:\Users\AnZhi\AppData\Local\Temp\relay-proxy\rehearsal\test.log' -Encoding UTF8)
if ($nightNow) { [IO.File]::WriteAllText("$rh\m4.out", '', (New-Object Text.UTF8Encoding($false))) }   # at night the M4 request was skipped: an empty m4.out, so the M4REAL line can still be printed
"M4REAL status=" + $m4s + " viaModel=" + $m4m + " key=" + $m4k + " body=" + (([IO.File]::ReadAllText("$rh\m4.out", [Text.Encoding]::UTF8)) -replace "\s+", " ").Substring(0, [Math]::Min(90, (([IO.File]::ReadAllText("$rh\m4.out", [Text.Encoding]::UTF8)) -replace "\s+", " ").Length))
$m4l = @($gl | Where-Object { $_ -match " 503 " -or $_ -match " 200 POST /v1/messages \d+ms \[" -and $_.Length -lt 400 }) | Select-Object -Last 4
foreach ($l in $m4l) { "M4LOG " + $l.Substring(0, [Math]::Min(230, $l.Length)) }
"OPEN503 " + $(if ($h -match '"fallbackOpen":(\{[^}]*\})*') { $Matches[0] } else { 'n/a' })
$h = (& curl.exe -s --noproxy "*" -m 5 -u "${u}:${pw}" http://127.0.0.1:6026/__relay_proxy_health) -join ''
"OPEN503 " + $(if ($h -match '"fallbackOpen":(\{.*?"keyPool")') { $Matches[1] } else { 'n/a' })
$rc = (& curl.exe -s --noproxy "*" -m 8 -o "$rh\page.json" -w "%{http_code}" -u "${u}:${pw}" -H "Host: new-api.gaojihealth.cn" "http://127.0.0.1:6026/__relay_proxy_recent?json=1") -join ''
$j2 = [IO.File]::ReadAllText("$rh\page.json", [Text.Encoding]::UTF8)
"REMOTE_OK http=$rc json_len=" + $j2.Length
$o2 = $j2 | ConvertFrom-Json
$x0 = @($o2.recent)[0]
"RECENT build=" + $o2.build + " count=" + @($o2.recent).Count + " max=" + $o2.recentMax + " fields=" + ((@($x0.PSObject.Properties) | ForEach-Object { $_.Name }) -join ',')
"RECENT_ROW " + $(if ($x0) { "$($x0.key)|rg=$($x0.relayGroup)|$($x0.group)|$($x0.model)|$($x0.status)|$($x0.ms)ms|kb=$($x0.kb)|gz=$($x0.gz)|read=$($x0.read)|ttfb=$($x0.ttfb)|tps=$($x0.tps)|gen=$($x0.gen)|tok=$(if ($x0.tokens) { $x0.tokens | ConvertTo-Json -Compress } else { 'null' })" })
"GROUPS " + ((@($o2.groups) | ForEach-Object { "$($_.group)[$($_.note)]:$($_.weight)/$([math]::Round($_.share, 3))[" + ((@($_.keys) | ForEach-Object { $_.label + '=' + $_.state }) -join ' ') + "]" }) -join '  ')
"USAGE hours=" + $o2.usage.hours + " step_min=" + $o2.usage.step_min + " total=" + $o2.usage.total + " failed=" + $o2.usage.failed + " buckets=" + @($o2.usage.buckets).Count + " nonzero=" + @($o2.usage.buckets | Where-Object { $_.n }).Count + " series=" + ((@($o2.usage.series) | ForEach-Object { "$($_.group)=$($_.calls)/peak$($_.peak)" }) -join ' ') + " cost=" + $o2.usage.cost
"QUOTA total=" + $o2.usage.quota.total + " rows=" + @($o2.usage.quota.rows).Count + " hasField=" + ($null -ne $o2.usage.quota) + " sum=" + ((@($o2.usage.quota.rows) | ForEach-Object { $_.calls } | Measure-Object -Sum).Sum) + " rows=" + ((@($o2.usage.quota.rows) | ForEach-Object { "$($_.group)|$($_.key)|$($_.model)|$($_.calls)" }) -join ' ')   # quota errors in the last 24h (group / key / model); usually 0 right after a restart
"COLORS groups=" + ((@($o2.groups) | ForEach-Object { $_.group + ':' + $_.color }) -join ' ') + " distinctKeys=" + @(@($o2.colors.keys.PSObject.Properties) | ForEach-Object { $_.Value } | Sort-Object -Unique).Count + " paletteN=" + @($o2.palettes.keys).Count
$html = (& curl.exe -s --noproxy "*" -m 5 -u "${u}:${pw}" http://127.0.0.1:6026/__relay_proxy_recent) -join "`n"
"HTML len=" + $html.Length + " scripts=" + ([regex]::Matches($html, '<script>')).Count + " noMeta5s=" + (-not $html.Contains('http-equiv="refresh" content="5"')) + " noscript30=" + $html.Contains('<noscript><meta http-equiv="refresh" content="30"></noscript>') + " hasHeadTabsPane=" + ($html.Contains('<div id="head">') -and $html.Contains('<nav id="tabs" class="tabs">') -and $html.Contains('<div id="pane">')) + " hoverCols=" + ([regex]::Matches($html, '<g class="x">')).Count + " tabLinks=" + ([regex]::Matches($html, 'href="\?tab=')).Count + " onUsage=" + $html.Contains('<a class="on" href="?tab=usage">') + " uu=" + $html.Contains('<div class="uu">') + " svg660=" + ([regex]::Matches($html, 'viewBox="0 0 660 290"')).Count + " svgLegendAdjacent=" + ([regex]::Matches($html, '</svg><table class="ut">')).Count + " fit=" + $html.Contains('function fit()') + " noteSpans=" + ([regex]::Matches($html, 'class="nt"')).Count + " nonScalingStroke=" + ([regex]::Matches($html, 'vector-effect:non-scaling-stroke')).Count + " plainKeyLeak=" + ($html.Contains($tok))
"KEYINFO " + ((@($o2.groups | ForEach-Object { $_.keys }) | ForEach-Object { $_.label + '=' + $_.group + '/' + $_.relayGroup + '/' + @($_.models).Count + '/' + [bool]$_.infoAt }) -join ' ')   # pool group / relay group (asked by the proxy after the pool loads) / model count / probed
"QUOTA_HTML block=" + [regex]::IsMatch($html, '</table></section>\s*</div>\s*<section class="q"><h3>') + " items=" + ([regex]::Matches($html, '<div class="qi" tabindex="0"')).Count + " qpop=" + $html.Contains('<div id="qpop" class="qpop" role="dialog" hidden></div>') + " qhJs=" + $html.Contains("pane.style.setProperty('--qh', qh + 'px')") + " chCss=" + $html.Contains('var(--qh,60px)')   # the quota block sits under the two charts
"TOKENS " + ($o2.usage.tokens | ConvertTo-Json -Compress) + " tps=" + $o2.usage.tps + " legendTokCols=" + ([regex]::Matches($html, 'class="n" title=')).Count   # usage.tokens + usage.tps and the titled numeric cells in the legend tables (2026-12-16c: the merged billing-tokens column + tps in the per-model legend)
$aj = (& curl.exe -s --noproxy "*" -m 5 -u "${u}:${pw}" "http://127.0.0.1:6026/__relay_proxy_recent?ajax=1&tab=usage") -join ''
$oaj = $aj | ConvertFrom-Json
"AJAX fields=" + ((@($oaj.PSObject.Properties) | ForEach-Object { $_.Name }) -join ',') + " tab=" + $oaj.tab + " paneHasSvg=" + $oaj.pane.Contains('<svg') + " tabsOnUsage=" + $oaj.tabs.Contains('<a class="on" href="?tab=usage">') + " paneLen=" + $oaj.pane.Length
$hr = (& curl.exe -s --noproxy "*" -m 5 -u "${u}:${pw}" "http://127.0.0.1:6026/__relay_proxy_recent?tab=recent") -join "`n"
"TAB_RECENT rows=" + ([regex]::Matches($hr, 'tr class="r"')).Count + " svg=" + $hr.Contains('<svg') + " onRecent=" + $hr.Contains('<a class="on" href="?tab=recent">') + " rgCol=" + $hr.Contains('>' + [char]0x7EC4 + ' - ' + [char]0x4E2D + [char]0x8F6C + [char]0x5206 + [char]0x7EC4 + '</th>') + " sidCol=" + $hr.Contains('>' + [char]0x4F1A + [char]0x8BDD + [char]0x6458 + [char]0x8981 + '</th>') + " billCol=" + $hr.Contains('>' + [char]0x8BA1 + [char]0x8D39 + ' tokens</th>') + " thCount=" + ([regex]::Matches($hr, '<th[ >]')).Count + " tpsCol=" + $hr.Contains('>' + [char]0x901F + [char]0x7387 + '</th>') + " tpsCells=" + ([regex]::Matches($hr, ' tok/s</span>')).Count + " tokParts=" + ([regex]::Matches($hr, [string][char]0x975E + [char]0x7F13 + [char]0x5B58 + [char]0x8BFB)).Count + " rgCells=" + ([regex]::Matches($hr, 'class="rgc"')).Count + " sizeCols=" + $hr.Contains(('>' + [char]0x8BF7 + [char]0x6C42 + [char]0x5927 + [char]0x5C0F + '</th><th class="n">' + [char]0x9996 + [char]0x5B57 + [char]0x8282 + '</th>'))
$hg = (& curl.exe -s --noproxy "*" -m 5 -u "${u}:${pw}" "http://127.0.0.1:6026/__relay_proxy_recent?tab=groups") -join "`n"
"TAB_GROUPS rows=" + ([regex]::Matches($hg, 'tr class="gr"')).Count + " svg=" + $hg.Contains('<svg') + " onGroups=" + $hg.Contains('<a class="on" href="?tab=groups">') + " notesHeader=" + $hg.Contains(('<th>' + [char]0x7EC4 + ' ' + [char]0xB7 + ' ' + [char]0x5907 + [char]0x6CE8 + '</th>')) + " noteSpans=" + ([regex]::Matches($hg, 'class="nt"')).Count + " badgeTitles=" + ([regex]::Matches($hg, 'title="(rocky|hxj|mse|czc)">')).Count
"LOG " + (@(Get-Content 'C:\Users\AnZhi\AppData\Local\Temp\relay-proxy\rehearsal\test.log' -Encoding UTF8 | Where-Object { $_ -match ' 200 POST ' } | Select-Object -Last 1) -join '')
# FORCE (2026-12-16f): the force-model endpoint on the rehearsal instance. Only harmless requests: a non-JSON body (415) and an unknown session (404) - nothing is changed.
[IO.File]::WriteAllText("$rh\force.json", '{"session":"abcdef012345","model":"glm-5.4"}', (New-Object Text.UTF8Encoding($false)))
$pf1 = (& curl.exe -s --noproxy "*" -m 5 -u "${u}:${pw}" -o NUL -w "%{http_code}" -X POST -H "content-type: text/plain" --data-binary "@$rh\force.json" "http://127.0.0.1:6026/__relay_proxy_recent?force=1") -join ''
$pf2 = (& curl.exe -s --noproxy "*" -m 5 -u "${u}:${pw}" -w "|%{http_code}" -X POST -H "content-type: application/json" --data-binary "@$rh\force.json" "http://127.0.0.1:6026/__relay_proxy_recent?force=1") -join ''
$hs2 = (& curl.exe -s --noproxy "*" -m 5 -u "${u}:${pw}" "http://127.0.0.1:6026/__relay_proxy_recent?ajax=1&tab=sessions") -join ''
$os2 = $hs2 | ConvertFrom-Json
"FORCE plain=" + $pf1 + " unknown=" + $pf2 + " selects=" + ([regex]::Matches($os2.pane, 'class="fm( on)?" data-sid=')).Count + " options=" + ([regex]::Matches($os2.pane, '<option value=')).Count
# PERSIST (2026-12-16d): save -> forced kill (same as stopping the scheduled task) -> start again -> the recent records and the 24h counters must be back.
$sv = (& curl.exe -s --noproxy "*" -m 10 -u "${u}:${pw}" -X POST "http://127.0.0.1:6026/__relay_proxy_recent?save=1") -join ''
"PERSIST save=" + $(if ($sv -match '^\{') { $sv } else { 'n/a' }) + " file=" + $(if (Test-Path "$rh\state.json") { (Get-Item "$rh\state.json").Length.ToString() + ' bytes' } else { 'missing' }) + " tmpLeft=" + (Test-Path "$rh\state.json.tmp")
Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object { $_.CommandLine -match 'rehearsal\\relay-retry-proxy\.mjs' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }
Start-Sleep -Milliseconds 500
Start-Process -FilePath $node -ArgumentList ('"{0}"' -f "$rh\relay-retry-proxy.mjs") -WindowStyle Hidden
Start-Sleep -Seconds 4
$hp = (& curl.exe -s --noproxy "*" -m 5 -u "${u}:${pw}" http://127.0.0.1:6026/__relay_proxy_health) -join ''
"PERSIST after_restart build=" + $(if ($hp -match '"build":"([^"]+)"') { $Matches[1] } else { '?' }) + " persist=" + $(if ($hp -match '"persist":(\{.*?\}|null)') { $Matches[1] } else { 'n/a' })
$rc2 = (& curl.exe -s --noproxy "*" -m 8 -o "$rh\page2.json" -w "%{http_code}" -u "${u}:${pw}" -H "Host: new-api.gaojihealth.cn" "http://127.0.0.1:6026/__relay_proxy_recent?json=1") -join ''
$o3 = [IO.File]::ReadAllText("$rh\page2.json", [Text.Encoding]::UTF8) | ConvertFrom-Json
"PERSIST recent before=" + @($o2.recent).Count + " after=" + @($o3.recent).Count + " usage.total before=" + $o2.usage.total + " after=" + $o3.usage.total + " sameRecords=" + ((@($o2.recent | ForEach-Object { "$($_.at)|$($_.status)|$($_.ms)" }) -join ';') -eq (@($o3.recent | ForEach-Object { "$($_.at)|$($_.status)|$($_.ms)" }) -join ';')) + " jsonPersist=" + ($o3.persist | ConvertTo-Json -Compress)
# NIGHT / SETTINGS / NOTE (2026-12-16h): the settings endpoint of the rehearsal instance - still the one the PERSIST block restarted above (it runs on a COPY of the live
# config - the live config file is never touched). The instance is stopped after this block (before the directory is removed).
# 1) settings GET = what the dialog shows (no key, no password hash in it). 2) an invalid save is refused and the file stays byte-for-byte the same. 3) a valid save is
# written to the rehearsal copy and takes effect at once (refresh interval 12 s; the night rule switched on in a window around "now"). 4) with the night rule on, a request
# that would go to New API goes to OpenCode instead (model deepseek-v4.1-flash, OpenCode's key); a credential that is not in the pool -> 503; GET /v1/models -> 503.
# 5) notes: an unknown session -> 404.
$cfgHash0 = (Get-FileHash "$rh\relay-proxy.config.json" -Algorithm SHA256).Hash
$st = (& curl.exe -s --noproxy "*" -m 5 -u "${u}:${pw}" "http://127.0.0.1:6026/__relay_proxy_recent?settings=1") -join ''
$os = $st | ConvertFrom-Json
"SETTINGS fields=" + ((@($os.PSObject.Properties) | ForEach-Object { $_.Name }) -join ',') + " refreshS=" + $os.refreshS + " night=" + ($os.night | ConvertTo-Json -Compress) + " session=" + ($os.session | ConvertTo-Json -Compress) + " pool=" + ($os.pool | ConvertTo-Json -Compress) + " groups=" + ((@($os.groups) | ForEach-Object { $_.group + ':' + $_.weight + '/' + $_.keys }) -join ' ') + " routingKeys=" + ((@($os.routing.PSObject.Properties) | ForEach-Object { $_.Name }) -join ',') + " restartNeeded=" + $os.restartNeeded + " cli=" + @($os.cli).Count + " groupsHtmlRows=" + ([regex]::Matches([string]$os.groupsHtml, 'class="gw"')).Count + " keyLeak=" + ($st.Contains($tok)) + " hashLeak=" + ([bool]$c.recent_page_pass_sha256 -and $st.Contains($c.recent_page_pass_sha256)) + " poolPathLeak=" + ($st.Contains('keys.json'))
[IO.File]::WriteAllText("$rh\bad.json", '{"refreshS":2}', (New-Object Text.UTF8Encoding($false)))
$nb = (& curl.exe -s --noproxy "*" -m 5 -u "${u}:${pw}" -w "|%{http_code}" -X POST -H "content-type: application/json" --data-binary "@$rh\bad.json" "http://127.0.0.1:6026/__relay_proxy_recent?settings=1") -join ''
"SETTINGS_BAD " + $nb + " fileUnchanged=" + ((Get-FileHash "$rh\relay-proxy.config.json" -Algorithm SHA256).Hash -eq $cfgHash0)
$nf = (Get-Date).AddMinutes(-10).ToString('HH:mm'); $nt = (Get-Date).AddMinutes(10).ToString('HH:mm')
[IO.File]::WriteAllText("$rh\ok.json", ('{"refreshS":12,"night":{"enabled":true,"from":"' + $nf + '","to":"' + $nt + '"}}'), (New-Object Text.UTF8Encoding($false)))
$ok = (& curl.exe -s --noproxy "*" -m 5 -u "${u}:${pw}" -w "|%{http_code}" -X POST -H "content-type: application/json" --data-binary "@$rh\ok.json" "http://127.0.0.1:6026/__relay_proxy_recent?settings=1") -join ''
$hn = (& curl.exe -s --noproxy "*" -m 5 -u "${u}:${pw}" http://127.0.0.1:6026/__relay_proxy_health) -join ''
$hp = (& curl.exe -s --noproxy "*" -m 5 -u "${u}:${pw}" "http://127.0.0.1:6026/__relay_proxy_recent") -join ''
"SETTINGS_OK " + $ok + " fileChanged=" + ((Get-FileHash "$rh\relay-proxy.config.json" -Algorithm SHA256).Hash -ne $cfgHash0) + " tmpLeft=" + (Test-Path "$rh\.syncthing.relay-proxy.config.json.tmp") + " health=" + $(if ($hn -match '"night":\{[^}]*\}') { $Matches[0] } else { 'n/a' }) + " refreshS=" + $(if ($hn -match '"refreshS":(\d+)') { $Matches[1] } else { '?' }) + " title=" + ($hp.Contains('<title>relay-dashboard')) + " gear=" + ($hp.Contains('id="gear"')) + " dialog=" + ($hp.Contains('<dialog id="dlg"')) + " oldLabel=" + ($hp.Contains([string][char]0x65E7 + [char]0x6570 + [char]0x636E))
# 2026-12-16h: real OpenCode Go returns 400 MissingSessionID without a session hint (x-opencode-session or x-claude-code-session-id); real Claude Code clients always send x-claude-code-session-id, so this night re-route check sends it too
$nr = (& curl.exe -s --noproxy "*" -m 90 -o NUL -D - -w "STATUS=%{http_code}" -H "Authorization: Bearer $tok" -H "x-api-key: $tok" -H "anthropic-version: 2023-06-01" -H "content-type: application/json" -H "x-claude-code-session-id: 00000000-0000-4000-8000-00000000a17e" --data-binary "@$rh\req.json" http://127.0.0.1:6026/v1/messages) -join "`n"
"NIGHT glm status=" + $(if ($nr -match 'STATUS=(\d+)') { $Matches[1] } else { '000' }) + " upstream=" + $(if ($nr -match '(?im)^x-relay-proxy-upstream:\s*(\S+)') { $Matches[1] } else { '-' }) + " model=" + $(if ($nr -match '(?im)^x-relay-proxy-model:\s*(\S+)') { $Matches[1] } else { '-' }) + " key=" + $(if ($nr -match '(?im)^x-relay-proxy-key:\s*(\S+)') { $Matches[1] } else { '-' })
$r503 = (& curl.exe -s --noproxy "*" -m 20 -o NUL -w "%{http_code}" -H "Authorization: Bearer not-a-pool-key-000000" -H "content-type: application/json" --data-binary "@$rh\req.json" http://127.0.0.1:6026/v1/messages) -join ''
$m503 = (& curl.exe -s --noproxy "*" -m 20 -o NUL -w "%{http_code}" -H "Authorization: Bearer $tok" http://127.0.0.1:6026/v1/models) -join ''
"NIGHT stranger=" + $r503 + " models=" + $m503
[IO.File]::WriteAllText("$rh\note.json", '{"session":"abcdef012345","note":"x"}', (New-Object Text.UTF8Encoding($false)))
$nt2 = (& curl.exe -s --noproxy "*" -m 5 -u "${u}:${pw}" -w "|%{http_code}" -X POST -H "content-type: application/json" --data-binary "@$rh\note.json" "http://127.0.0.1:6026/__relay_proxy_recent?note=1") -join ''
"NOTE unknown=" + $nt2
Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object { $_.CommandLine -match 'rehearsal\\relay-retry-proxy\.mjs' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }
Start-Sleep -Milliseconds 500
Remove-Item $rh -Recurse -Force -ErrorAction SilentlyContinue
"REHEARSAL_DIR_LEFT " + (Test-Path $rh)
"DONE"
