@echo off
rem Desknoty Creator companion for Windows. Double-click to start.
rem The first time, it runs the setup (Node.js check, ADB, pairing, shortcuts).
cd /d "%~dp0"
where node >nul 2>nul || goto setup
if not exist node_modules goto setup
node companion.mjs status | findstr /b "Paired" >nul || goto setup
node companion.mjs run
pause
exit /b
:setup
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0install-windows.ps1"
pause
