$ErrorActionPreference = "Stop"

$RepoUrl = if ($env:AGY_WEB_REPO) { $env:AGY_WEB_REPO } else { "https://github.com/rapeskul-cyber/agy-web.git" }
$InstallDir = if ($env:AGY_WEB_INSTALL_DIR) { $env:AGY_WEB_INSTALL_DIR } else { Join-Path $HOME "agy-web" }

Write-Host "==> AGY Web Windows Installer" -ForegroundColor Cyan

if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
  Write-Host "Error: Node.js (>= 18) belum terpasang." -ForegroundColor Red
  Write-Host "Install cepat via CMD/PowerShell: winget install OpenJS.NodeJS.LTS" -ForegroundColor Yellow
  exit 1
}

if (-not (Get-Command git -ErrorAction SilentlyContinue)) {
  Write-Host "Error: Git belum terpasang." -ForegroundColor Red
  Write-Host "Install cepat via CMD/PowerShell: winget install Git.Git" -ForegroundColor Yellow
  exit 1
}

if (Test-Path (Join-Path $InstallDir ".git")) {
  Write-Host "==> Memperbarui repo di $InstallDir..."
  git -C $InstallDir pull --ff-only
} else {
  Write-Host "==> Meng-clone AGY Web ke $InstallDir..."
  git clone $RepoUrl $InstallDir
}

$EnvFile = Join-Path $InstallDir ".env"
$EnvExample = Join-Path $InstallDir ".env.example"
if (-not (Test-Path $EnvFile) -and (Test-Path $EnvExample)) {
  Copy-Item $EnvExample $EnvFile
}

Write-Host "==> Mendaftarkan command global 'agy-web' via npm link..."
Push-Location $InstallDir
try {
  npm link | Out-Null
} finally {
  Pop-Location
}

if (-not (Get-Command agy -ErrorAction SilentlyContinue)) {
  Write-Host "`nCatatan: Binary 'agy' CLI resmi belum ditemukan di PATH." -ForegroundColor Yellow
  Write-Host "Pastikan Antigravity CLI ('agy') sudah terpasang sebelum menjalankan."
}

Write-Host "`nSelesai! Sekarang bisa jalankan dari CMD atau PowerShell:" -ForegroundColor Green
Write-Host "  agy-web setup   (wizard konfigurasi port, workspace, login, password)"
Write-Host "  agy-web         (langsung jalankan http://127.0.0.1:8095)"
