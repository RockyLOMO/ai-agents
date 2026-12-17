[Console]::OutputEncoding = [Text.Encoding]::UTF8
$d = 'D:\relay-dashboard'
$hs = (Get-FileHash "$d\relay-retry-proxy.mjs.new" -Algorithm SHA256).Hash.Substring(0, 16)
"SYNC script=$hs ok=$($hs -eq '__SH__')  staged_config_new=$(Test-Path "$d\relay-proxy.config.json.new")"
if ($hs -ne '__SH__') { "FILE NOT IN SYNC - abort"; exit 0 }
$h = (& curl.exe -s --noproxy "*" -m 3 http://127.0.0.1:6016/__relay_proxy_health) -join ''
"LIVE_BEFORE build=" + $(if ($h -match '"build":"([^"]+)"') { $Matches[1] } else { '?' }) + " inFlight=" + $(if ($h -match '"inFlight":(\d+)') { $Matches[1] } else { '?' }) + " usage=" + $(if ($h -match '"usage":\{[^}]*\}') { $Matches[0] } else { 'n/a' }) + " keys=" + @(([regex]::Matches($h, '"label":"#\d+') ).Count)
$n = 0; $h2 = $h; while ($h2 -match '"inFlight":[1-9]' -and $n -lt 1000) { Start-Sleep -Milliseconds 500; $h2 = (& curl.exe -s --noproxy "*" -m 3 http://127.0.0.1:6016/__relay_proxy_health) -join ''; $n++ }
"QUIET waitedPolls=$n inFlight=" + $(if ($h2 -match '"inFlight":(\d+)') { $Matches[1] } else { '?' }) + $(if ($h2 -match '"inFlight":[1-9]') { '  (still busy after 8 min: switching anyway, ~6s, interrupted requests are retried by clients)' } else { '' })
# SAVE (2026-12-16d): ask the running instance to write its stats to disk right before it is stopped. Stopping the task is a forced kill (no exit hook), so without this
# the stats since the last periodic save would be lost. Older builds answer with the HTML page -> "n/a"; 409 = persistence is off in the live config.
$s = (& curl.exe -s --noproxy "*" -m 10 -w "`n__STATUS__%{http_code}" "http://127.0.0.1:6016/__relay_proxy_recent?save=1") -join "`n"
$si = $s.LastIndexOf('__STATUS__'); $sc = $s.Substring($si + 10).Trim(); $sb = $s.Substring(0, $si).Trim()
"SAVE_BEFORE_STOP http=" + $sc + " " + $(if ($sb -match '^\{') { $sb } else { 'n/a (this build cannot save)' })
# SEED (first switch to 2026-12-16d only): a build older than 16d cannot save, so its page JSON (?json=1) is written to the state file as a seed instead;
# 16d converts it on first start (charts, recent records and quota rows come back; sessions do not). Needs persist_file in the live config; never overwrites an existing state file.
if ($sc -ne '200' -or $sb -notmatch '"ok":true') { $pf = (Get-Content "$d\relay-proxy.config.json" -Raw -Encoding UTF8 | ConvertFrom-Json).persist_file; if ($pf -and -not (Test-Path $pf)) { New-Item -ItemType Directory -Force (Split-Path $pf) | Out-Null; & curl.exe -s --noproxy "*" -m 10 -o $pf "http://127.0.0.1:6016/__relay_proxy_recent?json=1"; "SEED old build cannot save: its page JSON was written to the state file as a seed (" + $(if (Test-Path $pf) { (Get-Item $pf).Length.ToString() + ' bytes' } else { 'FAILED' }) + ") -> " + $pf } else { "SEED skipped: persist_file is not in the live config, or the state file already exists" } }
$sw = [Diagnostics.Stopwatch]::StartNew()
& powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$d\Install-RelayProxyTask.ps1" -Action Stop 2>&1 | ForEach-Object { "STOP: " + ([string]$_).Substring(0, [Math]::Min(140, ([string]$_).Length)) }
Move-Item "$d\relay-retry-proxy.mjs.new" "$d\relay-retry-proxy.mjs" -Force
"MOVED staging script left: " + (Test-Path "$d\relay-retry-proxy.mjs.new") + "  live hash=" + (Get-FileHash "$d\relay-retry-proxy.mjs" -Algorithm SHA256).Hash.Substring(0, 16)
& powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$d\Install-RelayProxyTask.ps1" -Action Start 2>&1 | ForEach-Object { "START: " + ([string]$_).Substring(0, [Math]::Min(160, ([string]$_).Length)) }
"switch took ~$([math]::Round($sw.Elapsed.TotalSeconds)) s (incl. 3s settle)"
$h3 = (& curl.exe -s --noproxy "*" -m 3 http://127.0.0.1:6016/__relay_proxy_health) -join ''
"LIVE_AFTER build=" + $(if ($h3 -match '"build":"([^"]+)"') { $Matches[1] } else { '?' }) + " usage=" + $(if ($h3 -match '"usage":\{[^}]*\}') { $Matches[0] } else { 'n/a' }) + " keys=" + @(([regex]::Matches($h3, '"label":"#\d+') ).Count) + " pid=" + $(if ($h3 -match '"pid":(\d+)') { $Matches[1] } else { '?' }) + " persist=" + $(if ($h3 -match '"persist":(\{.*?\}|null)') { $Matches[1] } else { 'n/a' }) + " recent=" + $(if ($h3 -match '"recent":\{[^}]*\}') { $Matches[0] } else { 'n/a' }) + " keyPick=" + $(if ($h3 -match '"keyPool":\{.*?"pick":"([a-z]+)","holdSeconds":(\d+)') { $Matches[1] + '/' + $Matches[2] + 's' } else { 'n/a' }) + " sticky=" + $(if ($h3 -match '"sticky":(\{\}|\{.*?\}\})') { $Matches[1] } else { 'n/a' }) + " forced=" + $(if ($h3 -match '"forced":(\d+)') { $Matches[1] } else { '?' }) + " night=" + $(if ($h3 -match '"night":\{[^}]*\}') { $Matches[0] } else { 'n/a' }) + " refreshS=" + $(if ($h3 -match '"refreshS":(\d+)') { $Matches[1] } else { '?' })   # 2026-12-16e: the in-group key strategy from the live config (random or sticky + hold seconds); 2026-12-16f: sessions with a forced model
$r = (& curl.exe -s --noproxy "*" -m 5 -o NUL -w "%{http_code} %{content_type}" http://127.0.0.1:6016/__relay_proxy_recent) -join ''
"LOCAL_PAGE " + $r
"DONE"
