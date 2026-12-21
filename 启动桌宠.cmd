@echo off
title SecretaryShip Pet
cd /d "%~dp0"

rem ---------------------------------------------------------------------
rem Double-click path: relaunch through launch-hidden.vbs (window style 0)
rem and close this console immediately. Use "--debug" to keep the console:
rem    run this file with --debug to keep the console
rem ---------------------------------------------------------------------
if /i "%~1"=="--run" goto run
if /i "%~1"=="--debug" goto run
if exist "%~dp0launch-hidden.vbs" (
  start "" "%SystemRoot%\System32\wscript.exe" "%~dp0launch-hidden.vbs" "%~f0"
  exit /b 0
)

:run
set "HIDDEN=0"
if /i "%~1"=="--run" set "HIDDEN=1"

rem Clear ELECTRON_RUN_AS_NODE: it makes Electron run as plain Node (no window)
set "ELECTRON_RUN_AS_NODE="

echo.
echo   Starting SecretaryShip desktop pet...
echo   (Use "--debug" if you need to see this console.)
echo.

rem ---------------------------------------------------------------------
rem Hidden mode: the console is invisible, so output has to be logged.
rem
rem 注意：**不要用 >> 在这里重定向**。cmd 打开日志时不允许别的进程同时写，
rem 而上一次隐藏启动的 cmd 往往还没退出（它在等 npm/electron），于是新的启动
rem 会在 echo 这一步直接报 "The process cannot access the file"，随即退出 ——
rem 表现就是"点了没反应、日志里也没有任何记录"（2026-11-16 实测）。
rem 改成把路径交给 node（scripts/start.mjs），由它 appendFileSync 写；
rem 两个进程同时追加同一份日志是允许的。
rem ---------------------------------------------------------------------
if "%HIDDEN%"=="1" set "SECRETARYSHIP_LAUNCH_LOG=%~dp0data\logs\launch-console.log"

call npm run desktop
set CODE=%errorlevel%

if not "%CODE%"=="0" (
  echo.
  echo   Failed to start. Exit code: %CODE%
  echo   Log: data\logs\desktop.log
  echo   Console output: data\logs\launch-console.log
  echo.
  if "%HIDDEN%"=="0" pause
)
