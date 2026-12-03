param([string]$file, [int]$seconds = 8)
. (Join-Path $PSScriptRoot 'rm.ps1')
$sw = [Diagnostics.Stopwatch]::StartNew()
$last = ''
while ($sw.Elapsed.TotalSeconds -lt $seconds) {
  if (Test-Path $file) {
    $h = [W297Rm]::Holders($file)
    if ($h -ne $last) { "  +$($sw.ElapsedMilliseconds)ms holders: $h"; $last = $h }
  }
  Start-Sleep -Milliseconds 50
}
