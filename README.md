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

- **Gemini Web / ChatGPT Layout**: Collapsible sidebar history (dikelompokkan per hari), pencarian sesi, welcome prompt starters, editor-style response prose, dan tombol **Stop / Abort** saat streaming.
- **Zero-Dependency Node.js Backend**: Hanya memakai modul bawaan Node.js (`http`, `fs`, `path`, `os`, `crypto`, `child_process`). Sangat ringan (~35 MB RAM saat standby).
- **Real CLI Capabilities (No Gimmick)**:
  - Selector model **Low / Medium / High / XHigh** (`agy models`) untuk mengatur kedalaman berpikir model.
  - Mode **Eksekusi** vs **Plan** (`--mode plan`), plus statistik real `thinking_tokens` & total token per respon.
  - Live tool-calling progress cards (`ACTIVE` / `DONE` + input/output).
- **Slash Commands (`/`)**: `/help`, `/usage`, `/quota`, `/credits`, `/context`, `/clear`, `/rename`, `/resume`, `/import`, `/fork`, `/rewind`, `/compact`, `/copy`, `/diff`, `/tasks`, `/add-dir`, `/cd`, `/model`, `/effort`, `/mode`, `/config`, `/skills`, `/agents`, `/hooks`, `/permissions`, `/plugin`, `/changelog`, `/plan`, `/btw`, `/logout`.
- **Multi-Harness Session Import (`/import`)**: Import and continue sessions from **Antigravity CLI** (native `--conversation` resume), **Antigravity App/IDE**, **Hermes Agent**, **Claude Code**, **Codex CLI**, **Gemini CLI**, or paste/upload exported `.json`/`.jsonl`/`.md` transcripts.
- **Multi-Account Vault & Quota Monitor**: Simpan beberapa akun AGY, switch ON/OFF, login OAuth baru langsung lewat CLI, dan pantau sisa limit 5 jam & mingguan.
- **Media & File Preview**: Upload multi-file (hingga 25 MB), Lightbox zoom gambar, Video player dengan HTTP Range seek, Audio player Material You, tombol Copy kode, dan Live Preview HTML/SVG.
- **Material You Themes**: Charcoal (default), Sage, Ocean, Peach, dan Violet.

---

## Security Notes (Penting Sebelum Expose ke Publik)

Karena `agy` menjalankan perintah terminal dan manipulasi file di workspace:

1. **Default Localhost (`127.0.0.1`)**: Aman untuk pemakaian lokal di HP (Termux) atau PC/Laptop sendiri.
2. **Wajib Password saat Bind Publik / Tunnel**: Jika memakai `--host 0.0.0.0`, Cloudflare Tunnel, atau Reverse Proxy, selalu atur password (`AGY_WEB_PASSWORD` di `.env` atau via `agy-web setup` / `--password`). Jika `--host` non-localhost dan password kosong, AGY Web otomatis menyalakan proteksi login dengan password acak di terminal.
3. **Jangan Commit `data/` atau `.env`**: Folder `data/` (atau `~/.agy-web/`) berisi token OAuth akun (`agy_vault.json`), riwayat chat (`agy_chat_sessions.json`), dan file upload. `.gitignore` sudah mengabaikannya.

## License

MIT
