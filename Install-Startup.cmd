@echo off
setlocal
title PhoneFloat Autostart On
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0tools\start-tailscale-windows.ps1" -InstallAutostart %*
echo.
pause
