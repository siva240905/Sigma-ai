@echo off
title SIGMA // Command Prompt
cd /d "%~dp0"
node --optimize-for-size --max-old-space-size=128 cli.js
if errorlevel 1 pause
