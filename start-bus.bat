@echo off
title agent-bus daemon
cd /d "D:\projects\agent-bus"

if not exist node_modules (
  echo Installing dependencies...
  call npm install --no-audit --no-fund
  if errorlevel 1 (
    echo.
    echo npm install failed. Fix npm/node and try again.
    pause
    exit /b 1
  )
)

echo Starting agent-bus dashboard: http://127.0.0.1:4789
echo Close this window or press Ctrl+C to stop the daemon.
echo.
node server/index.js

echo.
echo Daemon stopped.
pause
