@echo off
title SIGMA // Command Prompt
cd /d "%~dp0"
node --optimize-for-size --max-old-space-size=64 cli.js
