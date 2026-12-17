param(
    [Parameter(Mandatory=$true)][AllowEmptyString()][string]$Cmd,
    [switch]$Long,
    [int]$Timeout = 0,
    [string]$RunId,
    [switch]$Haiku,
    [switch]$NoHaiku,
    [string]$Gates,
    [switch]$Full
)
$ErrorActionPreference = 'Stop'
# Base64 avoids Windows PowerShell 5.1 native-argument quoting corruption.
$encoded = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($Cmd))
$runnerArgs = @((Join-Path $PSScriptRoot 'workflow.py'), 'run', '--shell', 'powershell', "--cmd-b64=$encoded")
if ($Long) { $runnerArgs += '--long' }
if ($Timeout -ne 0) { $runnerArgs += @('--timeout', "$Timeout") }
if ($RunId) { $runnerArgs += @('--run-id', $RunId) }
if ($Haiku) { $runnerArgs += '--haiku' }
if ($NoHaiku) { $runnerArgs += '--no-haiku' }
if ($Gates) { $runnerArgs += @('--gates', $Gates) }
if ($Full) { $runnerArgs += '--full' }
if (Get-Command py -ErrorAction SilentlyContinue) { & py -3 @runnerArgs }
elseif (Get-Command python -ErrorAction SilentlyContinue) { & python @runnerArgs }
elseif (Get-Command python3 -ErrorAction SilentlyContinue) { & python3 @runnerArgs }
else { Write-Error 'Python 3.9+ is required'; exit 125 }
exit $LASTEXITCODE
