# Install-RelayProxyTask.ps1 - scheduled task "relay-retry-proxy": at startup, as SYSTEM, run relay-retry-proxy.bat
# (the bat loops and restarts node when it exits with an error). Same pattern as the frp task installer
# (D:\home\.envKeys\frp\AnZhi-PC\Install-FrpTask.ps1), but without any prompt so it is safe to run over SSH.
# Usage: powershell -NoProfile -ExecutionPolicy Bypass -File Install-RelayProxyTask.ps1 [-Action Add|Query|Start|Stop|Restart|Delete]
#   Add     register (or re-register) the task and start it now        Query   show task, process and health
#   Start / Stop / Restart   manage the running task                   Delete  unregister the task (and stop it)
# The task sits in the relay path: public entrance https://rh.1gh.net (frps https vhost -> tunnel -> nginx 8443) -> this proxy 127.0.0.1:6016 -> new-api.
# If this task is stopped, that entrance returns errors for every client.
param(
    [Parameter(Mandatory = $false)]
    [ValidateSet("Add", "Query", "Start", "Stop", "Restart", "Delete")]
    [string]$Action = "Add"
)

$ErrorActionPreference = "Stop"
$Root = Split-Path -Parent $PSCommandPath
$TaskName = "relay-retry-proxy"
$BatPath = Join-Path $Root "relay-retry-proxy.bat"
$ConfigPath = Join-Path $Root "relay-proxy.config.json"
$Port = 6016
if (Test-Path $ConfigPath) {
    try { $Port = [int]((Get-Content $ConfigPath -Raw | ConvertFrom-Json).port) } catch { }
}

function Test-Admin {
    $id = [Security.Principal.WindowsIdentity]::GetCurrent()
    return ([Security.Principal.WindowsPrincipal]$id).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
}
function Get-ProxyProcesses {
    Get-CimInstance Win32_Process | Where-Object {
        ($_.Name -eq "node.exe" -and $_.CommandLine -match "relay-retry-proxy\.mjs") -or
        ($_.Name -eq "cmd.exe" -and $_.CommandLine -match "relay-retry-proxy\.bat")
    }
}
function Stop-ProxyProcesses {
    Get-ProxyProcesses | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
}
function Get-AdminAuth {
    # 2026-12-17a: every admin endpoint needs Basic Auth (no localhost exemption). The credential file sits next to keys.json
    # (key_pool_file's folder\recent-page-password.txt, same file the deploy templates use); without it no -u is sent.
    try {
        $c = Get-Content $ConfigPath -Raw | ConvertFrom-Json
        $kd = Split-Path -Parent ([string]$c.key_pool_file)
        if (-not $kd) { return "" }
        $credFile = Join-Path $kd "recent-page-password.txt"
        if (-not (Test-Path $credFile)) { return "" }
        $cred = @(Get-Content $credFile)
        $pw = ($cred[3] -replace '^[^A-Za-z0-9]+', '').Trim()
        $u = [string]$c.recent_page_user
        if ($u -and $pw) { return "${u}:${pw}" }
    } catch { }
    return ""
}
function Get-ProxyHealth {
    # curl.exe: bypasses any system proxy, available on every Windows 10/11 box.
    # Windows PowerShell 5.1 turns native stderr into error records, so relax EAP for this call.
    # Credentials go through a temporary curl -K config file (curl 8.0.1 ignores -K - stdin on Windows).
    $ErrorActionPreference = 'Continue'
    $auth = Get-AdminAuth
    if (-not $auth) {
        $out = & curl.exe -s --noproxy "*" -m 3 "http://127.0.0.1:$Port/__relay_proxy_health" 2>$null
        return ($out -join "")
    }
    $cfg = [IO.Path]::GetTempFileName()
    try {
        [IO.File]::WriteAllText($cfg, "user = `"$auth`"`n", [Text.UTF8Encoding]::new($false))
        $out = & curl.exe -s --noproxy "*" -m 3 -K $cfg "http://127.0.0.1:$Port/__relay_proxy_health" 2>$null
        return ($out -join "")
    } finally {
        Remove-Item $cfg -Force -ErrorAction SilentlyContinue
    }
}
function Show-Proxy {
    $task = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
    if ($null -eq $task) {
        Write-Host "task not found: $TaskName"
    } else {
        $info = Get-ScheduledTaskInfo -TaskName $TaskName
        Write-Host ("task    : {0}  state={1}  lastRun={2}  lastResult={3}" -f $TaskName, $task.State, $info.LastRunTime, $info.LastTaskResult)
        Write-Host ("action  : {0} {1}" -f $task.Actions.Execute, $task.Actions.Arguments)
        Write-Host ("principal: {0}  trigger: AtStartup delay={1}" -f $task.Principal.UserId, $task.Triggers[0].Delay)
    }
    $procs = @(Get-ProxyProcesses)
    Write-Host ("process : {0} running" -f $procs.Count)
    $health = Get-ProxyHealth
    if ($health) { Write-Host ("health  : {0}" -f $health) } else { Write-Host "health  : NOT responding (the relay entrance is DOWN without it)" }
}
function Register-ProxyTask {
    if (-not (Test-Path $BatPath)) { Write-Error "not found: $BatPath"; exit 1 }
    $actionObj = New-ScheduledTaskAction -Execute "cmd.exe" -Argument "/c `"$BatPath`"" -WorkingDirectory $Root
    $trigger = New-ScheduledTaskTrigger -AtStartup
    $trigger.Delay = "PT25S"
    $principal = New-ScheduledTaskPrincipal -UserId "SYSTEM" -LogonType ServiceAccount -RunLevel Highest
    $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable `
        -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) -MultipleInstances IgnoreNew
    $settings.RunOnlyIfNetworkAvailable = $false
    $settings.DisallowStartIfOnBatteries = $false
    Register-ScheduledTask -TaskName $TaskName -Action $actionObj -Trigger $trigger -Principal $principal -Settings $settings `
        -Description "relay-retry-proxy: model fallback + 403 retry in front of new-api, behind public entrance https://rh.1gh.net." -Force | Out-Null
    Write-Host "OK task: $TaskName (AtStartup + 25s, SYSTEM, restart on failure)"
}

if (-not (Test-Admin)) { Write-Error "run as administrator"; exit 1 }

switch ($Action) {
    "Add" {
        Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
        Start-Sleep -Seconds 1
        Stop-ProxyProcesses
        Start-Sleep -Seconds 1
        Register-ProxyTask
        Start-ScheduledTask -TaskName $TaskName
        Start-Sleep -Seconds 3
        Show-Proxy
    }
    "Query" { Show-Proxy }
    "Start" { Start-ScheduledTask -TaskName $TaskName; Start-Sleep -Seconds 3; Show-Proxy }
    "Stop" { Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue; Start-Sleep -Seconds 1; Stop-ProxyProcesses; Write-Host "stopped: $TaskName (relay-hub entrance https://rh.1gh.net is DOWN until it is started again)" }
    "Restart" {
        Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
        Start-Sleep -Seconds 1
        Stop-ProxyProcesses
        Start-Sleep -Seconds 1
        Start-ScheduledTask -TaskName $TaskName
        Start-Sleep -Seconds 3
        Show-Proxy
    }
    "Delete" {
        Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
        Start-Sleep -Seconds 1
        Stop-ProxyProcesses
        Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false -ErrorAction SilentlyContinue
        Write-Host "deleted: $TaskName"
    }
}
