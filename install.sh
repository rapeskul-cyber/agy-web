#!/usr/bin/env bash
set -euo pipefail

# AGY Web One-Line / Local Installer for Termux, Linux, and macOS
REPO_URL="${AGY_WEB_REPO:-https://github.com/rapeskul-cyber/agy-web.git}"
DEFAULT_DIR="$HOME/agy-web"

echo "==> AGY Web Installer"

# Check if running inside an existing clone or remote piped (curl | bash)
SCRIPT_DIR=""
if [ -n "${BASH_SOURCE[0]:-}" ] && [ -f "${BASH_SOURCE[0]}" ]; then
  CANDIDATE_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
  if [ -f "$CANDIDATE_DIR/package.json" ] && [ -f "$CANDIDATE_DIR/bin/agy-web.js" ]; then
    SCRIPT_DIR="$CANDIDATE_DIR"
  fi
fi

# Termux auto-check for node/git
if [ -n "${TERMUX_VERSION:-}" ] || [ -d "/data/data/com.termux" ]; then
  if ! command -v node >/dev/null 2>&1 || ! command -v git >/dev/null 2>&1; then
    echo "==> Menginstall Node.js & Git di Termux..."
    pkg update -y && pkg install -y nodejs git
  fi
fi

if ! command -v node >/dev/null 2>&1; then
  echo "Error: Node.js (>= 18) belum terpasang. Install Node.js lalu ulangi."
  exit 1
fi

if [ -n "$SCRIPT_DIR" ]; then
  APP_DIR="$SCRIPT_DIR"
  echo "==> Menggunakan folder lokal: $APP_DIR"
else
  APP_DIR="${AGY_WEB_INSTALL_DIR:-$DEFAULT_DIR}"
  if ! command -v git >/dev/null 2>&1; then
    echo "Error: git belum terpasang. Install git terlebih dahulu."
    exit 1
  fi
  if [ -d "$APP_DIR/.git" ]; then
    echo "==> Memperbarui repo di $APP_DIR..."
    git -C "$APP_DIR" pull --ff-only || true
  else
    echo "==> Meng-clone AGY Web ke $APP_DIR..."
    git clone "$REPO_URL" "$APP_DIR"
  fi
fi

chmod +x "$APP_DIR/bin/agy-web.js" "$APP_DIR/install.sh"

if [ ! -f "$APP_DIR/.env" ] && [ -f "$APP_DIR/.env.example" ]; then
  cp "$APP_DIR/.env.example" "$APP_DIR/.env"
fi

# Link global `agy-web` command
if [ -n "${TERMUX_VERSION:-}" ] || [ -d "/data/data/com.termux" ]; then
  BIN_TARGET="${PREFIX:-/data/data/com.termux/files/usr}/bin/agy-web"
  ln -sf "$APP_DIR/bin/agy-web.js" "$BIN_TARGET"
  echo "==> Command global terpasang: $BIN_TARGET"
elif [ "$(id -u)" -eq 0 ]; then
  ln -sf "$APP_DIR/bin/agy-web.js" /usr/local/bin/agy-web
  echo "==> Command global terpasang: /usr/local/bin/agy-web"
else
  mkdir -p "$HOME/.local/bin"
  ln -sf "$APP_DIR/bin/agy-web.js" "$HOME/.local/bin/agy-web"
  echo "==> Command terpasang di: $HOME/.local/bin/agy-web"
  if [[ ":$PATH:" != *":$HOME/.local/bin:"* ]]; then
    echo "    Tambahkan PATH jika belum ada: export PATH=\"\$HOME/.local/bin:\$PATH\""
  fi
fi

if ! command -v agy >/dev/null 2>&1; then
  echo ""
  echo "Catatan: Binary 'agy' CLI resmi belum ditemukan di PATH."
  echo "Pastikan Antigravity CLI ('agy') sudah terpasang sebelum menjalankan."
fi

# Optional systemd setup if invoked as root on Linux with --systemd
if [ "${1:-}" = "--systemd" ] && [ "$(id -u)" -eq 0 ] && command -v systemctl >/dev/null 2>&1; then
  NODE_BIN="$(command -v node)"
  cat > /etc/systemd/system/agy-web.service <<EOF
[Unit]
Description=AGY Web - Antigravity Web Assistant
After=network.target

[Service]
Type=simple
WorkingDirectory=$APP_DIR
EnvironmentFile=-$APP_DIR/.env
ExecStart=$NODE_BIN $APP_DIR/bin/agy-web.js
Restart=always
RestartSec=3

[Install]
WantedBy=multi-user.target
EOF
  systemctl daemon-reload
  systemctl enable --now agy-web
  echo "==> Service systemd 'agy-web' aktif!"
fi

echo ""
echo "Selesai! Langkah selanjutnya:"
echo "  1. Setup mudah (port, workspace, login, password): agy-web setup"
echo "  2. Langsung jalankan web:                         agy-web"
echo "  3. Buka di browser:                              http://127.0.0.1:8095"
