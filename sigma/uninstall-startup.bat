@echo off
set "SHORTCUT=%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup\SigmaAssistant.lnk"
if exist "%SHORTCUT%" del "%SHORTCUT%"
powershell -NoProfile -ExecutionPolicy Bypass -Command "Unregister-ScheduledTask -TaskName 'SigmaOrbAutoStart' -Confirm:$false -ErrorAction SilentlyContinue"
echo Removed Sigma Orb from Windows Auto-Start (Task Scheduler & Startup folder).
pause
