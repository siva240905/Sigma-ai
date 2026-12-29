@echo off
setlocal
set "SIGMA_DIR=%~dp0"
set "STARTUP_DIR=%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup"
set "SHORTCUT=%STARTUP_DIR%\SigmaAssistant.lnk"
set "DESKTOP_LNK=%USERPROFILE%\Desktop\Sigma AI.lnk"
set "TRAY_EXE=%SIGMA_DIR%scripts\sigma-tray.exe"
set "ICON_PATH=%SIGMA_DIR%assets\sigma.ico"

if exist "%SHORTCUT%" del "%SHORTCUT%"

powershell -NoProfile -ExecutionPolicy Bypass -Command "$trigger = New-ScheduledTaskTrigger -AtLogOn -User \"$env:USERDOMAIN\$env:USERNAME\"; $trigger.Delay = 'PT5S'; $action = New-ScheduledTaskAction -Execute '%TRAY_EXE%' -WorkingDirectory '%SIGMA_DIR:~0,-1%'; $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -ExecutionTimeLimit (New-TimeSpan -Hours 0); Register-ScheduledTask -TaskName 'SigmaOrbAutoStart' -Trigger $trigger -Action $action -Settings $settings -Description 'Auto-start Sigma background server, tray icon, and Telegram bot at Windows logon (no console, no HUD)' -Force | Out-Null; $ws = New-Object -ComObject WScript.Shell; $d = $ws.CreateShortcut('%DESKTOP_LNK%'); $d.TargetPath = '%TRAY_EXE%'; $d.Arguments = '--activate'; $d.WorkingDirectory = '%SIGMA_DIR:~0,-1%'; $d.IconLocation = '%ICON_PATH%,0'; $d.Description = 'Activate Sigma AI Assistant'; $d.Save()"

echo Sigma Background Auto-Start installed (sigma-tray.exe + Server + Telegram Bot, no black window, no browser HUD).
echo Desktop shortcut updated: "%DESKTOP_LNK%".
pause
