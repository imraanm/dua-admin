@echo off
title DUA Admin (WSL)
rem Builds and runs DUA Admin inside WSL. See scripts\wsl-run.sh
wsl.exe --cd "%~dp0." -e bash ./scripts/wsl-run.sh
echo.
echo DUA Admin has stopped.
pause
