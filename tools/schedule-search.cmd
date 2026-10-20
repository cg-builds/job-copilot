@echo off
rem Optional: a daily Windows scheduled task that runs tools\run-search.cmd (one auto-search a day).
rem Nothing in the app runs this; run it once by hand to turn the daily search on.
rem
rem   tools\schedule-search.cmd            create or update the task, daily at 08:00
rem   tools\schedule-search.cmd 07:30      create or update it at another time (24-hour HH:MM)
rem   tools\schedule-search.cmd /print     show the command without creating anything
rem   tools\schedule-search.cmd /remove    delete the task
rem
rem Remotive allows 4 fetches a day and each search term costs one; the search itself skips any
rem term past that limit and says so in data\search.log.
setlocal EnableExtensions
set "TASK=Job Copilot daily search"
set "RUNNER=%~dp0run-search.cmd"
set "AT=08:00"
set "PRINT="

if /i "%~1"=="/remove" (
  schtasks /Delete /TN "%TASK%" /F
  exit /b %ERRORLEVEL%
)
if /i "%~1"=="/print" (
  set "PRINT=1"
) else if not "%~1"=="" (
  set "AT=%~1"
)

echo %AT%| findstr /r "^[0-2][0-9]:[0-5][0-9]$" >nul || (
  echo The time must look like 08:00 ^(24-hour HH:MM^).
  exit /b 1
)

if defined PRINT (
  echo schtasks /Create /TN "%TASK%" /SC DAILY /ST %AT% /TR "\"%RUNNER%\"" /F
  exit /b 0
)
schtasks /Create /TN "%TASK%" /SC DAILY /ST %AT% /TR "\"%RUNNER%\"" /F
exit /b %ERRORLEVEL%
