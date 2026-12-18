[Console]::OutputEncoding = [Text.Encoding]::UTF8
$ProgressPreference = 'SilentlyContinue'
# c5_mig.ps1 - read-only migration check before the switch: a COPY of the previous build's real state file is loaded by the staged new build
# on another port (6026), so that "does the real v1 state come back" is known before the live switch. The live instance keeps running;
# the only thing it is asked to do is its normal save. The copy's instance is stopped and its folder removed at the end.
$d = 'D:\relay-dashboard'; $kd = 'D:\home\.envKeys\relay-retry'; $tp = 'C:\Users\AnZhi\AppData\Local\Temp\relay-proxy'; $mg = "$tp\migcheck"; $node = 'D:\home\.app\scoop\apps\nodejs24\current\node.exe'
"TIME $(Get-Date -Format 'yyyy-MM-dd HH:mm:ss')"
$c = Get-Content "$d\relay-proxy.config.json" -Raw -Encoding UTF8 | ConvertFrom-Json; $u = [string]$c.recent_page_user
$cred = @(Get-Content "$kd\recent-page-password.txt" -Encoding UTF8); $pw = ($cred[3] -replace '^[^A-Za-z0-9]+', '').Trim()
$h6 = (& curl.exe -s --noproxy "*" -m 4 -u "${u}:${pw}" http://127.0.0.1:6016/__relay_proxy_health) -join ''
$j6 = $h6 | ConvertFrom-Json
"LIVE16H build=$($j6.build) pid=$($j6.pid) inFlight=$($j6.inFlight) recent=$($j6.recent.count) calls=$($j6.usage.calls) failed=$($j6.usage.failed) quotaCalls=$($j6.quota.calls) persist=$($j6.persist | ConvertTo-Json -Compress)"
$s = (& curl.exe -s --noproxy "*" -m 10 -u "${u}:${pw}" -X POST -o NUL -w "%{http_code}" "http://127.0.0.1:6016/__relay_proxy_recent?save=1") -join ''
if ($s -ne '200') { $s = (& curl.exe -s --noproxy "*" -m 10 -o NUL -w "%{http_code}" "http://127.0.0.1:6016/__relay_proxy_recent?save=1") -join '' }
"SAVE http=$s"
$pf = [string]$c.persist_file; $h0 = (Get-FileHash $pf -Algorithm SHA256).Hash.Substring(0, 16)
$st = Get-Content $pf -Raw -Encoding UTF8 | ConvertFrom-Json
"STATE v=$($st.v) build=$($st.build) bytes=$((Get-Item $pf).Length) recent=$(@($st.recent).Count) sessions=$(@($st.sessions).Count) forcedField=$(@($st.sessions | Where-Object { $_.forced }).Count) names=$(($st.PSObject.Properties | ForEach-Object { $_.Name }) -join ',') sha16=$h0"
Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object { $_.CommandLine -match 'migcheck\\relay-retry-proxy\.mjs' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }
if (Test-Path $mg) { Remove-Item $mg -Recurse -Force }
New-Item -ItemType Directory -Force $mg | Out-Null
Copy-Item $pf "$mg\state.json"
# the staged build (.mjs.new + core.new) when there is one - that is how it was used before the switch; after the switch the live files
if (Test-Path "$d\relay-retry-proxy.mjs.new") { Copy-Item "$d\relay-retry-proxy.mjs.new" "$mg\relay-retry-proxy.mjs" } else { Copy-Item "$d\relay-retry-proxy.mjs" "$mg\relay-retry-proxy.mjs" }
if (Test-Path "$d\core.new") { Copy-Item "$d\core.new" "$mg\core" -Recurse } else { Copy-Item "$d\core" "$mg\core" -Recurse }
"STAGED sha16=$((Get-FileHash "$mg\relay-retry-proxy.mjs" -Algorithm SHA256).Hash.Substring(0, 16)) core=$(@(Get-ChildItem "$mg\core" -File -Filter '*.mjs').Count)"
$mv = $c.PSObject.Copy(); $mv.port = 6026
foreach ($kv in @{ log_file = 'C:/Users/AnZhi/AppData/Local/Temp/relay-proxy/migcheck/test.log'; persist_file = 'C:/Users/AnZhi/AppData/Local/Temp/relay-proxy/migcheck/state.json'; night_opencode_enabled = $false }.GetEnumerator()) { $mv | Add-Member -NotePropertyName $kv.Key -NotePropertyValue $kv.Value -Force }
[IO.File]::WriteAllText("$mg\relay-proxy.config.json", ($mv | ConvertTo-Json -Depth 8), (New-Object Text.UTF8Encoding($false)))
try {
  Start-Process -FilePath $node -ArgumentList ('"{0}"' -f "$mg\relay-retry-proxy.mjs") -WindowStyle Hidden
  Start-Sleep -Seconds 5
  $h7 = (& curl.exe -s --noproxy "*" -m 5 -u "${u}:${pw}" http://127.0.0.1:6026/__relay_proxy_health) -join ''
  $j7 = $h7 | ConvertFrom-Json
  "NEW17F build=$($j7.build) inFlight=$($j7.inFlight) queued=$($j7.queued) recent=$($j7.recent.count) calls=$($j7.usage.calls) failed=$($j7.usage.failed) quotaCalls=$($j7.quota.calls) persist=$($j7.persist | ConvertTo-Json -Compress)"
  "NEW17F keypool=" + (@($j7.keyPool.keys | ForEach-Object { "$($_.label):rg=[$($_.relayGroup)] n=$(@($_.models).Count)" }) -join ' ')
  "NEW17F sessionRouting=$($j7.sessionRouting | ConvertTo-Json -Compress) forced=$($j7.forced) sessionsField=" + $(if ($j7.sessions -is [array]) { 'array n=' + @($j7.sessions).Count } else { ([string]($j7.sessions | ConvertTo-Json -Depth 3 -Compress)).Substring(0, [Math]::Min(200, ([string]($j7.sessions | ConvertTo-Json -Depth 3 -Compress)).Length)) })
  $pg = (& curl.exe -s --noproxy "*" -m 8 -u "${u}:${pw}" "http://127.0.0.1:6026/__relay_proxy_recent?json=1") -join ''
  $j8 = $pg | ConvertFrom-Json
  "NEW17F page sessions=" + @($j8.sessions).Count + " forcedSessions=" + @($j8.sessions | Where-Object { $_.forced -or $_.force }).Count + " recent=" + @($j8.recent).Count
  $lg = "$mg\test.log"
  if (Test-Path $lg) { Get-Content $lg -Encoding UTF8 | Select-Object -First 7 | ForEach-Object { "NEW17F LOG " + $_.Substring(0, [Math]::Min(230, $_.Length)) } }
  $sf = Get-Content "$mg\state.json" -Raw -Encoding UTF8 | ConvertFrom-Json
  "NEW17F statefile after start: bytes=$((Get-Item "$mg\state.json").Length) v=$($sf.v) schema=$($sf.schema) build=$($sf.build) recent=$(@($sf.recent).Count)"
} catch { "MIGCHECK ERROR: " + $_.Exception.Message } finally {
  Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object { $_.CommandLine -match 'migcheck\\relay-retry-proxy\.mjs' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }
  Start-Sleep -Milliseconds 500
  Remove-Item $mg -Recurse -Force -ErrorAction SilentlyContinue
}
$h9 = (& curl.exe -s --noproxy "*" -m 4 -u "${u}:${pw}" http://127.0.0.1:6016/__relay_proxy_health) -join ''
$j9 = $h9 | ConvertFrom-Json
"LIVE16H after build=$($j9.build) pid=$($j9.pid) recent=$($j9.recent.count) calls=$($j9.usage.calls) stateSha16=$((Get-FileHash $pf -Algorithm SHA256).Hash.Substring(0, 16)) (before $h0) migDirLeft=$(Test-Path $mg) port6026=" + ((& curl.exe -s --noproxy "*" -m 3 -o NUL -w "%{http_code}" http://127.0.0.1:6026/__relay_proxy_health) -join '') + " liveConfigSha16=$((Get-FileHash "$d\relay-proxy.config.json" -Algorithm SHA256).Hash.Substring(0, 16))"
"DONE"
