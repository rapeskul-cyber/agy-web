"use strict";

const fs = require("fs");
const path = require("path");
const readline = require("readline");
const { spawnSync } = require("child_process");

const agy = require("./agy");

const isTTY = Boolean(process.stdout.isTTY);
const C = isTTY
  ? {
      reset: "\x1b[0m",
      bold: "\x1b[1m",
      dim: "\x1b[2m",
      red: "\x1b[31m",
      green: "\x1b[32m",
      yellow: "\x1b[33m",
      blue: "\x1b[34m",
      cyan: "\x1b[36m",
    }
  : { reset: "", bold: "", dim: "", red: "", green: "", yellow: "", blue: "", cyan: "" };

function box(title, subtitle = "") {
  const w = 48;
  const bar = "─".repeat(w);
  console.log(`\n${C.cyan}╭${bar}╮${C.reset}`);
  const tPad = Math.max(0, w - 2 - title.length);
  console.log(`${C.cyan}│${C.reset} ${C.bold}${title}${C.reset}${" ".repeat(tPad)} ${C.cyan}│${C.reset}`);
  if (subtitle) {
    const s = subtitle.slice(0, w - 2);
    const sPad = Math.max(0, w - 2 - s.length);
    console.log(`${C.cyan}│${C.reset} ${C.dim}${s}${C.reset}${" ".repeat(sPad)} ${C.cyan}│${C.reset}`);
  }
  console.log(`${C.cyan}╰${bar}╯${C.reset}`);
}

function isTermuxEnv() {
  return Boolean(
    process.env.TERMUX_VERSION ||
      (process.env.PREFIX && process.env.PREFIX.includes("com.termux")) ||
      fs.existsSync("/data/data/com.termux")
  );
}

function platformLabel() {
  if (isTermuxEnv()) return "Termux / Android";
  return `${process.platform} (${process.arch})`;
}

function createPromptHelper() {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const queue = [];
  const waiters = [];
  let closed = false;

  rl.on("line", (line) => {
    if (waiters.length > 0) {
      waiters.shift()(line);
    } else {
      queue.push(line);
    }
  });
  rl.on("close", () => {
    closed = true;
    while (waiters.length > 0) waiters.shift()(null);
  });

  const nextLine = () => {
    if (queue.length > 0) return Promise.resolve(queue.shift());
    if (closed) return Promise.resolve(null);
    return new Promise((resolve) => waiters.push(resolve));
  };

  const ask = async (question, defaultVal = "") => {
    const suffix = defaultVal ? ` ${C.dim}[${defaultVal}]${C.reset}` : "";
    process.stdout.write(`${question}${suffix}: `);
    const raw = await nextLine();
    if (raw === null) {
      process.stdout.write("\n");
      return defaultVal;
    }
    const trimmed = String(raw).trim();
    return trimmed || defaultVal;
  };

  const askRaw = async (question) => {
    process.stdout.write(`${question}: `);
    const raw = await nextLine();
    if (raw === null) {
      process.stdout.write("\n");
      return "";
    }
    return String(raw).trim();
  };

  const close = () => { try { rl.close(); } catch (e) {} };
  const pause = () => { try { rl.pause(); } catch (e) {} };
  const resume = () => { try { rl.resume(); } catch (e) {} };

  return { ask, askRaw, close, pause, resume };
}

function serializeEnv(entries) {
  return Object.entries(entries)
    .map(([k, v]) => `${k}=${v === undefined || v === null ? "" : String(v)}`)
    .join("\n") + "\n";
}

async function runSetupWizard(cfg) {
  const prompt = createPromptHelper();
  try {
    box("AGY Web — Setup Wizard", `${platformLabel()} · Node ${process.version}`);

    let agyVer = await agy.getAgyVersion(cfg);
    const hasAgy = Boolean(agyVer && agyVer !== "unknown");
    console.log(`  ${C.dim}OS / Arch${C.reset}  : ${platformLabel()}`);
    console.log(`  ${C.dim}AGY CLI${C.reset}    : ${hasAgy ? `${C.green}✓ ${cfg.agyBin} (${agyVer})${C.reset}` : `${C.yellow}! belum terdeteksi (${cfg.agyBin})${C.reset}`}`);

    if (!hasAgy) {
      console.log("");
      console.log(`${C.bold}1) Install AGY CLI${C.reset}`);
      const isTermux = isTermuxEnv();
      const isWin = process.platform === "win32";
      if (isTermux) {
        console.log(`   ${C.dim}Termux terdeteksi (installer resmi Google belum mendukung Bionic/VA39).${C.reset}`);
        console.log(`   ${C.cyan}[1]${C.reset} Install native Termux (komunitas: wallentx/antigravity-cli-termux)`);
        console.log(`   ${C.cyan}[2]${C.reset} Tampilkan panduan proot-distro (Ubuntu/Debian + installer resmi)`);
        console.log(`   ${C.cyan}[0]${C.reset} Lewati`);
        const choice = await prompt.ask("   Pilih opsi", "0");
        if (choice === "1") {
          prompt.pause();
          spawnSync("bash", ["-c", "curl -fsSL https://raw.githubusercontent.com/wallentx/antigravity-cli-termux/dev/install.sh | bash"], {
            stdio: "inherit",
            env: process.env
          });
          prompt.resume();
          agyVer = await agy.getAgyVersion(cfg);
          console.log(agyVer && agyVer !== "unknown"
            ? `   ${C.green}[ok]${C.reset} AGY CLI terpasang (${agyVer})`
            : `   ${C.yellow}[warn]${C.reset} Buka ulang terminal Termux jika PATH 'agy' belum aktif.`);
        } else if (choice === "2") {
          console.log(`   ${C.cyan}pkg install -y proot-distro && proot-distro install ubuntu && proot-distro login ubuntu${C.reset}`);
          console.log(`   ${C.cyan}curl -fsSL https://antigravity.google/cli/install.sh | bash${C.reset}`);
        }
      } else {
        const doInstall = await prompt.ask("   Download & install 'agy' CLI resmi sekarang? (y/N)", "N");
        if (/^y(es|a)?$/i.test(doInstall)) {
          prompt.pause();
          if (isWin) {
            spawnSync("powershell", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", "irm https://antigravity.google/cli/install.ps1 | iex"], {
              stdio: "inherit",
              env: process.env
            });
          } else {
            spawnSync("bash", ["-c", "curl -fsSL https://antigravity.google/cli/install.sh | bash"], {
              stdio: "inherit",
              env: process.env
            });
          }
          prompt.resume();
          agyVer = await agy.getAgyVersion(cfg);
          console.log(agyVer && agyVer !== "unknown"
            ? `   ${C.green}[ok]${C.reset} AGY CLI terpasang (${agyVer})`
            : `   ${C.yellow}[warn]${C.reset} Buka terminal baru jika PATH 'agy' belum termuat.`);
        }
      }
    }

    const vaultInfo = agy.getVaultStatus(cfg);
    console.log(`  ${C.dim}Akun AGY${C.reset}   : ${vaultInfo.loggedIn ? `${C.green}✓ ${vaultInfo.email || "Aktif"}${C.reset}` : `${C.yellow}belum login${C.reset}`}`);

    if (!vaultInfo.loggedIn && agyVer && agyVer !== "unknown") {
      console.log("");
      const doLogin = await prompt.ask("   Login akun AGY sekarang via CLI? (y/N)", "N");
      if (/^y(es|a)?$/i.test(doLogin)) {
        agy.ensureSessionMarker(cfg);
        prompt.pause();
        spawnSync(cfg.agyBin, ["login"], {
          cwd: cfg.homeDir,
          stdio: "inherit",
          env: agy.buildChildEnv(cfg),
          shell: agy.needsShell(cfg.agyBin)
        });
        prompt.resume();
        const after = agy.getVaultStatus(cfg);
        console.log(after.loggedIn
          ? `   ${C.green}[ok]${C.reset} Login sebagai ${after.email || "aktif"}`
          : `   ${C.dim}Login dilewati (bisa login nanti dari Web UI).${C.reset}`);
      }
    }

    console.log(`\n${C.bold}Jaringan & Workspace${C.reset}`);
    let port = cfg.port || 8095;
    while (true) {
      const portAns = await prompt.ask("   Port HTTP", String(port));
      const parsed = parseInt(portAns, 10);
      if (Number.isFinite(parsed) && parsed >= 1 && parsed <= 65535) {
        port = parsed;
        break;
      }
      console.log(`   ${C.yellow}[warn]${C.reset} Port tidak valid. Masukkan angka 1–65535.`);
    }

    let workspaceDir = cfg.workspaceDir;
    while (true) {
      const wsAns = await prompt.ask("   Folder workspace default", workspaceDir);
      const resolved = path.resolve(wsAns);
      if (fs.existsSync(resolved) && fs.statSync(resolved).isDirectory()) {
        workspaceDir = resolved;
        break;
      }
      console.log(`   ${C.yellow}[warn]${C.reset} Folder tidak ditemukan: ${resolved}`);
    }

    console.log(`   ${C.cyan}[1]${C.reset} 127.0.0.1 (hanya perangkat ini / aman)`);
    console.log(`   ${C.cyan}[2]${C.reset} 0.0.0.0 (LAN / akses dari HP/PC lain)`);
    const bindDefault = cfg.host === "0.0.0.0" ? "2" : "1";
    const bindPick = await prompt.ask("   Bind address (1/2 atau ketik IP)", bindDefault);
    const host = bindPick === "1" ? "127.0.0.1" : bindPick === "2" ? "0.0.0.0" : (bindPick || "127.0.0.1");
    const isLoopback = host === "127.0.0.1" || host === "localhost" || host === "::1";

    console.log(`\n${C.bold}Keamanan (Password Web)${C.reset}`);
    let password = cfg.password || "";
    if (password) {
      console.log(`   ${C.cyan}[1]${C.reset} Pertahankan password saat ini`);
      console.log(`   ${C.cyan}[2]${C.reset} Ganti password baru`);
      console.log(`   ${C.cyan}[3]${C.reset} Hapus password`);
      const pChoice = await prompt.ask("   Pilih", "1");
      if (pChoice === "2") {
        password = await prompt.askRaw("   Password web baru");
      } else if (pChoice === "3") {
        password = "";
      }
    } else {
      const hint = isLoopback
        ? "   Password web (Enter = tanpa password di localhost)"
        : "   Password web (disarankan isi untuk akses non-localhost)";
      password = await prompt.askRaw(hint);
    }

    const envDir = path.dirname(cfg.envFilePath);
    fs.mkdirSync(envDir, { recursive: true });
    fs.writeFileSync(cfg.envFilePath, serializeEnv({
      HOST: host,
      PORT: port,
      WORKSPACE_DIR: workspaceDir,
      AGY_WEB_PASSWORD: password,
      AGY_WEB_NO_AUTH: !password && isLoopback ? "0" : (!password ? "1" : "0"),
      AGY_BIN: cfg.agyBin !== "agy" ? cfg.agyBin : ""
    }), { mode: 0o600 });
    try { fs.chmodSync(cfg.envFilePath, 0o600); } catch (e) {}

    console.log(`\n   ${C.green}[ok]${C.reset} Konfigurasi tersimpan ke: ${cfg.envFilePath}`);

    const shownHost = host === "0.0.0.0" ? "127.0.0.1" : host;
    console.log(`\n${C.bold}Jalankan AGY Web?${C.reset}`);
    console.log(`   ${C.cyan}[1]${C.reset} Jalankan di background (daemon: agy-web start)`);
    console.log(`   ${C.cyan}[2]${C.reset} Jalankan di foreground (Ctrl+C untuk berhenti)`);
    console.log(`   ${C.cyan}[0]${C.reset} Selesai tanpa menjalankan`);
    const runChoice = await prompt.ask("   Pilih", "1");

    box("Setup Selesai", `http://${shownHost}:${port}`);
    console.log(`  URL       : ${C.cyan}http://${shownHost}:${port}${C.reset}`);
    console.log(`  Workspace : ${workspaceDir}`);
    console.log(`  Auth      : ${password ? `${C.green}Password aktif${C.reset}` : `${C.yellow}Tanpa password${C.reset}`}`);
    console.log(`\n  Perintah cepat:`);
    console.log(`    ${C.cyan}agy-web status${C.reset}   Cek status server`);
    console.log(`    ${C.cyan}agy-web logs${C.reset}     Lihat log terbaru`);
    console.log(`    ${C.cyan}agy-web restart${C.reset}  Restart background server`);
    console.log(`    ${C.cyan}agy-web stop${C.reset}     Hentikan background server\n`);

    prompt.close();
    if (runChoice === "0") return null;
    return {
      host,
      port,
      workspaceDir,
      password,
      mode: runChoice === "2" ? "foreground" : "background"
    };
  } catch (e) {
    prompt.close();
    throw e;
  }
}

module.exports = { runSetupWizard, box, C };
