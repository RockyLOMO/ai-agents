@echo off
setlocal EnableExtensions
title relay-retry-proxy
cd /d "%~dp0"

REM Relay entrance guard: https://rh.1gh.net -> frps https vhost -> tunnel -> nginx 127.0.0.1:8443 (TLS) -> this proxy (127.0.0.1:6016) -> new-api.
REM Started by the scheduled task "relay-retry-proxy" (SYSTEM, at startup, see Install-RelayProxyTask.ps1).
REM Loops: if node exits with an error it is restarted after 5s. node exits 0 only when another instance already owns the
REM port, in that case stop looping instead of fighting it.

set "NODE=D:\home\.app\scoop\apps\nodejs24\current\node.exe"
if not exist "%NODE%" set "NODE=node"

:loop
echo [%date% %time%] launching relay-retry-proxy ...
"%NODE%" "%~dp0relay-retry-proxy.mjs"
set "EC=%ERRORLEVEL%"
echo [%date% %time%] relay-retry-proxy exited, code=%EC%
if "%EC%"=="0" exit /b 0
echo restart in 5s ...
timeout /t 5 /nobreak >nul
goto loop
