# ---- pre-block (2026-12-18, first multi-file switch; added by gen_switch.mjs right before Stop, not part of deploy-switch.tpl.ps1) ----
# definitions; a copy of the previous build's state file as it is right after SAVE_BEFORE_STOP (the new build rewrites it in its own format);
# and checks that the live state is still what was handed over. Any problem -> SWITCH_END aborted before anything is stopped.
$wantBuild = '__WANT__'; $oldBuild = '__OLD__'; $oldHash = '__OLDHASH__'; $bk = '__BK__'; $tag = 'failed'; $pf = [string]$c.persist_file
function Get-Hl { $x = (& curl.exe -s --noproxy "*" -m 3 -u "${u}:${pw}" http://127.0.0.1:6016/__relay_proxy_health) -join ''; return $x }
function Get-Build($x) { if ($x -match '"build":"([^"]+)"') { return $Matches[1] } else { return 'unreachable' } }
if ($pf -and (Test-Path $pf)) { Copy-Item $pf (Join-Path $bk 'relay-proxy-state.v1.json') -Force; "STATE_BACKUP " + $pf + " -> " + (Join-Path $bk 'relay-proxy-state.v1.json') + " bytes=" + (Get-Item $pf).Length }
$pre = @(); $lb = Get-Build $h2
if ($lb -ne $oldBuild) { $pre += 'live build is ' + $lb + ', expected ' + $oldBuild }
$lh = (Get-FileHash "$d\relay-retry-proxy.mjs" -Algorithm SHA256).Hash; if ($lh.Substring(0, 16) -ne $oldHash) { $pre += 'live entry hash is ' + $lh.Substring(0, 16) + ', expected ' + $oldHash }
foreach ($b in @('relay-retry-proxy.mjs', 'relay-proxy.config.json')) { if (-not (Test-Path (Join-Path $bk $b))) { $pre += 'backup missing: ' + $b } }
if (Test-Path "$d\relay-retry-proxy.mjs.old") { $pre += 'relay-retry-proxy.mjs.old already exists' }
if ($oldBuild -match '^2026-12-16') {
  if (Test-Path "$d\core") { $pre += 'a core directory is live next to what should be a single-file build' }
} else {
  if (-not (Test-Path "$d\core")) { $pre += 'missing live core directory' }
  if (Test-Path "$d\core.old") { $pre += 'core.old already exists' }
  foreach ($b in @('core', 'manifest.json')) { if (-not (Test-Path (Join-Path $bk $b))) { $pre += 'backup missing: ' + $b } }
}

"PRECHECK liveBuild=$lb liveHash=$($lh.Substring(0, 16)) problems=" + $(if ($pre.Count) { $pre -join '; ' } else { 'none' })
if ($pre.Count -gt 0) { "SWITCH_END aborted"; exit 0 }
