@echo off
set "SHORTCUT=%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup\SigmaAssistant.lnk"
if exist "%SHORTCUT%" (
  del "%SHORTCUT%"
  echo Removed Sigma from Windows Startup.
) else (
  echo Sigma startup shortcut was not found.
)
pause
