@echo off
setlocal
title PhoneFloat Status
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0tools\start-tailscale-windows.ps1" -Status %*
echo.
pause
