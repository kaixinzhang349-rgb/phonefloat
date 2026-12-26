@echo off
setlocal
title PhoneFloat Start
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0tools\start-tailscale-windows.ps1" %*
echo.
pause
