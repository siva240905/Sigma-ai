@echo off
cd /d "%~dp0"
echo === Sigma Mobile - Vercel Deploy ===
if not exist "%APPDATA%\com.vercel.cli\Data\auth.json" (
  if not exist "%USERPROFILE%\.vercel\auth.json" (
    echo Signing in to Vercel... Approve in your browser when it opens.
    call npx.cmd --yes vercel login
    if errorlevel 1 (
      echo.
      echo Login did not complete. Creating a temporary link instead, or try again.
      pause
      exit /b 1
    )
  )
)
echo.
echo Deploying S:\project\sigma-mobile to Vercel production...
call npx.cmd --yes vercel --prod --yes
echo.
pause
