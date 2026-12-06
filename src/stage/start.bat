@echo off
chcp 65001 >nul
setlocal
cd /d "%~dp0"

echo Open the STAGE_URL shown below in your browser.
echo Pass a game folder or Game.exe as an argument to open it at startup.
python -m stage serve --port 8765 %*
set "RESULT=%ERRORLEVEL%"
if not "%RESULT%"=="0" pause
exit /b %RESULT%
