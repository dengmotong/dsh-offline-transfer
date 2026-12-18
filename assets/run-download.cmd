@echo off
setlocal
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0download.ps1" %*
set "CODE=%ERRORLEVEL%"
echo.
echo Exit code: %CODE%
pause
exit /b %CODE%
