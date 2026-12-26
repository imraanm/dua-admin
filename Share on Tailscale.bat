@echo off
title Share DUA Admin on Tailscale
rem Publishes the app (http://localhost:3100) to your Tailscale network over HTTPS.
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\tailscale-share.ps1"
echo.
pause
