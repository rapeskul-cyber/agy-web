"use strict";

const http = require("http");
const fs = require("fs");
const path = require("path");
const os = require("os");
const crypto = require("crypto");
const { spawn } = require("child_process");

const agy = require("./agy");
const importer = require("./importer");

const MIME_MEDIA = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".svg": "image/svg+xml",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".mov": "video/quicktime",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".ogg": "audio/ogg",
  ".m4a": "audio/mp4"
};

function parseCookies(req) {
  const out = {};
  const raw = req.headers.cookie || "";
  for (const part of raw.split(";")) {
    const idx = part.indexOf("=");
    if (idx > 0) out[part.slice(0, idx).trim()] = decodeURIComponent(part.slice(idx + 1).trim());
  }
  return out;
}

function safeEqualStr(a, b) {
  const ab = Buffer.from(String(a || ""), "utf8");
  const bb = Buffer.from(String(b || ""), "utf8");
  if (ab.length !== bb.length) return false;
  return crypto.timingSafeEqual(ab, bb);
}

function readJsonBody(req, maxBytes = 2 * 1024 * 1024) {
  return new Promise((resolve) => {
    let body = "";
    let size = 0;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size <= maxBytes) body += chunk.toString();
    });
    req.on("end", () => {
      try { resolve(JSON.parse(body || "{}")); } catch (e) { resolve({}); }
    });
  });
}

function sendJson(res, code, data, extraHeaders = {}) {
  res.writeHead(code, { "Content-Type": "application/json; charset=utf-8", ...extraHeaders });
  res.end(JSON.stringify(data));
}

function startServer(cfg) {
  agy.ensureSessionMarker(cfg);
  const authSessions = new Set();
  const activeStreams = new Map();
  let cachedAgyVersion = "";
  const agyVersionPromise = agy.getAgyVersion(cfg).then(v => { cachedAgyVersion = v; return v; }).catch(() => "unknown");

  const isAuthed = (req) => {
    if (!cfg.authEnabled) return true;
    const c = parseCookies(req);
    return Boolean(c.agy_web_sid && authSessions.has(c.agy_web_sid));
  };

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, `http://${req.headers.host || "localhost"}`);

    if (url.pathname === "/api/login" && req.method === "POST") {
      if (!cfg.authEnabled) return sendJson(res, 200, { ok: true, authEnabled: false });
      const { password } = await readJsonBody(req);
      if (safeEqualStr(password, cfg.password)) {
        const sid = crypto.randomBytes(24).toString("hex");
        authSessions.add(sid);
        return sendJson(res, 200, { ok: true }, {
          "Set-Cookie": `agy_web_sid=${sid}; HttpOnly; Path=/; SameSite=Lax; Max-Age=604800`
        });
      }
      return sendJson(res, 401, { ok: false, error: "Password salah." });
    }

    if (url.pathname === "/api/logout" && req.method === "POST") {
      const c = parseCookies(req);
      if (c.agy_web_sid) authSessions.delete(c.agy_web_sid);
      return sendJson(res, 200, { ok: true }, { "Set-Cookie": "agy_web_sid=; HttpOnly; Path=/; Max-Age=0" });
    }

    if (url.pathname === "/api/session") {
      return sendJson(res, 200, { authenticated: isAuthed(req), authEnabled: cfg.authEnabled });
    }

    if (url.pathname.startsWith("/api/") && !isAuthed(req)) {
      return sendJson(res, 401, { ok: false, error: "Unauthorized" });
    }

    if (url.pathname === "/api/overview" && req.method === "GET") {
      if (!cachedAgyVersion) await agyVersionPromise;
      const vaultInfo = agy.getVaultStatus(cfg);
      const db = agy.loadChatSessions(cfg);
      const totals = { input: 0, output: 0, thinking: 0, total: 0 };
      for (const ss of db.sessions) {
        const ut = ss.usageTotals || {};
        totals.input += ut.input || 0;
        totals.output += ut.output || 0;
        totals.thinking += ut.thinking || 0;
        totals.total += ut.total || 0;
      }
      const totalMemMB = Math.round(os.totalmem() / (1024 * 1024));
      const freeMemMB = Math.round(os.freemem() / (1024 * 1024));
      return sendJson(res, 200, {
        ok: true,
        host: {
          hostname: os.hostname(),
          platform: `${os.platform()} ${os.arch()}`,
          user: (() => { try { return os.userInfo().username; } catch (e) { return "user"; } })(),
          nodeVersion: process.version,
          agyVersion: cachedAgyVersion || "1.x",
          workspaceDir: cfg.workspaceDir,
          ram: { totalMB: totalMemMB, usedMB: totalMemMB - freeMemMB, freeMB: freeMemMB }
        },
        agyLoggedIn: vaultInfo.loggedIn,
        agyEmail: vaultInfo.email,
        agyAccounts: vaultInfo.accounts,
        sessionStats: { count: db.sessions.length, ...totals }
      });
    }

    if (url.pathname === "/api/workspace" && req.method === "POST") {
      const { dir } = await readJsonBody(req);
      if (!dir || !String(dir).trim()) {
        return sendJson(res, 400, { ok: false, error: "Path folder wajib diisi." });
      }
      const target = path.resolve(cfg.workspaceDir, String(dir).trim());
      try {
        const st = fs.statSync(target);
        if (!st.isDirectory()) return sendJson(res, 400, { ok: false, error: `Bukan folder: ${target}` });
        cfg.workspaceDir = fs.realpathSync(target);
        return sendJson(res, 200, { ok: true, workspaceDir: cfg.workspaceDir });
      } catch (e) {
        return sendJson(res, 400, { ok: false, error: `Folder tidak ditemukan: ${target}` });
      }
    }

    if (url.pathname === "/api/fs/list" && req.method === "GET") {
      const reqDir = url.searchParams.get("dir") || cfg.workspaceDir || cfg.homeDir;
      const target = path.resolve(cfg.workspaceDir, reqDir);
      try {
        const st = fs.statSync(target);
        if (!st.isDirectory()) return sendJson(res, 400, { ok: false, error: `Bukan folder: ${target}` });
        const real = fs.realpathSync(target);
        const parent = path.dirname(real);
        const entries = fs.readdirSync(real, { withFileTypes: true });
        const dirs = [];
        for (const ent of entries) {
          if (ent.isDirectory()) {
            dirs.push({ name: ent.name, path: path.join(real, ent.name), hidden: ent.name.startsWith(".") });
          }
        }
        dirs.sort((a, b) => (a.hidden !== b.hidden ? (a.hidden ? 1 : -1) : a.name.localeCompare(b.name)));
        return sendJson(res, 200, {
          ok: true,
          current: real,
          parent: parent !== real ? parent : null,
          home: cfg.homeDir,
          dirs: dirs.slice(0, 200)
        });
      } catch (e) {
        return sendJson(res, 400, { ok: false, error: `Tidak bisa membaca folder: ${target}` });
      }
    }

    if (url.pathname === "/api/server/stop" && req.method === "POST") {
      sendJson(res, 200, { ok: true, message: "Server AGY Web dimatikan." });
      setTimeout(() => {
        try {
          const cur = fs.readFileSync(cfg.pidPath, "utf8").trim();
          if (cur === String(process.pid)) fs.unlinkSync(cfg.pidPath);
        } catch (e) {}
        try { server.close(); } catch (e) {}
        process.exit(0);
      }, 200);
      return;
    }

    if (url.pathname === "/api/agy/usage" && req.method === "GET") {
      const d = await agy.fetchUsage(cfg);
      return sendJson(res, 200, d);
    }

    if (url.pathname === "/api/agy/models" && req.method === "GET") {
      const d = await agy.fetchModels(cfg);
      return sendJson(res, 200, d);
    }

    if (url.pathname === "/api/agy/logout" && req.method === "POST") {
      agy.writeHostToken(cfg, "");
      return sendJson(res, 200, { ok: true, message: "Semua akun AGY dimatikan (tetap tersimpan di Brankas)." });
    }

    if (url.pathname === "/api/agy/vault/activate" && req.method === "POST") {
      const { email } = await readJsonBody(req);
      const vault = agy.loadVault(cfg);
      const acc = vault.accounts.find(a => a.email.toLowerCase() === String(email || "").toLowerCase());
      if (!acc) return sendJson(res, 404, { ok: false, error: "Akun tidak ditemukan di Brankas." });
      agy.writeHostToken(cfg, acc.tokenJson);
      return sendJson(res, 200, { ok: true, email: acc.email, message: `Akun aktif diganti ke ${acc.email}` });
    }

    if (url.pathname === "/api/agy/vault/delete" && req.method === "POST") {
      const { email } = await readJsonBody(req);
      const vault = agy.loadVault(cfg);
      const before = vault.accounts.length;
      vault.accounts = vault.accounts.filter(a => a.email.toLowerCase() !== String(email || "").toLowerCase());
      if (vault.accounts.length === before) return sendJson(res, 404, { ok: false, error: "Akun tidak ditemukan." });
      agy.saveVault(cfg, vault);
      return sendJson(res, 200, { ok: true, message: `${email} dihapus dari Brankas.` });
    }

    if (url.pathname === "/api/agy/login/start" && req.method === "POST") {
      const d = await agy.startHostLogin(cfg);
      return sendJson(res, d.ok ? 200 : 500, d);
    }

    if (url.pathname === "/api/agy/login/complete" && req.method === "POST") {
      const { code } = await readJsonBody(req);
      const d = await agy.completeHostLogin(cfg, code);
      return sendJson(res, d.ok ? 200 : (d.status || 400), d);
    }

    if (url.pathname === "/api/agy/chat/sessions" && req.method === "GET") {
      const db = agy.loadChatSessions(cfg);
      const list = [...db.sessions]
        .sort((a, b) => (b.updatedAt || "").localeCompare(a.updatedAt || ""))
        .map(ss => ({
          id: ss.id,
          title: ss.title,
          model: ss.model,
          updatedAt: ss.updatedAt,
          messageCount: (ss.messages || []).length
        }));
      return sendJson(res, 200, { ok: true, sessions: list });
    }

    if (url.pathname === "/api/agy/chat/sessions/get" && req.method === "POST") {
      const { id } = await readJsonBody(req);
      const db = agy.loadChatSessions(cfg);
      const sess = db.sessions.find(x => x.id === id);
      if (!sess) return sendJson(res, 404, { ok: false, error: "Sesi tidak ditemukan." });
      return sendJson(res, 200, { ok: true, session: sess, running: activeStreams.has(id) });
    }

    if (url.pathname === "/api/agy/chat/abort" && req.method === "POST") {
      const { conversationId } = await readJsonBody(req);
      const streamKey = /^[a-zA-Z0-9-]+$/.test(String(conversationId || "")) ? String(conversationId) : "new-host";
      const ch = activeStreams.get(streamKey) || activeStreams.get("new-host");
      if (ch) {
        ch._abortedByUser = true;
        try { ch.kill("SIGKILL"); } catch (e) {}
        activeStreams.delete(streamKey);
      }
      return sendJson(res, 200, { ok: true });
    }

    if (url.pathname === "/api/agy/chat/sessions/rename" && req.method === "POST") {
      const { id, title } = await readJsonBody(req);
      if (!id || !title || !String(title).trim()) {
        return sendJson(res, 400, { ok: false, error: "ID dan judul wajib diisi." });
      }
      const db = agy.loadChatSessions(cfg);
      const sess = db.sessions.find(x => x.id === id);
      if (!sess) return sendJson(res, 404, { ok: false, error: "Sesi tidak ditemukan." });
      sess.title = String(title).trim().slice(0, 80);
      sess.updatedAt = new Date().toISOString();
      agy.saveChatSessions(cfg, db);
      return sendJson(res, 200, { ok: true, session: sess });
    }

    if (url.pathname === "/api/agy/chat/sessions/delete" && req.method === "POST") {
      const { id } = await readJsonBody(req);
      const db = agy.loadChatSessions(cfg);
      const target = db.sessions.find(x => x.id === id);
      if (!target) return sendJson(res, 404, { ok: false, error: "Sesi tidak ditemukan." });
      db.sessions = db.sessions.filter(x => x.id !== id);
      agy.saveChatSessions(cfg, db);
      // Preserve terminal CLI conversation history when removing an imported CLI session from web list
      if (target.importedFrom?.source !== "agy-cli" && /^[a-zA-Z0-9-]+$/.test(String(id || ""))) {
        try { fs.rmSync(path.join(cfg.agyHome, "conversations", id), { recursive: true, force: true }); } catch (e) {}
      }
      return sendJson(res, 200, { ok: true });
    }

    if (url.pathname === "/api/agy/chat/sessions/fork" && req.method === "POST") {
      const { id, title } = await readJsonBody(req);
      const db = agy.loadChatSessions(cfg);
      const src = db.sessions.find(x => x.id === id);
      if (!src) return sendJson(res, 404, { ok: false, error: "Sesi sumber tidak ditemukan." });
      const newId = "fork-" + crypto.randomUUID();
      const now = new Date().toISOString();
      const forked = {
        id: newId,
        title: (title && String(title).trim()) || ("Fork: " + (src.title || "Sesi")).slice(0, 60),
        model: src.model,
        forkedFrom: src.id,
        seedSummary: (src.messages || []).slice(-10).map(m => `${m.role === "user" ? "User" : "Assistant"}: ${String(m.text || "").slice(0, 600)}`).join("\n\n"),
        createdAt: now,
        updatedAt: now,
        messages: JSON.parse(JSON.stringify(src.messages || []))
      };
      db.sessions.push(forked);
      agy.saveChatSessions(cfg, db);
      return sendJson(res, 200, { ok: true, session: forked });
    }

    if (url.pathname === "/api/agy/chat/sessions/rewind" && req.method === "POST") {
      const { id, turns } = await readJsonBody(req);
      const count = Math.max(1, Math.min(20, parseInt(turns, 10) || 1));
      const db = agy.loadChatSessions(cfg);
      const sess = db.sessions.find(x => x.id === id);
      if (!sess) return sendJson(res, 404, { ok: false, error: "Sesi tidak ditemukan." });
      const msgs = sess.messages || [];
      let removed = 0;
      for (let i = 0; i < count; i++) {
        if (msgs.length >= 2 && msgs[msgs.length - 1].role === "assistant" && msgs[msgs.length - 2].role === "user") {
          msgs.pop(); msgs.pop(); removed++;
        } else if (msgs.length >= 1) {
          msgs.pop(); removed++;
        }
      }
      sess.messages = msgs;
      sess.needsReseed = true;
      sess.seedSummary = msgs.slice(-10).map(m => `${m.role === "user" ? "User" : "Assistant"}: ${String(m.text || "").slice(0, 600)}`).join("\n\n");
      sess.updatedAt = new Date().toISOString();
      agy.saveChatSessions(cfg, db);
      return sendJson(res, 200, { ok: true, removed, session: sess });
    }

    if (url.pathname === "/api/agy/chat/sessions/compact" && req.method === "POST") {
      const body = await readJsonBody(req);
      const d = await agy.compactSession(cfg, body);
      return sendJson(res, d.ok ? 200 : (d.status || 500), d);
    }

    if (url.pathname === "/api/agy/chat/import/discover" && req.method === "GET") {
      const d = await importer.discoverAllSessions(cfg);
      return sendJson(res, 200, d);
    }

    if (url.pathname === "/api/agy/chat/import" && req.method === "POST") {
      const body = await readJsonBody(req, 5 * 1024 * 1024);
      const d = importer.importSession(cfg, body);
      return sendJson(res, d.ok ? 200 : (d.status || 400), d);
    }

    if (url.pathname === "/api/agy/slash" && req.method === "POST") {
      const body = await readJsonBody(req);
      const d = await agy.runSlashCommand(cfg, { ...body, activeStreamsCount: activeStreams.size });
      return sendJson(res, d.ok ? 200 : (d.status || 400), d);
    }

    if (url.pathname === "/api/agy/upload" && req.method === "POST") {
      const rawName = url.searchParams.get("name") || "file.bin";
      const safeName = path.basename(rawName).replace(/[^a-zA-Z0-9._-]/g, "_") || "file.bin";
      const maxBytes = 25 * 1024 * 1024;
      const chunks = [];
      let total = 0;
      let aborted = false;

      await new Promise((resolve) => {
        req.on("data", (chunk) => {
          if (aborted) return;
          total += chunk.length;
          if (total > maxBytes) {
            aborted = true;
            sendJson(res, 413, { ok: false, error: "Ukuran file melebihi batas 25 MB." });
            req.destroy();
            return resolve();
          }
          chunks.push(chunk);
        });
        req.on("end", () => { if (!aborted) resolve(); });
        req.on("error", () => {
          if (!aborted) {
            aborted = true;
            sendJson(res, 500, { ok: false, error: "Upload gagal." });
            resolve();
          }
        });
      });
      if (aborted) return;

      const buf = Buffer.concat(chunks);
      fs.mkdirSync(cfg.uploadDir, { recursive: true });
      const dest = path.join(cfg.uploadDir, `${Date.now()}-${safeName}`);
      fs.writeFileSync(dest, buf);
      return sendJson(res, 200, { ok: true, name: safeName, path: dest, size: buf.length });
    }

    if (url.pathname === "/api/media" && req.method === "GET") {
      const filePath = url.searchParams.get("path") || "";
      const cleanPath = filePath.replace(/^file:\/\/\/([a-zA-Z]:)/, "$1").replace(/^file:\/\//, "");
      const ext = path.extname(cleanPath).toLowerCase();
      const mime = MIME_MEDIA[ext];
      if (!mime || !path.isAbsolute(cleanPath)) {
        res.writeHead(400);
        return res.end("Invalid media path");
      }
      let stat;
      try {
        stat = fs.statSync(cleanPath);
        if (!stat.isFile()) throw new Error("Not file");
      } catch (e) {
        res.writeHead(404);
        return res.end("Media not found");
      }

      const range = req.headers.range;
      if (range) {
        const m = range.match(/bytes=(\d+)-(\d*)/);
        if (m) {
          const start = parseInt(m[1], 10);
          const end = m[2] ? Math.min(parseInt(m[2], 10), stat.size - 1) : stat.size - 1;
          if (start >= stat.size || start > end) {
            res.writeHead(416, { "Content-Range": `bytes */${stat.size}` });
            return res.end();
          }
          res.writeHead(206, {
            "Content-Range": `bytes ${start}-${end}/${stat.size}`,
            "Accept-Ranges": "bytes",
            "Content-Length": end - start + 1,
            "Content-Type": mime,
            "Cache-Control": "no-store"
          });
          return fs.createReadStream(cleanPath, { start, end }).pipe(res);
        }
      }

      res.writeHead(200, {
        "Content-Type": mime,
        "Content-Length": stat.size,
        "Accept-Ranges": "bytes",
        "Cache-Control": "no-store"
      });
      return fs.createReadStream(cleanPath).pipe(res);
    }

    if (url.pathname === "/api/agy/chat/stream" && req.method === "POST") {
      const { message, model, conversationId, attachments, agentMode, showReasoning, addDirs, isBtw } = await readJsonBody(req);
      const attList = Array.isArray(attachments) ? attachments.filter(a => a && a.path) : [];
      if ((!message || !String(message).trim()) && attList.length === 0) {
        return sendJson(res, 400, { ok: false, error: "Pesan atau file tidak boleh kosong." });
      }
      if (!agy.readHostToken(cfg).trim()) {
        return sendJson(res, 400, { ok: false, error: "Belum ada akun AGY yang aktif. Login / pilih akun di Brankas dulu." });
      }

      const baseText = String(message || "").trim() || "Tolong periksa file yang saya kirim.";
      const attText = attList.length > 0
        ? "\n\n[Lampiran File dari User:\n" + attList.map(a => `- ${a.name} (${a.size || 0} bytes): ${a.path}`).join("\n") + "\nGunakan view_file / run_command / tool yang sesuai untuk membaca atau memproses file di atas.]"
        : "";
      const fullPrompt = baseText + attText;
      const chosenModel = /^[a-zA-Z0-9._-]+$/.test(String(model || "")) ? String(model) : "gemini-4-hydrogen-medium";
      const rawConvId = /^[a-zA-Z0-9-]+$/.test(String(conversationId || "")) ? String(conversationId) : "";

      const dbCheck = agy.loadChatSessions(cfg);
      const activeSess = rawConvId ? dbCheck.sessions.find(x => x.id === rawConvId) : null;
      const isSyntheticId = rawConvId.startsWith("fork-") || rawConvId.startsWith("cmp-") || rawConvId.startsWith("imp-") || Boolean(activeSess && activeSess.needsReseed);
      const cliConvId = (rawConvId && !isSyntheticId && !isBtw) ? rawConvId : "";
      const seedNote = (activeSess && (isSyntheticId || activeSess.seedSummary) && !cliConvId)
        ? `[Konteks Riwayat Sebelumnya (Lanjutkan percakapan ini secara konsisten):\n${activeSess.seedSummary || ""}]\n\n`
        : "";

      const chosenAgentMode = agentMode === "plan" ? "plan" : "";
      const validDirs = Array.isArray(addDirs)
        ? addDirs.filter(d => typeof d === "string" && path.isAbsolute(d) && !d.includes("..")).slice(0, 5)
        : [];
      const dirFlags = [];
      for (const d of validDirs) { dirFlags.push("--add-dir", d); }

      const webSysHint = "[Konteks Web UI: User membaca balasanmu di AGY Web UI yang SUDAH mendukung preview langsung gambar (.png/.jpg/.webp/.gif/.svg), video (.mp4/.webm/.mov), audio (.mp3/.wav/.ogg/.m4a), dan HTML/SVG. JANGAN bilang tidak bisa mengirim/memutar media di terminal. Jika ada file media lokal atau hasil unduhan, tampilkan dengan format markdown ![nama](file:///path/lengkap) untuk gambar atau [nama](file:///path/lengkap) untuk video/audio agar langsung ter-render/terputar di web.]";
      const reasoningHint = showReasoning
        ? "\n\n[Instruksi Show Reasoning: Sebelum menulis jawaban akhir, jabarkan langkah penalaran / analisis singkatmu secara terstruktur di dalam tag <reasoning>...</reasoning>, lalu tulis jawaban akhirmu setelah tag </reasoning>.]"
        : "";

      const agyArgs = [
        "--dangerously-skip-permissions",
        "--output-format", "stream-json",
        "--model", chosenModel,
        ...(chosenAgentMode ? ["--mode", chosenAgentMode] : []),
        ...dirFlags,
        ...(cliConvId ? ["--conversation", cliConvId] : []),
        "-p", cliConvId ? `${fullPrompt}${reasoningHint}` : `${webSysHint}\n\nUser: ${seedNote}${fullPrompt}${reasoningHint}`
      ];

      const child = spawn(cfg.agyBin, agyArgs, {
        cwd: cfg.workspaceDir,
        env: agy.buildChildEnv(cfg),
        shell: agy.needsShell(cfg.agyBin)
      });

      const streamKey = rawConvId || "new-host";
      const prevChild = activeStreams.get(streamKey);
      if (prevChild) {
        try { prevChild.kill("SIGKILL"); } catch (e) {}
      }
      activeStreams.set(streamKey, child);

      res.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-transform",
        "Connection": "keep-alive",
        "X-Accel-Buffering": "no"
      });

      let clientDisconnected = false;
      const emit = (obj) => {
        try { if (!clientDisconnected && !res.writableEnded) res.write(`data: ${JSON.stringify(obj)}\n\n`); } catch (e) {}
      };
      const pingTimer = setInterval(() => {
        try { if (!clientDisconnected && !res.writableEnded) res.write(": keepalive\n\n"); } catch (e) {}
      }, 8000);

      emit({ type: "status", text: `Memulai ${chosenModel}...` });

      let lineBuf = "";
      let errBuf = "";
      let detectedConvId = rawConvId || cliConvId;
      let streamText = "";
      let finalRes = null;
      const toolCalls = [];
      const activeTools = new Map();

      child.stdout.on("data", (chunk) => {
        lineBuf += chunk.toString();
        const lines = lineBuf.split("\n");
        lineBuf = lines.pop();
        for (const rawLine of lines) {
          const line = rawLine.trim();
          if (!line) continue;
          try {
            const ev = JSON.parse(line);
            if (ev.conversation_id && ev.conversation_id !== detectedConvId) {
              detectedConvId = ev.conversation_id;
              emit({ type: "conv_id", conversationId: detectedConvId });
            }
            if (ev.event === "step_update" && ev.step_update) {
              const su = ev.step_update;
              if (su.conversation_id) detectedConvId = su.conversation_id;
              if (su.step_type === "tool") {
                const ti = su.tool_info || {};
                const name = su.tool_name || ti.name || "tool";
                const idx = su.step_index;
                if (su.state === "ACTIVE") {
                  const tc = { index: idx, name, parameters: ti.parameters || {}, state: "ACTIVE", output: "", duration: 0 };
                  activeTools.set(idx, tc);
                  emit({ type: "tool_start", tool: tc });
                } else if (su.state === "DONE") {
                  const tc = {
                    index: idx,
                    name,
                    parameters: ti.parameters || (activeTools.get(idx)?.parameters) || {},
                    state: "DONE",
                    output: (ti.output || "").slice(0, 1500),
                    duration: su.duration_seconds || 0
                  };
                  toolCalls.push(tc);
                  emit({ type: "tool_done", tool: tc });
                }
              } else if (su.step_type === "thinking" || typeof su.thinking_delta === "string" || typeof su.thought_delta === "string") {
                const td = su.thinking_delta || su.thought_delta || su.text_delta || "";
                if (td) emit({ type: "thinking", text: td });
              } else if (su.step_type === "agent_response" && typeof su.text_delta === "string") {
                streamText += su.text_delta;
                emit({ type: "delta", text: su.text_delta });
              }
            } else if (ev.event === "result" && ev.result) {
              finalRes = ev.result;
            }
          } catch (e) {}
        }
      });

      child.stderr.on("data", (c) => { errBuf += c.toString(); });
      child.on("error", (err) => {
        errBuf += `\nSpawn error: ${err.message}`;
      });

      res.on("close", () => {
        clearInterval(pingTimer);
        clientDisconnected = true;
      });

      child.on("close", () => {
        clearInterval(pingTimer);
        if (activeStreams.get(streamKey) === child) activeStreams.delete(streamKey);
        if (child._abortedByUser) {
          if (!clientDisconnected && !res.writableEnded) try { res.end(); } catch (e) {}
          return;
        }
        if (finalRes && finalRes.status === "ERROR") {
          emit({ type: "error", error: finalRes.error || "Harness AGY error" });
          if (!clientDisconnected && !res.writableEnded) try { res.end(); } catch (e) {}
          return;
        }
        const cleanErr = agy.stripNoise(errBuf);
        const replyText = (finalRes && finalRes.response) ? finalRes.response : (streamText || cleanErr || "(kosong)");
        const realConvId = (finalRes && finalRes.conversation_id) || detectedConvId;
        const finalConvId = isBtw ? rawConvId : realConvId;
        const dur = finalRes ? finalRes.duration_seconds : 0;
        const usage = finalRes ? finalRes.usage : null;
        const thinkTxt = usage && usage.thinking_tokens ? ` (${Number(usage.thinking_tokens).toLocaleString("id-ID")} think)` : "";
        const tokTxt = usage ? ` · ${Number(usage.total_tokens || 0).toLocaleString("id-ID")} tok${thinkTxt}` : "";
        const meta = `${chosenModel}${chosenAgentMode ? " · " + chosenAgentMode : ""} · ${Number(dur || 0).toFixed(1)}s${tokTxt}`;

        if (!isBtw && finalConvId && replyText) {
          const db = agy.loadChatSessions(cfg);
          let sess = db.sessions.find(x => x.id === rawConvId) || db.sessions.find(x => x.id === finalConvId);
          const now = new Date().toISOString();
          if (!sess) {
            sess = {
              id: finalConvId,
              title: baseText.slice(0, 48) || "Sesi Chat",
              model: chosenModel,
              createdAt: now,
              updatedAt: now,
              usageTotals: { input: 0, output: 0, thinking: 0, cache: 0, total: 0 },
              messages: []
            };
            db.sessions.push(sess);
          }
          if (realConvId && isSyntheticId) {
            sess.id = realConvId;
            delete sess.needsReseed;
          }
          sess.model = chosenModel;
          sess.updatedAt = now;
          if (usage) {
            sess.usageTotals = sess.usageTotals || { input: 0, output: 0, thinking: 0, cache: 0, total: 0 };
            sess.usageTotals.input += usage.input_tokens || 0;
            sess.usageTotals.output += usage.output_tokens || 0;
            sess.usageTotals.thinking += usage.thinking_tokens || 0;
            sess.usageTotals.cache += usage.cache_read_tokens || 0;
            sess.usageTotals.total += usage.total_tokens || 0;
          }
          const uiUserText = baseText + (attList.length ? "\n" + attList.map(a => `📎 ${a.name}`).join("  ") : "");
          sess.messages.push({ role: "user", text: uiUserText });
          sess.messages.push({ role: "assistant", text: replyText, toolCalls, meta, thinkingTokens: usage?.thinking_tokens || 0 });
          agy.saveChatSessions(cfg, db);
        }

        emit({
          type: "done",
          conversationId: isBtw ? rawConvId : (realConvId || finalConvId),
          response: replyText,
          toolCalls,
          meta,
          usage
        });
        if (!clientDisconnected && !res.writableEnded) try { res.end(); } catch (e) {}
      });
      return;
    }

    const htmlPath = path.join(cfg.projectRoot, "public", "index.html");
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store, no-cache, must-revalidate" });
    return fs.createReadStream(htmlPath).pipe(res);
  });

  server.listen(cfg.port, cfg.host, () => {
    const shownHost = cfg.host === "0.0.0.0" ? "127.0.0.1" : cfg.host;
    console.log("");
    console.log(`  AGY Web running at http://${shownHost}:${cfg.port}`);
    console.log(`  Bind      : ${cfg.host}:${cfg.port}`);
    console.log(`  Workspace : ${cfg.workspaceDir}`);
    console.log(`  Data dir  : ${cfg.dataDir}`);
    console.log(`  AGY CLI   : ${cfg.agyBin}`);
    if (cfg.authEnabled) {
      if (cfg.generatedPassword) {
        console.log(`  Auth      : ON (auto-generated password: ${cfg.password})`);
      } else {
        console.log(`  Auth      : ON (password configured)`);
      }
    } else {
      console.log(`  Auth      : OFF (localhost mode — set AGY_WEB_PASSWORD if exposing publicly)`);
    }
    console.log("");
  });

  return server;
}

module.exports = { startServer };
