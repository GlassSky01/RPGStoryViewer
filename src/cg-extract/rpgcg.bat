@echo off
chcp 65001 >nul
setlocal
cd /d "%~dp0"

if "%~1"=="" (
    echo   用法：把游戏文件夹拖到本文件上
    echo   或者：rpgcg.bat "D:\Games\某个游戏"
    echo.
    pause
    exit /b 1
)

echo 提取："%~1"
echo.
python -m rpgcg extract "%~1" -o "%~dp0out"
set "RESULT=%ERRORLEVEL%"
echo.
pause
exit /b %RESULT%
