@echo off
rem Starts Job Copilot (unless it is already running) and opens it in the default browser.
rem Double-click it, or point a desktop shortcut at it. This window is the server: close it or
rem press Ctrl+C to stop the app.
title Job Copilot
cd /d "%~dp0.."
node "tools\open-app.mjs" %*
if errorlevel 1 pause
