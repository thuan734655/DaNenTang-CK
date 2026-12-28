@echo off
setlocal
chcp 65001 >nul
pushd "%~dp0" || exit /b 1
node infra\scripts\mobile-demo.cjs wifi toggle "%~1"
set "rc=%errorlevel%"
popd
if not "%NO_PAUSE%"=="1" pause
exit /b %rc%
