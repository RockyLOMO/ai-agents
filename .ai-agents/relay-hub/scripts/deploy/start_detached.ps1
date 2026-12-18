param([string]$Script, [string]$Log, [int]$WaitSeconds = 0, [string]$Dir = 'C:\Users\AnZhi\AppData\Local\Temp\relay-proxy\deploy')
# start_detached.ps1 - run a deploy script on AnZhi-PC in its own hidden PowerShell with stdout / stderr redirected to files (<Log>.out / <Log>.err
# next to the script), so that it does not depend on the SSH session's pipes. 2026-12-18: the whole rehearsal template fed over stdin (-Command -)
# stalled on those pipes after about 100 lines - the remote PowerShell was waiting for input and not a byte came back; the same script run
# this way finished in 30 s. Then optionally wait for it (-WaitSeconds). Every long or state-changing remote script goes through here.
# Use: powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File <this file> -Script rehearsal.ps1 -Log rehearsal -WaitSeconds 300
$ProgressPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [Text.Encoding]::UTF8
$dir = $Dir
$out = Join-Path $dir ($Log + '.out'); $err = Join-Path $dir ($Log + '.err')
if (Test-Path $out) { Remove-Item $out -Force }
if (Test-Path $err) { Remove-Item $err -Force }
$p = Start-Process -FilePath powershell.exe -ArgumentList ('-NoProfile -NonInteractive -ExecutionPolicy Bypass -File ' + (Join-Path $dir $Script)) -WindowStyle Hidden -RedirectStandardOutput $out -RedirectStandardError $err -PassThru
"STARTED pid=$($p.Id) script=$Script at $(Get-Date -Format 'yyyy-MM-dd HH:mm:ss')"
if ($WaitSeconds -gt 0) {
  $done = $p.WaitForExit($WaitSeconds * 1000)
  if ($done) { "EXITED code=$($p.ExitCode) at $(Get-Date -Format 'HH:mm:ss') outBytes=$((Get-Item $out).Length) errBytes=$((Get-Item $err).Length)" } else { "STILL RUNNING after $WaitSeconds s (pid=$($p.Id)) outBytes=$((Get-Item $out).Length) errBytes=$((Get-Item $err).Length)" }
}
