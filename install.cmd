@echo off
setlocal
cd /d "%~dp0"

echo ==> AGY Web Windows Setup (CMD)

where node >nul 2>&1
if errorlevel 1 (
  echo Error: Node.js ^>= 18 belum terpasang.
  echo Install lewat CMD: winget install OpenJS.NodeJS.LTS
  exit /b 1
)

if not exist ".env" if exist ".env.example" (
  copy ".env.example" ".env" >nul
)

echo ==> Mendaftarkan command global 'agy-web'...
call npm link
if errorlevel 1 (
  echo Gagal menjalankan npm link. Jalankan langsung dengan: node bin\agy-web.js
) else (
  echo Selesai! Command global 'agy-web' siap dipakai.
)

echo.
echo Jalankan 'agy-web setup' untuk wizard pengaturan, atau 'agy-web' untuk langsung mulai.
set /p RUN_SETUP="Jalankan 'agy-web setup' sekarang? [Y/n]: "
if /i "%RUN_SETUP%"=="n" exit /b 0

node bin\agy-web.js setup
