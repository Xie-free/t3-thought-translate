@echo off
chcp 65001 >nul
cd /d "%~dp0"
where node >nul 2>nul || (echo 没有找到 Node.js，请先安装 22 或更高版本：https://nodejs.org/ & pause & exit /b 1)
call node "%~dp0patch-t3-nightly.cjs" restore %*
echo.
pause
