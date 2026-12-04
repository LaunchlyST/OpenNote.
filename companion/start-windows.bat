@echo off
rem Desknoty Creator companion for Windows. Double-click to start after pairing.
cd /d "%~dp0"
where node >nul 2>nul || (echo Node.js 20+ is needed: https://nodejs.org & pause & exit /b 1)
if not exist node_modules (call npm install --omit=dev || (pause & exit /b 1))
node companion.mjs run
pause
