"use strict";

const fs = require("fs");
const path = require("path");
const os = require("os");
const crypto = require("crypto");
const { execFile, spawn } = require("child_process");

const ANSI_RE = /\x1b\[[0-9;]*[a-zA-Z]/g;
let pendingOAuth = null;

function needsShell(bin) {
  return process.platform === "win32" && /\.(cmd|bat)$/i.test(String(bin || ""));
}

function buildChildEnv(cfg) {
  const env = { ...process.env };
  delete env.ANTIGRAVITY_SOURCE_METADATA;
  env.HOME = cfg.homeDir;
  if (cfg.isWin) env.USERPROFILE = cfg.homeDir;
  try {
    env.USER = process.env.USER || process.env.USERNAME || os.userInfo().username || "user";
  } catch (e) {}
  env.SSH_CONNECTION = "1";
  return env;
}

function stripNoise(text) {
  const cleaned = String(text || "")
    .replace(ANSI_RE, "")
    .replace(/\r/g, "\n");
  return cleaned
    .split("\n")
    .filter((line) => {
      const t = line.trim();
      if (!t) return false;
      if (t.startsWith("ERROR: logging before google.Init:")) return false;
      if (/^[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]\s+Fetching/i.test(t)) return false;
      return true;
    })
    .join("\n")
    .trim();
}

function execAsync(cmd, args, opts = {}) {
  return new Promise((resolve) => {
    execFile(cmd, args, {
      cwd: opts.cwd || process.cwd(),
      timeout: opts.timeout || 20000,
      maxBuffer: opts.maxBuffer || 4 * 1024 * 1024,
      env: opts.env || process.env,
      shell: opts.shell !== undefined ? opts.shell : needsShell(cmd)
    }, (err, stdout, stderr) => {
      resolve({
        ok: !err,
        code: err && typeof err.code === "number" ? err.code : 0,
        stdout: stdout || "",
        stderr: stderr || "",
        error: err ? err.message : ""
      });
    });
  });
}

function ensureSessionMarker(cfg) {
  try {
    fs.mkdirSync(cfg.agyHome, { recursive: true });
    if (!fs.existsSync(cfg.agySessionMarker)) {
      fs.writeFileSync(cfg.agySessionMarker, "", { mode: 0o600 });
    }
  } catch (e) {}
}

function loadVault(cfg) {
  try {
    const d = JSON.parse(fs.readFileSync(cfg.vaultPath, "utf8"));
    return Array.isArray(d.accounts) ? d : { accounts: [] };
  } catch (e) {
    return { accounts: [] };
  }
}

function writeAtomic(filePath, content, opts = "utf8") {
  const dir = path.dirname(filePath);
  const tmp = path.join(dir, `.${path.basename(filePath)}.tmp.${process.pid}.${crypto.randomBytes(4).toString("hex")}`);
  fs.writeFileSync(tmp, content, opts);
  try {
    fs.renameSync(tmp, filePath);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch (_) {}
    throw e;
  }
}

function saveVault(cfg, vault) {
  writeAtomic(cfg.vaultPath, JSON.stringify(vault, null, 2), { encoding: "utf8", mode: 0o600 });
}

function upsertVaultToken(cfg, rawTokenStr, tier) {
  if (!rawTokenStr || !rawTokenStr.trim()) return null;
  try {
    const parsed = JSON.parse(rawTokenStr);
    const email = parsed.id_token_email || parsed.email;
    if (!email) return null;
    const vault = loadVault(cfg);
    const idx = vault.accounts.findIndex(a => a.email.toLowerCase() === email.toLowerCase());
    const cleanTier = (typeof tier === "string" && tier.trim() ? tier.trim() : "")
      || (typeof parsed.tier_display_name === "string" && parsed.tier_display_name.trim() ? parsed.tier_display_name.trim() : "");
    const entry = { email, tokenJson: rawTokenStr.trim(), addedAt: new Date().toISOString() };
    if (cleanTier) entry.tier = cleanTier;
    if (idx >= 0) vault.accounts[idx] = { ...vault.accounts[idx], ...entry };
    else vault.accounts.push(entry);
    saveVault(cfg, vault);
    return email;
  } catch (e) {
    return null;
  }
}

function readHostToken(cfg) {
  try {
    if (!fs.existsSync(cfg.agyTokenPath)) return "";
    return fs.readFileSync(cfg.agyTokenPath, "utf8");
  } catch (e) {
    return "";
  }
}

function writeHostToken(cfg, tokenJson) {
  ensureSessionMarker(cfg);
  if (tokenJson && tokenJson.trim()) {
    writeAtomic(cfg.agyTokenPath, tokenJson.trim(), { encoding: "utf8", mode: 0o600 });
  } else {
    try { fs.unlinkSync(cfg.agyTokenPath); } catch (e) {}
  }
}

function getVaultStatus(cfg) {
  const raw = readHostToken(cfg);
  const activeEmail = upsertVaultToken(cfg, raw);
  const vault = loadVault(cfg);
  return {
    loggedIn: raw.trim().length > 0,
    email: activeEmail,
    accounts: vault.accounts.map(a => {
      let tier = a.tier || "";
      if (!tier && a.tokenJson) {
        try {
          const parsed = JSON.parse(a.tokenJson);
          if (typeof parsed.tier_display_name === "string" && parsed.tier_display_name.trim()) {
            tier = parsed.tier_display_name.trim();
          }
        } catch (e) {}
      }
      return {
        email: a.email,
        tier,
        active: Boolean(activeEmail && a.email.toLowerCase() === activeEmail.toLowerCase()),
        addedAt: a.addedAt
      };
    })
  };
}

function loadChatSessions(cfg) {
  try {
    const d = JSON.parse(fs.readFileSync(cfg.sessionsPath, "utf8"));
    return {
      ...d,
      sessions: Array.isArray(d.sessions) ? d.sessions : [],
      folders: Array.isArray(d.folders) ? d.folders : []
    };
  } catch (e) {
    return { sessions: [], folders: [] };
  }
}

function saveChatSessions(cfg, data) {
  writeAtomic(cfg.sessionsPath, JSON.stringify(data, null, 2), "utf8");
}

async function getAgyVersion(cfg) {
  const r = await execAsync(cfg.agyBin, ["--version"], {
    cwd: cfg.homeDir,
    timeout: 6000,
    env: buildChildEnv(cfg)
  });
  const out = stripNoise(r.stdout);
  return out.split("\n").pop() || "unknown";
}

async function fetchUsage(cfg) {
  const rawTok = readHostToken(cfg);
  if (!rawTok.trim()) {
    return { ok: false, quotas: [], raw: "Semua akun sedang OFF. Pilih atau login akun AGY di Brankas dulu." };
  }
  const r = await execAsync(cfg.agyBin, ["-p", "/usage"], {
    cwd: cfg.homeDir,
    timeout: 20000,
    env: buildChildEnv(cfg)
  });
  const cleanOut = stripNoise(r.stdout);
  const raw = cleanOut || stripNoise(r.stderr);
  const quotas = [];
  for (const line of raw.split("\n")) {
    if (/^quota:?$/i.test(line.trim())) continue;
    const parts = line.trim().split(/\t+|\s{2,}/).map(s => s.trim()).filter(Boolean);
    if (parts.length >= 3 && /\d+%/.test(parts[2])) {
      quotas.push({
        model: parts[0],
        window: parts[1],
        percent: parseInt(parts[2], 10),
        resetAt: parts[3] || ""
      });
    }
  }
  return { ok: r.ok && quotas.length > 0, quotas, raw };
}

async function fetchModels(cfg) {
  const rawTok = readHostToken(cfg);
  if (!rawTok.trim()) {
    return { ok: false, models: [], error: "Belum ada akun AGY yang aktif." };
  }
  const r = await execAsync(cfg.agyBin, ["models"], {
    cwd: cfg.homeDir,
    timeout: 20000,
    env: buildChildEnv(cfg)
  });
  const cleanOut = stripNoise(r.stdout);
  const models = [];
  for (const line of cleanOut.split("\n")) {
    const t = line.trim();
    const m = t.match(/^([a-zA-Z0-9._-]+)(?:\t+|\s{2,})(.+)$/);
    if (m) models.push({ id: m[1], label: m[2].trim() });
  }
  return { ok: r.ok && models.length > 0, models, raw: cleanOut || stripNoise(r.stderr) };
}

function clearPendingLogin() {
  if (!pendingOAuth) return;
  try { clearTimeout(pendingOAuth.expireTimer); } catch (e) {}
  try { pendingOAuth.child.kill("SIGKILL"); } catch (e) {}
  pendingOAuth = null;
}

async function startHostLogin(cfg) {
  clearPendingLogin();
  ensureSessionMarker(cfg);

  const child = spawn(cfg.agyBin, ["login"], {
    cwd: cfg.homeDir,
    stdio: ["pipe", "pipe", "pipe"],
    env: buildChildEnv(cfg),
    shell: needsShell(cfg.agyBin)
  });

  const state = {
    child,
    output: "",
    url: "",
    closed: false,
    expireTimer: setTimeout(() => {
      if (pendingOAuth === state) clearPendingLogin();
    }, 5 * 60 * 1000)
  };
  pendingOAuth = state;

  const append = (chunk) => { state.output += chunk.toString(); };
  child.stdout.on("data", append);
  child.stderr.on("data", append);
  child.on("close", () => { state.closed = true; });

  const deadline = Date.now() + 14000;
  while (Date.now() < deadline) {
    const m = state.output.match(/https:\/\/accounts\.google\.com\/o\/oauth2\/auth[^\s\r\n]+/);
    if (m) {
      state.url = m[0];
      return { ok: true, url: state.url };
    }
    if (state.closed) break;
    await new Promise(r => setTimeout(r, 250));
  }

  const out = stripNoise(state.output);
  clearPendingLogin();
  return { ok: false, error: "Gagal mendapatkan URL login AGY", raw: out };
}

async function completeHostLogin(cfg, code) {
  const cleanCode = String(code || "").trim().replace(/[\r\n]/g, "");
  if (cleanCode.length < 10) {
    return { ok: false, status: 400, error: "Kode otorisasi / callback URL tidak valid atau terlalu pendek." };
  }
  if (!pendingOAuth || pendingOAuth.closed || pendingOAuth.child.killed) {
    return { ok: false, status: 400, error: "Sesi login belum dimulai atau sudah kedaluwarsa. Klik + Tambah Akun AGY ulang." };
  }

  const state = pendingOAuth;
  const startLen = state.output.length;
  try {
    state.child.stdin.write(cleanCode + "\n");
  } catch (e) {
    clearPendingLogin();
    return { ok: false, status: 500, error: "Gagal mengirim kode ke proses agy login." };
  }

  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    const tail = state.output.slice(startLen);
    if (/Signed in as [^\n]+/.test(tail) || state.closed) break;
    await new Promise(r => setTimeout(r, 250));
  }

  const out = stripNoise(state.output.slice(startLen));
  clearPendingLogin();

  const signedIn = out.match(/Signed in as [^\n]+/);
  if (!signedIn) {
    const errLine = out.match(/Error:[^\n]+/i);
    return { ok: false, status: 400, error: errLine ? errLine[0] : "Gagal masuk: " + out.slice(-220) };
  }

  const tokRaw = readHostToken(cfg);
  const tierMatch = signedIn[0].match(/\(([^)]+)\)/);
  const detectedTier = tierMatch ? tierMatch[1].trim() : "";
  const savedEmail = upsertVaultToken(cfg, tokRaw, detectedTier);
  return {
    ok: true,
    email: savedEmail,
    tier: detectedTier,
    message: signedIn[0] + (savedEmail ? ` (Tersimpan ke Brankas: ${savedEmail})` : "")
  };
}

function formatTabularToMarkdown(out, title) {
  const lines = out.split("\n").filter(Boolean);
  const splitRows = lines
    .filter(l => !/^quota:?$/i.test(l.trim()))
    .map(l => l.trim().split(/\t+|\s{2,}/).map(c => c.trim()).filter(Boolean));
  const multiCol = splitRows.filter(r => r.length >= 2);
  if (multiCol.length > 0 && multiCol.length === splitRows.length) {
    const maxCols = Math.max(...multiCol.map(r => r.length));
    const header = "| " + Array.from({ length: maxCols }, (_, i) => `Kolom ${i + 1}`).join(" | ") + " |";
    const sep = "| " + Array.from({ length: maxCols }, () => "---").join(" | ") + " |";
    const rows = multiCol.map(r => {
      const padded = [...r, ...Array(maxCols - r.length).fill("-")];
      return "| " + padded.map(c => c.replace(/\|/g, "\\|")).join(" | ") + " |";
    });
    return `### ${title}\n\n${header}\n${sep}\n${rows.join("\n")}`;
  }
  return out;
}

async function runSlashCommand(cfg, { command, args, conversationId, activeStreamsCount }) {
  const cmd = String(command || "").toLowerCase().replace(/^\//, "");
  const argStr = String(args || "").trim();
  const env = buildChildEnv(cfg);

  if (["usage", "quota", "credits", "skills", "agents", "hooks", "permissions", "changelog"].includes(cmd)) {
    const cliCmd = cmd === "quota" ? "/usage" : `/${cmd}`;
    const r = await execAsync(cfg.agyBin, ["-p", cliCmd], {
      cwd: cfg.workspaceDir,
      timeout: 20000,
      env
    });
    const out = stripNoise(r.stdout) || stripNoise(r.stderr);
    if (!out) {
      return { ok: true, markdown: `ℹ️ **/${cmd}**: Tidak ada item yang terdaftar / kosong.` };
    }
    if (["usage", "quota", "credits"].includes(cmd) || out.includes("\t")) {
      return { ok: true, markdown: formatTabularToMarkdown(out, `Output \`/${cmd}\``) };
    }
    const trimmedOut = (cmd === "changelog" && out.length > 3500)
      ? out.split("\n").slice(0, 65).join("\n").slice(0, 3500) + "\n\n*(Catatan versi lama dipotong agar ringan di browser.)*"
      : out;
    return { ok: true, markdown: trimmedOut };
  }

  if (cmd === "plugin" || cmd === "plugins") {
    const subArgs = argStr ? argStr.split(/\s+/) : ["list"];
    const r = await execAsync(cfg.agyBin, ["plugin", ...subArgs], {
      cwd: cfg.workspaceDir,
      timeout: 25000,
      env
    });
    const out = stripNoise(r.stdout + "\n" + r.stderr) || "(kosong)";
    return { ok: r.ok, markdown: "```text\n" + out + "\n```" };
  }

  if (cmd === "diff") {
    const targetDir = argStr ? path.resolve(cfg.workspaceDir, argStr) : cfg.workspaceDir;
    if (!fs.existsSync(targetDir)) {
      return { ok: false, error: `Folder tidak ditemukan: ${targetDir}` };
    }
    const isGit = await execAsync("git", ["rev-parse", "--is-inside-work-tree"], { cwd: targetDir, timeout: 4000, shell: false });
    if (isGit.ok && isGit.stdout.trim() === "true") {
      const [st, diffStat, diffBody] = await Promise.all([
        execAsync("git", ["status", "-s"], { cwd: targetDir, timeout: 5000, shell: false }),
        execAsync("git", ["diff", "--stat"], { cwd: targetDir, timeout: 5000, shell: false }),
        execAsync("git", ["diff"], { cwd: targetDir, timeout: 6000, shell: false })
      ]);
      const combined = [st.stdout.trim(), diffStat.stdout.trim(), diffBody.stdout.split("\n").slice(0, 120).join("\n")]
        .filter(Boolean)
        .join("\n---\n") || "(working tree bersih)";
      return { ok: true, markdown: `### Git Diff (\`${targetDir}\`)\n\n\`\`\`diff\n${combined}\n\`\`\`` };
    }
    const entries = fs.readdirSync(targetDir, { withFileTypes: true }).map(d => {
      try {
        const st = fs.statSync(path.join(targetDir, d.name));
        return { name: d.name + (d.isDirectory() ? "/" : ""), mtime: st.mtimeMs, iso: st.mtime.toISOString().slice(0, 19).replace("T", " ") };
      } catch (e) {
        return { name: d.name, mtime: 0, iso: "-" };
      }
    }).sort((a, b) => b.mtime - a.mtime).slice(0, 18);
    const listing = entries.map(e => `${e.iso}  ${e.name}`).join("\n") || "(folder kosong)";
    return { ok: true, markdown: `### File Terbaru (\`${targetDir}\`)\n\n\`\`\`text\n${listing}\n\`\`\`` };
  }

  if (cmd === "tasks") {
    const psRes = cfg.isWin
      ? await execAsync("tasklist", ["/FO", "TABLE"], { timeout: 5000, shell: false })
      : await execAsync("ps", ["-eo", "pid,pcpu,pmem,comm"], { timeout: 5000, shell: false });
    const psOut = psRes.ok ? psRes.stdout.trim().split("\n").slice(0, 25).join("\n") : "(tidak tersedia)";
    const md = [
      `### Tasks & Proses Aktif`,
      `- **Stream AGY Web berjalan:** ${activeStreamsCount}`,
      `- **Workspace aktif:** \`${cfg.workspaceDir}\``,
      "",
      "```text",
      psOut,
      "```"
    ].join("\n");
    return { ok: true, markdown: md };
  }

  if (cmd === "add-dir") {
    if (!argStr) return { ok: false, status: 400, error: "Masukkan path folder." };
    const resolved = path.resolve(cfg.workspaceDir, argStr);
    try {
      const st = fs.statSync(resolved);
      if (!st.isDirectory()) return { ok: false, status: 400, error: `Bukan direktori: ${resolved}` };
      return { ok: true, path: fs.realpathSync(resolved) };
    } catch (e) {
      return { ok: false, status: 400, error: `Folder tidak ditemukan: ${resolved}` };
    }
  }

  if (cmd === "context" && conversationId) {
    const db = loadChatSessions(cfg);
    const sess = db.sessions.find(x => x.id === conversationId) || null;
    return { ok: true, session: sess };
  }

  return { ok: false, status: 400, error: `Command /${cmd} tidak dikenali.` };
}

async function compactSession(cfg, { id, note, model, keepRecent = 0, replaceInPlace = true }) {
  const db = loadChatSessions(cfg);
  const sess = db.sessions.find(x => x.id === id);
  if (!sess || !(sess.messages || []).length) {
    return { ok: false, status: 400, error: "Belum ada percakapan untuk diringkas." };
  }
  const allMsgs = sess.messages || [];
  const safeKeep = Math.max(0, Math.min(allMsgs.length - 2, parseInt(keepRecent, 10) || 0));
  const olderMsgs = safeKeep > 0 ? allMsgs.slice(0, -safeKeep) : allMsgs;
  const recentMsgs = safeKeep > 0 ? allMsgs.slice(-safeKeep) : [];
  if (!olderMsgs.length) {
    return { ok: false, status: 400, error: "Jumlah pesan belum cukup untuk diringkas." };
  }

  const chosenModel = /^[a-zA-Z0-9._-]+$/.test(String(model || "")) ? String(model) : (sess.model || "gemini-4-hydrogen-low");
  const cleanNote = String(note || "").replace(/(?:^|\s)--new\b/gi, "").replace(/(?:^|\s)\/plan\b/gi, "").trim();
  const transcript = olderMsgs.map(m => `${m.role === "user" ? "User" : "Assistant"}: ${String(m.text || "").slice(0, 4000)}`).join("\n\n");
  const compactPrompt = `Ringkas percakapan berikut secara padat dan akurat agar bisa dijadikan konteks sesi baru (sertakan keputusan penting, file/path, command, dan langkah selanjutnya${cleanNote ? `; fokus khusus: ${cleanNote}` : ""}):\n\n${transcript}`;
  const agyArgs = ["--dangerously-skip-permissions", "--output-format", "json", "--model", chosenModel, "-p", compactPrompt];

  const r = await execAsync(cfg.agyBin, agyArgs, {
    cwd: cfg.workspaceDir,
    timeout: 90000,
    env: buildChildEnv(cfg)
  });

  let summary = stripNoise(r.stdout);
  let newConvId = "";
  try {
    const parsed = JSON.parse(summary);
    summary = parsed.response || summary;
    newConvId = parsed.conversation_id || "";
  } catch (e) {}
  if (!summary) return { ok: false, status: 500, error: stripNoise(r.stderr) || "Gagal meringkas sesi." };

  const summaryMsg = {
    role: "assistant",
    text: `📦 **Ringkasan Sesi (Compact Checkpoint):**\n\n${summary}`,
    toolCalls: [],
    meta: `${chosenModel} · Compact${safeKeep > 0 ? ` (${safeKeep} pesan terakhir utuh)` : ""}`
  };
  const now = new Date().toISOString();

  if (replaceInPlace) {
    const recentTailText = recentMsgs.length
      ? "\n\n[Pesan Terakhir yang Dipertahankan]\n" + recentMsgs.map(m => `${m.role === "user" ? "User" : "Assistant"}: ${String(m.text || "").slice(0, 600)}`).join("\n")
      : "";
    sess.seedSummary = summary + recentTailText;
    sess.needsReseed = true;
    sess.cliConvId = "";
    sess.lastCompactedAtTokens = sess.usageTotals?.total || 0;
    sess.updatedAt = now;
    sess.messages = [summaryMsg, ...recentMsgs];
    saveChatSessions(cfg, db);
    return { ok: true, summary, replaced: true, session: sess };
  }

  const newId = newConvId || ("cmp-" + crypto.randomUUID());
  const recentTailText = recentMsgs.length
    ? "\n\n[Pesan Terakhir yang Dipertahankan]\n" + recentMsgs.map(m => `${m.role === "user" ? "User" : "Assistant"}: ${String(m.text || "").slice(0, 600)}`).join("\n")
    : "";
  const newSess = {
    id: newId,
    title: ("Compact: " + (sess.title || "Sesi")).slice(0, 60),
    model: chosenModel,
    seedSummary: summary + recentTailText,
    needsReseed: !newConvId || recentMsgs.length > 0,
    createdAt: now,
    updatedAt: now,
    messages: [summaryMsg, ...recentMsgs]
  };
  db.sessions.push(newSess);
  saveChatSessions(cfg, db);
  return { ok: true, summary, session: newSess };
}

function resolveTranscriptPaths(agyHome, convId) {
  const safeId = String(convId || "").trim();
  if (!agyHome || !/^[a-zA-Z0-9-]+$/.test(safeId)) return null;
  const brainRoot = path.resolve(String(agyHome), "brain");
  const logsDir = path.resolve(brainRoot, safeId, ".system_generated", "logs");
  if (!logsDir.startsWith(brainRoot + path.sep)) return null;
  try {
    const realBrain = fs.realpathSync(brainRoot);
    if (!fs.existsSync(logsDir)) return null;
    const realLogs = fs.realpathSync(logsDir);
    if (!realLogs.startsWith(realBrain + path.sep)) return null;
    return { realBrain, realLogs };
  } catch (e) {
    return null;
  }
}

function resolveSafeTranscriptFile(paths, filename) {
  if (!paths) return "";
  const fp = path.join(paths.realLogs, filename);
  try {
    if (!fs.existsSync(fp)) return "";
    const realFp = fs.realpathSync(fp);
    if (!realFp.startsWith(paths.realBrain + path.sep)) return "";
    const st = fs.statSync(realFp);
    return st.isFile() ? realFp : "";
  } catch (e) {
    return "";
  }
}

function getTranscriptOffsets(agyHome, convId) {
  const paths = resolveTranscriptPaths(agyHome, convId);
  if (!paths) return { size: 0, fullSize: 0 };
  const safeSize = (filename) => {
    const fp = resolveSafeTranscriptFile(paths, filename);
    if (!fp) return 0;
    try {
      const st = fs.statSync(fp);
      return st.isFile() ? st.size : 0;
    } catch (e) {
      return 0;
    }
  };
  return {
    size: safeSize("transcript.jsonl"),
    fullSize: safeSize("transcript_full.jsonl")
  };
}

function readJsonlFromOffset(filePath, startOffset = 0) {
  let st;
  try {
    st = fs.statSync(filePath);
  } catch (e) {
    return [];
  }
  const offset = Math.max(0, Number(startOffset) || 0);
  if (!st.isFile() || st.size <= offset) return [];
  const totalBytes = st.size - offset;
  let fd;
  let raw = "";
  try {
    fd = fs.openSync(filePath, "r");
    const buf = Buffer.alloc(totalBytes);
    let pos = 0;
    while (pos < totalBytes) {
      const n = fs.readSync(fd, buf, pos, totalBytes - pos, offset + pos);
      if (n <= 0) break;
      pos += n;
    }
    raw = buf.toString("utf8", 0, pos);
  } catch (e) {
    return [];
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch (e) {}
    }
  }
  const rows = [];
  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const obj = JSON.parse(trimmed);
      if (obj && typeof obj === "object") rows.push(obj);
    } catch (e) {}
  }
  return rows;
}

function readTranscriptThinking(agyHome, convId, opts = {}) {
  const paths = resolveTranscriptPaths(agyHome, convId);
  if (!paths) return "";
  const tp = resolveSafeTranscriptFile(paths, "transcript.jsonl");
  if (!tp) return "";
  const fullTp = resolveSafeTranscriptFile(paths, "transcript_full.jsonl");
  const startOffset = Math.max(0, Number(opts.startOffset) || 0);
  const fullStartOffset = Math.max(0, Number(opts.fullStartOffset) || 0);

  let st;
  try {
    st = fs.statSync(tp);
  } catch (e) {
    return "";
  }
  if (!st.isFile() || st.size <= startOffset) return "";

  let fullSt = null;
  if (fullTp) {
    try { fullSt = fs.statSync(fullTp); } catch (e) {}
  }
  const fullSizeNow = fullSt && fullSt.isFile() ? fullSt.size : -1;
  const fullMtimeNow = fullSt && fullSt.isFile() ? fullSt.mtimeMs : -1;
  const cache = opts.cache && typeof opts.cache === "object" ? opts.cache : null;
  if (
    cache
    && cache.logsDir === paths.realLogs
    && cache.startOffset === startOffset
    && cache.fullStartOffset === fullStartOffset
    && cache.size === st.size
    && cache.mtimeMs === st.mtimeMs
    && cache.fullSize === fullSizeNow
    && cache.fullMtimeMs === fullMtimeNow
  ) {
    return cache.text || "";
  }

  const rows = readJsonlFromOffset(tp, startOffset);
  const stepMap = new Map();
  const compactIdxCount = new Map();
  const truncatedKeys = new Set();
  const truncatedIndices = new Set();

  for (const obj of rows) {
    if (obj.type !== "PLANNER_RESPONSE") continue;
    const idx = Number.isFinite(obj.step_index) ? obj.step_index : -1;
    const createdAt = typeof obj.created_at === "string" ? obj.created_at : "";
    const key = idx >= 0 ? `${idx}|${createdAt}` : `row|${stepMap.size}|${createdAt}`;
    const isTrunc = Array.isArray(obj.truncated_fields) && obj.truncated_fields.includes("thinking");
    const txt = typeof obj.thinking === "string" ? obj.thinking.trim() : "";
    const hadKey = stepMap.has(key);
    if (txt) {
      stepMap.set(key, { idx, createdAt, text: txt });
    } else if (isTrunc && !hadKey) {
      stepMap.set(key, { idx, createdAt, text: "" });
    }
    if (!hadKey && idx >= 0 && stepMap.has(key)) {
      compactIdxCount.set(idx, (compactIdxCount.get(idx) || 0) + 1);
    }
    if (isTrunc) {
      truncatedKeys.add(key);
      if (idx >= 0) truncatedIndices.add(idx);
    }
  }

  if (truncatedKeys.size > 0 && fullTp && fullSizeNow > fullStartOffset) {
    const fullRows = readJsonlFromOffset(fullTp, fullStartOffset);
    const fullByKey = new Map();
    const fullIdxEntries = new Map();
    const claimedKeys = new Set();
    for (const key of stepMap.keys()) {
      if (!truncatedKeys.has(key)) claimedKeys.add(key);
    }
    for (const obj of fullRows) {
      if (obj.type !== "PLANNER_RESPONSE") continue;
      const txt = typeof obj.thinking === "string" ? obj.thinking.trim() : "";
      if (!txt) continue;
      const idx = Number.isFinite(obj.step_index) ? obj.step_index : -1;
      const createdAt = typeof obj.created_at === "string" ? obj.created_at : "";
      const key = idx >= 0 ? `${idx}|${createdAt}` : "";
      if (key && truncatedKeys.has(key)) {
        fullByKey.set(key, txt);
        claimedKeys.add(key);
      }
      if (idx >= 0 && truncatedIndices.has(idx)) {
        if (!fullIdxEntries.has(idx)) fullIdxEntries.set(idx, []);
        fullIdxEntries.get(idx).push({ createdAt, key, text: txt });
      }
    }
    for (const key of truncatedKeys) {
      const cur = stepMap.get(key);
      if (!cur) continue;
      let replacement = fullByKey.get(key) || "";
      if (!replacement && cur.idx >= 0) {
        const candidates = (fullIdxEntries.get(cur.idx) || []).filter(c => !claimedKeys.has(c.key));
        if (candidates.length === 1) {
          const cand = candidates[0];
          if (!cur.createdAt || !cand.createdAt || compactIdxCount.get(cur.idx) === 1) {
            replacement = cand.text;
            claimedKeys.add(cand.key);
          }
        }
      }
      if (replacement) stepMap.set(key, { idx: cur.idx, createdAt: cur.createdAt, text: replacement });
    }
  }

  const out = Array.from(stepMap.values()).map(v => v.text).filter(Boolean).join("\n\n").trim();
  if (cache) {
    cache.logsDir = paths.realLogs;
    cache.startOffset = startOffset;
    cache.fullStartOffset = fullStartOffset;
    cache.size = st.size;
    cache.mtimeMs = st.mtimeMs;
    cache.fullSize = fullSizeNow;
    cache.fullMtimeMs = fullMtimeNow;
    cache.text = out;
  }
  return out;
}

function extractLegacyReasoning(raw, opts = {}) {
  const src = String(raw || "");
  if (!/<\/?reasoning>/i.test(src)) return { reasoning: "", text: src, open: false };

  let tokenBase = "__AGY_CODE_MASK_";
  while (src.includes(tokenBase)) tokenBase += "X";
  const masked = [];
  const mask = (m) => {
    const id = `${tokenBase}${masked.length}__`;
    masked.push(m);
    return id;
  };
  const unmask = (str) => {
    let out = str;
    for (let i = masked.length - 1; i >= 0; i--) {
      out = out.replace(`${tokenBase}${i}__`, () => masked[i]);
    }
    return out;
  };

  const maskInlineCodeLine = (line) => {
    if (!line.includes("`")) return line;
    let out = "";
    let i = 0;
    while (i < line.length) {
      if (line[i] !== "`") {
        out += line[i++];
        continue;
      }
      let openEnd = i;
      while (openEnd < line.length && line[openEnd] === "`") openEnd++;
      const tickLen = openEnd - i;
      let j = openEnd;
      let closeEnd = -1;
      while (j < line.length) {
        if (line[j] !== "`") { j++; continue; }
        let runEnd = j;
        while (runEnd < line.length && line[runEnd] === "`") runEnd++;
        if (runEnd - j === tickLen) {
          closeEnd = runEnd;
          break;
        }
        j = runEnd;
      }
      if (closeEnd >= 0) {
        out += mask(line.slice(i, closeEnd));
        i = closeEnd;
      } else {
        out += line.slice(i, openEnd);
        i = openEnd;
      }
    }
    return out;
  };

  const segments = src.match(/[^\r\n]*(?:\r?\n|$)/g) || [];
  let work = "";
  let fence = null;
  let fenceBuf = "";
  for (const seg of segments) {
    if (seg === "") continue;
    const eolMatch = seg.match(/\r?\n$/);
    const eol = eolMatch ? eolMatch[0] : "";
    const content = eol ? seg.slice(0, -eol.length) : seg;
    if (fence) {
      const closeM = content.match(/^[ \t]*(`{3,}|~{3,})[ \t]*$/);
      if (closeM && closeM[1][0] === fence.ch && closeM[1].length >= fence.len) {
        work += mask(fenceBuf + content) + eol;
        fence = null;
        fenceBuf = "";
      } else {
        fenceBuf += seg;
      }
      continue;
    }
    const openM = content.match(/^[ \t]*(`{3,}|~{3,})(.*)$/);
    if (openM && !(openM[1][0] === "`" && openM[2].includes("`"))) {
      fence = { ch: openM[1][0], len: openM[1].length };
      fenceBuf = seg;
      continue;
    }
    work += maskInlineCodeLine(content) + eol;
  }
  if (fence && fenceBuf) {
    work += mask(fenceBuf);
  }

  const parts = [];
  let open = false;
  let changed = false;
  work = work.replace(/(^|\r?\n)[ \t]*<reasoning>([\s\S]*?)<\/reasoning>[ \t]*(?=\r?\n|$)/gi, (full, lead, inner) => {
    changed = true;
    const cleaned = unmask(String(inner || "")).trim();
    if (cleaned) parts.push(cleaned);
    return lead;
  });

  if (opts && opts.streaming) {
    const om = work.match(/(^|\r?\n)[ \t]*<reasoning>([\s\S]*)$/i);
    if (om) {
      changed = true;
      const cleaned = unmask(String(om[2] || "")).trim();
      if (cleaned) parts.push(cleaned);
      work = work.slice(0, om.index) + (om[1] || "");
      open = true;
    }
  }

  if (!changed) return { reasoning: "", text: src, open: false };
  work = work.replace(/(?:\r?\n){3,}/g, "\n\n").trim();
  return {
    reasoning: parts.join("\n\n").trim(),
    text: unmask(work),
    open
  };
}

module.exports = {
  needsShell,
  buildChildEnv,
  stripNoise,
  execAsync,
  ensureSessionMarker,
  loadVault,
  saveVault,
  upsertVaultToken,
  readHostToken,
  writeHostToken,
  getVaultStatus,
  loadChatSessions,
  saveChatSessions,
  getAgyVersion,
  fetchUsage,
  fetchModels,
  startHostLogin,
  completeHostLogin,
  runSlashCommand,
  compactSession,
  getTranscriptOffsets,
  readTranscriptThinking,
  extractLegacyReasoning
};
