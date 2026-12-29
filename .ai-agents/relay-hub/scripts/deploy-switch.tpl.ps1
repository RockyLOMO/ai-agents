[Console]::OutputEncoding = [Text.Encoding]::UTF8
$d = 'D:\relay-dashboard'
$kd = 'D:\home\.envKeys\relay-retry'
$hs = (Get-FileHash "$d\relay-retry-proxy.mjs.new" -Algorithm SHA256).Hash.Substring(0, 16)
function CheckStage($dir, $want16) {
  $entry = "$dir\relay-retry-proxy.mjs.new"
  if (-not (Test-Path $entry)) { return @($false, 'missing relay-retry-proxy.mjs.new') }
  $h = (Get-FileHash $entry -Algorithm SHA256).Hash
  if ($h.Substring(0, 16) -ne $want16) { return @($false, 'entry hash mismatch') }
  $mfPath = "$dir\manifest.new.json"
  if (-not (Test-Path $mfPath)) {
    if (Test-Path "$dir\core.new") { return @($false, 'core.new without manifest.new.json') }
    return @($true, 'legacy')   # old single-file build (16h or earlier): one file only
  }
  try {
    $mf = Get-Content $mfPath -Raw -Encoding UTF8 | ConvertFrom-Json
    $files = @($mf.files)
    $e = @($files | Where-Object { $_.file -eq 'relay-retry-proxy.mjs' })
    if ($e.Count -ne 1 -or $h -ne ([string]$e[0].sha256).ToUpper() -or (Get-Item $entry).Length -ne [int64]$e[0].bytes) { return @($false, 'manifest entry mismatch') }
    $want = @($files | Where-Object { ([string]$_.file) -like 'core/*' } | ForEach-Object { [IO.Path]::GetFileName([string]$_.file) } | Sort-Object)
    $have = @()
    if (Test-Path "$dir\core.new") { $have = @(Get-ChildItem "$dir\core.new" -File -Filter '*.mjs' | ForEach-Object { $_.Name } | Sort-Object) }
    if (($want -join ',') -ne ($have -join ',')) { return @($false, 'core.new file list mismatch') }
    foreach ($f in $files) {
      $nm = [string]$f.file
      if ($nm -like 'core/*') {
        $p = Join-Path "$dir\core.new" ([IO.Path]::GetFileName($nm))
        if ((Get-Item $p).Length -ne [int64]$f.bytes -or (Get-FileHash $p -Algorithm SHA256).Hash -ne ([string]$f.sha256).ToUpper()) { return @($false, 'manifest hash mismatch ' + $nm) }
      } elseif ($nm -ne 'relay-retry-proxy.mjs') { return @($false, 'unexpected manifest file ' + $nm) }
    }
    return @($true, ([string]$mf.build + ' core=' + $want.Count))
  } catch { return @($false, 'manifest unreadable') }
}

function InFlightText($j, $text) {   # 2026-12-22: inFlight = requests in flight on ALL upstreams (top-level inFlight), then each upstream's own. Before: the first "inFlight" in the JSON, which is the first upstream's
  if ($j -and $j.PSObject.Properties['inFlight']) { $per = @($j.upstreams | Where-Object { $_.PSObject.Properties['inFlight'] } | ForEach-Object { [string]$_.name + ':' + [string]$_.inFlight }) -join ','; if ($per) { return [string]$j.inFlight + ' (' + $per + ')' }; return [string]$j.inFlight }
  if ($text -match '"inFlight":(\d+)') { return $Matches[1] }
  return '?'
}

function Invoke-AdminCurl($pathAndQuery, $usePost, $withAuth) {
  $ca = @('-s', '--noproxy', '*', '-m', '10', '-w', "`n__STATUS__%{http_code}")
  if ($withAuth) { $ca += @('-u', "${u}:${pw}") }
  if ($usePost) { $ca += @('-X', 'POST') }
  $out = (& curl.exe @($ca + "http://127.0.0.1:6016$pathAndQuery")) -join "`n"
  $si = $out.LastIndexOf('__STATUS__'); if ($si -lt 0) { return @('', '0') }
  return @($out.Substring(0, $si).Trim(), $out.Substring($si + 10).Trim())
}

# Pre-stop calls talk to the OLD build: try legacy path first (old builds forward /__dashboard upstream!), fall back to /__dashboard on non-200/non-page JSON.
function Get-PageJson {
  $r = Invoke-AdminCurl '/__relay_proxy_recent?json=1' $false $true
  if ($r[1] -ne '200' -or -not ($r[0] -match '"recent"')) { $r = Invoke-AdminCurl '/__dashboard?json=1' $false $true }
  return $r
}

$chk = CheckStage $d '__SH__'
$ok = [bool]$chk[0]; $why = [string]$chk[1]
"SYNC script=$hs ok=$ok build=$why staged_config_new=$(Test-Path "$d\relay-proxy.config.json.new")"
if (-not $ok) { "FILE NOT IN SYNC - abort"; exit 0 }
$c = Get-Content "$d\relay-proxy.config.json" -Raw -Encoding UTF8 | ConvertFrom-Json
$cred = @(Get-Content "$kd\recent-page-password.txt" -Encoding UTF8)
$pw = ($cred[3] -replace '^[^A-Za-z0-9]+', '').Trim()
$u = [string]$c.recent_page_user
$h = (& curl.exe -s --noproxy "*" -m 3 -u "${u}:${pw}" http://127.0.0.1:6016/__relay_proxy_health) -join ''
$hj = $null; try { $hj = $h | ConvertFrom-Json } catch { $hj = $null }
"LIVE_BEFORE build=" + $(if ($h -match '"build":"([^"]+)"') { $Matches[1] } else { '?' }) + " inFlight=" + (InFlightText $hj $h) + " usage=" + $(if ($h -match '"usage":\{[^}]*\}') { $Matches[0] } else { 'n/a' }) + " keys=" + @(([regex]::Matches($h, '"label":"#\d+') ).Count)
# QUIET (2026-12-22): wait only while the requests that were already in flight are finishing. A recent record whose request STARTED after the wait began
# means clients are still sending, so no quiet moment is coming: 5 s after the first such record, switch (clients retry interrupted requests).
# Cap: 1 min of wall-clock time at most (user decision 2026-12-22; was 1000 polls x 500 ms).
$q = [DateTimeOffset]::UtcNow; $q0 = $q.ToUnixTimeMilliseconds(); if (-not ($q0 -is [long] -or $q0 -is [int])) { $q0 = [long]::MaxValue }; $deadline = $q.Ticks + 600000000; $n = 0; $newAt = 0; $h2 = $h   # $q0 not a number -> no record counts as new (wait until quiet or the cap)
while ([DateTime]::UtcNow.Ticks -lt $deadline -and ($h2 -match '"inFlight":[1-9]') -and ($newAt -eq 0 -or ([DateTime]::UtcNow.Ticks - $newAt) -lt 50000000)) {
  Start-Sleep -Milliseconds 500
  $h2 = (& curl.exe -s --noproxy "*" -m 3 -u "${u}:${pw}" http://127.0.0.1:6016/__relay_proxy_health) -join ''
  $n++
  if ($newAt -eq 0) { $pj = $null; try { $pj = ((Get-PageJson)[0]) | ConvertFrom-Json } catch { $pj = $null }; foreach ($r in @($pj.recent)) { if (([long]$r.at - [long]$r.ms) -gt $q0) { $newAt = [DateTime]::UtcNow.Ticks; break } } }
}

$hj2 = $null; try { $hj2 = $h2 | ConvertFrom-Json } catch { $hj2 = $null }
"QUIET waitedPolls=$n inFlight=" + (InFlightText $hj2 $h2) + $(if ($h2 -match '"inFlight":[1-9]') { $(if ($newAt -ne 0) { '  (clients still sending: switched 5 s after the first request that started during the wait, ~6s, interrupted requests are retried by clients)' } else { '  (still busy after 1 min: switching anyway, ~6s, interrupted requests are retried by clients)' }) } else { '' })
# SAVE (2026-12-17a): state-changing admin actions are POST only, with Basic auth (GET ?save=1 -> 405). Older builds (16d..16h) took GET ?save=1
# from localhost without auth -> fallback keeps the first switch to this build able to save too.
$s = Invoke-AdminCurl '/__dashboard?save=1' $true $true; $sc = $s[1]; $sb = $s[0]
if ($sc -ne '200' -or $sb -notmatch '"ok":true') { $s = Invoke-AdminCurl '/__relay_proxy_recent?save=1' $true $true; $sc = $s[1]; $sb = $s[0] }
if ($sc -ne '200' -or $sb -notmatch '^\{') { $s = Invoke-AdminCurl '/__relay_proxy_recent?save=1' $false $false; $sc = $s[1]; $sb = $s[0] }

"SAVE_BEFORE_STOP http=" + $sc + " " + $(if ($sb -match '^\{') { $sb } else { 'n/a (this build cannot save)' })
# SEED (first switch from a build that cannot save): its ?json=1 page JSON (with the admin credentials) is written as a seed instead.
if ($sc -ne '200' -or $sb -notmatch '"ok":true') { $pf = (Get-Content "$d\relay-proxy.config.json" -Raw -Encoding UTF8 | ConvertFrom-Json).persist_file; if ($pf -and -not (Test-Path $pf)) { New-Item -ItemType Directory -Force (Split-Path $pf) | Out-Null; $pj = (Get-PageJson)[0]; [IO.File]::WriteAllText($pf, $pj, [Text.UTF8Encoding]::new($false)); "SEED old build cannot save: its page JSON was written to the state file as a seed (" + $(if (Test-Path $pf) { (Get-Item $pf).Length.ToString() + ' bytes' } else { 'FAILED' }) + ") -> " + $pf } else { "SEED skipped: persist_file is not in the live config, or the state file already exists" } }
$sw = [Diagnostics.Stopwatch]::StartNew()
& powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$d\Install-RelayProxyTask.ps1" -Action Stop 2>&1 | ForEach-Object { "STOP: " + ([string]$_).Substring(0, [Math]::Min(140, ([string]$_).Length)) }
# swap: keep the old entry and core as .old (rollback = copy them back and start the task); move the staged build into place
if (Test-Path "$d\relay-retry-proxy.mjs") { Move-Item "$d\relay-retry-proxy.mjs" "$d\relay-retry-proxy.mjs.old" -Force }
if (Test-Path "$d\core") { if (Test-Path "$d\core.old") { Remove-Item "$d\core.old" -Recurse -Force }; Move-Item "$d\core" "$d\core.old" -Force }
Move-Item "$d\relay-retry-proxy.mjs.new" "$d\relay-retry-proxy.mjs" -Force
if (Test-Path "$d\core.new") { Move-Item "$d\core.new" "$d\core" -Force }
if (Test-Path "$d\manifest.new.json") { Move-Item "$d\manifest.new.json" "$d\manifest.json" -Force }
"MOVED staging script left: " + (Test-Path "$d\relay-retry-proxy.mjs.new") + " coreLeft: " + (Test-Path "$d\core.new") + "  live hash=" + (Get-FileHash "$d\relay-retry-proxy.mjs" -Algorithm SHA256).Hash.Substring(0, 16) + " liveCore=" + (Test-Path "$d\core")
& powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$d\Install-RelayProxyTask.ps1" -Action Start 2>&1 | ForEach-Object { "START: " + ([string]$_).Substring(0, [Math]::Min(160, ([string]$_).Length)) }
"switch took ~$([math]::Round($sw.Elapsed.TotalSeconds)) s (incl. 3s settle)"
$h3 = (& curl.exe -s --noproxy "*" -m 3 -u "${u}:${pw}" http://127.0.0.1:6016/__relay_proxy_health) -join ''
"LIVE_AFTER build=" + $(if ($h3 -match '"build":"([^"]+)"') { $Matches[1] } else { '?' }) + " usage=" + $(if ($h3 -match '"usage":\{[^}]*\}') { $Matches[0] } else { 'n/a' }) + " keys=" + @(([regex]::Matches($h3, '"label":"#\d+') ).Count) + " pid=" + $(if ($h3 -match '"pid":(\d+)') { $Matches[1] } else { '?' }) + " persist=" + $(if ($h3 -match '"persist":(\{.*?\}|null)') { $Matches[1] } else { 'n/a' }) + " recent=" + $(if ($h3 -match '"recent":\{[^}]*\}') { $Matches[0] } else { 'n/a' }) + " keyPick=" + $(if ($h3 -match '"keyPool":\{.*?"pick":"([a-z-]+)","holdSeconds":(\d+)') { $Matches[1] + '/' + $Matches[2] + 's' } else { 'n/a' }) + " sticky=" + $(if ($h3 -match '"sticky":(\{\}|\{.*?\}\})') { $Matches[1] } else { 'n/a' }) + " forced=" + $(if ($h3 -match '"forced":(\d+)') { $Matches[1] } else { '?' }) + " night=" + $(if ($h3 -match '"night":\{[^}]*\}') { $Matches[0] } else { 'n/a' }) + " refreshS=" + $(if ($h3 -match '"refreshS":(\d+)') { $Matches[1] } else { '?' }) + " policy=" + $(if ($h3 -match '"policy":"([a-z]+)"') { $Matches[1] } else { '?' })   # 2026-12-17a: policy = cross-model switch policy; night now has graceSeconds + policy
$r = (& curl.exe -s --noproxy "*" -m 5 -u "${u}:${pw}" -o NUL -w "%{http_code} %{content_type}" http://127.0.0.1:6016/__dashboard) -join ''
if (-not ($r -match '^200 ')) { $r = (& curl.exe -s --noproxy "*" -m 5 -u "${u}:${pw}" -o NUL -w "%{http_code} %{content_type}" http://127.0.0.1:6016/__relay_proxy_recent) -join '' }
"LOCAL_PAGE " + $r
"DONE"
