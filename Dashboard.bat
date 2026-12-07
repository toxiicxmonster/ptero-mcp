@echo off
rem ptero-mcp dashboard: double-click to start it and open it in your browser.
rem Close this window (or press Ctrl+C) to stop the dashboard.
title ptero-mcp dashboard
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
  echo Node.js was not found. Install Node 22.18 or newer from https://nodejs.org and try again.
  pause
  exit /b 1
)

if not exist "node_modules\" (
  echo Installing dependencies, first run only...
  call npm install --no-audit --no-fund
  if errorlevel 1 goto failed
)

rem Rebuild so the dashboard always runs the current code.
call npm run build --silent
if errorlevel 1 (
  if exist "dist\src\dashboard-main.js" (
    echo The build failed; starting the last good build instead.
  ) else (
    goto failed
  )
)

node dist\src\dashboard-main.js --open %*
if errorlevel 1 goto failed
exit /b 0

:failed
echo.
echo The dashboard could not start. See the messages above.
pause
exit /b 1
