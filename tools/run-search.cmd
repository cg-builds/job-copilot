@echo off
rem Runs one auto-search (npm run search) from this checkout and appends the output to data\search.log.
rem Used by the daily scheduled task (tools\schedule-search.cmd); safe to run by hand too.
cd /d "%~dp0.."
echo ==== %DATE% %TIME% ==== >> "data\search.log"
node "src\search.mjs" >> "data\search.log" 2>&1
exit /b %ERRORLEVEL%
