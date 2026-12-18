"use strict";

const fs = require("fs");
const path = require("path");
const readline = require("readline");
const { spawnSync } = require("child_process");

const agy = require("./agy");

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
    const suffix = defaultVal ? ` [${defaultVal}]` : "";
    process.stdout.write(`${question}${suffix}: `);
    const raw = await nextLine();
    if (raw === null) {
      process.stdout.write("\n");
      return defaultVal;
    }
    const trimmed = String(raw).trim();
    return trimmed || defaultVal;
  };

  const close = () => { try { rl.close(); } catch (e) {} };
  const pause = () => { try { rl.pause(); } catch (e) {} };
  const resume = () => { try { rl.resume(); } catch (e) {} };

  return { ask, close, pause, resume };
}

function serializeEnv(entries) {
  return Object.entries(entries)
    .map(([k, v]) => `${k}=${v === undefined || v === null ? "" : String(v)}`)
    .join("\n") + "\n";
}

async function runSetupWizard(cfg) {
  const prompt = createPromptHelper();
  try {
    console.log("");
    console.log("  ==========================================");
    console.log("    AGY Web - Setup Wizard");
    console.log("  ==========================================");
    console.log(`  OS        : ${process.platform} (${process.arch})`);
    console.log(`  Node.js   : ${process.version}`);
    console.log(`  AGY CLI   : ${cfg.agyBin}`);

    const agyVer = await agy.getAgyVersion(cfg);
    if (agyVer && agyVer !== "unknown") {
      console.log(`  AGY Ver   : ${agyVer}`);
    } else {
      console.log("  Warning   : Binary 'agy' belum terdeteksi / tidak bisa dijalankan.");
      console.log("              Pastikan Antigravity CLI resmi ('agy') sudah terpasang.");
    }

    const vaultInfo = agy.getVaultStatus(cfg);
    console.log(`  Akun AGY  : ${vaultInfo.loggedIn ? (vaultInfo.email || "Aktif") : "Belum login"}`);
    console.log("");

    if (!vaultInfo.loggedIn && agyVer && agyVer !== "unknown") {
      const doLogin = await prompt.ask("Belum ada akun AGY aktif. Login sekarang via CLI? (y/N)", "N");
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
        console.log(after.loggedIn ? `  OK: Login sebagai ${after.email || "aktif"}` : "  Login dilewati / belum selesai (bisa login nanti dari Web UI).");
        console.log("");
      }
    }

    const portAns = await prompt.ask("1. Port HTTP", String(cfg.port || 8095));
    const port = Math.max(1, Math.min(65535, parseInt(portAns, 10) || 8095));

    const wsAns = await prompt.ask("2. Folder workspace default", cfg.workspaceDir);
    const workspaceDir = fs.existsSync(wsAns) ? path.resolve(wsAns) : cfg.workspaceDir;

    const hostAns = await prompt.ask("3. Bind address (127.0.0.1 = lokal saja, 0.0.0.0 = LAN/public)", cfg.host || "127.0.0.1");
    const host = hostAns || "127.0.0.1";
    const isLoopback = host === "127.0.0.1" || host === "localhost" || host === "::1";

    const passHint = isLoopback
      ? "4. Password web (kosong = tanpa password di localhost)"
      : "4. Password web (disarankan isi saat bind non-localhost)";
    const password = await prompt.ask(passHint, cfg.password || "");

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

    console.log("");
    console.log(`  Konfigurasi tersimpan ke: ${cfg.envFilePath}`);
    const startNow = await prompt.ask("Jalankan AGY Web sekarang? (Y/n)", "Y");
    prompt.close();
    return /^n(o|ggak)?$/i.test(startNow) ? null : { host, port, workspaceDir, password };
  } catch (e) {
    prompt.close();
    throw e;
  }
}

module.exports = { runSetupWizard };
