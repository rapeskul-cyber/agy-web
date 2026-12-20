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

where agy >nul 2>&1
if errorlevel 1 (
  echo.
  echo Catatan: Binary 'agy' CLI resmi belum ditemukan di PATH.
  echo Perintah resmi ^(CMD^): curl -fsSL https://antigravity.google/cli/install.cmd -o install.cmd ^&^& install.cmd ^&^& del install.cmd
  set /p INSTALL_AGY="Download & install 'agy' CLI resmi versi terbaru sekarang? [y/N]: "
  if /i "%INSTALL_AGY%"=="y" (
    echo ==^> Menginstall 'agy' CLI resmi...
    curl -fsSL https://antigravity.google/cli/install.cmd -o "%TEMP%\agy_install.cmd" && call "%TEMP%\agy_install.cmd" && del "%TEMP%\agy_install.cmd"
  )
)

echo.
echo Jalankan 'agy-web setup' untuk wizard pengaturan, atau 'agy-web' untuk langsung mulai.
set /p RUN_SETUP="Jalankan 'agy-web setup' sekarang? [Y/n]: "
if /i "%RUN_SETUP%"=="n" exit /b 0

node bin\agy-web.js setup
