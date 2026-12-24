@echo off
setlocal
set "SIGMA_DIR=%~dp0"
set "STARTUP_DIR=%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup"
set "SHORTCUT=%STARTUP_DIR%\SigmaAssistant.lnk"
set "DESKTOP_LNK=%USERPROFILE%\Desktop\Sigma AI.lnk"
set "ACTIVATE_TARGET=%SIGMA_DIR%scripts\sigma-tray.vbs"
set "ICON_PATH=%SIGMA_DIR%assets\sigma.ico"

if exist "%SHORTCUT%" del "%SHORTCUT%"

powershell -NoProfile -ExecutionPolicy Bypass -Command "$trigger = New-ScheduledTaskTrigger -AtLogOn -User \"$env:USERDOMAIN\$env:USERNAME\"; $trigger.Delay = 'PT5M'; $action = New-ScheduledTaskAction -Execute 'wscript.exe' -Argument '\"%ACTIVATE_TARGET%\" --activate' -WorkingDirectory '%SIGMA_DIR:~0,-1%'; $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -ExecutionTimeLimit (New-TimeSpan -Hours 0); Register-ScheduledTask -TaskName 'SigmaOrbAutoStart' -Trigger $trigger -Action $action -Settings $settings -Description 'Auto-start Sigma Server and Siri Orb 5 minutes after Windows login' -Force | Out-Null; $ws = New-Object -ComObject WScript.Shell; $d = $ws.CreateShortcut('%DESKTOP_LNK%'); $d.TargetPath = 'wscript.exe'; $d.Arguments = '\"%ACTIVATE_TARGET%\" --activate'; $d.WorkingDirectory = '%SIGMA_DIR:~0,-1%'; $d.IconLocation = '%ICON_PATH%,0'; $d.Description = 'Activate Sigma AI Assistant'; $d.Save()"

echo Sigma Orb Auto-Start scheduled (5 minutes after Windows login).
echo Desktop shortcut updated: "%DESKTOP_LNK%".
pause
