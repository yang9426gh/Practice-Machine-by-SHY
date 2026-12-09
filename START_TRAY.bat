@echo off
title Practice Machine by SHY - Tray
setlocal
set "PYW=%~dp0backend\venv\Scripts\pythonw.exe"
if not exist "%PYW%" (
  echo ERROR: not installed yet - run INSTALL.bat first.
  pause
  exit /b 1
)
start "" "%PYW%" "%~dp0tray_app.pyw"
echo Practice Machine started in the system tray (right-bottom icons).
echo - Tray icon: [open] start/stop server, status in tooltip.
echo - Console-free. Server logs: backend\run.log
