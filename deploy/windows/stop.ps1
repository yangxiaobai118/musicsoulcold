$ErrorActionPreference = 'SilentlyContinue'
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
$exe = Join-Path $root 'octo.exe'
$procs = Get-Process -Name 'octo' | Where-Object { $_.Path -eq $exe }
if (-not $procs) {
    Write-Host '没有正在运行的 Soulcold。'
} else {
    $procs | Stop-Process -Force
    Write-Host 'Soulcold 已停止。'
}
