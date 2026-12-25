# deploy_anzhi.ps1 - 自动化部署本地 relay-hub 构建到 AnZhi-PC (D:\relay-dashboard) 并验证。
# 用法示例：
#   pwsh -NoLogo -NoProfile -File .\deploy_anzhi.ps1                      # 完整部署（暂存 -> 备份 -> 彩排 -> 切换 -> 同步辅助文件 -> 在线验收）
#   pwsh -NoLogo -NoProfile -File .\deploy_anzhi.ps1 -OpenGroupDZero     # 同上，切换确认新版本上线后再将 keys.json 里的 d 组权重设为 0 放开
#   pwsh -NoLogo -NoProfile -File .\deploy_anzhi.ps1 -Action Status      # 只读巡检线上版本 / 哈希 / 健康检查
#   pwsh -NoLogo -NoProfile -File .\deploy_anzhi.ps1 -Action Verify      # 仅跑 verify_page.mjs + test_live.mjs
# 说明：
# - 全程通过 Git OpenSSH (StrictHostKeyChecking + known_hosts_anzhi) 与 start_detached.ps1 (-File 后台落盘日志) 执行，不触发 SSH stdin 管道卡死。
# - SSH 路线（2026-12-22 更新）：AnZhi-PC 的 SSH 自 2026-12-21 起走 FRP STCP（见 D:\home\.envKeys\ssh\readme.md），默认用本机 frpc 的入口 AnZhi@127.0.0.1:2203；
#   海外的 f-li.cn:5913 是同一个 sshd、同一把主机密钥（-SshTarget AnZhi@f-li.cn -SshPort 5913，线路会抖）。原来的 cloud.f-li.cn:6014 已停（Connection refused）。
# - 不包含或打印任何 API Key 或管理口令；凭据由远端脚本运行时从 D:\home\.envKeys\relay-retry\ 读取，验证脚本在本机读取同一文件路径。
param(
    [ValidateSet('Deploy', 'Status', 'Stage', 'Rehearsal', 'Switch', 'PostSync', 'Verify')]
    [string]$Action = 'Deploy',
    [string]$BackupTag = '',
    [string]$SshTarget = 'AnZhi@127.0.0.1',
    [string]$SshPort = '2203',
    [string]$SshKey = 'D:/home/.envKeys/ssh/AnZhi-PC/id_ed25519',
    [switch]$OpenGroupDZero,
    [switch]$SkipRehearsal,
    [switch]$SkipVerify,
    [switch]$Force
)

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)

$deployDir = Split-Path -Parent $PSCommandPath
$scriptsDir = (Resolve-Path (Join-Path $deployDir '..')).Path
$relayHubDir = (Resolve-Path (Join-Path $scriptsDir '../../../relay-hub')).Path
$knownHosts = Join-Path $scriptsDir 'known_hosts_anzhi'
$sshKey = $SshKey
$keysJson = 'D:/home/.envKeys/relay-retry/keys.json'
$remoteHost = $SshTarget
$remotePort = $SshPort
$liveDirWin = 'D:\relay-dashboard'
$liveDirScp = 'D:/relay-dashboard'
$remoteDeployDirWin = 'C:\Users\AnZhi\AppData\Local\Temp\relay-proxy\deploy'
$remoteDeployDirScp = 'C:/Users/AnZhi/AppData/Local/Temp/relay-proxy/deploy'

$sshBin = @('C:\Program Files\Git\usr\bin\ssh.exe', (Get-Command ssh -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Source -ErrorAction SilentlyContinue)) | Where-Object { $_ -and (Test-Path $_) } | Select-Object -First 1
$scpBin = @('C:\Program Files\Git\usr\bin\scp.exe', (Get-Command scp -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Source -ErrorAction SilentlyContinue)) | Where-Object { $_ -and (Test-Path $_) } | Select-Object -First 1
if (-not $sshBin -or -not $scpBin) { throw 'ssh/scp executable not found' }
if (-not (Test-Path $sshKey)) { throw "SSH key missing: $sshKey" }
if (-not (Test-Path $knownHosts)) { throw "known_hosts missing: $knownHosts" }

$dayStamp = Get-Date -Format 'yyyyMMdd'
$tempBase = if ($env:TEMP) { $env:TEMP } elseif ($env:RUNNER_TEMP) { $env:RUNNER_TEMP } else { [IO.Path]::GetTempPath() }
$localWork = Join-Path $tempBase (Join-Path 'ai' (Join-Path $dayStamp "anzhi-deploy-$PID"))
New-Item -ItemType Directory -Force $localWork | Out-Null

function Get-ManifestInfo {
    $json = & node (Join-Path $scriptsDir 'lib/relay-build.mjs') manifestdoc $relayHubDir
    if ($LASTEXITCODE -ne 0) { throw 'failed to generate manifestdoc' }
    $doc = $json | ConvertFrom-Json
    $entry = @($doc.files | Where-Object { $_.file -eq 'relay-retry-proxy.mjs' })[0]
    if (-not $entry) { throw 'manifestdoc missing entry file' }
    return @{
        DocJson = $json
        Build   = [string]$doc.build
        Sha16   = ([string]$entry.sha256).Substring(0, 16).ToUpper()
        Bytes   = [int64]$entry.bytes
        Doc     = $doc
    }
}

$sshCommon = @('-i', $sshKey, '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=25', '-o', 'ServerAliveInterval=15', '-o', 'ServerAliveCountMax=4', '-o', 'StrictHostKeyChecking=yes', '-o', "UserKnownHostsFile=$knownHosts")

function Invoke-AnzhiPs([string]$ScriptText) {
    $bytes = [Text.Encoding]::Unicode.GetBytes($ScriptText)
    $b64 = [Convert]::ToBase64String($bytes)
    $args = $sshCommon + @('-p', $remotePort, $remoteHost, "powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -EncodedCommand $b64")
    $out = & $sshBin @args 2>&1
    $rc = $LASTEXITCODE
    if ($rc -ne 0) { throw ("SSH failed (exit=$rc): " + ($out -join "`n")) }
    return ($out -join "`n")
}

function Copy-ToAnzhi([string]$LocalPath, [string]$RemoteScpPath, [switch]$Recurse) {
    $args = $sshCommon + @('-P', $remotePort)
    if ($Recurse) { $args += '-r' }
    $args += @($LocalPath, "${remoteHost}:${RemoteScpPath}")
    $out = & $scpBin @args 2>&1
    $rc = $LASTEXITCODE
    if ($rc -ne 0) { throw ("SCP upload failed ($LocalPath -> $RemoteScpPath, exit=$rc): " + ($out -join "`n")) }
}

function Copy-FromAnzhi([string]$RemoteScpPath, [string]$LocalPath) {
    $args = $sshCommon + @('-P', $remotePort, "${remoteHost}:${RemoteScpPath}", $LocalPath)
    $out = & $scpBin @args 2>&1
    $rc = $LASTEXITCODE
    if ($rc -ne 0) { throw ("SCP download failed ($RemoteScpPath, exit=$rc): " + ($out -join "`n")) }
}

function Get-RemoteStatus {
    $ps = @'
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.Encoding]::UTF8
$d = 'D:\relay-dashboard'; $kd = 'D:\home\.envKeys\relay-retry'
$c = Get-Content "$d\relay-proxy.config.json" -Raw -Encoding UTF8 | ConvertFrom-Json
$cred = @(Get-Content "$kd\recent-page-password.txt" -Encoding UTF8)
$pw = ($cred[3] -replace '^[^A-Za-z0-9]+', '').Trim()
$u = [string]$c.recent_page_user
$cfgFile = Join-Path $env:TEMP ("curl-anzhi-status-$PID.cfg")
[IO.File]::WriteAllText($cfgFile, "user = `"${u}:${pw}`"`n", [Text.UTF8Encoding]::new($false))
try {
  $h = (& curl.exe -s --noproxy "*" -m 5 -K $cfgFile "http://127.0.0.1:$([int]$c.port)/__relay_proxy_health") -join ''
} finally {
  if (Test-Path $cfgFile) { Remove-Item $cfgFile -Force -ErrorAction SilentlyContinue }
}
$hj = $null; try { $hj = $h | ConvertFrom-Json } catch {}
$entryHash = if (Test-Path "$d\relay-retry-proxy.mjs") { (Get-FileHash "$d\relay-retry-proxy.mjs" -Algorithm SHA256).Hash.Substring(0, 16) } else { 'MISSING' }
$coreCount = if (Test-Path "$d\core") { @(Get-ChildItem "$d\core" -File -Filter '*.mjs').Count } else { 0 }
$obj = [ordered]@{
  reachable   = ($null -ne $hj)
  build       = if ($hj) { [string]$hj.build } else { '?' }
  inFlight    = if ($hj) { [int]$hj.inFlight } else { -1 }
  queued      = if ($hj) { [int]$hj.queued } else { -1 }
  entryHash16 = $entryHash
  coreCount   = $coreCount
  hasManifest = (Test-Path "$d\manifest.json")
  hasOld      = (Test-Path "$d\relay-retry-proxy.mjs.old")
  hasCoreOld  = (Test-Path "$d\core.old")
  hasNew      = ((Test-Path "$d\relay-retry-proxy.mjs.new") -or (Test-Path "$d\core.new") -or (Test-Path "$d\manifest.new.json"))
  keyCount    = if ($hj -and $hj.keyPool -and $hj.keyPool.keys) { @($hj.keyPool.keys).Count } else { 0 }
  groupWeights = if ($hj -and $hj.keyPool) { $hj.keyPool.groupWeights } else { $null }
  nightActive = if ($hj -and $hj.night) { [bool]$hj.night.active } else { $null }
  persistErr  = if ($hj -and $hj.persist) { [string]$hj.persist.error } else { '' }
}
$obj | ConvertTo-Json -Compress -Depth 6
'@
    $raw = Invoke-AnzhiPs $ps
    $line = ($raw -split "`r?`n" | Where-Object { $_.Trim().StartsWith('{') } | Select-Object -Last 1)
    if (-not $line) { throw "Unexpected status output: $raw" }
    return ($line | ConvertFrom-Json)
}

$mf = Get-ManifestInfo
$wantBuild = $mf.Build
$newHash16 = $mf.Sha16

$utf8NoBom = [Text.UTF8Encoding]::new($false)

function Step-Stage {
    Write-Host "=== [Stage] Preparing $wantBuild ($newHash16) ==="
    $stageLocal = Join-Path $localWork 'stage'
    $coreLocal = Join-Path $stageLocal 'core.new'
    New-Item -ItemType Directory -Force $coreLocal | Out-Null

    $entryDst = Join-Path $stageLocal 'relay-retry-proxy.mjs.new'
    Copy-Item (Join-Path $relayHubDir 'relay-retry-proxy.mjs') $entryDst -Force
    foreach ($f in (Get-ChildItem (Join-Path $relayHubDir 'core') -File -Filter '*.mjs' | Sort-Object Name)) {
        Copy-Item $f.FullName (Join-Path $coreLocal $f.Name) -Force
    }
    [IO.File]::WriteAllText((Join-Path $stageLocal 'manifest.new.json'), $mf.DocJson, $utf8NoBom)

    $rehearsalText = ([IO.File]::ReadAllText((Join-Path $scriptsDir 'deploy-rehearsal.tpl.ps1'), [Text.Encoding]::UTF8)).Replace('__SH__', $newHash16)
    [IO.File]::WriteAllText((Join-Path $stageLocal 'rehearsal.ps1'), $rehearsalText, $utf8NoBom)

    $prepRemote = @"
New-Item -ItemType Directory -Force '$remoteDeployDirWin' | Out-Null
foreach (`$p in @('$liveDirWin\relay-retry-proxy.mjs.new', '$liveDirWin\manifest.new.json', '$liveDirWin\core.new')) {
  if (Test-Path `$p) { Remove-Item `$p -Recurse -Force }
}
"@
    [void](Invoke-AnzhiPs $prepRemote)

    Copy-ToAnzhi $entryDst "$liveDirScp/relay-retry-proxy.mjs.new"
    Copy-ToAnzhi $coreLocal "$liveDirScp/core.new" -Recurse
    Copy-ToAnzhi (Join-Path $stageLocal 'manifest.new.json') "$liveDirScp/manifest.new.json"
    Copy-ToAnzhi (Join-Path $deployDir 'start_detached.ps1') "$remoteDeployDirScp/start_detached.ps1"
    Copy-ToAnzhi (Join-Path $stageLocal 'rehearsal.ps1') "$remoteDeployDirScp/rehearsal.ps1"
    Write-Host "Staged entry + core.new ($($mf.Doc.files.Count - 1) modules) + manifest.new.json + rehearsal.ps1"
}

function Step-BackupAndPrep([pscustomobject]$Live, [string]$BkDirWin) {
    $oldBuild = [string]$Live.build
    $oldHash = [string]$Live.entryHash16
    Write-Host "=== [Backup] Saving live $oldBuild ($oldHash) -> $BkDirWin ==="

    $bkRemote = @"
`$ErrorActionPreference = 'Stop'
`$d = '$liveDirWin'; `$bk = '$BkDirWin'
New-Item -ItemType Directory -Force `$bk | Out-Null
foreach (`$f in @('relay-retry-proxy.mjs', 'relay-proxy.config.json', 'Install-RelayProxyTask.ps1', 'README.md', 'relay-retry-proxy.bat', 'manifest.json')) {
  if (Test-Path "`$d\`$f") { Copy-Item "`$d\`$f" "`$bk\`$f" -Force }
}
if (Test-Path "`$d\core") {
  if (Test-Path "`$bk\core") { Remove-Item "`$bk\core" -Recurse -Force }
  Copy-Item "`$d\core" "`$bk\core" -Recurse -Force
}
if (Test-Path "`$d\relay-retry-proxy.mjs.old") { Remove-Item "`$d\relay-retry-proxy.mjs.old" -Force }
if (Test-Path "`$d\core.old") { Remove-Item "`$d\core.old" -Recurse -Force }
"BACKUP_OK dir=`$bk core=`$(Test-Path "`$bk\core") manifest=`$(Test-Path "`$bk\manifest.json")"
"@
    $res = Invoke-AnzhiPs $bkRemote
    Write-Host ($res.Trim())

    # 生成与本次旧版本匹配的手动回滚脚本并传到备份目录
    $rbLocal = Join-Path $localWork "rollback-to-$oldBuild.ps1"
    $tplRb = Join-Path $scriptsDir '../builds/deploy-2026-12-17g/rollback-to-17f.ps1'
    if (Test-Path $tplRb) {
        $rbText = [IO.File]::ReadAllText($tplRb, [Text.Encoding]::UTF8)
        $rbText = $rbText.Replace("`$oldBuild = '2026-12-17f'; `$oldHash = 'ABD2A09637A133AC'", "`$oldBuild = '$oldBuild'; `$oldHash = '$oldHash'")
        [IO.File]::WriteAllText($rbLocal, $rbText, $utf8NoBom)
        $bkScp = $BkDirWin.Replace('\', '/')
        Copy-ToAnzhi $rbLocal "$bkScp/rollback-to-$oldBuild.ps1"
    }
}

function Step-Rehearsal {
    Write-Host "=== [Rehearsal] Running port-6026 rehearsal on AnZhi-PC ==="
    $cmd = "& powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File '$remoteDeployDirWin\start_detached.ps1' -Script rehearsal.ps1 -Log rehearsal -WaitSeconds 300"
    $runOut = Invoke-AnzhiPs $cmd
    Write-Host ($runOut.Trim())
    $rOutLocal = Join-Path $localWork 'rehearsal.out'
    $rErrLocal = Join-Path $localWork 'rehearsal.err'
    Copy-FromAnzhi "$remoteDeployDirScp/rehearsal.out" $rOutLocal
    Copy-FromAnzhi "$remoteDeployDirScp/rehearsal.err" $rErrLocal
    $rOutText = [IO.File]::ReadAllText($rOutLocal, [Text.Encoding]::UTF8)
    $rErrText = [IO.File]::ReadAllText($rErrLocal, [Text.Encoding]::UTF8)
    Write-Host "--- rehearsal.out (summary lines) ---"
    $rOutText -split "`r?`n" | Where-Object { $_ -match '^(SYNC|NODECHECK_EXIT|CFG|NOTES|HEALTH|LOCAL_|REMOTE_|NIGHT_SKIP|CALLS|GZ_|KEYINFO|TOKENS|TAB_|FORCE|PERSIST|SETTINGS|NIGHT |NOTE |REHEARSAL_DIR_LEFT|DONE|FILE NOT)' } | ForEach-Object { Write-Host ('  ' + $_) }
    if ($rErrText.Trim()) { Write-Warning "rehearsal.err:`n$rErrText" }

    $wantCoreN = @($mf.Doc.files | Where-Object { ([string]$_.file) -like 'core/*' }).Count
    if ($rOutText -notmatch "SYNC script=$newHash16 ok=True build=$wantBuild core=$wantCoreN") { throw 'Rehearsal SYNC check failed' }
    if ($rOutText -notmatch "NODECHECK_EXIT=0 core=$wantCoreN coreBad=0") { throw 'Rehearsal NODECHECK failed' }
    if ($rOutText -notmatch '(?m)^REHEARSAL_DIR_LEFT False\s*$' -or $rOutText -notmatch '(?m)^DONE\s*$') { throw 'Rehearsal did not finish cleanly' }
    if ($rOutText -notmatch 'NIGHT glm status=200 upstream=opencode') { throw 'Rehearsal NIGHT routing check failed' }
    if ($rOutText -notmatch 'SETTINGS_OK \{"ok":true,' -or $rOutText -notmatch 'PERSIST after_restart build=' + [regex]::Escape($wantBuild)) { throw 'Rehearsal SETTINGS/PERSIST check failed' }
}

function Step-Switch([pscustomobject]$Live, [string]$BkDirWin) {
    $oldBuild = [string]$Live.build
    $oldHash = [string]$Live.entryHash16
    Write-Host "=== [Switch] $oldBuild ($oldHash) -> $wantBuild ($newHash16) ==="

    $paramsFile = Join-Path $localWork 'switch_params.json'
    $switchFile = Join-Path $localWork 'switch.ps1'
    $paramsObj = [ordered]@{
        sh        = $newHash16
        bk        = $BkDirWin
        wantBuild = $wantBuild
        oldBuild  = $oldBuild
        oldHash   = $oldHash
    }
    [IO.File]::WriteAllText($paramsFile, ($paramsObj | ConvertTo-Json), $utf8NoBom)
    & node (Join-Path $deployDir 'gen_switch.mjs') $scriptsDir $switchFile $paramsFile
    if ($LASTEXITCODE -ne 0) { throw 'gen_switch.mjs failed' }

    Copy-ToAnzhi $switchFile "$remoteDeployDirScp/switch.ps1"
    $cmd = "& powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File '$remoteDeployDirWin\start_detached.ps1' -Script switch.ps1 -Log switch -WaitSeconds 600"
    $swOut = Invoke-AnzhiPs $cmd
    Write-Host ($swOut.Trim())

    $sOutLocal = Join-Path $localWork 'switch.out'
    $sErrLocal = Join-Path $localWork 'switch.err'
    Copy-FromAnzhi "$remoteDeployDirScp/switch.out" $sOutLocal
    Copy-FromAnzhi "$remoteDeployDirScp/switch.err" $sErrLocal
    $sOutText = [IO.File]::ReadAllText($sOutLocal, [Text.Encoding]::UTF8)
    $sErrText = [IO.File]::ReadAllText($sErrLocal, [Text.Encoding]::UTF8)
    Write-Host "--- switch.out ---"
    $sOutText -split "`r?`n" | Where-Object { $_.Trim() } | ForEach-Object { Write-Host ('  ' + $_) }
    if ($sErrText.Trim()) { Write-Warning "switch.err:`n$sErrText" }
    if ($sOutText -notmatch '(?m)^SWITCH_END ok\s*$') { throw 'Switch did not end with SWITCH_END ok' }
}

function Step-PostSync {
    Write-Host "=== [PostSync] Updating Install-RelayProxyTask.ps1 and README.md on AnZhi-PC ==="
    Copy-ToAnzhi (Join-Path $relayHubDir 'Install-RelayProxyTask.ps1') "$liveDirScp/Install-RelayProxyTask.ps1"
    Copy-ToAnzhi (Join-Path $scriptsDir 'classify_go_free.mjs') "$liveDirScp/classify_go_free.mjs"
    Copy-ToAnzhi (Join-Path $relayHubDir 'README.md') "$liveDirScp/README.md"
    $qOut = Invoke-AnzhiPs "& powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File '$liveDirWin\Install-RelayProxyTask.ps1' -Action Query"
    Write-Host ($qOut.Trim())
    if ($qOut -match 'health:\s*unavailable.*401') { throw 'Install-RelayProxyTask Query still printed 401' }
}

function Step-EnableGroupDZero {
    Write-Host "=== [GroupD] Moving group d from disabled_groups to group_weights.d = 0 in $keysJson ==="
    $bak = Join-Path $tempBase (Join-Path 'ai' (Join-Path $dayStamp "keys.json.bak-pre17g-$PID"))
    Copy-Item $keysJson $bak -Force
    $nodeJs = @'
const fs = require('fs');
const file = process.argv[2];
const raw = fs.readFileSync(file, 'utf8');
const j = JSON.parse(raw);
if (j.disabled_groups && j.disabled_groups.d) {
  const dg = j.disabled_groups.d;
  const dKeys = Array.isArray(dg.keys) ? dg.keys : [];
  j.keys = j.keys || [];
  for (const item of dKeys) {
    if (!item || !item.key) continue;
    if (!j.keys.some(x => x.key === item.key)) j.keys.push({ key: item.key, group: 'd' });
  }
  j.group_weights = j.group_weights || {};
  j.group_weights.d = 0;
  if (dg.note && (!j.group_notes || !j.group_notes.d)) {
    j.group_notes = j.group_notes || {};
    j.group_notes.d = dg.note;
  }
  delete j.disabled_groups.d;
  const tmp = file + '.tmp-' + process.pid;
  fs.writeFileSync(tmp, JSON.stringify(j, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, file);
  console.log('UPDATED keys.json: keys=' + j.keys.length + ' weights=' + JSON.stringify(j.group_weights));
} else if (j.group_weights && Object.prototype.hasOwnProperty.call(j.group_weights, 'd')) {
  if (j.group_weights.d !== 0) {
    j.group_weights.d = 0;
    const tmp = file + '.tmp-' + process.pid;
    fs.writeFileSync(tmp, JSON.stringify(j, null, 2) + '\n', 'utf8');
    fs.renameSync(tmp, file);
  }
  console.log('ALREADY_ACTIVE keys=' + (j.keys || []).length + ' weights=' + JSON.stringify(j.group_weights));
} else {
  throw new Error('group d not found in disabled_groups or group_weights');
}
'@
    $jsFile = Join-Path $localWork 'open_group_d.cjs'
    [IO.File]::WriteAllText($jsFile, $nodeJs, $utf8NoBom)
    & node $jsFile $keysJson
    if ($LASTEXITCODE -ne 0) { throw 'Failed to update keys.json' }

    Write-Host "Waiting for Syncthing -> AnZhi-PC key pool reload (keyCount=10, groupWeights.d=0)..."
    $synced = $false
    for ($i = 0; $i -lt 36; $i++) {
        $st = Get-RemoteStatus
        if ($st.keyCount -ge 10 -and $st.groupWeights -and $null -ne $st.groupWeights.PSObject.Properties['d'] -and [int]$st.groupWeights.d -eq 0) {
            Write-Host ("SYNCED keys=" + $st.keyCount + " groupWeights=" + ($st.groupWeights | ConvertTo-Json -Compress))
            $synced = $true
            break
        }
        Start-Sleep -Seconds 5
    }
    if (-not $synced) { throw 'Timed out waiting for Syncthing to reload group d in keys.json on AnZhi-PC' }
}

function Step-Verify {
    Write-Host "=== [Verify] Running verify_page.mjs $wantBuild and test_live.mjs via public entry ==="
    Push-Location $scriptsDir
    try {
        & node './verify_page.mjs' $wantBuild
        $rc1 = $LASTEXITCODE
        & node './test_live.mjs'
        $rc2 = $LASTEXITCODE
        if ($rc1 -ne 0 -or $rc2 -ne 0) { throw "Live verification failed: verify_page=$rc1 test_live=$rc2" }
    } finally {
        Pop-Location
    }
}

$status = Get-RemoteStatus
Write-Host ("Remote live: " + ($status | ConvertTo-Json -Compress))
if ($Action -eq 'Status') { exit 0 }

if ($Action -eq 'Stage') { Step-Stage; exit 0 }
if ($Action -eq 'Rehearsal') { Step-Rehearsal; exit 0 }
if ($Action -eq 'PostSync') { Step-PostSync; if ($OpenGroupDZero) { Step-EnableGroupDZero }; exit 0 }
if ($Action -eq 'Verify') { Step-Verify; exit 0 }

if ($Action -eq 'Switch') {
    if (-not $Force -and $status.build -eq $wantBuild -and $status.entryHash16 -eq $newHash16) {
        throw "Already running $wantBuild ($newHash16). Pass -Force to override."
    }
    if (-not $BackupTag) { $BackupTag = "$dayStamp-pre$($status.build -replace '^2026-12-','')" }
    $bkDir = "$liveDirWin\backup-$BackupTag"
    Step-BackupAndPrep $status $bkDir
    Step-Switch $status $bkDir
    exit 0
}

# Deploy: Stage -> Backup -> Rehearsal -> Switch -> PostSync -> (optional GroupD) -> Verify
if (-not $Force -and $status.build -eq $wantBuild -and $status.entryHash16 -eq $newHash16) {
    Write-Host "AnZhi-PC is already running $wantBuild ($newHash16); running PostSync / GroupD / Verify."
    Step-PostSync
    if ($OpenGroupDZero) { Step-EnableGroupDZero }
    if (-not $SkipVerify) { Step-Verify }
    exit 0
}

Step-Stage
if (-not $BackupTag) { $BackupTag = "$dayStamp-pre$($status.build -replace '^2026-12-','')" }
$bkDir = "$liveDirWin\backup-$BackupTag"
Step-BackupAndPrep $status $bkDir
if (-not $SkipRehearsal) { Step-Rehearsal }
Step-Switch $status $bkDir
Step-PostSync
if ($OpenGroupDZero) { Step-EnableGroupDZero }
if (-not $SkipVerify) { Step-Verify }
Write-Host "DEPLOY DONE: $wantBuild ($newHash16) is live on AnZhi-PC."
