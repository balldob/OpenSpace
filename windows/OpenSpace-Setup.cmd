@echo off
rem OpenSpace Setup for Windows - double-click me.
rem Restarts itself as administrator, then opens the setup window.
net session >nul 2>&1 && goto :run
if "%~1"=="" (
    powershell -NoProfile -Command "Start-Process -Verb RunAs -FilePath '%~f0'"
) else (
    powershell -NoProfile -Command "Start-Process -Verb RunAs -FilePath '%~f0' -ArgumentList '%*'"
)
exit /b
:run
powershell -NoProfile -ExecutionPolicy Bypass -STA -File "%~dp0OpenSpace-Setup.ps1" %*
