@echo off
rem Starts the Agent Connector app. Double-click, or run from any terminal.
rem The app is its own window (tray icon by the clock); this window closes once it starts.
cd /d "%~dp0"
if not exist node_modules\electron\dist\electron.exe call npm.cmd install || goto failed
call npm.cmd run build:web || goto failed
rem Codex's sandbox label on this folder would make Electron start at low integrity and stop: clear it on Electron's files.
node "%~dp0app\prepare.mjs" || goto failed
start "" "%~dp0node_modules\electron\dist\electron.exe" "%~dp0app\main.mjs"
exit /b 0
:failed
echo.
echo Agent Connector could not be set up. See the messages above.
pause
exit /b 1
