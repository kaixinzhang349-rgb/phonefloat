@echo off
setlocal
title PhoneFloat Stop
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0tools\start-tailscale-windows.ps1" -Stop %*
echo.
pause
