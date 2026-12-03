param([string]$file, [int]$seconds = 60)
. (Join-Path $PSScriptRoot 'rm.ps1')
$sw = [Diagnostics.Stopwatch]::StartNew()
$since = @{}
while ($sw.Elapsed.TotalSeconds -lt $seconds) {
  $now = @{}
  foreach ($h in ([W297Rm]::Holders($file) -split ', ')) { if ($h -and $h -notmatch 'Node\.js|^none$') { $now[$h] = 1 } }
  foreach ($h in $now.Keys) { if (-not $since.ContainsKey($h)) { $since[$h] = $sw.ElapsedMilliseconds; "  +$($sw.ElapsedMilliseconds)ms opened by $h" } }
  foreach ($h in @($since.Keys)) { if (-not $now.ContainsKey($h)) { "  +$($sw.ElapsedMilliseconds)ms closed by $h after $($sw.ElapsedMilliseconds - $since[$h])ms"; $since.Remove($h) } }
  Start-Sleep -Milliseconds 20
}
"  watched $seconds s of $file"
