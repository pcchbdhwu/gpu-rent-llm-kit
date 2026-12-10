#requires -version 5.1
<#
  AutoDL 监测台 · 便携版启动脚本
  - 全程只连真实 AutoDL：不替你输密码、不保存账号
  - 检查 Node.js >= 22
  - node_modules 缺失时自动 npm ci
  - 检查 Playwright Chromium，缺失时自动安装
  - 启动 node src/server.mjs，并在端口就绪后打开 http://127.0.0.1:<端口>
  - 本文件为 UTF-8 带 BOM + CRLF，保证中文 Windows PowerShell 5.1 不乱码
#>
[CmdletBinding()]
param(
  [int]$Port = 0
)

$ErrorActionPreference = 'Stop'
$Root = $PSScriptRoot
Set-Location -LiteralPath $Root

if ($Port -le 0) {
  if ($env:AUTODL_WATCH_PORT -match '^\d+$') { $Port = [int]$env:AUTODL_WATCH_PORT } else { $Port = 8787 }
}

function Write-Step([string]$Message) { Write-Host $Message -ForegroundColor Cyan }
function Stop-With([string]$Message) {
  Write-Host ''
  Write-Host $Message -ForegroundColor Red
  Read-Host '按回车关闭窗口'
  exit 1
}

Write-Host ''
Write-Host '  AutoDL 监测台 · 便携版' -ForegroundColor White
Write-Host "  程序目录：$Root"
Write-Host "  访问地址：http://127.0.0.1:$Port"
Write-Host '  停止方法：在本窗口按 Ctrl+C'
Write-Host ''

# 1) Node.js 22+
$nodeCommand = Get-Command node -ErrorAction SilentlyContinue
if (-not $nodeCommand) { Stop-With '没有找到 Node.js。请先安装 Node.js 22 或更新版本，再运行本脚本。' }
$nodeVersion = (& $nodeCommand.Source -p "process.versions.node" 2>$null)
if (-not $nodeVersion) { Stop-With '无法读取 Node.js 版本，请重新安装 Node.js 22 或更新版本。' }
$nodeMajor = [int](($nodeVersion.Trim()).Split('.')[0])
if ($nodeMajor -lt 22) { Stop-With "当前 Node.js 版本是 $($nodeVersion.Trim())，需要 22 或更新版本。" }

$npm = Get-Command npm.cmd -ErrorAction SilentlyContinue
if (-not $npm) { $npm = Get-Command npm -ErrorAction SilentlyContinue }
if (-not $npm) { Stop-With '没有找到 npm，请重新安装 Node.js。' }

# 2) 依赖
$playwrightMarker = Join-Path $Root 'node_modules\playwright\package.json'
if (-not (Test-Path -LiteralPath $playwrightMarker)) {
  Write-Step '首次启动：安装依赖，需要 1-3 分钟，只装一次...'
  if (Test-Path -LiteralPath (Join-Path $Root 'package-lock.json')) {
    & $npm.Source ci --no-audit --no-fund
  } else {
    & $npm.Source install --no-audit --no-fund
  }
  if ($LASTEXITCODE -ne 0) { Stop-With '依赖安装失败，请检查网络后重新运行。' }
}

# 3) 仅在明确选用 Playwright Chromium 时安装浏览器组件
if ($env:AUTODL_BROWSER_CHANNEL -eq 'chromium' -and (!$env:AUTODL_BROWSER_MODE -or $env:AUTODL_BROWSER_MODE -eq 'isolated')) {
  & $nodeCommand.Source -e "const {chromium}=require('playwright');process.exit(require('fs').existsSync(chromium.executablePath())?0:1)" 2>$null
  if ($LASTEXITCODE -ne 0) {
    & npx.cmd --yes playwright install chromium
    if ($LASTEXITCODE -ne 0) { Stop-With 'Chromium 安装失败。' }
  }
}

# 4) 启动并在 /api/health 就绪后打开页面
$env:PORT = [string]$Port
$serverEntry = Join-Path $Root 'src\server.mjs'
if (-not (Test-Path -LiteralPath $serverEntry)) { Stop-With "找不到 $serverEntry。请把本脚本放在项目根目录，与 package.json 同级。" }

$opener = @'
for ($i = 0; $i -lt 240; $i++) {
  try {
    $null = Invoke-WebRequest -UseBasicParsing -Uri 'http://127.0.0.1:__PORT__/api/health' -TimeoutSec 2
    Start-Process 'http://127.0.0.1:__PORT__'
    break
  } catch {
    Start-Sleep -Milliseconds 500
  }
}
'@
$opener = $opener.Replace('__PORT__', [string]$Port)
$encoded = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($opener))
Start-Process -FilePath 'powershell.exe' -ArgumentList @('-NoProfile', '-WindowStyle', 'Hidden', '-EncodedCommand', $encoded) -WindowStyle Hidden

& $nodeCommand.Source $serverEntry
Write-Host ''
Write-Host '本地监测已停止。AutoDL 云端实例仍在计费，请到 AutoDL 控制台关机。' -ForegroundColor Yellow
Read-Host '按回车关闭窗口'
