@echo off
setlocal
title PhoneFloat Autostart Off
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0tools\start-tailscale-windows.ps1" -RemoveAutostart %*
echo.
pause
