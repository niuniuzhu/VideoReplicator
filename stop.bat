@echo off
setlocal
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\service.ps1" stop
exit /b %errorlevel%
