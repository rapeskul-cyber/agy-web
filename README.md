# AGY Web

![Node.js](https://img.shields.io/badge/node-%3E%3D18.0.0-111827?style=flat-square)
![Dependencies](https://img.shields.io/badge/dependencies-0-2563eb?style=flat-square)
![License](https://img.shields.io/badge/license-MITNC--1.0-047857?style=flat-square)
![CLI](https://img.shields.io/badge/wrapper-official%20agy%20CLI-18181b?style=flat-square)

Open-source **Web UI** for the official **Google Antigravity CLI (`agy`)** — zero external npm dependencies on the backend, clean white emoji-free interface, and cross-platform across **Termux (Android)**, **Linux**, **macOS**, and **Windows**.

> [!IMPORTANT]
> **Prerequisite — Official `agy` CLI Required:** AGY Web does **not** bundle the Google Antigravity CLI inside this repo and does **not** require the Antigravity Desktop IDE — only the `agy` CLI binary in your `PATH` (or `AGY_BIN`). If `agy` is missing, `install.sh`, `install.ps1`, `install.cmd`, and `agy-web setup` now **auto-detect it** and offer an interactive prompt to install the latest version for your OS (official installer on Linux/macOS/Windows, or native Termux community / `proot-distro` options on Android).

## Why Official CLI Wrapper?

Instead of extracting raw OAuth tokens and routing them through third-party proxies into external harnesses (which can break client integrity or risk account bans), **AGY Web** spawns and talks directly to the **official `agy` CLI binary** installed on your machine (`agy -p ... --output-format stream-json`, `agy login`, `agy models`, `/usage`).

---

## System & Server Requirements

AGY Web has a zero-dependency Node.js backend, so it runs smoothly even on small VPS instances and Android phones (Termux).

| Profile | CPU | RAM | Free Disk | OS / Notes |
| --- | --- | --- | --- | --- |
| **Minimum** (Chat only) | 1 vCPU | 512 MB | 500 MB | Termux, Linux, macOS, or Windows (Node.js >= 18) |
| **Recommended** (Multi-task, Cron, Uploads) | 2 vCPU | 1–2 GB | 5–10 GB | Comfortable headroom for concurrent CLI runs & uploads (up to 95 MB/file) |
| **Optional Desktop VNC** (`/vnc/`) | 2+ vCPU | 2–4 GB | 10+ GB | Needed only if enabling the built-in Linux X11 desktop (`Xtigervnc` / `noVNC`) |

### Typical Idle Footprint (`agy-web` Server Only)
Measured on Linux (Node.js `>= 18`, 2 vCPU VPS, ~7 hours uptime — excluding active `agy` CLI child runs, uploads, and optional Desktop VNC):

| Resource | Idle Usage | Notes |
| --- | --- | --- |
| **RAM (RSS)** | **~70–90 MB** | Baseline Node.js V8 runtime + HTTP/SSE server & gateway state (`71 MB` measured idle) |
| **CPU** | **0.0%** (`< 1%`) | Spikes only when serving requests or spawning `agy` CLI / tools |
| **Source Code (Disk)** | **~1.04 MB** | Zero-dependency tracked files (`public/` 632 KB, `src/` 448 KB, `bin/` 8 KB) |
| **Git History (`.git/`)** | **~8–9 MB** | Only present when cloned via `git` |
| **Optional WA Engine** | **~38 MB** | `data/gateway-wa/` is installed only if you enable the WhatsApp Gateway |

*(Active agent runs spawn the official `agy` CLI binary and any tools/commands it invokes, so peak RAM/CPU during active tasks depends on the workload.)*

### Required Software
- **Node.js `>= 18.0.0`**
- **Official Google Antigravity CLI (`agy`)** installed and accessible in `PATH` (or configured via `AGY_BIN`)
- **Git** (for cloning or `npm install -g git+...`)

---

## Quick Tunnel (`trycloudflare.com`) & Remote Access

Open **Cloud → Quick Tunnel (trycloudflare.com)** inside AGY Web and click **Aktifkan Quick Tunnel** to get a temporary HTTPS URL for opening AGY Web on your phone or another device without configuring a custom domain or port forwarding. *(Requires `cloudflared` installed on the host.)*

You can also enable **LAN / Tailscale** access right above it inside **Cloud → Akses dari HP / LAN**.

---

## Installation (All OS & Global Install)

### 1. Global Install via NPM / NPX (All OS)
Works on Linux, macOS, Termux, and Windows once Node.js `>= 18` and `git` are installed.

```bash
# Install globally so `agy-web` works anywhere:
npm install -g git+https://github.com/raxixi/agy-web.git

# On npm 12+ (if you see EALLOWGIT, pass --allow-git=all):
npm install -g --allow-git=all git+https://github.com/raxixi/agy-web.git

# Or run directly without permanent global install:
npx --yes github:raxixi/agy-web
```

> [!NOTE]
> Starting with **npm 12**, `allow-git` defaults to `none` and blocks `git+https://...` installs with `EALLOWGIT`. Pass `--allow-git=all` (or use `git clone` / `install.sh` below).

### 2. Termux (Android)
```bash
pkg update && pkg install -y nodejs git curl
curl -fsSL https://raw.githubusercontent.com/raxixi/agy-web/main/install.sh | bash
```
*(In Termux, `install.sh` automatically installs `nodejs` and `git` if missing and registers the global `agy-web` command. If `agy` CLI is not found yet, it prompts you to choose **`[1]` native Termux** via the unofficial community installer `wallentx/antigravity-cli-termux` (VA39/Bionic compatibility) or **`[2]` `proot-distro` Ubuntu/Debian** with the official Google installer.)*

### 3. Ubuntu / Debian Linux
```bash
sudo apt update && sudo apt install -y curl git nodejs npm
curl -fsSL https://raw.githubusercontent.com/raxixi/agy-web/main/install.sh | bash
```

To install as a **`systemd` service** (run as `root` from a cloned folder):
```bash
git clone https://github.com/raxixi/agy-web.git
cd agy-web
./install.sh --systemd
```

### 4. Fedora / RHEL / Rocky Linux / CentOS
```bash
sudo dnf install -y curl git nodejs npm
curl -fsSL https://raw.githubusercontent.com/raxixi/agy-web/main/install.sh | bash
```

### 5. Arch Linux / Manjaro
```bash
sudo pacman -S --needed curl git nodejs npm
curl -fsSL https://raw.githubusercontent.com/raxixi/agy-web/main/install.sh | bash
```

### 6. macOS (Homebrew)
```bash
brew install node git
curl -fsSL https://raw.githubusercontent.com/raxixi/agy-web/main/install.sh | bash
```

### 7. Windows (PowerShell)
```powershell
irm https://raw.githubusercontent.com/raxixi/agy-web/main/install.ps1 | iex
```

### 8. Windows (CMD / Command Prompt)
```bat
powershell -NoProfile -ExecutionPolicy Bypass -Command "irm https://raw.githubusercontent.com/raxixi/agy-web/main/install.ps1 | iex"
```

### 9. Manual Clone (All OS)
```bash
git clone https://github.com/raxixi/agy-web.git
cd agy-web

# Linux / Termux / macOS:
./install.sh

# Windows CMD:
install.cmd
```

### Optional: Built-In Desktop VNC Setup (All OS — No Compiling)
All recommended commands below use **prebuilt packages** (zero source compiling) so setup stays fast and lightweight. On Linux, **AGY Web** automatically prioritizes **KasmVNC** (built-in HTML5/WebSocket UI, adaptive WebP/QOI compression, seamless clipboard, no separate `novnc`/`websockify` required) and falls back to **TigerVNC + noVNC** or **Xvfb + x11vnc + noVNC**.

**Recommended — KasmVNC (Linux, prebuilt `.deb`/`.rpm`):**
- Download the matching `.deb` / `.rpm` for your distro & arch from https://github.com/kasmtech/KasmVNC/releases, then install with `xfce4 dbus-x11`:
```bash
sudo apt update && sudo apt install -y xfce4 dbus-x11 ssl-cert
sudo apt install -y /path/to/kasmvncserver_*.deb
```
*(After installing, just click **Nyalakan Desktop** in AGY Web — it binds `Xvnc` locally on `127.0.0.1` with auto-picked WebSocket port, `-noreset`, `-DisableBasicAuth 1`, and mobile `scale` mode behind AGY Web auth.)*

**Already using TigerVNC + noVNC?**
- **No action required & no conflict:** AGY Web remains 100% compatible with **noVNC** and automatically falls back to it if KasmVNC is not installed (recommended to keep on **Termux / low-RAM VPS**).
- **To switch to KasmVNC on Linux:** install the prebuilt KasmVNC `.deb`/`.rpm` above, restart AGY Web, click **Matikan Desktop** (if TigerVNC is running), then **Nyalakan Desktop**. You can leave `novnc`/`tigervnc` installed safely or remove them later once verified.

**Fallback — Ubuntu / Debian Linux (TigerVNC + noVNC, prebuilt):**
```bash
sudo apt update && sudo apt install -y tigervnc-standalone-server novnc websockify dbus-x11 xfce4
```

**Fedora / RHEL / Rocky Linux:**
```bash
sudo dnf install -y tigervnc-server novnc python3-websockify xfce4-desktop dbus-x11
```

**Arch Linux / Manjaro:**
```bash
sudo pacman -S --needed tigervnc novnc python-websockify xfce4 dbus
```

**Termux (Android):**
*(Do **not** use `sudo apt` on Termux — root/sudo is disabled by default.)*
```bash
pkg update && pkg install -y x11-repo && pkg install -y tigervnc xfce4
git clone --depth 1 https://github.com/novnc/noVNC.git ~/noVNC
```
*(After installing, restart AGY Web, open `/vnc/`, and click **Nyalakan Desktop VNC Sekarang** — no `websockify` or `python` needed because AGY Web has a built-in WebSocket/RFB bridge. If you still want manual `websockify` for a custom port, install `pkg install -y python python-numpy && pip install --no-deps websockify` instead of plain `pip install websockify` to avoid compiling `cmake`/`numpy` from source.)*

**macOS (Homebrew, lightweight / no compile):**
```bash
# Enable built-in Screen Sharing: System Settings → General → Sharing → Screen Sharing
# Bridge to browser via noVNC + websockify (--no-deps avoids compiling numpy):
pip3 install --no-deps websockify
git clone --depth 1 https://github.com/novnc/noVNC.git ~/noVNC
websockify --web ~/noVNC 6080 localhost:5900
```

**Windows (prebuilt / no compile):**
- Install **TightVNC** or **TigerVNC Server** (`winget install GlavSoft.TightVNC` or `winget install TigerVNC.TigerVNC`).
- Bridge to browser with `websockify` + `noVNC` (`--no-deps` avoids compiling `numpy`):
```powershell
pip install --no-deps websockify
git clone --depth 1 https://github.com/novnc/noVNC.git $HOME\noVNC
websockify --web $HOME\noVNC 6080 localhost:5900
```
- Then set **URL VNC** in AGY Web **Settings** (e.g. `http://localhost:6080/vnc.html`).

*(Without these packages, AGY Web still runs normally for chat, File Manager, Terminal, Cron, Brain & Skills, and Usage Analytics.)*

---

## Quick Start & CLI Usage

Run the interactive setup wizard (port, default workspace, `agy` login, and web password):

```bash
agy-web setup
```

Manage the server from any terminal:

```bash
agy-web start     # Start detached background daemon
agy-web stop      # Stop daemon & clean up active child streams
agy-web restart   # Restart server
agy-web status    # Show running status & URL
agy-web logs      # Show recent server logs
agy-web           # Run in foreground
```

Open **`http://127.0.0.1:8095`** in your browser.

### Useful Flags

```bash
agy-web --help
agy-web --port 8095 --dir ~/projects/my-app
agy-web --host 0.0.0.0 --password "strong-password"
```

### Environment Variables
See [`.env.example`](./.env.example) for configuration keys (`HOST`, `PORT`, `WORKSPACE_DIR`, `AGY_WEB_PASSWORD`, `AGY_BIN`, `AGY_VNC_URL`, etc.).

---

## Features

- **Clean White & Emoji-Free Minimalist UI**
  - Single adaptive top bar (Model Picker in Chat mode, `<- Obrolan` + page title on sub-pages).
  - Unified sidebar with zero duplicate menus, crisp vector icons (**Lucide** + inline SVG, zero emojis), **Inter** + **JetBrains Mono** (`tabular-nums`) typography, and **Clean White** default theme plus **Charcoal**, **Sage**, **Ocean**, **Peach**, and **Violet** dark themes in Settings.
  - Persistent model selection (`localStorage`) with automatic model reload when switching accounts in the Vault.
  - **Show Reasoning ON by default** (renders `<reasoning>` blocks cleanly before answers) and mobile-friendly responsive layout.
- **Zero-Dependency Node.js Backend**: Uses only built-in Node.js modules (`http`, `fs`, `path`, `os`, `crypto`, `child_process`).
- **Real CLI Capabilities (No Gimmick)**
  - Dynamic model & effort detection via `agy models` (**Low / Medium / High / XHigh** — automatically reflects models available on your active account).
  - Live tool-calling progress cards (`ACTIVE` / `DONE` + input/output) and real `thinking_tokens` / total token stats per response.
  - `run_id` stream recovery across refreshes and background disconnects, plus HMAC-persistent login cookies across restarts.
- **Usage & Analytics Dashboard**: Dedicated tab under **Brankas & Pengaturan** with `Overview`, `Details`, `Errors`, `Leaderboard`, and `Savings` views across `Today`, `24h`, `7D`, `30D`, `60D`, and `All` time ranges — tracks requests, input/cache/output/thinking tokens, estimated public API cost/cache savings, and historical session backfill.
- **Brain & Skills**: Persistent `SOUL.md`, `MEMORY.md`, `USER.md`, and `SKILL.md` management with auto-inject, `GEMINI.md` sync, and custom/built-in skill filtering.
- **File Manager & Host Telemetry (`Komputasi Awan`)**: Browse, preview, download, upload (with XHR streaming progress), rename, and delete server files; monitor real-time free disk, RAM, CPU cores/load, and upload cache cleanup.
- **Built-In Same-Origin Desktop VNC (`/vnc/`)**: Zero-external-domain WebSocket/RFB bridge & reverse proxy with 1-click start/stop for `Xtigervnc` / `noVNC`.
- **Scheduled Tasks (Cron)**: Persistent scheduler for AGY prompts or bash commands with quick templates, search, formatted Markdown output rendering, and execution history management (view/copy/delete single/clear all).
- **Multi-Account Vault & Quota Monitor**: Store multiple AGY accounts in local `data/agy_vault.json`, switch ON/OFF, OAuth login via CLI, and monitor 5-hour & weekly quota limits (`/usage`).
- **Multi-Harness Session Import (`/import`)**: Import and continue sessions from **Antigravity CLI** (native `--conversation` resume), **Antigravity App/IDE**, **Hermes Agent**, **Claude Code**, **Codex CLI**, **Gemini CLI**, or `.json`/`.jsonl`/`.md` transcripts — plus **bulk multi-select delete** (`POST /api/agy/chat/import/delete-bulk`) to clean up multiple AGY CLI/IDE server sessions at once.
- **Slash Commands (`/`)**: `/help`, `/usage`, `/quota`, `/credits`, `/context`, `/clear`, `/rename`, `/resume`, `/import`, `/fork`, `/rewind`, `/compact`, `/copy`, `/diff`, `/tasks`, `/add-dir`, `/cd`, `/model`, `/effort`, `/mode`, `/reasoning`, `/config`, `/skills`, `/agents`, `/hooks`, `/permissions`, `/plugin`, `/changelog`, `/plan`, `/btw`, `/logout`.
- **Channel Gateway (Telegram & WhatsApp)** (`src/gateway.js`)
  - **Telegram Bot (zero-dependency long polling):** Works without a public webhook/domain. Enforces strict whitelist (silent drop when empty or unauthorized), full slash command parity (including `/resume <number|id>`, `/mode`, `/effort`, `/task` → `/tasks`, and rejecting unknown `/` commands instead of forwarding them as plain text).
  - **Live Telegram Streaming:** Streams `agy --output-format stream-json` updates via throttled `editMessageText` — showing thinking status, active/completed tool calls with durations, and live response preview before finalizing cleanly in HTML.
  - **Telegram File & Media Intake:** Automatically detects and downloads incoming `document`, `photo`, `video`, `video_note`, `audio`, `voice`, and `animation` attachments (up to 20 MB Bot API limit) into `data/gateway-uploads/` and passes the local file path to `agy` (with or without caption).
  - **WhatsApp Gateway (QR & Pairing Code):** Powered by optional `@whiskeysockets/baileys` (installed on demand in `data/gateway-wa/`). Private chats only (groups/status/self ignored), silent drop when whitelist is empty, with explicit **Nyalakan / Matikan / Logout** controls.
- **Public Share Links (`/share/<id>`)**: Share a single assistant reply or an entire conversation as a read-only public HTML page (auto light/dark theme) via `POST /api/share` and `GET /share/<id>`.
- **Self-Updater & Full Update History**: Check updates from GitHub, apply `git pull --ff-only`, and browse the chronological **Riwayat Update** timeline (`GET /api/update/history`) with **Semua / Fitur / Fix / Lainnya** filters inside the 2-tab update modal (sidebar history button + check button).
- **Voice Notes & Turn-Based TTS Call Mode**: Record real audio voice notes in chat via `MediaRecorder` (blinking red stop button + timer) and use optional server-side `edge-tts` (`GET /api/tts/status`, `POST /api/tts`) for turn-based voice replies.
- **Mobile-First UX & Per-Session Drafts**: Fullscreen mobile sidebar with long-press action sheet (Share, Pin, Rename, Delete), floating user-message popover (Copy / Edit), per-session draft & attachment isolation, compact `.mp4` thumbnails with Play overlay, and responsive VNC auto-resize (`POST /api/vnc/resize`).
- **Media & File Preview**: Multi-file upload (up to 95 MB), image Lightbox, Video player with HTTP Range seek, Audio player with vector controls, code copy, and live HTML/SVG preview.

---

## Security Notes

Because `agy` executes shell commands and edits files in your workspace:

1. **Default Localhost (`127.0.0.1`)**: Safe for local use on Termux, Linux, macOS, or Windows.
2. **Require Password for Public Exposure / Tunnel**: Always configure `AGY_WEB_PASSWORD` (via `.env`, `agy-web setup`, or `--password`) when binding to `0.0.0.0` or exposing via Cloudflare Tunnel / reverse proxy.
3. **Never Commit `data/` or `.env`**: `data/` (or `~/.agy-web/`) stores OAuth tokens (`agy_vault.json`), chat history (`agy_chat_sessions.json`), usage logs, cron jobs, and uploads. Both are excluded in `.gitignore`.

## License

[MIT + NO CLAUDE License (MITNC-1.0)](LICENSE) (`LicenseRef-MITNC-1.0`) — MIT-style permissions for everyone except Anthropic, PBC, its affiliates, Claude models, and crawlers (source-available, see [the-shop/mitnc](https://github.com/the-shop/mitnc)).
