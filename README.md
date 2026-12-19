# AGY Web

Open-source **Gemini Web / ChatGPT-style UI** for the official **Google Antigravity CLI (`agy`)** — zero external npm dependencies on the backend, cross-platform across **Termux (Android)**, **Linux**, **macOS**, and **Windows (CMD / PowerShell)**.

## Why Official CLI Wrapper?

Instead of extracting raw OAuth tokens and routing them through third-party proxies into external harnesses (which can break client integrity or risk account bans), **AGY Web** spawns and talks directly to the **official `agy` CLI binary** installed on your machine (`agy -p ... --output-format stream-json`, `agy login`, `agy models`, `/usage`).

---

## Install & Setup Super Mudah (1 Command)

Pastikan sudah ada **Node.js >= 18** dan **official `agy` CLI** di mesin lu.

### Termux (Android) & Linux / macOS
```bash
curl -fsSL https://raw.githubusercontent.com/rapeskul-cyber/agy-web/main/install.sh | bash
```
*(Di Termux, `install.sh` otomatis bantu install `nodejs` + `git` kalau belum ada, lalu pasang command global `agy-web`.)*

### Windows CMD (Command Prompt)
```bat
powershell -NoProfile -ExecutionPolicy Bypass -Command "irm https://raw.githubusercontent.com/rapeskul-cyber/agy-web/main/install.ps1 | iex"
```

### Windows PowerShell
```powershell
irm https://raw.githubusercontent.com/rapeskul-cyber/agy-web/main/install.ps1 | iex
```

### Langsung via NPM / NPX (Semua OS)
```bash
# Jalankan langsung tanpa install permanen:
npx --yes github:rapeskul-cyber/agy-web

# Atau install global supaya bisa ketik `agy-web` di mana saja:
npm install -g git+https://github.com/rapeskul-cyber/agy-web.git
```

### Atau Clone Manual
```bash
git clone https://github.com/rapeskul-cyber/agy-web.git
cd agy-web
# Linux / Termux / macOS:
./install.sh
# Windows CMD:
install.cmd
```

---

## Interactive Setup & Running

Jalankan wizard setup interaktif (setting port, workspace default, login akun `agy`, dan password web dalam hitungan detik):

```bash
agy-web setup
```

Atau kontrol server dengan mudah (Termux, Linux, macOS, Windows CMD):

```bash
agy-web start     # Jalankan di background (daemon)
agy-web stop      # Matikan server
agy-web restart   # Restart server
agy-web status    # Cek status aktif & URL
agy-web logs      # Lihat log terbaru
agy-web           # Jalankan di foreground
```

Lalu buka **`http://127.0.0.1:8095`** di browser.

### Opsi CLI Berguna

```bash
agy-web --help
agy-web --port 8095 --dir ~/projects/my-app
agy-web --host 0.0.0.0 --password "rahasia-kuat"
```

Untuk memasang sebagai **systemd service** di VPS Linux (sebagai `root`):
```bash
./install.sh --systemd
```

---

## Features

- **Clean White & Emoji-Free Minimalist UI**:
  - Single adaptive top bar (switches cleanly between Model Picker in Chat mode and `← Obrolan` + page title on sub-pages).
  - Unified sidebar with zero duplicate menus, crisp vector icons (`Lucide` + inline SVG, zero emojis), **Inter** + **JetBrains Mono** (`tabular-nums`) typography, and **Clean White** default theme plus **Charcoal**, **Sage**, **Ocean**, **Peach**, and **Violet** dark themes in Settings.
  - Persistent model selection (`localStorage`) with automatic model reload when switching accounts in the Vault.
  - **Show Reasoning ON by default** (renders `<reasoning>` blocks cleanly before answers) and mobile-friendly chat layout.
- **Zero-Dependency Node.js Backend**: Uses only built-in Node.js modules (`http`, `fs`, `path`, `os`, `crypto`, `child_process`).
- **Real CLI Capabilities (No Gimmick)**:
  - Dynamic model & effort detection via `agy models` (**Low / Medium / High / XHigh** — automatically picks up models available to your active account).
  - Live tool-calling progress cards (`ACTIVE` / `DONE` + input/output) and real `thinking_tokens` / total token stats per response.
  - `run_id` stream recovery across refreshes and background disconnects, plus HMAC-persistent login cookies across restarts.
- **Usage & Analytics Dashboard**: Dedicated tab under **Brankas & Pengaturan** with `Overview`, `Details`, `Errors`, `Leaderboard`, and `Savings` views across `Today`, `24h`, `7D`, `30D`, `60D`, and `All` time ranges — tracks requests, input/cache/output/thinking tokens, estimated public API cost/cache savings, and historical session backfill.
- **Brain & Skills**: Persistent `SOUL.md`, `MEMORY.md`, `USER.md`, and `SKILL.md` management with auto-inject, `GEMINI.md` sync, and custom/built-in skill filtering.
- **File Manager & Host Telemetry (`Komputasi Awan`)**: Browse, preview, download, upload (with XHR streaming progress), rename, and delete server files; monitor real-time free disk, RAM, CPU cores/load, and upload cache cleanup.
- **Built-In Same-Origin Desktop VNC (`/vnc/`)**: Zero-external-domain WebSocket/RFB bridge & reverse proxy with 1-click start/stop for `Xtigervnc` / `noVNC`.
- **Scheduled Tasks (Cron)**: Persistent scheduler for AGY prompts or bash commands with quick templates, search, formatted Markdown output rendering, and execution history management (view/copy/delete single/clear all).
- **Multi-Account Vault & Quota Monitor**: Store multiple AGY accounts in local `data/agy_vault.json`, switch ON/OFF, OAuth login via CLI, and monitor 5-hour & weekly quota limits (`/usage`).
- **Multi-Harness Session Import (`/import`)**: Import and continue sessions from **Antigravity CLI** (native `--conversation` resume), **Antigravity App/IDE**, **Hermes Agent**, **Claude Code**, **Codex CLI**, **Gemini CLI**, or `.json`/`.jsonl`/`.md` transcripts.
- **Slash Commands (`/`)**: `/help`, `/usage`, `/quota`, `/credits`, `/context`, `/clear`, `/rename`, `/resume`, `/import`, `/fork`, `/rewind`, `/compact`, `/copy`, `/diff`, `/tasks`, `/add-dir`, `/cd`, `/model`, `/effort`, `/mode`, `/reasoning`, `/config`, `/skills`, `/agents`, `/hooks`, `/permissions`, `/plugin`, `/changelog`, `/plan`, `/btw`, `/logout`.
- **Media & File Preview**: Multi-file upload (up to 95 MB), image Lightbox, Video player with HTTP Range seek, Audio player with vector controls, code copy, and live HTML/SVG preview.

---

## Security Notes (Penting Sebelum Expose ke Publik)

Karena `agy` menjalankan perintah terminal dan manipulasi file di workspace:

1. **Default Localhost (`127.0.0.1`)**: Aman untuk pemakaian lokal di HP (Termux) atau PC/Laptop sendiri.
2. **Wajib Password saat Bind Publik / Tunnel**: Jika memakai `--host 0.0.0.0`, Cloudflare Tunnel, atau Reverse Proxy, selalu atur password (`AGY_WEB_PASSWORD` di `.env` atau via `agy-web setup` / `--password`). Jika `--host` non-localhost dan password kosong, AGY Web otomatis menyalakan proteksi login dengan password acak di terminal.
3. **Jangan Commit `data/` atau `.env`**: Folder `data/` (atau `~/.agy-web/`) berisi token OAuth akun (`agy_vault.json`), riwayat chat (`agy_chat_sessions.json`), dan file upload. `.gitignore` sudah mengabaikannya.

## License

MIT
