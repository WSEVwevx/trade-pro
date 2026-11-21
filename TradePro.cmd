@echo off
rem Trade Pro launcher: builds the app on first run, starts the gateway, opens the browser.
title Trade Pro gateway
cd /d "%~dp0"
set "NODE=C:\Program Files\nodejs\node.exe"
if not exist "%NODE%" set "NODE=node"
if not exist "node_modules" (
  echo Installing dependencies...
  call "C:\Program Files\nodejs\npm.cmd" install || goto :fail
)
if not exist "dist\index.html" (
  echo Building Trade Pro...
  "%NODE%" node_modules\vite\bin\vite.js build || goto :fail
)
start "" /b cmd /c "timeout /t 3 >nul & start "" http://localhost:8787"
echo Trade Pro is running at http://localhost:8787  -  close this window to stop it.
"%NODE%" node_modules\tsx\dist\cli.mjs server\index.ts
goto :eof
:fail
echo Setup failed. See the messages above.
pause
