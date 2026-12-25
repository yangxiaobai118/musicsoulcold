@echo off
setlocal EnableExtensions
rem Soulcold portable: stop a running server started from this folder
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0stop.ps1" %*
