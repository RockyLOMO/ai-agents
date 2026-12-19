# ---- guard (2026-12-18, first multi-file switch; appended by gen_switch.mjs after DONE, not part of deploy-switch.tpl.ps1) ----
# The template has no rollback of its own. This block waits for the new build and checks it is really there (health build, JSON, counters not
# negative, admin page answers, live entry = staged hash, 8 core files, no staging files left). Otherwise it puts the previous build back
# in this same script: Stop -> keep the failed files as *.failed -> previous entry / core back -> original config and state copy back -> Start.
# The session that starts the switch may itself depend on this proxy, so it must never depend on a follow-up command for the rollback.
$g = ''; $gn = 0
while ($gn -lt 10) { $g = Get-Hl; if ((Get-Build $g) -eq $wantBuild) { break }; $gn++; Start-Sleep -Seconds 2 }
$gb = Get-Build $g; $gj = $null; try { $gj = $g | ConvertFrom-Json } catch { $gj = $null }
$why = @()
if ($gb -ne $wantBuild) { $why += 'health build=' + $gb }
if ($null -eq $gj) { $why += 'health is not JSON' } else { foreach ($f in @('inFlight', 'queued')) { $v = $gj.PSObject.Properties[$f]; if ($v -and [int]$v.Value -lt 0) { $why += $f + ' is negative' } } }
if (-not ($r -match '^200 ')) { $why += 'local admin page http=' + $r }
$lh2 = (Get-FileHash "$d\relay-retry-proxy.mjs" -Algorithm SHA256).Hash; if ($lh2.Substring(0, 16) -ne $hs) { $why += 'live entry hash ' + $lh2.Substring(0, 16) + ' is not the staged ' + $hs }
$cn = 0; if (Test-Path "$d\core") { $cn = @(Get-ChildItem "$d\core" -File -Filter '*.mjs').Count }
$wantCn = 0; if (Test-Path "$d\manifest.json") { try { $mfG = Get-Content "$d\manifest.json" -Raw -Encoding UTF8 | ConvertFrom-Json; $wantCn = @($mfG.files | Where-Object { ([string]$_.file) -like 'core/*' }).Count } catch { $wantCn = -1 } }
if ($wantCn -gt 0 -and $cn -ne $wantCn) { $why += 'live core has ' + $cn + ' files (manifest expects ' + $wantCn + ')' } elseif ($wantCn -lt 0) { $why += 'live manifest unreadable' }
if ((Test-Path "$d\relay-retry-proxy.mjs.new") -or (Test-Path "$d\core.new") -or (Test-Path "$d\manifest.new.json")) { $why += 'staging files left behind' }
"GUARD polls=$gn build=$gb inFlight=" + $(if ($gj) { $gj.inFlight } else { '?' }) + " queued=" + $(if ($gj) { $gj.queued } else { '?' }) + " liveHash=$($lh2.Substring(0, 16)) coreFiles=$cn problems=" + $(if ($why.Count) { $why -join '; ' } else { 'none' }) + " persist=" + $(if ($g -match '"persist":(\{.*?\}|null)') { $Matches[1] } else { 'n/a' })
if ($why.Count -eq 0) { "GUARD ok: $wantBuild is up"; "SWITCH_END ok"; exit 0 }
"GUARD FAILED -> rolling back to $oldBuild"
try {
  & powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$d\Install-RelayProxyTask.ps1" -Action Stop 2>&1 | ForEach-Object { "RB-STOP: " + ([string]$_).Substring(0, [Math]::Min(140, ([string]$_).Length)) }
  $lg = [string]$c.log_file; if ($lg -and (Test-Path $lg)) { Get-Content $lg -Tail 12 -Encoding UTF8 | ForEach-Object { "RB-LOG " + $_.Substring(0, [Math]::Min(240, $_.Length)) } }
  # one statement per file on purpose: in PowerShell the comma binds tighter than +, so @('a', 'b' + $tag) is NOT a pair (sandbox run 2026-12-18 caught exactly that)
  if (Test-Path "$d\relay-retry-proxy.mjs") { Move-Item "$d\relay-retry-proxy.mjs" "$d\relay-retry-proxy.mjs.$tag" -Force }
  if (Test-Path "$d\manifest.json") { Move-Item "$d\manifest.json" "$d\manifest.$tag.json" -Force }
  if (Test-Path "$d\relay-retry-proxy.mjs.new") { Move-Item "$d\relay-retry-proxy.mjs.new" "$d\relay-retry-proxy.mjs.new.$tag" -Force }
  if (Test-Path "$d\manifest.new.json") { Move-Item "$d\manifest.new.json" "$d\manifest.new.$tag.json" -Force }
  if (Test-Path "$d\core.new") { if (Test-Path "$d\core.new.$tag") { Remove-Item "$d\core.new.$tag" -Recurse -Force }; Move-Item "$d\core.new" "$d\core.new.$tag" -Force }
  if (Test-Path "$d\core") { if (Test-Path "$d\core.$tag") { Remove-Item "$d\core.$tag" -Recurse -Force }; Move-Item "$d\core" "$d\core.$tag" -Force }
  if (Test-Path "$d\relay-retry-proxy.mjs.old") { if (Test-Path "$d\relay-retry-proxy.mjs") { Remove-Item "$d\relay-retry-proxy.mjs" -Force }; Move-Item "$d\relay-retry-proxy.mjs.old" "$d\relay-retry-proxy.mjs" -Force } elseif (-not (Test-Path "$d\relay-retry-proxy.mjs")) { Copy-Item (Join-Path $bk 'relay-retry-proxy.mjs') "$d\relay-retry-proxy.mjs" }
  if (Test-Path "$d\core.old") { Move-Item "$d\core.old" "$d\core" -Force } elseif (Test-Path (Join-Path $bk 'core')) { Copy-Item (Join-Path $bk 'core') "$d\core" -Recurse -Force }
  if (Test-Path (Join-Path $bk 'manifest.json')) { Copy-Item (Join-Path $bk 'manifest.json') "$d\manifest.json" -Force }
  if (Test-Path (Join-Path $bk 'relay-proxy.config.json')) { Copy-Item (Join-Path $bk 'relay-proxy.config.json') "$d\relay-proxy.config.json" -Force }
  if ($pf) { if (Test-Path $pf) { Move-Item $pf ($pf + '.' + $tag) -Force }; if (Test-Path (Join-Path $bk 'relay-proxy-state.v1.json')) { Copy-Item (Join-Path $bk 'relay-proxy-state.v1.json') $pf } }
  "RB-FILES liveHash=" + $(if (Test-Path "$d\relay-retry-proxy.mjs") { (Get-FileHash "$d\relay-retry-proxy.mjs" -Algorithm SHA256).Hash.Substring(0, 16) } else { 'MISSING' }) + " core=" + (Test-Path "$d\core") + " oldLeft=" + (Test-Path "$d\relay-retry-proxy.mjs.old") + " state=" + $(if ($pf -and (Test-Path $pf)) { (Get-Item $pf).Length.ToString() + ' bytes' } else { 'missing' })
  & powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$d\Install-RelayProxyTask.ps1" -Action Start 2>&1 | ForEach-Object { "RB-START: " + ([string]$_).Substring(0, [Math]::Min(140, ([string]$_).Length)) }
  $rb = ''; $rn = 0; while ($rn -lt 10) { $rb = Get-Hl; if ((Get-Build $rb) -eq $oldBuild) { break }; $rn++; Start-Sleep -Seconds 2 }
  $rbb = Get-Build $rb
  "ROLLBACK build=$rbb polls=$rn persist=" + $(if ($rb -match '"persist":(\{.*?\}|null)') { $Matches[1] } else { 'n/a' })
  if ($rbb -eq $oldBuild) { "SWITCH_END rolledback" } else { "SWITCH_END rollback-failed: $oldBuild is not answering either - manual action needed (the previous entry / config / state copy are in $bk)" }
} catch { "ROLLBACK ERROR: " + $_.Exception.Message; "SWITCH_END rollback-failed" }

