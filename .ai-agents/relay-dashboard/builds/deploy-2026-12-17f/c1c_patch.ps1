[Console]::OutputEncoding = [Text.Encoding]::UTF8
$ProgressPreference = 'SilentlyContinue'
$ErrorActionPreference = 'Stop'
# c1c: config patch for the 2026-12-17f release (run with -File, NOT via stdin: in stdin mode a throw / terminating error only ends the current line and the script carries on).
# Minimal merge, two things only: the cross-model fallback chain (drop minimax-m4, add glm-5.4 -> kimi-k3) and fallback_error_pattern (+1308).
# Every other line stays byte-for-byte. All checks happen BEFORE anything is written; any problem -> ABORTED, config NOT written.
$d = 'D:\relay-dashboard'; $bk = "$d\backup-20261218-pre17f"; $kd = 'D:\home\.envKeys\relay-retry'; $p = "$d\relay-proxy.config.json"; $tmp = "$d\relay-proxy.config.json.tmp"
$orig = 'E6E4C57BC5B105D3'; $old16h = '3098FC571539B415'
function Fail($m) { "ABORTED: $m - config NOT written"; exit 0 }
function Same($a, $b) { return [string]::Equals([string]$a, [string]$b, [StringComparison]::Ordinal) }
"TIME $(Get-Date -Format 'yyyy-MM-dd HH:mm:ss') mode=File"
if ((Get-FileHash "$d\relay-retry-proxy.mjs" -Algorithm SHA256).Hash.Substring(0, 16) -ne $old16h) { Fail 'live entry is not 16h' }
if (-not (Test-Path $bk)) { Fail 'backup folder missing' }
if ((Get-FileHash "$bk\relay-retry-proxy.mjs" -Algorithm SHA256).Hash.Substring(0, 16) -ne $old16h) { Fail 'backup entry is not 16h' }
if ((Get-FileHash "$bk\relay-proxy.config.json" -Algorithm SHA256).Hash.Substring(0, 16) -ne $orig) { Fail 'backup config is not the original' }
if ((Get-FileHash $p -Algorithm SHA256).Hash.Substring(0, 16) -ne $orig) { Fail 'live config is not the original (changed since the backup)' }
if (Test-Path $tmp) { Fail 'temp file already there' }
$raw = [IO.File]::ReadAllText($p, [Text.Encoding]::UTF8)
if (-not $raw.EndsWith("`n") -or $raw.Contains("`r")) { Fail 'config line endings are not LF as expected' }
$L = $raw.Split([char]10)
$i = [Array]::IndexOf($L, '    "minimax-m4": [')
if ($i -lt 5 -or -not (Same $L[$i - 1] '  "fallbacks": {') -or -not (Same $L[$i + 1] '      "glm-5.4",') -or -not (Same $L[$i + 2] '      "kimi-k3"') -or -not (Same $L[$i + 3] '    ],') -or -not (Same $L[$i + 4] '    "kimi-k3": [')) { Fail 'fallbacks block is not in the expected shape' }
$pre = '  "fallback_error_pattern": "2056|'; $j = -1; $hits = 0
for ($k = 0; $k -lt $L.Count; $k++) { if ($L[$k].StartsWith($pre)) { $j = $k; $hits++ } }
if ($hits -ne 1 -or -not $L[$j].EndsWith('",') -or $j -ne $i + 9) { Fail 'fallback_error_pattern line is not in the expected shape / place' }
$ins = @('    "glm-5.4": [', '      "kimi-k3"', '    ],')
$L2 = @($L[0..($i - 1)]) + $ins + @($L[($i + 4)..($L.Count - 1)])
$j2 = $j - 1
$L2[$j2] = '  "fallback_error_pattern": "2056|1308|' + $L[$j].Substring($pre.Length)
# the new file must be exactly: old lines 0..i-1, the three inserted lines, old lines i+4.. (one of which, the pattern line, has the new prefix)
if ($L2.Count -ne $L.Count - 1) { Fail 'line count is not one less' }
$n = 0; $bad = 0
while ($n -lt $L2.Count) { $o = if ($n -lt $i) { $n } elseif ($n -lt $i + 3) { -1 } else { $n + 1 }; if ($o -ge 0 -and $o -ne $j -and -not (Same $L2[$n] $L[$o])) { $bad++ }; $n++ }
if ($bad -ne 0 -or -not (Same $L2[$i] $ins[0]) -or -not (Same $L2[$i + 1] $ins[1]) -or -not (Same $L2[$i + 2] $ins[2])) { Fail 'the rebuilt text differs from the original somewhere else' }
$t2 = [string]::Join([string][char]10, $L2)
$old = $raw | ConvertFrom-Json
try { $new = $t2 | ConvertFrom-Json } catch { Fail ('the new text is not valid JSON: ' + $_.Exception.Message) }
$diff = @(); $on = @($old.PSObject.Properties | ForEach-Object { $_.Name }); $nn = @($new.PSObject.Properties | ForEach-Object { $_.Name })
if ($on.Count -ne $nn.Count) { Fail 'property count changed' }
foreach ($name in $on) { if (-not (Same ($old.$name | ConvertTo-Json -Depth 10 -Compress) ($new.$name | ConvertTo-Json -Depth 10 -Compress))) { $diff += $name } }
if ($diff.Count -ne 2 -or $diff[0] -ne 'fallbacks' -or $diff[1] -ne 'fallback_error_pattern') { Fail ('unexpected set of changed keys: ' + ($diff -join ',')) }
$fn = @($new.fallbacks.PSObject.Properties | ForEach-Object { $_.Name })
if (($fn -join ',') -ne 'glm-5.4,kimi-k3,MiniMax-M3.1-Flash') { Fail ('unexpected fallback keys: ' + ($fn -join ',')) }
if (-not $new.fallback_error_pattern.StartsWith('2056|1308|')) { Fail 'fallback_error_pattern does not start with 2056|1308|' }
if (([regex]::Matches($raw, '[^\x00-\x7F]')).Count -ne ([regex]::Matches($t2, '[^\x00-\x7F]')).Count) { Fail 'non-ASCII character count changed' }
"CHECKS ok: valid JSON, changed keys = $($diff -join ','), fallbacks = $($new.fallbacks | ConvertTo-Json -Depth 5 -Compress), pattern = $($new.fallback_error_pattern)"
"CHECKS bytes old=$([IO.File]::ReadAllBytes($p).Length) new=$([Text.Encoding]::UTF8.GetByteCount($t2)) lines old=$($L.Count - 1) new=$($L2.Count - 1)"
[IO.File]::WriteAllText($tmp, $t2, (New-Object Text.UTF8Encoding($false)))
if (-not (Same ([IO.File]::ReadAllText($tmp, [Text.Encoding]::UTF8)) $t2)) { Remove-Item $tmp -Force; Fail 'temp file read-back mismatch' }
Move-Item $tmp $p -Force
if (-not (Same ([IO.File]::ReadAllText($p, [Text.Encoding]::UTF8)) $t2)) { Fail 'live config read-back mismatch after the swap' }
"CFG written: new sha16=$((Get-FileHash $p -Algorithm SHA256).Hash.Substring(0, 16)) tmpLeft=$(Test-Path $tmp)"
Start-Sleep -Seconds 4
$c = Get-Content $p -Raw -Encoding UTF8 | ConvertFrom-Json; $u = [string]$c.recent_page_user
$cred = @(Get-Content "$kd\recent-page-password.txt" -Encoding UTF8); $pw = ($cred[3] -replace '^[^A-Za-z0-9]+', '').Trim()
$x = (& curl.exe -s --noproxy "*" -m 5 -u "${u}:${pw}" "http://127.0.0.1:$([int]$c.port)/__relay_proxy_health") -join ''
"HEALTH len=$($x.Length) build=" + $(if ($x -match '"build":"([^"]+)"') { $Matches[1] } else { '?' }) + " inFlight=" + $(if ($x -match '"inFlight":(\d+)') { $Matches[1] } else { '?' }) + " effective fallbacks=" + $(if ($x -match '"fallbacks":(\{.*?\})') { $Matches[1] } else { 'n/a' }) + " fallbackOpen=" + $(if ($x -match '"fallbackOpen":(\{.*?\})') { $Matches[1] } else { 'n/a' })
$lg = [string]$c.log_file
if (Test-Path $lg) { Get-Content $lg -Tail 5 -Encoding UTF8 | ForEach-Object { "LOGTAIL " + $_.Substring(0, [Math]::Min(230, $_.Length)) } }
"DONE"
