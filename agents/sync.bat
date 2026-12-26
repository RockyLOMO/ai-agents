@echo off
setlocal EnableExtensions DisableDelayedExpansion
rem This directory is the master. USERPROFILE is the current Windows user's home.
set "ROOT=%~dp0"
set "RULES_ONLY=0"
if /i "%~1"=="--rules-only" set "RULES_ONLY=1"
if not "%~1"=="" if "%RULES_ONLY%"=="0" exit /b 1
if not "%~2"=="" exit /b 1
if not defined USERPROFILE exit /b 1
if not exist "%ROOT%AGENTS.md" exit /b 1
if not exist "%ROOT%AGENTS-zh.md" exit /b 1
if not exist "%ROOT%codex.md" exit /b 1
if not exist "%ROOT%claude.md" exit /b 1
if not exist "%ROOT%gemini.md" exit /b 1
if not exist "%ROOT%sync-rules.ps1" exit /b 1
if "%RULES_ONLY%"=="0" (
    if not exist "%ROOT%skills\" exit /b 1
    if not exist "%ROOT%sync-skills.ps1" exit /b 1
)

set "FAILED=0"
rem The user .agents directory receives rules and skills only.
call :sync ".agents\AGENTS.md" ".agents\skills"
call :rule "AGENTS-zh.md" ".agents\AGENTS-zh.md"
if errorlevel 1 set "FAILED=1"
call :sync ".claude\CLAUDE.md" ".claude\skills" "claude.md"
call :sync ".gemini\GEMINI.md" ".gemini\config\skills" "gemini.md"
call :sync ".grok\AGENTS.md" ".grok\skills"
call :sync ".codex\AGENTS.md" ".codex\skills" "codex.md"
call :sync ".trae-cn\user_rules\AGENTS.md" ".trae-cn\skills"
call :sync ".workbuddy\rules\AGENTS.md" ".workbuddy\skills"
call :sync ".workbuddy-ai\rules\AGENTS.md" ".workbuddy-ai\skills"
exit /b %FAILED%

:sync
if "%~3"=="" (
    call :rule "AGENTS.md" "%~1"
) else (
    powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "%ROOT%sync-rules.ps1" "%~1" "%~3"
)
if errorlevel 1 goto failed
if "%RULES_ONLY%"=="1" (
    echo Synced %~1
    exit /b 0
)
rem Only Claude Code may retain extra user skills.
powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "%ROOT%sync-skills.ps1" "%~2"
if errorlevel 1 goto failed
echo Synced %~1 and %~2
exit /b 0

:rule
set "RULE=%USERPROFILE%\%~2"
for %%F in ("%RULE%") do if not exist "%%~dpF" mkdir "%%~dpF"
if not exist "%RULE%" goto copyRule
fc.exe /b "%ROOT%%~1" "%RULE%" >nul
if not errorlevel 1 exit /b 0
:copyRule
copy /b /y "%ROOT%%~1" "%RULE%" >nul
exit /b %errorlevel%

:failed
echo Failed to sync %~1 or %~2 >&2
set "FAILED=1"
exit /b 1
