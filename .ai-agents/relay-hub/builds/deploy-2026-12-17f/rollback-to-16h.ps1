param([switch]$Confirm)
# rollback-to-16h.ps1 - put the previous build (2026-12-16h, single file) back after the 2026-12-17f release. Lives next to the backups taken before the switch.
# Without -Confirm it only shows what it would do. With -Confirm: Stop -> the new build's files aside (rolled-back\) -> previous entry back
# (relay-retry-proxy.mjs.old, or the backup copy if that is gone) -> the previous build's state file back (the v1 copy taken at switch time;
# what the new build wrote is kept as state.v2-before-rollback-*.json) -> Start -> health check. The config file is not touched: the previous
# build ran with the current config for 25 minutes before the switch (hot-reloaded it without complaints).
# Use: powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File D:\relay-dashboard\backup-20261218-pre17f\rollback-to-16h.ps1 [-Confirm]
[Console]::OutputEncoding = [Text.Encoding]::UTF8
$ProgressPreference = 'SilentlyContinue'
$ErrorActionPreference = 'Stop'
$d = 'D:\relay-dashboard'; $bk = "$d\backup-20261218-pre17f"; $kd = 'D:\home\.envKeys\relay-retry'; $oldBuild = '2026-12-16h'; $oldHash = '3098FC571539B415'
$c = Get-Content "$d\relay-proxy.config.json" -Raw -Encoding UTF8 | ConvertFrom-Json; $pf = [string]$c.persist_file
$cred = @(Get-Content "$kd\recent-page-password.txt" -Encoding UTF8); $pw = ($cred[3] -replace '^[^A-Za-z0-9]+', '').Trim(); $u = [string]$c.recent_page_user
function Get-Hl { $x = (& curl.exe -s --noproxy "*" -m 3 -u "${u}:${pw}" "http://127.0.0.1:$([int]$c.port)/__relay_proxy_health") -join ''; return $x }
function Get-Build($x) { if ($x -match '"build":"([^"]+)"') { return $Matches[1] } else { return 'unreachable' } }
function Hash16($p) { if (Test-Path $p) { return (Get-FileHash $p -Algorithm SHA256).Hash.Substring(0, 16) } else { return 'MISSING' } }
function Fail($m) { "ABORTED: $m - nothing was changed"; exit 0 }
$live = Get-Build (Get-Hl)
"TIME $(Get-Date -Format 'yyyy-MM-dd HH:mm:ss') live build=$live liveHash=$(Hash16 "$d\relay-retry-proxy.mjs") oldHash=$(Hash16 "$d\relay-retry-proxy.mjs.old") backupHash=$(Hash16 "$bk\relay-retry-proxy.mjs") stateCopy=$(Hash16 "$bk\relay-proxy-state.v1.json")"
if ($live -eq $oldBuild -and (Hash16 "$d\relay-retry-proxy.mjs") -eq $oldHash) { "nothing to do: $oldBuild is already live"; exit 0 }
if ((Hash16 "$d\relay-retry-proxy.mjs.old") -ne $oldHash -and (Hash16 "$bk\relay-retry-proxy.mjs") -ne $oldHash) { Fail 'neither relay-retry-proxy.mjs.old nor the backup holds the previous build' }
if ($pf -and -not (Test-Path "$bk\relay-proxy-state.v1.json")) { Fail 'the v1 state copy from the switch is missing' }
if (-not $Confirm) { "DRY RUN: would Stop, move the new build's files to $bk\rolled-back, put $oldBuild back, restore the v1 state copy, Start. Run again with -Confirm to do it."; exit 0 }
$aside = Join-Path $bk 'rolled-back'; $stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
try {
  & powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$d\Install-RelayProxyTask.ps1" -Action Stop 2>&1 | ForEach-Object { "RB-STOP: " + ([string]$_).Substring(0, [Math]::Min(140, ([string]$_).Length)) }
  New-Item -ItemType Directory -Force $aside | Out-Null
  if (Test-Path "$d\relay-retry-proxy.mjs") { Move-Item "$d\relay-retry-proxy.mjs" (Join-Path $aside ("relay-retry-proxy.$stamp.mjs")) -Force }
  if (Test-Path "$d\manifest.json") { Move-Item "$d\manifest.json" (Join-Path $aside ("manifest.$stamp.json")) -Force }
  if (Test-Path "$d\core") { Move-Item "$d\core" (Join-Path $aside ("core.$stamp")) -Force }
  if (Test-Path "$d\relay-retry-proxy.mjs.old") { Move-Item "$d\relay-retry-proxy.mjs.old" "$d\relay-retry-proxy.mjs" -Force } else { Copy-Item "$bk\relay-retry-proxy.mjs" "$d\relay-retry-proxy.mjs" }
  if ((Hash16 "$d\relay-retry-proxy.mjs") -ne $oldHash) { throw 'the previous entry is not in place after the swap' }
  if ($pf) { if (Test-Path $pf) { Move-Item $pf (Join-Path $bk ("state.v2-before-rollback-$stamp.json")) -Force }; Copy-Item "$bk\relay-proxy-state.v1.json" $pf }
  "RB-FILES liveHash=$(Hash16 "$d\relay-retry-proxy.mjs") core=" + (Test-Path "$d\core") + " oldLeft=" + (Test-Path "$d\relay-retry-proxy.mjs.old") + " state=" + $(if ($pf -and (Test-Path $pf)) { (Get-Item $pf).Length.ToString() + ' bytes' } else { 'n/a' })
  & powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$d\Install-RelayProxyTask.ps1" -Action Start 2>&1 | ForEach-Object { "RB-START: " + ([string]$_).Substring(0, [Math]::Min(140, ([string]$_).Length)) }
  $rb = ''; $rn = 0; while ($rn -lt 10) { $rb = Get-Hl; if ((Get-Build $rb) -eq $oldBuild) { break }; $rn++; Start-Sleep -Seconds 2 }
  $rbb = Get-Build $rb
  "ROLLBACK build=$rbb polls=$rn persist=" + $(if ($rb -match '"persist":(\{.*?\}|null)') { $Matches[1] } else { 'n/a' })
  if ($rbb -ne $oldBuild) { "ROLLBACK FAILED: $oldBuild is not answering - look at the log and at the scheduled task" }
} catch { "ROLLBACK ERROR: " + $_.Exception.Message + " - the entrance may be down: check D:\relay-dashboard and start the task (Install-RelayProxyTask.ps1 -Action Start)" }
