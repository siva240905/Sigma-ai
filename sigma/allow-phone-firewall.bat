@echo off
echo Opening Windows Firewall TCP ports 4242 and 4443 for Sigma Phone Remote...
netsh advfirewall firewall delete rule name="Sigma Phone Remote" >nul 2>&1
netsh advfirewall firewall add rule name="Sigma Phone Remote" dir=in action=allow protocol=TCP localport=4242,4443 profile=private,domain,public
if %errorlevel%==0 (
  echo Done! Your phone on the same Wi-Fi can now connect to Sigma on ports 4242 ^(HTTP^) and 4443 ^(HTTPS for Mic^).
) else (
  echo Please right-click this file and choose "Run as administrator".
)
pause
