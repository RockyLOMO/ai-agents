# wrap_remote.ps1 — 把一个 .mjs 脚本包成能在 AnZhi-PC 的远程 PowerShell（stdin 模式，一行一条语句）里执行的一串语句：
#   base64 分成 ≤1000 字符的行写到临时目录 → 还原成文件 → 用 node 跑 → 脚本自己负责删掉自己和 base64 文件。
# 用法: pwsh -File wrap_remote.ps1 <本地 .mjs> <输出 .ps1> [远程文件名]
param([Parameter(Mandatory)][string]$Mjs, [Parameter(Mandatory)][string]$Out, [string]$Name = 'bench_remote.mjs')
$b64 = [Convert]::ToBase64String([IO.File]::ReadAllBytes($Mjs))
$f = "C:\Users\AnZhi\AppData\Local\Temp\relay-proxy\$Name"; $p = "C:\Users\AnZhi\AppData\Local\Temp\relay-proxy\$Name.b64"
$lines = New-Object System.Collections.Generic.List[string]
$lines.Add('[Console]::OutputEncoding = [Text.Encoding]::UTF8')
$lines.Add('$f = ''' + $f + '''')
$lines.Add('$p = ''' + $p + '''')
$lines.Add('[IO.File]::WriteAllText($p, '''')')
for ($i = 0; $i -lt $b64.Length; $i += 1000) { $lines.Add('[IO.File]::AppendAllText($p, ''' + $b64.Substring($i, [Math]::Min(1000, $b64.Length - $i)) + ''')') }
$lines.Add('[IO.File]::WriteAllBytes($f, [Convert]::FromBase64String([IO.File]::ReadAllText($p)))')
$lines.Add('"BYTES " + (Get-Item $f).Length')
$lines.Add('& ''D:\home\.app\scoop\apps\nodejs24\current\node.exe'' $f 2>&1 | ForEach-Object { "BENCH " + $_ }')
[IO.File]::WriteAllText($Out, ($lines -join "`n") + "`n", [Text.UTF8Encoding]::new($false))
"wrapped: $Out  lines=$($lines.Count)  maxLine=$(($lines | ForEach-Object { $_.Length } | Measure-Object -Maximum).Maximum)  nonAscii=$([regex]::Matches(($lines -join ''), '[^\x00-\x7F]').Count)  script=$Mjs"
