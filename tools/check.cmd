@echo off
rem Runs tools\check.ps1 (format, lint, unit tests). Works even when PowerShell scripts are blocked.
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0check.ps1" %*
exit /b %ERRORLEVEL%
