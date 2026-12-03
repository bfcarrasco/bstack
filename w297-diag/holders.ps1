param([string]$file)
. (Join-Path $PSScriptRoot 'rm.ps1')
[W297Rm]::Holders($file)
