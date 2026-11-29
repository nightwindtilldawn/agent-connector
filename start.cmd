@echo off
rem Starts Agent Connector and opens the workbench. Double-click, or run from any terminal.
cd /d "%~dp0"
if not exist node_modules call npm.cmd install
rem Open the page once the server has had a few seconds to start.
start "" /b cmd /c "timeout /t 4 /nobreak >nul & start "" http://127.0.0.1:4321"
call npm.cmd start
