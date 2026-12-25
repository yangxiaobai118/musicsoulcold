@echo off
setlocal EnableExtensions
rem Soulcold portable launcher: hands every argument to start.ps1
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0start.ps1" %*
