param(
    [switch]$NoBrowser
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
Set-Location -LiteralPath $root

$configDir = Join-Path $root 'config'
$toolsDir = Join-Path $root 'tools'
New-Item -ItemType Directory -Force -Path $configDir, $toolsDir | Out-Null

$envFile = Join-Path $configDir 'octo.env'
$envExample = Join-Path $configDir 'octo.env.example'
if (-not (Test-Path -LiteralPath $envFile) -and (Test-Path -LiteralPath $envExample)) {
    Copy-Item -LiteralPath $envExample -Destination $envFile
}

if (-not $env:ASPNETCORE_URLS) { $env:ASPNETCORE_URLS = 'http://0.0.0.0:5274' }
if (-not $env:OCTO_SETTINGS_PATH) { $env:OCTO_SETTINGS_PATH = Join-Path $configDir 'settings.json' }
if (-not $env:OCTO_WWWROOT) { $env:OCTO_WWWROOT = Join-Path $root 'wwwroot' }
if (-not $env:OCTO_ASSETS) { $env:OCTO_ASSETS = Join-Path $root 'Assets' }
$env:PATH = "$toolsDir;$root;$env:PATH"

if (Test-Path -LiteralPath $envFile) {
    foreach ($line in Get-Content -LiteralPath $envFile -Encoding UTF8) {
        $text = $line.Trim()
        if (-not $text -or $text.StartsWith('#')) { continue }
        $index = $text.IndexOf('=')
        if ($index -lt 1) { continue }
        $key = $text.Substring(0, $index).Trim()
        $value = $text.Substring($index + 1).Trim()
        [Environment]::SetEnvironmentVariable($key, $value, 'Process')
    }
}

if (-not $env:Library__DownloadPath) { $env:Library__DownloadPath = Join-Path $root 'music' }
New-Item -ItemType Directory -Force -Path $env:Library__DownloadPath | Out-Null

$exe = Join-Path $root 'octo.exe'
if (-not (Test-Path -LiteralPath $exe)) {
    Write-Host '找不到 octo.exe，请在解压出的 Soulcold 文件夹里运行 start.cmd。'
    exit 1
}

Write-Host ''
Write-Host '正在启动 Soulcold……'
Write-Host '  管理台：http://127.0.0.1:5274/admin'
Write-Host '  播放器：http://127.0.0.1:5274/player/'
Write-Host ("  音乐目录：" + $env:Library__DownloadPath)
Write-Host '  关闭这个窗口（或按 Ctrl+C）就会停止服务。'
Write-Host ''

if (-not $NoBrowser) {
    Start-Process -FilePath 'powershell.exe' -WindowStyle Hidden -ArgumentList @(
        '-NoProfile', '-Command',
        "Start-Sleep -Seconds 3; Start-Process 'http://127.0.0.1:5274/admin'"
    ) | Out-Null
}

$process = Start-Process -FilePath $exe -WorkingDirectory $root -NoNewWindow -PassThru -Wait
Write-Host ''
Write-Host ("Soulcold 已停止（退出码 " + $process.ExitCode + "）。")
