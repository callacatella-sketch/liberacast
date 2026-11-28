@echo off
rem LiberaCast - avvio rapido su Windows (doppio clic).
cd /d "%~dp0"
where node >nul 2>nul || (
  echo Node.js non trovato. Installa con:  winget install OpenJS.NodeJS.LTS
  pause
  exit /b 1
)
if not exist node_modules (
  echo Installo le dipendenze...
  call npm install --omit=dev || (pause & exit /b 1)
)
start "" http://localhost:8080
node src\server.js
pause
