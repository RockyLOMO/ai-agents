param(
    [Parameter(Mandatory)]
    [ValidatePattern('^\.(agents|claude|gemini\\config|grok|codex|trae-cn|workbuddy|workbuddy-ai)\\skills$')]
    [string]$ClientPath
)
$ErrorActionPreference = 'Stop'
$source = Join-Path $PSScriptRoot 'skills'
$target = Join-Path $env:USERPROFILE $ClientPath
$backup = Join-Path $env:TEMP ("ai\{0:yyyyMMdd}\agents-sync\{1}\{2}" -f (Get-Date), [guid]::NewGuid(), $ClientPath)

function Assert-PlainDirectory([string]$Path) {
    if ((Get-Item -LiteralPath $Path -Force).Attributes -band [IO.FileAttributes]::ReparsePoint) {
        throw "Refusing to replace a linked directory: $Path"
    }
}

# A linked profile could otherwise point back to the master.
$path = $env:USERPROFILE
foreach ($part in $ClientPath.Split('\')) {
    $path = Join-Path $path $part
    if (Test-Path -LiteralPath $path) { Assert-PlainDirectory $path }
}
if ($source -eq $target) { throw 'Source and destination are identical.' }
$master = @(Get-ChildItem -LiteralPath $source -Directory -Force)
if (!$master.Count) { throw 'Empty skills master.' }
foreach ($skill in $master) {
    Assert-PlainDirectory $skill.FullName
    if ($skill.Name -eq '.system' -or !(Test-Path -LiteralPath (Join-Path $skill.FullName 'SKILL.md') -PathType Leaf)) {
        throw "Invalid master skill: $skill"
    }
}
[void][IO.Directory]::CreateDirectory($target)
Add-Type -AssemblyName Microsoft.VisualBasic
function Move-ToArchive([string]$Path) {
    [void][IO.Directory]::CreateDirectory($backup)
    $saved = Join-Path $backup (Split-Path $Path -Leaf)
    [Microsoft.VisualBasic.FileIO.FileSystem]::MoveDirectory($Path, $saved)
    Write-Host "Archived $saved"
}

$sha = [Security.Cryptography.SHA256]::Create()
function Get-SkillManifest([string]$Path, [switch]$MasterCopy) {
    foreach ($item in Get-ChildItem -LiteralPath $Path -Recurse -Force) {
        $relative = $item.FullName.Substring($Path.Length + 1)
        if ($MasterCopy -and $relative -match '(^|\\)(__pycache__|\.git)(\\|$)|\.pyc$') { continue }
        if ($item.PSIsContainer) { "$relative\" }
        else {
            $stream = $item.OpenRead()
            try { "$relative $([Convert]::ToBase64String($sha.ComputeHash($stream)))" }
            finally { $stream.Dispose() }
        }
    }
}

# Matching names are always managed, including Claude Code.
foreach ($skill in $master) {
    $dest = Join-Path $target $skill.Name
    $expected = @(Get-SkillManifest $skill.FullName -MasterCopy)
    if (Test-Path -LiteralPath $dest) {
        Assert-PlainDirectory $dest
        if (Get-ChildItem -LiteralPath $dest -Recurse -Force -Attributes ReparsePoint) {
            throw "Linked content in $dest"
        }
        $actual = @(Get-SkillManifest $dest)
        if (!(Compare-Object $expected $actual -CaseSensitive)) { continue }
    }
    $stage = Join-Path $env:TEMP ("ai\{0:yyyyMMdd}\agents-sync\stage-{1}" -f (Get-Date), [guid]::NewGuid())
    & robocopy.exe $skill.FullName $stage /E /XJ /XD __pycache__ .git /XF *.pyc /R:1 /W:1 /NFL /NDL /NJH /NJS /NP
    if ($LASTEXITCODE -ge 8 -or (Compare-Object $expected @(Get-SkillManifest $stage) -CaseSensitive)) {
        throw "Staging failed for $skill"
    }
    if (Test-Path -LiteralPath $dest) { Move-ToArchive $dest }
    try { [Microsoft.VisualBasic.FileIO.FileSystem]::MoveDirectory($stage, $dest) }
    catch {
        $saved = Join-Path $backup $skill.Name
        if (Test-Path -LiteralPath $saved) {
            [Microsoft.VisualBasic.FileIO.FileSystem]::CopyDirectory($saved, $dest, $true)
        }
        throw
    }
}

# Claude Code alone may have additional user skills.
if ($ClientPath -ne '.claude\skills') {
    foreach ($local in Get-ChildItem -LiteralPath $target -Directory -Force) {
        if ($local.Name -eq '.system' -or $local.Name -in $master.Name) { continue }
        if (!(Test-Path -LiteralPath (Join-Path $local.FullName 'SKILL.md') -PathType Leaf)) { continue }
        Assert-PlainDirectory $local.FullName
        if (Get-ChildItem -LiteralPath $local.FullName -Recurse -Force -Attributes ReparsePoint) {
            throw "Linked content in $local"
        }
        Move-ToArchive $local.FullName
    }
}

# Claude keeps local extras. Archive only an exact old master copy (LF or CRLF).
if ($ClientPath -eq '.claude\skills' -and 'claude-offload' -in $master.Name -and 'agent-quota-saver' -notin $master.Name) {
    $old = Join-Path $target 'agent-quota-saver'
    if (Test-Path -LiteralPath $old -PathType Container) {
        Assert-PlainDirectory $old
        if (Get-ChildItem -LiteralPath $old -Recurse -Force -Attributes ReparsePoint) {
            Write-Warning "Preserved linked skill: $old"
        } else {
            [string[]]$entries = @(Get-SkillManifest $old)
            [Array]::Sort($entries, [StringComparer]::Ordinal)
            $bytes = [Text.Encoding]::UTF8.GetBytes(($entries -join [char]10))
            $digest = [Convert]::ToBase64String($sha.ComputeHash($bytes))
            # Get-SkillManifest for agents/skills/agent-quota-saver at 1e4c8a5.
            if ($digest -cin @('vzP1GFENQkxwMtXUrzG1r5GjuZwRZpiEzi6ezjnO8X0=', '+KYiXBKkV068wQkcEEx9L6dwB2v9QuEk/meSzS3qcEs=')) {
                Move-ToArchive $old
            } else {
                Write-Warning "Preserved non-matching local skill: $old"
            }
        }
    }
}
