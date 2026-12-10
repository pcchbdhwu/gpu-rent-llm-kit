@echo off
setlocal EnableExtensions DisableDelayedExpansion
chcp 65001 >nul
cd /d "%~dp0"
rem Default local port: 8787. All launcher options are validated by Node.
where node.exe >nul 2>&1
if errorlevel 1 goto no_node
node -e "process.exit(Number(process.versions.node.split('.')[0]) >= 22 ? 0 : 1)"
if errorlevel 1 goto no_node
set "AUTODL_BROWSER_MODE=edge"
if not defined AUTODL_EDGE_AUTO_APPROVE set "AUTODL_EDGE_AUTO_APPROVE=1"
if defined AUTODL_CDP_ENDPOINT set "AUTODL_BROWSER_MODE=cdp"
node scripts\start-windows.mjs
set "WATCH_EXIT=%errorlevel%"
if not "%WATCH_EXIT%"=="0" pause
exit /b %WATCH_EXIT%

:no_node
echo AutoDL requires Node.js 22 or newer. Install it from https://nodejs.org/ and reopen this file.
pause
exit /b 1
