param(
    [Parameter(Mandatory)]
    [ValidateSet('.codex\AGENTS.md', '.claude\CLAUDE.md', '.gemini\GEMINI.md')]
    [string]$ClientPath,
    [Parameter(Mandatory)]
    [ValidateSet('codex.md', 'claude.md', 'gemini.md')]
    [string]$Supplement
)
$ErrorActionPreference = 'Stop'
$utf8 = [Text.UTF8Encoding]::new($false, $true)
$common = [IO.File]::ReadAllText((Join-Path $PSScriptRoot 'AGENTS.md'), $utf8)
$extra = [IO.File]::ReadAllText((Join-Path $PSScriptRoot $Supplement), $utf8)
$newline = if ($common.Contains("`r`n")) { "`r`n" } else { "`n" }
$content = $common.TrimEnd("`r`n") + $newline + $newline + $extra.TrimStart("`r`n")
$bytes = $utf8.GetBytes($content)
$target = Join-Path $env:USERPROFILE $ClientPath
if ([IO.File]::Exists($target) -and [Linq.Enumerable]::SequenceEqual([IO.File]::ReadAllBytes($target), $bytes)) {
    exit 0
}
[void][IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($target))
[IO.File]::WriteAllBytes($target, $bytes)
