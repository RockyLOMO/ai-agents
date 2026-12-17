@echo off
setlocal EnableExtensions EnableDelayedExpansion

rem Source of truth: %USERPROFILE%\.agents
set "SRC_MD=%USERPROFILE%\.agents\AGENTS.md"
set "SRC_SKILLS=%USERPROFILE%\.agents\skills"
set "FAILED=0"

if not exist "%SRC_MD%" (
    echo Source not found: %SRC_MD%
    exit /b 1
)

echo === Sync instruction files ===
call :DoCopyMd "%USERPROFILE%\.codex\AGENTS.md"
call :DoCopyMd "%USERPROFILE%\.claude\CLAUDE.md"
call :DoCopyMd "%USERPROFILE%\.gemini\GEMINI.md"
call :DoCopyMd "%USERPROFILE%\.grok\AGENTS.md"

echo.
echo === Sync skills ===
if not exist "%SRC_SKILLS%" (
    echo Skills source not found: %SRC_SKILLS% [skip]
) else (
    rem Codex reads SRC_SKILLS directly as its user skill directory.
    call :DoCopySkills "%USERPROFILE%\.claude\skills"
    call :DoCopySkills "%USERPROFILE%\.gemini\config\skills"
    call :DoCopySkills "%USERPROFILE%\.grok\skills"
)

echo.
if "%FAILED%"=="1" (
    echo Sync finished with errors.
    exit /b 1
)
echo Done.
exit /b 0

:DoCopyMd
set "DEST=%~1"
set "DESTDIR=%~dp1"
if not exist "%DESTDIR%" mkdir "%DESTDIR%" 2>nul
if exist "%DEST%" del /F /Q "%DEST%"
if exist "%DEST%" (
    echo FAILED delete md: %DEST%
    set "FAILED=1"
    goto :eof
)
copy /Y "%SRC_MD%" "%DEST%" >nul
if errorlevel 1 (
    echo FAILED md: %DEST%
    set "FAILED=1"
) else (
    echo Copied md  -^> %DEST%
)
goto :eof

:DoCopySkills
rem Each source skill is removed at the destination, then copied again.
rem A skill that exists only at the destination is left in place.
set "DEST=%~1"
set "BEFORE=!FAILED!"
if not exist "%DEST%" mkdir "%DEST%" 2>nul
for /D %%S in ("%SRC_SKILLS%\*") do (
    call :ReplaceSkill "%%~fS" "%DEST%\%%~nxS"
)
if "!FAILED!"=="!BEFORE!" (
    echo Synced skills -^> %DEST%
)
goto :eof

:ReplaceSkill
set "FROM=%~1"
set "TO=%~2"
if exist "%TO%\" rd /S /Q "%TO%"
if exist "%TO%\" (
    echo FAILED delete %TO%
    set "FAILED=1"
    exit /b 1
)
robocopy "%FROM%" "%TO%" /E /R:1 /W:1 /NFL /NDL /NJH /NJS /NC /NS /NP >nul
set "RC=!ERRORLEVEL!"
if !RC! GEQ 8 (
    echo FAILED skills -^> %TO%  [robocopy exit !RC!]
    set "FAILED=1"
    exit /b 1
)
exit /b 0
