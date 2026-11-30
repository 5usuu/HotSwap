@echo off
cd /d "%~dp0"
setlocal
set "HOTSWAP_BUN=%USERPROFILE%\.bun\bin\bun.exe"
if not exist "%HOTSWAP_BUN%" set "HOTSWAP_BUN=bun"
"%HOTSWAP_BUN%" "%~dp0bin\hotswap.mjs" shortcut
pause
