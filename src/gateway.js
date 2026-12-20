"use strict";

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { pathToFileURL } = require("url");
const { spawn } = require("child_process");
const agy = require("./agy");

const DEFAULT_CFG = {
  telegram: {
    enabled: false,
    token: "",
    allowedChatIds: [],
    defaultModel: "",
    sessions: {}
  },
  whatsapp: {
    enabled: false,
    allowedNumbers: [],
    defaultModel: "",
    phoneNumber: "",
    sessions: {}
  }
};

function normalizeIdList(val) {
  if (Array.isArray(val)) {
    return Array.from(new Set(val.map(v => String(v || "").trim()).filter(Boolean)));
  }
  return Array.from(new Set(
    String(val || "")
      .split(/[\s,;]+/)
      .map(s => s.trim())
      .filter(Boolean)
  ));
}

function normalizeWaNumber(raw) {
  let d = String(raw || "").replace(/[^0-9]/g, "");
  if (!d) return "";
  if (d.startsWith("0")) d = "62" + d.slice(1);
  return d;
}

function normalizeModel(raw) {
  const s = String(raw || "").trim();
  return /^[a-zA-Z0-9._-]+$/.test(s) ? s : "";
}

function splitMessage(text, maxLen = 4000) {
  const src = String(text || "").trim();
  if (!src) return [];
  if (src.length <= maxLen) return [src];
  const chunks = [];
  let rest = src;
  while (rest.length > maxLen) {
    let cut = rest.lastIndexOf("\n", maxLen);
    if (cut < Math.floor(maxLen * 0.4)) cut = rest.lastIndexOf(" ", maxLen);
    if (cut < Math.floor(maxLen * 0.4)) cut = maxLen;
    chunks.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut).trim();
  }
  if (rest) chunks.push(rest);
  return chunks;
}

function extractAgyResponse(stdout, stderr) {
  let text = agy.stripNoise(stdout || "");
  let convId = "";
  try {
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed === "object") {
      if (parsed.response) text = String(parsed.response);
      else if (parsed.text) text = String(parsed.text);
      if (parsed.conversation_id) convId = String(parsed.conversation_id);
      else if (parsed.conversationId) convId = String(parsed.conversationId);
      else if (parsed.session_id) convId = String(parsed.session_id);
    }
  } catch (e) {
    // Fallback: cari baris JSON terakhir jika output berupa stream-json
    const lines = String(text || "").split(/\r?\n/).filter(Boolean);
    for (let i = lines.length - 1; i >= 0; i--) {
      try {
        const obj = JSON.parse(lines[i]);
        if (obj && obj.response) {
          text = String(obj.response);
          if (obj.conversation_id) convId = String(obj.conversation_id);
          break;
        }
      } catch (e2) {}
    }
  }
  let finalText = String(text || "").trim() || agy.stripNoise(stderr || "").trim();
  const usageIdx = finalText.indexOf("Usage of agy:");
  if (usageIdx > 0) {
    finalText = finalText.slice(0, usageIdx).trim();
  } else if (usageIdx === 0) {
    finalText = finalText.split(/\r?\n/)[0].trim();
  }
  return { text: finalText, convId };
}

function createGatewayManager(cfg) {
  const gatewayPath = path.join(cfg.dataDir, "gateway.json");
  const waEngineDir = path.join(cfg.dataDir, "gateway-wa");
  const waAuthDir = path.join(cfg.dataDir, "wa-auth");
  const logs = [];

  const tgState = {
    status: "stopped", // stopped | running | error
    botUsername: "",
    botName: "",
    lastError: "",
    lastPollAt: null,
    offset: 0,
    abortCtrl: null,
    loopRunning: false,
    stopRequested: false
  };

  const waState = {
    status: "stopped", // stopped | installing | starting | qr | pairing | connected | error
    qrDataUrl: "",
    pairingCode: "",
    userPhone: "",
    userName: "",
    lastError: "",
    installLog: "",
    sock: null,
    stopRequested: false,
    reconnectTimer: null,
    pairingPhone: "",
    pairingRequested: false,
    authMode: "qr" // qr | pairing
  };

  const activeJobs = new Set();

  function addLog(channel, level, msg) {
    logs.unshift({
      ts: new Date().toISOString(),
      channel,
      level,
      msg: String(msg || "").slice(0, 400)
    });
    if (logs.length > 50) logs.length = 50;
  }

  function loadDb() {
    try {
      if (!fs.existsSync(gatewayPath)) {
        return JSON.parse(JSON.stringify(DEFAULT_CFG));
      }
      const d = JSON.parse(fs.readFileSync(gatewayPath, "utf8"));
      return {
        telegram: {
          enabled: Boolean(d?.telegram?.enabled),
          token: String(d?.telegram?.token || "").trim(),
          allowedChatIds: normalizeIdList(d?.telegram?.allowedChatIds),
          defaultModel: normalizeModel(d?.telegram?.defaultModel),
          sessions: (d?.telegram?.sessions && typeof d.telegram.sessions === "object") ? d.telegram.sessions : {}
        },
        whatsapp: {
          enabled: Boolean(d?.whatsapp?.enabled),
          allowedNumbers: normalizeIdList(d?.whatsapp?.allowedNumbers).map(normalizeWaNumber).filter(Boolean),
          defaultModel: normalizeModel(d?.whatsapp?.defaultModel),
          phoneNumber: normalizeWaNumber(d?.whatsapp?.phoneNumber),
          sessions: (d?.whatsapp?.sessions && typeof d.whatsapp.sessions === "object") ? d.whatsapp.sessions : {}
        }
      };
    } catch (e) {
      return JSON.parse(JSON.stringify(DEFAULT_CFG));
    }
  }

  function saveDb(db) {
    fs.mkdirSync(path.dirname(gatewayPath), { recursive: true });
    const tmp = gatewayPath + ".tmp";
    fs.writeFileSync(tmp, JSON.stringify(db, null, 2), { encoding: "utf8", mode: 0o600 });
    fs.renameSync(tmp, gatewayPath);
  }

  function isWaEngineInstalled() {
    return (
      fs.existsSync(path.join(waEngineDir, "node_modules", "@whiskeysockets", "baileys")) &&
      fs.existsSync(path.join(waEngineDir, "node_modules", "qrcode"))
    );
  }

  function appendSessionHistory(channelLabel, senderKey, convId, promptText, replyText, model) {
    try {
      const db = agy.loadChatSessions(cfg);
      if (!Array.isArray(db.sessions)) db.sessions = [];
      const targetId = convId || `${channelLabel}-${crypto.createHash("sha1").update(String(senderKey)).digest("hex").slice(0, 10)}`;
      let sess = db.sessions.find(s => s.id === targetId);
      const now = new Date().toISOString();
      if (!sess) {
        const cleanTitle = `[${channelLabel === "tg" ? "TG" : "WA"}] ${String(promptText || "").replace(/\s+/g, " ").trim().slice(0, 42) || "Percakapan"}`;
        sess = {
          id: targetId,
          title: cleanTitle,
          model: model || "",
          createdAt: now,
          updatedAt: now,
          messages: []
        };
        db.sessions.unshift(sess);
      }
      sess.updatedAt = now;
      if (model) sess.model = model;
      if (!Array.isArray(sess.messages)) sess.messages = [];
      sess.messages.push({ role: "user", text: String(promptText || ""), createdAt: now });
      sess.messages.push({ role: "assistant", text: String(replyText || ""), createdAt: now });
      agy.saveChatSessions(cfg, db);
      return targetId;
    } catch (e) {
      return convId || "";
    }
  }

  async function runPromptForChannel(channel, senderKey, promptText, onBusy) {
    const db = loadDb();
    const chCfg = channel === "telegram" ? db.telegram : db.whatsapp;
    const sessKey = String(senderKey);
    const existing = chCfg.sessions[sessKey] || {};
    const convId = typeof existing === "string" ? existing : String(existing.convId || "");
    const model = normalizeModel(existing.model || chCfg.defaultModel);

    const jobKey = `${channel}:${sessKey}`;
    if (activeJobs.has(jobKey)) {
      return "⏳ Pesan sebelumnya masih diproses oleh AGY. Tunggu sebentar ya.";
    }

    const trimmed = String(promptText || "").trim();
    const lower = trimmed.toLowerCase();

    if (lower === "/help" || lower === "/start") {
      return [
        "🤖 *Daftar Lengkap Slash Command AGY Gateway*",
        "",
        "*Sesi & Gateway:*",
        "• `/id` — Lihat ID chat / nomor kamu",
        "• `/status` — Channel, model, & sesi aktif",
        "• `/new` / `/clear` / `/reset` — Mulai sesi baru",
        "• `/resume` — Daftar sesi tersimpan",
        "• `/rename <judul>` — Ganti nama sesi aktif",
        "• `/model [nama]` — Lihat atau ganti model",
        "• `/context` — Cek konteks sesi aktif",
        "",
        "*Kuota & CLI:*",
        "• `/usage` / `/quota` — Sisa kuota 5 jam & mingguan",
        "• `/credits` — Cek sisa AI credits",
        "• `/skills` — Daftar Agent Skills",
        "• `/agents` — Daftar custom agents",
        "• `/hooks` — Daftar hook event aktif",
        "• `/permissions` — Aturan izin tool CLI",
        "• `/plugin [list|enable|disable|install]` — Kelola plugin",
        "• `/changelog` — Catatan rilis AGY CLI",
        "",
        "*Workspace:*",
        "• `/diff [folder]` — Git diff / file terbaru diubah",
        "• `/tasks` — Stream aktif & proses host",
        "",
        "*Reasoning & Skill (diteruskan ke AGY):*",
        "• `/plan`, `/grill-me`, `/goal`, `/boost`, `/swarm`, `/teamwork`, `/btw`, `/compact`, `/schedule`, `/learn`, `/agy-customizations`, `/antigravity-guide`"
      ].join("\n");
    }
    if (lower === "/id") {
      return `ID ${channel === "telegram" ? "Chat Telegram" : "WhatsApp"} kamu: \`${sessKey}\``;
    }
    if (lower === "/new" || lower === "/reset" || lower === "/clear") {
      delete chCfg.sessions[sessKey];
      saveDb(db);
      return "✅ Sesi baru dimulai. Silakan kirim pertanyaan berikutnya.";
    }
    if (lower === "/status" || lower === "/config") {
      return [
        `📡 Channel: ${channel === "telegram" ? "Telegram" : "WhatsApp"}`,
        `🤖 Model: ${model || "(default CLI)"}`,
        `💬 Sesi: ${convId ? convId.slice(0, 12) : "(baru)"}`,
        `📁 Workspace: ${cfg.workspaceDir}`
      ].join("\n");
    }
    if (lower === "/resume") {
      const sdb = agy.loadChatSessions(cfg);
      const list = (sdb.sessions || []).slice(0, 10);
      if (!list.length) return "ℹ️ Belum ada sesi tersimpan.";
      return [
        "📚 *Sesi Tersimpan (10 terbaru):*",
        ...list.map((s, i) => `${i + 1}. ${s.title || "(tanpa judul)"} — \`${String(s.id || "").slice(0, 8)}\``)
      ].join("\n");
    }
    if (lower.startsWith("/rename ")) {
      const newTitle = trimmed.slice(8).trim();
      if (!convId) return "ℹ️ Belum ada sesi aktif. Kirim pesan dulu.";
      if (!newTitle) return "❌ Masukkan judul baru: `/rename Judul Baru`";
      const sdb = agy.loadChatSessions(cfg);
      const sess = (sdb.sessions || []).find(s => s.id === convId);
      if (!sess) return "ℹ️ Sesi aktif belum tersimpan di riwayat web.";
      sess.title = newTitle.slice(0, 120);
      sess.updatedAt = new Date().toISOString();
      agy.saveChatSessions(cfg, sdb);
      return `✅ Nama sesi diubah menjadi: *${sess.title}*`;
    }
    if (lower === "/model") {
      return `🤖 Model aktif: \`${model || "(default CLI)"}\`\nGanti dengan: \`/model nama-model\``;
    }
    if (lower.startsWith("/model ")) {
      const nextModel = normalizeModel(trimmed.slice(7));
      if (!nextModel) return "❌ Nama model tidak valid.";
      chCfg.sessions[sessKey] = { convId, model: nextModel };
      saveDb(db);
      return `✅ Model untuk chat ini diubah ke: \`${nextModel}\``;
    }

    // Delegasikan semua slash command bawaan AGY CLI ke agy.runSlashCommand()
    const slashMatch = trimmed.match(/^\/([a-zA-Z0-9_-]+)(?:\s+([\s\S]*))?$/);
    const cliSlashCmds = new Set([
      "usage", "quota", "credits", "skills", "agents", "hooks",
      "permissions", "plugin", "plugins", "changelog", "diff", "tasks", "context"
    ]);
    if (slashMatch && cliSlashCmds.has(slashMatch[1].toLowerCase())) {
      const cmd = slashMatch[1].toLowerCase();
      const cmdArgs = (slashMatch[2] || "").trim();
      activeJobs.add(jobKey);
      let busyTimer = null;
      if (typeof onBusy === "function") {
        onBusy();
        busyTimer = setInterval(() => { try { onBusy(); } catch (e) {} }, 4000);
      }
      try {
        const res = await agy.runSlashCommand(cfg, {
          command: cmd,
          args: cmdArgs,
          conversationId: convId,
          activeStreamsCount: activeJobs.size
        });
        if (res && res.ok) return String(res.markdown || res.output || "✅ Selesai.");
        return `❌ ${res?.error || `Gagal menjalankan /${cmd}`}`;
      } catch (e) {
        return `❌ Error menjalankan /${cmd}: ${e.message}`;
      } finally {
        if (busyTimer) clearInterval(busyTimer);
        activeJobs.delete(jobKey);
      }
    }

    activeJobs.add(jobKey);
    let busyTimer = null;
    if (typeof onBusy === "function") {
      onBusy();
      busyTimer = setInterval(() => { try { onBusy(); } catch (e) {} }, 4000);
    }

    try {
      const args = ["--dangerously-skip-permissions", "--output-format", "json"];
      if (model) args.push("--model", model);
      if (convId && /^[a-zA-Z0-9_-]+$/.test(convId)) args.push("--conversation", convId);
      args.push("-p", trimmed);

      const res = await agy.execAsync(cfg.agyBin, args, {
        cwd: cfg.workspaceDir,
        timeout: 180000,
        env: agy.buildChildEnv(cfg)
      });

      const parsed = extractAgyResponse(res.stdout, res.stderr);
      const reply = parsed.text || (res.ok ? "(Respons kosong)" : `❌ Gagal menjalankan AGY (exit ${res.code})`);
      const savedConvId = parsed.convId || convId;

      if (res.ok) {
        const dbAfter = loadDb();
        const target = channel === "telegram" ? dbAfter.telegram : dbAfter.whatsapp;
        target.sessions[sessKey] = { convId: savedConvId || "", model };
        saveDb(dbAfter);
        appendSessionHistory(channel === "telegram" ? "tg" : "wa", sessKey, savedConvId, trimmed, reply, model);
      }
      return reply;
    } catch (e) {
      addLog(channel, "error", `Error prompt (${sessKey}): ${e.message}`);
      return `❌ Error: ${e.message || "Gagal memproses pesan."}`;
    } finally {
      if (busyTimer) clearInterval(busyTimer);
      activeJobs.delete(jobKey);
    }
  }

  // ==================== TELEGRAM ====================
  async function tgApi(token, method, body = null, signal = undefined) {
    const url = `https://api.telegram.org/bot${token}/${method}`;
    const opts = {
      method: body ? "POST" : "GET",
      headers: body ? { "Content-Type": "application/json" } : undefined,
      body: body ? JSON.stringify(body) : undefined,
      signal
    };
    const r = await fetch(url, opts);
    const d = await r.json().catch(() => ({}));
    if (!r.ok || !d.ok) {
      throw new Error(d.description || `Telegram API error (${r.status})`);
    }
    return d.result;
  }

  async function testTelegramToken(rawToken) {
    const token = String(rawToken || loadDb().telegram.token || "").trim();
    if (!token) return { ok: false, error: "Bot Token Telegram belum diisi." };
    try {
      const me = await tgApi(token, "getMe");
      return { ok: true, bot: { id: me.id, username: me.username, firstName: me.first_name } };
    } catch (e) {
      return { ok: false, error: e.message || "Token Telegram tidak valid." };
    }
  }

  async function sendTelegramText(token, chatId, text) {
    const chunks = splitMessage(text, 3900);
    for (const chunk of chunks) {
      await tgApi(token, "sendMessage", { chat_id: chatId, text: chunk });
    }
  }

  async function runTelegramLoop() {
    if (tgState.loopRunning) return;
    tgState.loopRunning = true;
    tgState.stopRequested = false;
    tgState.lastError = "";

    try {
      const dbInit = loadDb();
      if (!dbInit.telegram.token) {
        tgState.status = "error";
        tgState.lastError = "Bot Token Telegram kosong.";
        return;
      }
      const me = await tgApi(dbInit.telegram.token, "getMe");
      tgState.botUsername = me.username || "";
      tgState.botName = me.first_name || "";
      tgState.status = "running";
      addLog("telegram", "info", `Bot @${tgState.botUsername} terhubung (long polling).`);

      while (!tgState.stopRequested) {
        const db = loadDb();
        const token = db.telegram.token;
        if (!token || !db.telegram.enabled) break;
        const ac = new AbortController();
        tgState.abortCtrl = ac;
        try {
          const updates = await tgApi(token, "getUpdates", {
            offset: tgState.offset,
            timeout: 25,
            allowed_updates: ["message"]
          }, ac.signal);
          tgState.lastPollAt = new Date().toISOString();
          tgState.lastError = "";

          for (const upd of (updates || [])) {
            tgState.offset = Math.max(tgState.offset, (upd.update_id || 0) + 1);
            const msg = upd.message;
            if (!msg || !msg.chat) continue;
            const chatId = String(msg.chat.id);
            const text = String(msg.text || msg.caption || "").trim();
            if (!text) continue;

            const allow = db.telegram.allowedChatIds || [];
            if (allow.length > 0 && !allow.includes(chatId)) {
              addLog("telegram", "warn", `Akses ditolak dari chat ID ${chatId}`);
              await sendTelegramText(token, chatId, `⛔ Chat ID kamu (\`${chatId}\`) belum ada di whitelist AGY Web. Tambahkan di menu Gateway.`).catch(() => {});
              continue;
            }
            if (allow.length === 0 && text.trim().toLowerCase() === "/id") {
              await sendTelegramText(token, chatId, `ID Chat Telegram kamu: ${chatId}\nTambahkan ID ini ke whitelist AGY Web.`).catch(() => {});
              continue;
            }
            if (allow.length === 0) {
              addLog("telegram", "info", `Pesan dari chat ID ${chatId} (whitelist kosong — diizinkan sementara? tidak, kirim ID)`);
              await sendTelegramText(token, chatId, `🔐 Whitelist belum diisi.\nID Chat kamu: ${chatId}\nMasukkan ID ini ke "Whitelist Chat ID" di menu Gateway AGY Web lalu simpan.`).catch(() => {});
              continue;
            }

            addLog("telegram", "info", `Pesan masuk dari ${chatId}: ${text.slice(0, 60)}`);
            runPromptForChannel("telegram", chatId, text, () => {
              tgApi(token, "sendChatAction", { chat_id: chatId, action: "typing" }).catch(() => {});
            }).then(async (reply) => {
              await sendTelegramText(token, chatId, reply).catch((err) => {
                addLog("telegram", "error", `Gagal kirim balasan: ${err.message}`);
              });
            });
          }
        } catch (e) {
          if (tgState.stopRequested || e.name === "AbortError") break;
          tgState.lastError = e.message || "Polling error";
          addLog("telegram", "error", `Polling error: ${tgState.lastError}`);
          await new Promise(r => setTimeout(r, 3500));
        } finally {
          tgState.abortCtrl = null;
        }
      }
    } catch (e) {
      tgState.status = "error";
      tgState.lastError = e.message || "Gagal memulai Telegram bot";
      addLog("telegram", "error", tgState.lastError);
    } finally {
      tgState.loopRunning = false;
      if (tgState.status !== "error") tgState.status = "stopped";
    }
  }

  function startTelegram() {
    const db = loadDb();
    if (!db.telegram.token) return { ok: false, error: "Bot Token Telegram belum diisi." };
    db.telegram.enabled = true;
    saveDb(db);
    if (!tgState.loopRunning) runTelegramLoop();
    return { ok: true, status: tgState.status };
  }

  function stopTelegram() {
    tgState.stopRequested = true;
    if (tgState.abortCtrl) {
      try { tgState.abortCtrl.abort(); } catch (e) {}
      tgState.abortCtrl = null;
    }
    const db = loadDb();
    db.telegram.enabled = false;
    saveDb(db);
    tgState.status = "stopped";
    addLog("telegram", "info", "Telegram gateway dihentikan.");
    return { ok: true };
  }

  // ==================== WHATSAPP (BAILEYS OPTIONAL) ====================
  function installWaEngine() {
    if (isWaEngineInstalled()) return Promise.resolve({ ok: true, alreadyInstalled: true });
    if (waState.status === "installing") return Promise.resolve({ ok: true, installing: true });

    fs.mkdirSync(waEngineDir, { recursive: true });
    const pkgPath = path.join(waEngineDir, "package.json");
    if (!fs.existsSync(pkgPath)) {
      fs.writeFileSync(pkgPath, JSON.stringify({ name: "agy-web-wa-engine", private: true }, null, 2));
    }

    waState.status = "installing";
    waState.installLog = "Menginstal @whiskeysockets/baileys & qrcode...";
    waState.lastError = "";
    addLog("whatsapp", "info", "Memulai instalasi engine WhatsApp (Baileys + QR)...");

    return new Promise((resolve) => {
      const ch = spawn(process.platform === "win32" ? "npm.cmd" : "npm", [
        "install", "--no-audit", "--no-fund", "@whiskeysockets/baileys", "qrcode", "pino"
      ], {
        cwd: waEngineDir,
        env: process.env
      });

      let out = "";
      const onData = (buf) => {
        out = (out + buf.toString("utf8")).slice(-2000);
        waState.installLog = out.split(/\r?\n/).filter(Boolean).slice(-4).join("\n");
      };
      ch.stdout.on("data", onData);
      ch.stderr.on("data", onData);

      ch.on("close", (code) => {
        if (code === 0 && isWaEngineInstalled()) {
          waState.status = "stopped";
          waState.installLog = "Engine WhatsApp berhasil dipasang.";
          addLog("whatsapp", "info", "Engine WhatsApp berhasil dipasang.");
          resolve({ ok: true });
        } else {
          waState.status = "error";
          waState.lastError = `Gagal instal Baileys (exit ${code}).`;
          addLog("whatsapp", "error", waState.lastError);
          resolve({ ok: false, error: waState.lastError, log: out });
        }
      });
      ch.on("error", (err) => {
        waState.status = "error";
        waState.lastError = err.message || "Gagal menjalankan npm";
        addLog("whatsapp", "error", waState.lastError);
        resolve({ ok: false, error: waState.lastError });
      });
    });
  }

  async function loadWaDeps() {
    const baileysDir = path.join(waEngineDir, "node_modules", "@whiskeysockets", "baileys");
    let baileys;
    try {
      baileys = require(baileysDir);
    } catch (reqErr) {
      let entry = path.join(baileysDir, "lib", "index.js");
      try {
        const pkg = JSON.parse(fs.readFileSync(path.join(baileysDir, "package.json"), "utf8"));
        if (pkg && pkg.main) entry = path.join(baileysDir, pkg.main);
      } catch (e) {}
      baileys = await import(pathToFileURL(entry).href);
    }
    const QRCode = require(path.join(waEngineDir, "node_modules", "qrcode"));
    let pino = null;
    try { pino = require(path.join(waEngineDir, "node_modules", "pino")); } catch (e) {}
    return { baileys, QRCode, pino };
  }

  function clearWaReconnect() {
    if (waState.reconnectTimer) {
      clearTimeout(waState.reconnectTimer);
      waState.reconnectTimer = null;
    }
  }

  async function startWhatsApp(opts = {}) {
    if (!isWaEngineInstalled()) {
      return { ok: false, needInstall: true, error: "Engine WhatsApp belum terpasang. Klik 'Pasang Engine WA' terlebih dahulu." };
    }
    clearWaReconnect();
    if (waState.sock) {
      try { waState.sock.end(); } catch (e) {}
      waState.sock = null;
    }

    const db = loadDb();
    const mode = opts.mode === "pairing" ? "pairing" : "qr";
    const pairingPhone = normalizeWaNumber(opts.phoneNumber || db.whatsapp.phoneNumber || "");
    if (mode === "pairing" && (!pairingPhone || pairingPhone.length < 8)) {
      return { ok: false, error: "Masukkan nomor WhatsApp lengkap dengan kode negara (contoh: 6281234567890)." };
    }

    db.whatsapp.enabled = true;
    if (pairingPhone) db.whatsapp.phoneNumber = pairingPhone;
    saveDb(db);

    waState.stopRequested = false;
    waState.authMode = mode;
    waState.pairingPhone = pairingPhone;
    waState.pairingRequested = false;
    waState.pairingCode = "";
    waState.qrDataUrl = "";
    waState.lastError = "";
    waState.status = "starting";

    try {
      const { baileys, QRCode, pino } = await loadWaDeps();
      const makeWASocket = baileys.default || baileys.makeWASocket;
      const { useMultiFileAuthState, DisconnectReason, fetchLatestBaileysVersion } = baileys;

      fs.mkdirSync(waAuthDir, { recursive: true });
      const { state, saveCreds } = await useMultiFileAuthState(waAuthDir);
      let version;
      try {
        const latest = await fetchLatestBaileysVersion();
        version = latest.version;
      } catch (e) {}

      const logger = pino ? pino({ level: "silent" }) : undefined;
      const sock = makeWASocket({
        ...(version ? { version } : {}),
        auth: state,
        printQRInTerminal: false,
        browser: ["AGY Web", "Chrome", "120.0.0"],
        ...(logger ? { logger } : {})
      });
      waState.sock = sock;

      sock.ev.on("creds.update", saveCreds);

      sock.ev.on("connection.update", async (update) => {
        const { connection, lastDisconnect, qr } = update;

        if (qr && !state.creds.registered) {
          if (waState.authMode === "pairing" && waState.pairingPhone && !waState.pairingRequested) {
            waState.pairingRequested = true;
            try {
              const code = await sock.requestPairingCode(waState.pairingPhone);
              const pretty = String(code || "").replace(/[^A-Z0-9]/gi, "").toUpperCase();
              waState.pairingCode = pretty.length === 8 ? `${pretty.slice(0, 4)}-${pretty.slice(4)}` : pretty;
              waState.status = "pairing";
              addLog("whatsapp", "info", `Pairing code dibuat untuk +${waState.pairingPhone}`);
            } catch (err) {
              waState.status = "error";
              waState.lastError = `Gagal membuat pairing code: ${err.message}`;
              addLog("whatsapp", "error", waState.lastError);
            }
          } else if (waState.authMode !== "pairing") {
            try {
              waState.qrDataUrl = await QRCode.toDataURL(qr, { width: 260, margin: 2 });
              waState.status = "qr";
              addLog("whatsapp", "info", "QR Code WhatsApp siap dipindai.");
            } catch (err) {
              waState.lastError = err.message;
            }
          }
        }

        if (connection === "open") {
          waState.status = "connected";
          waState.qrDataUrl = "";
          waState.pairingCode = "";
          waState.lastError = "";
          const jid = sock.user?.id || "";
          waState.userPhone = normalizeWaNumber(jid.split(":")[0].split("@")[0]);
          waState.userName = sock.user?.name || "";
          addLog("whatsapp", "info", `WhatsApp terhubung (+${waState.userPhone || "?"})`);
        }

        if (connection === "close") {
          const code = lastDisconnect?.error?.output?.statusCode;
          const loggedOut = code === DisconnectReason?.loggedOut;
          waState.sock = null;
          if (waState.stopRequested) {
            waState.status = "stopped";
            return;
          }
          if (loggedOut) {
            waState.status = "stopped";
            waState.userPhone = "";
            waState.userName = "";
            waState.qrDataUrl = "";
            waState.pairingCode = "";
            waState.lastError = "Sesi WhatsApp keluar (logged out). Hubungkan ulang dengan QR / Pairing Code.";
            try { fs.rmSync(waAuthDir, { recursive: true, force: true }); } catch (e) {}
            const dbOut = loadDb();
            dbOut.whatsapp.enabled = false;
            saveDb(dbOut);
            addLog("whatsapp", "warn", waState.lastError);
            return;
          }
          waState.status = "starting";
          addLog("whatsapp", "warn", `Koneksi WA terputus (code ${code || "?"}), menyambung ulang...`);
          waState.reconnectTimer = setTimeout(() => {
            if (!waState.stopRequested) startWhatsApp({ mode: waState.authMode, phoneNumber: waState.pairingPhone });
          }, 3500);
        }
      });

      sock.ev.on("messages.upsert", async ({ messages, type }) => {
        if (type !== "notify") return;
        const dbNow = loadDb();
        for (const msg of (messages || [])) {
          if (!msg.message) continue;
          const jid = msg.key?.remoteJid || "";
          if (!jid || jid === "status@broadcast" || jid.endsWith("@g.us")) continue;
          if (msg.key?.fromMe) continue; // hindari loop balasan sendiri

          const senderNum = normalizeWaNumber(jid.split("@")[0].split(":")[0]);
          const text = String(
            msg.message.conversation ||
            msg.message.extendedTextMessage?.text ||
            msg.message.imageMessage?.caption ||
            msg.message.videoMessage?.caption ||
            ""
          ).trim();
          if (!text) continue;

          const allow = dbNow.whatsapp.allowedNumbers || [];
          if (allow.length === 0) {
            addLog("whatsapp", "info", `Pesan WA dari +${senderNum} (whitelist kosong)`);
            await sock.sendMessage(jid, { text: `🔐 Whitelist WhatsApp AGY Web belum diisi.\nNomor kamu: ${senderNum}\nTambahkan nomor ini di menu Gateway.` }).catch(() => {});
            continue;
          }
          if (!allow.includes(senderNum)) {
            addLog("whatsapp", "warn", `Akses WA ditolak dari +${senderNum}`);
            continue;
          }

          addLog("whatsapp", "info", `Pesan WA masuk dari +${senderNum}: ${text.slice(0, 60)}`);
          runPromptForChannel("whatsapp", senderNum, text, () => {
            sock.sendPresenceUpdate("composing", jid).catch(() => {});
          }).then(async (reply) => {
            const chunks = splitMessage(reply, 3500);
            for (const c of chunks) {
              await sock.sendMessage(jid, { text: c }).catch((err) => {
                addLog("whatsapp", "error", `Gagal kirim WA: ${err.message}`);
              });
            }
          });
        }
      });

      return { ok: true, status: waState.status };
    } catch (e) {
      waState.status = "error";
      waState.lastError = e.message || "Gagal memulai WhatsApp gateway";
      addLog("whatsapp", "error", waState.lastError);
      return { ok: false, error: waState.lastError };
    }
  }

  function stopWhatsApp(logout = false) {
    waState.stopRequested = true;
    clearWaReconnect();
    if (waState.sock) {
      try {
        if (logout) waState.sock.logout().catch(() => {});
        else waState.sock.end();
      } catch (e) {}
      waState.sock = null;
    }
    const db = loadDb();
    db.whatsapp.enabled = false;
    saveDb(db);
    if (logout) {
      try { fs.rmSync(waAuthDir, { recursive: true, force: true }); } catch (e) {}
      waState.userPhone = "";
      waState.userName = "";
    }
    waState.qrDataUrl = "";
    waState.pairingCode = "";
    waState.status = "stopped";
    addLog("whatsapp", "info", logout ? "WhatsApp logout & sesi dihapus." : "WhatsApp gateway dihentikan.");
    return { ok: true };
  }

  function getStatus() {
    const db = loadDb();
    return {
      ok: true,
      telegram: {
        enabled: db.telegram.enabled,
        tokenConfigured: Boolean(db.telegram.token),
        tokenMasked: db.telegram.token ? `${db.telegram.token.slice(0, 6)}••••${db.telegram.token.slice(-4)}` : "",
        allowedChatIds: db.telegram.allowedChatIds,
        defaultModel: db.telegram.defaultModel,
        status: tgState.status,
        botUsername: tgState.botUsername,
        botName: tgState.botName,
        lastError: tgState.lastError,
        lastPollAt: tgState.lastPollAt,
        sessionCount: Object.keys(db.telegram.sessions || {}).length
      },
      whatsapp: {
        enabled: db.whatsapp.enabled,
        engineInstalled: isWaEngineInstalled(),
        allowedNumbers: db.whatsapp.allowedNumbers,
        defaultModel: db.whatsapp.defaultModel,
        phoneNumber: db.whatsapp.phoneNumber,
        status: waState.status,
        qrDataUrl: waState.qrDataUrl,
        pairingCode: waState.pairingCode,
        userPhone: waState.userPhone,
        userName: waState.userName,
        lastError: waState.lastError,
        installLog: waState.installLog,
        sessionCount: Object.keys(db.whatsapp.sessions || {}).length
      },
      logs: logs.slice(0, 30)
    };
  }

  function saveConfig(payload = {}) {
    const db = loadDb();
    if (payload.telegram && typeof payload.telegram === "object") {
      if (typeof payload.telegram.token === "string" && payload.telegram.token.trim()) {
        db.telegram.token = payload.telegram.token.trim();
      } else if (payload.telegram.clearToken) {
        db.telegram.token = "";
      }
      if ("allowedChatIds" in payload.telegram) {
        db.telegram.allowedChatIds = normalizeIdList(payload.telegram.allowedChatIds);
      }
      if ("defaultModel" in payload.telegram) {
        db.telegram.defaultModel = normalizeModel(payload.telegram.defaultModel);
      }
    }
    if (payload.whatsapp && typeof payload.whatsapp === "object") {
      if ("allowedNumbers" in payload.whatsapp) {
        db.whatsapp.allowedNumbers = normalizeIdList(payload.whatsapp.allowedNumbers).map(normalizeWaNumber).filter(Boolean);
      }
      if ("defaultModel" in payload.whatsapp) {
        db.whatsapp.defaultModel = normalizeModel(payload.whatsapp.defaultModel);
      }
      if ("phoneNumber" in payload.whatsapp) {
        db.whatsapp.phoneNumber = normalizeWaNumber(payload.whatsapp.phoneNumber);
      }
    }
    saveDb(db);
    addLog("system", "info", "Konfigurasi gateway disimpan.");
    return getStatus();
  }

  function autoStart() {
    const db = loadDb();
    if (db.telegram.enabled && db.telegram.token) {
      runTelegramLoop();
    }
    if (db.whatsapp.enabled && isWaEngineInstalled() && fs.existsSync(waAuthDir)) {
      startWhatsApp({ mode: "qr" });
    }
  }

  function shutdown() {
    tgState.stopRequested = true;
    if (tgState.abortCtrl) { try { tgState.abortCtrl.abort(); } catch (e) {} }
    waState.stopRequested = true;
    clearWaReconnect();
    if (waState.sock) { try { waState.sock.end(); } catch (e) {} }
  }

  return {
    getStatus,
    saveConfig,
    testTelegramToken,
    startTelegram,
    stopTelegram,
    installWaEngine,
    startWhatsApp,
    stopWhatsApp,
    autoStart,
    shutdown
  };
}

module.exports = { createGatewayManager };
