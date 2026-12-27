@echo off
rem Starts the Agent Connector app. Double-click, or run from any terminal.
rem The app is its own window (tray icon by the clock); this window closes once it starts.
cd /d "%~dp0"
if exist node_modules\electron\dist\electron.exe goto build
rem Electron 45 downloads its executable on demand. A clean npm ci supplies the installer alone.
if not exist node_modules\electron\install.js call npm.cmd install || goto failed
call node node_modules\electron\install.js || goto failed
if not exist node_modules\electron\dist\electron.exe goto failed
:build
call npm.cmd run build:web || goto buildfailed
rem Codex's sandbox label on this folder would make Electron start at low integrity and stop: clear it on Electron's files.
node "%~dp0app\prepare.mjs" || goto failed
start "" "%~dp0node_modules\electron\dist\electron.exe" "%~dp0app\main.mjs"
exit /b 0
:buildfailed
echo.
echo The web build failed. Check the build errors above.
echo If package-lock.json changed since you installed dependencies, quit Agent Connector, run npm ci in this folder and try again.
goto waitforclose
:failed
echo.
echo Agent Connector could not be set up. See the messages above.
:waitforclose
pause
exit /b 1
