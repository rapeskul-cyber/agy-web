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

function saveVault(cfg, vault) {
  const tmp = cfg.vaultPath + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(vault, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, cfg.vaultPath);
}

function upsertVaultToken(cfg, rawTokenStr) {
  if (!rawTokenStr || !rawTokenStr.trim()) return null;
  try {
    const parsed = JSON.parse(rawTokenStr);
    const email = parsed.id_token_email || parsed.email;
    if (!email) return null;
    const vault = loadVault(cfg);
    const idx = vault.accounts.findIndex(a => a.email.toLowerCase() === email.toLowerCase());
    const entry = { email, tokenJson: rawTokenStr.trim(), addedAt: new Date().toISOString() };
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
    fs.writeFileSync(cfg.agyTokenPath, tokenJson.trim(), { mode: 0o600 });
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
    accounts: vault.accounts.map(a => ({
      email: a.email,
      active: Boolean(activeEmail && a.email.toLowerCase() === activeEmail.toLowerCase()),
      addedAt: a.addedAt
    }))
  };
}

function loadChatSessions(cfg) {
  try {
    const d = JSON.parse(fs.readFileSync(cfg.sessionsPath, "utf8"));
    return Array.isArray(d.sessions) ? d : { sessions: [] };
  } catch (e) {
    return { sessions: [] };
  }
}

function saveChatSessions(cfg, data) {
  const tmp = cfg.sessionsPath + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
  fs.renameSync(tmp, cfg.sessionsPath);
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
  const savedEmail = upsertVaultToken(cfg, tokRaw);
  return {
    ok: true,
    email: savedEmail,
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

async function compactSession(cfg, { id, note, model, keepRecent = 0, replaceInPlace = false }) {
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
  const transcript = olderMsgs.map(m => `${m.role === "user" ? "User" : "Assistant"}: ${String(m.text || "").slice(0, 1200)}`).join("\n\n");
  const compactPrompt = `Ringkas percakapan berikut secara padat dan akurat agar bisa dijadikan konteks sesi baru (sertakan keputusan penting, file/path, command, dan langkah selanjutnya${note ? `; fokus khusus: ${note}` : ""}):\n\n${transcript}`;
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
  compactSession
};
