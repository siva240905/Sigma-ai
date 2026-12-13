@echo off
setlocal
set "SIGMA_DIR=%~dp0"
set "STARTUP_DIR=%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup"
set "SHORTCUT=%STARTUP_DIR%\SigmaAssistant.lnk"
set "DESKTOP_LNK=%USERPROFILE%\Desktop\Sigma AI.lnk"
set "TARGET=%SIGMA_DIR%start-sigma-silent.vbs"
set "ACTIVATE_TARGET=%SIGMA_DIR%scripts\sigma-tray.vbs"
set "ICON_PATH=%SIGMA_DIR%assets\sigma.ico"

powershell -NoProfile -ExecutionPolicy Bypass -Command "$ws = New-Object -ComObject WScript.Shell; $s = $ws.CreateShortcut('%SHORTCUT%'); $s.TargetPath = 'wscript.exe'; $s.Arguments = '\"%TARGET%\"'; $s.WorkingDirectory = '%SIGMA_DIR:~0,-1%'; $s.IconLocation = '%ICON_PATH%,0'; $s.Description = 'Start Sigma taskbar tray icon on Windows login'; $s.Save(); $d = $ws.CreateShortcut('%DESKTOP_LNK%'); $d.TargetPath = 'wscript.exe'; $d.Arguments = '\"%ACTIVATE_TARGET%\" --activate'; $d.WorkingDirectory = '%SIGMA_DIR:~0,-1%'; $d.IconLocation = '%ICON_PATH%,0'; $d.Description = 'Activate Sigma AI Assistant'; $d.Save()"

if exist "%SHORTCUT%" (
  echo Sigma taskbar tray added to Windows Startup: "%SHORTCUT%"
  echo Desktop shortcut created: "%DESKTOP_LNK%" (you can right-click it and choose Pin to taskbar).
) else (
  echo Failed to create shortcuts.
)
pause
