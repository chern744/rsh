@echo off
rem Start the rsh bridge (and its Cloudflare tunnel) from wherever this file lives.
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\start-bridge.ps1" %*
pause
