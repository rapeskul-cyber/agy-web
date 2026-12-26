"use strict";

const http = require("http");
const fs = require("fs");
const path = require("path");
const os = require("os");
const crypto = require("crypto");
const zlib = require("zlib");
const { spawn } = require("child_process");

const agy = require("./agy");
const importer = require("./importer");
const brain = require("./brain");
const reviewer = require("./reviewer");
const settings = require("./settings");
const filesMgr = require("./files");
const gallery = require("./gallery");
const cron = require("./cron");
const gatewayMod = require("./gateway");
const updaterMod = require("./updater");
const usageLog = require("./usage");
const { createQuickTunnelManager } = require("./quick-tunnel");

let _webQuickTunnel = null;
function getQuickTunnel(cfg) {
  if (!_webQuickTunnel) {
    _webQuickTunnel = createQuickTunnelManager({
      port: cfg?.port || 8096,
      host: cfg?.host || "127.0.0.1",
    });
    const clean = () => { try { _webQuickTunnel?.stop?.(); } catch (_) {} };
    process.once("SIGTERM", clean);
    process.once("SIGINT", clean);
    process.once("exit", clean);
  }
  return _webQuickTunnel;
}

const MIME_MEDIA = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".svg": "image/svg+xml",
  ".bmp": "image/bmp",
  ".avif": "image/avif",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".mov": "video/quicktime",
  ".mkv": "video/x-matroska",
  ".m4v": "video/mp4",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".ogg": "audio/ogg",
  ".m4a": "audio/mp4",
  ".aac": "audio/aac",
  ".flac": "audio/flac",
  ".opus": "audio/ogg",
  ".pdf": "application/pdf",
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".md": "text/plain; charset=utf-8",
  ".log": "text/plain; charset=utf-8",
  ".csv": "text/csv; charset=utf-8",
  ".js": "text/plain; charset=utf-8",
  ".ts": "text/plain; charset=utf-8",
  ".py": "text/plain; charset=utf-8",
  ".sh": "text/plain; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".xml": "text/plain; charset=utf-8",
  ".yaml": "text/plain; charset=utf-8",
  ".yml": "text/plain; charset=utf-8"
};

function parseCookies(req) {
  const out = {};
  const raw = req.headers.cookie || "";
  for (const part of raw.split(";")) {
    const idx = part.indexOf("=");
    if (idx > 0) {
      const k = part.slice(0, idx).trim();
      const v = part.slice(idx + 1).trim();
      try { out[k] = decodeURIComponent(v); } catch (_) { out[k] = v; }
    }
  }
  return out;
}

function isHttpsReq(req) {
  if (req && req.socket && req.socket.encrypted) return true;
  const xfProto = String(req?.headers?.["x-forwarded-proto"] || "").split(",")[0].trim().toLowerCase();
  return xfProto === "https";
}

function getClientIp(req) {
  const xff = String(req?.headers?.["x-forwarded-for"] || "").split(",")[0].trim();
  const cf = String(req?.headers?.["cf-connecting-ip"] || "").trim();
  return cf || xff || req?.socket?.remoteAddress || "unknown";
}

function isSameOriginReq(req) {
  const origin = req?.headers?.origin;
  if (!origin) return true;
  try {
    const originHost = new URL(origin).host.toLowerCase();
    const reqHost = String(req.headers.host || "").trim().toLowerCase();
    const fwdHost = String(req.headers["x-forwarded-host"] || "").split(",")[0].trim().toLowerCase();
    if (!originHost) return false;
    return originHost === reqHost || (Boolean(fwdHost) && originHost === fwdHost);
  } catch (_) {
    return false;
  }
}

function isBlockedUploadDir(cfg, realDir) {
  const norm = path.resolve(realDir);
  const exactProtected = filesMgr.getProtectedSet(cfg);
  if (exactProtected.has(norm) && norm !== path.resolve(cfg.homeDir || "") && norm !== path.resolve(cfg.workspaceDir || "")) {
    return true;
  }
  const sysPrefixes = ["/etc", "/usr", "/bin", "/lib", "/lib64", "/sbin", "/proc", "/sys", "/dev"];
  for (const p of sysPrefixes) {
    if (norm === p || norm.startsWith(p + path.sep)) return true;
  }
  if (cfg.homeDir) {
    const sshDir = path.join(path.resolve(cfg.homeDir), ".ssh");
    if (norm === sshDir || norm.startsWith(sshDir + path.sep)) return true;
  }
  return false;
}

function isExistingSymlink(filePath) {
  try {
    return fs.lstatSync(filePath).isSymbolicLink();
  } catch (_) {
    return false;
  }
}

function writeFileAtomic(filePath, content, opts = "utf8") {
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

function writeJsonIfChanged(filePath, obj) {
  const next = JSON.stringify(obj);
  try {
    if (fs.existsSync(filePath) && fs.readFileSync(filePath, "utf8") === next) return;
  } catch (_) {}
  writeFileAtomic(filePath, next, "utf8");
}

function findEdgeTtsBin() {
  const candidates = [
    process.env.EDGE_TTS_BIN,
    path.join(os.homedir(), ".venvs", "edge-tts", "bin", "edge-tts"),
    "/root/.venvs/edge-tts/bin/edge-tts",
    "/opt/edge-tts/bin/edge-tts",
    "/usr/local/bin/edge-tts",
    "/usr/bin/edge-tts"
  ].filter(Boolean);
  for (const p of candidates) {
    try {
      if (fs.existsSync(p) && fs.statSync(p).isFile()) return p;
    } catch (e) {}
  }
  const pathEnv = process.env.PATH || "";
  for (const dir of pathEnv.split(path.delimiter)) {
    if (!dir) continue;
    const p = path.join(dir, process.platform === "win32" ? "edge-tts.exe" : "edge-tts");
    try {
      if (fs.existsSync(p) && fs.statSync(p).isFile()) return p;
    } catch (e) {}
  }
  return "";
}

function safeEqualStr(a, b) {
  const ab = Buffer.from(String(a || ""), "utf8");
  const bb = Buffer.from(String(b || ""), "utf8");
  if (ab.length !== bb.length) return false;
  return crypto.timingSafeEqual(ab, bb);
}

function readRawBody(req, maxBytes = 2 * 1024 * 1024) {
  return new Promise((resolve) => {
    const chunks = [];
    let size = 0;
    let settled = false;
    const finish = (val) => {
      if (settled) return;
      settled = true;
      resolve(val);
    };
    req.on("data", (chunk) => {
      if (settled) return;
      size += chunk.length;
      if (size > maxBytes) {
        finish("");
        try { req.destroy(); } catch (_) {}
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => finish(Buffer.concat(chunks).toString("utf8")));
    req.on("error", () => finish(""));
  });
}

function readJsonBody(req, maxBytes = 2 * 1024 * 1024) {
  return new Promise((resolve) => {
    const chunks = [];
    let size = 0;
    let settled = false;
    const finish = (val) => {
      if (settled) return;
      settled = true;
      resolve(val);
    };
    req.on("data", (chunk) => {
      if (settled) return;
      size += chunk.length;
      if (size > maxBytes) {
        finish({});
        try { req.destroy(); } catch (_) {}
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      const body = chunks.length ? Buffer.concat(chunks).toString("utf8") : "";
      try { finish(JSON.parse(body || "{}")); } catch (e) { finish({}); }
    });
    req.on("error", () => finish({}));
  });
}

function getHostRamMB() {
  const fallbackTotal = Math.round(os.totalmem() / (1024 * 1024));
  const fallbackFree = Math.round(os.freemem() / (1024 * 1024));
  try {
    if (process.platform === "linux" && fs.existsSync("/proc/meminfo")) {
      const txt = fs.readFileSync("/proc/meminfo", "utf8");
      const totalKb = Number((txt.match(/^MemTotal:\s+(\d+)/m) || [])[1] || 0);
      const availKb = Number((txt.match(/^MemAvailable:\s+(\d+)/m) || [])[1] || 0);
      if (totalKb > 0 && availKb > 0) {
        const totalMB = Math.round(totalKb / 1024);
        const freeMB = Math.round(availKb / 1024);
        return { totalMB, usedMB: Math.max(0, totalMB - freeMB), freeMB };
      }
    }
  } catch (e) {}
  return { totalMB: fallbackTotal, usedMB: Math.max(0, fallbackTotal - fallbackFree), freeMB: fallbackFree };
}

function getHostDiskStats(targetPath) {
  const dir = (targetPath && fs.existsSync(targetPath)) ? targetPath : "/";
  try {
    if (typeof fs.statfsSync === "function") {
      const st = fs.statfsSync(dir);
      const bsize = Number(st.bsize || 4096);
      const blocks = Number(st.blocks || 0);
      const bfree = Number(st.bfree || 0);
      const bavail = Number(st.bavail ?? bfree);
      const totalBytes = blocks * bsize;
      const availBytes = bavail * bsize;
      const usedBytes = Math.max(0, (blocks - bfree) * bsize);
      const usedPct = totalBytes > 0 ? Math.min(100, Math.round(((totalBytes - availBytes) / totalBytes) * 100)) : 0;
      const toGB = (b) => Number((b / (1024 * 1024 * 1024)).toFixed(2));
      return {
        ok: totalBytes > 0,
        path: dir,
        totalBytes,
        usedBytes,
        availBytes,
        totalGB: toGB(totalBytes),
        usedGB: toGB(usedBytes),
        availGB: toGB(availBytes),
        usedPct
      };
    }
  } catch (e) {}
  return { ok: false, path: dir, totalBytes: 0, usedBytes: 0, availBytes: 0, totalGB: 0, usedGB: 0, availGB: 0, usedPct: 0 };
}

function updateEnvFile(envPath, updates) {
  if (!envPath) throw new Error("Path .env tidak tersedia.");
  const dir = path.dirname(envPath);
  fs.mkdirSync(dir, { recursive: true });
  const existingLines = fs.existsSync(envPath)
    ? fs.readFileSync(envPath, "utf8").split(/\r?\n/)
    : [];
  const remaining = new Map();
  for (const [k, v] of Object.entries(updates || {})) {
    if (!/^[A-Z0-9_]+$/.test(k)) continue;
    if (v !== null && v !== undefined) {
      const s = String(v);
      if (/[\r\n]/.test(s)) throw new Error(`Nilai ${k} tidak boleh mengandung baris baru.`);
      remaining.set(k, s);
    } else {
      remaining.set(k, null);
    }
  }
  const outLines = [];
  const seen = new Set();
  for (const rawLine of existingLines) {
    const m = rawLine.match(/^\s*([A-Z0-9_]+)\s*=/);
    if (m && remaining.has(m[1])) {
      const key = m[1];
      seen.add(key);
      const val = remaining.get(key);
      if (val !== null) {
        const needsQuote = /[\s#"']/.test(val);
        outLines.push(`${key}=${needsQuote ? JSON.stringify(val) : val}`);
      }
      continue;
    }
    outLines.push(rawLine);
  }
  while (outLines.length > 0 && outLines[outLines.length - 1] === "") outLines.pop();
  for (const [key, val] of remaining.entries()) {
    if (seen.has(key) || val === null) continue;
    const needsQuote = /[\s#"']/.test(val);
    outLines.push(`${key}=${needsQuote ? JSON.stringify(val) : val}`);
  }
  const tmp = path.join(dir, `.${path.basename(envPath)}.tmp.${process.pid}.${crypto.randomBytes(4).toString("hex")}`);
  fs.writeFileSync(tmp, outLines.join("\n") + "\n", { mode: 0o600 });
  try {
    fs.renameSync(tmp, envPath);
    if (process.platform !== "win32") {
      try { fs.chmodSync(envPath, 0o600); } catch (_) {}
    }
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch (_) {}
    throw e;
  }
}

function scheduleServerRestart(cfg, override = {}) {
  const isSystemd = Boolean(process.env.INVOCATION_ID);
  setTimeout(() => {
    try { server.stopAllStreams?.(); } catch (e) {}
    if (isSystemd && process.platform === "linux") {
      const ch = spawn("systemctl", ["restart", "agy-web"], { detached: true, stdio: "ignore" });
      ch.unref();
      return;
    }
    const cliEntry = path.join(cfg.projectRoot, "bin", "agy-web.js");
    const nextHost = override.host || cfg.host;
    const restartArgs = [
      cliEntry, "restart",
      "-H", nextHost,
      "-p", String(cfg.port),
      "-d", cfg.workspaceDir,
      "--data-dir", cfg.dataDir
    ];
    const restartEnv = { ...process.env };
    // Pass password via env instead of argv so it is not exposed in process listings.
    const nextPass = override.password !== undefined
      ? String(override.password || "")
      : (cfg.authEnabled && cfg.password && !cfg.generatedPassword ? cfg.password : "");
    if (nextPass) {
      restartEnv.AGY_WEB_PASSWORD = nextPass;
      delete restartEnv.AGY_WEB_NO_AUTH;
    } else {
      delete restartEnv.AGY_WEB_PASSWORD;
      if (override.noAuth) restartEnv.AGY_WEB_NO_AUTH = "1";
      else delete restartEnv.AGY_WEB_NO_AUTH;
    }
    const ch = spawn(process.execPath, restartArgs, {
      cwd: cfg.projectRoot,
      env: restartEnv,
      detached: true,
      stdio: "ignore",
      windowsHide: true
    });
    ch.unref();
  }, 350);
}

let _cachedPublicIp = { ip: "", checkedAt: 0, pending: null };

function isValidIpv4(s) {
  const ip = String(s || "").trim();
  const m = ip.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!m) return false;
  return m.slice(1).every(n => Number(n) >= 0 && Number(n) <= 255);
}

async function detectPublicIpv4(force = false) {
  const now = Date.now();
  if (!force && _cachedPublicIp.checkedAt && (now - _cachedPublicIp.checkedAt) < 10 * 60 * 1000) {
    return _cachedPublicIp.ip;
  }
  if (_cachedPublicIp.pending) return _cachedPublicIp.pending;
  const run = (async () => {
    const endpoints = ["https://api.ipify.org", "https://ifconfig.me/ip"];
    for (const ep of endpoints) {
      try {
        const ctrl = new AbortController();
        const t = setTimeout(() => ctrl.abort(), 2500);
        const r = await fetch(ep, { signal: ctrl.signal, headers: { Accept: "text/plain" } });
        clearTimeout(t);
        if (!r.ok) continue;
        const txt = (await r.text()).trim();
        if (isValidIpv4(txt)) {
          _cachedPublicIp = { ip: txt, checkedAt: Date.now(), pending: null };
          return txt;
        }
      } catch (_) {}
    }
    _cachedPublicIp = { ip: _cachedPublicIp.ip || "", checkedAt: Date.now(), pending: null };
    return _cachedPublicIp.ip;
  })();
  _cachedPublicIp.pending = run;
  return run;
}

function isVirtualIface(name) {
  return /^(docker|br-|veth|virbr|cni|flannel|kube|podman|dummy|lo)/i.test(String(name || ""));
}

async function getLanAccessInfo(cfg) {
  const bindHost = String(cfg.host || "127.0.0.1");
  const port = Number(cfg.port || 8095);
  const isLoopback = bindHost === "127.0.0.1" || bindHost === "localhost" || bindHost === "::1";
  const urls = [];
  const seenIps = new Set();
  try {
    const nets = os.networkInterfaces();
    for (const [iface, list] of Object.entries(nets || {})) {
      if (isVirtualIface(iface)) continue;
      for (const addr of (list || [])) {
        if (!addr || addr.internal) continue;
        const isV4 = addr.family === "IPv4" || addr.family === 4;
        if (!isV4 || !addr.address) continue;
        const ip = addr.address;
        if (ip.startsWith("169.254.") || seenIps.has(ip)) continue;
        const parts = ip.split(".").map(Number);
        const isTailscale = /^tailscale/i.test(iface) || (parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127);
        const isPrivateLan = parts[0] === 192 && parts[1] === 168 || parts[0] === 10 || (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31);
        const isPublicDirect = !isTailscale && !isPrivateLan;
        seenIps.add(ip);
        urls.push({
          iface,
          ip,
          kind: isTailscale ? "tailscale" : (isPublicDirect ? "public" : "lan"),
          url: `http://${ip}:${port}`
        });
      }
    }
  } catch (e) {}

  if (!isLoopback) {
    const pubIp = await detectPublicIpv4();
    if (pubIp && !seenIps.has(pubIp)) {
      urls.push({ iface: "public", ip: pubIp, kind: "public", url: `http://${pubIp}:${port}` });
    }
  }

  const order = { lan: 0, tailscale: 1, public: 2 };
  urls.sort((a, b) => ((order[a.kind] ?? 9) - (order[b.kind] ?? 9)) || a.ip.localeCompare(b.ip));
  return {
    bindHost,
    port,
    isLoopback,
    enabled: !isLoopback,
    authEnabled: Boolean(cfg.authEnabled),
    hasCustomPassword: Boolean(cfg.authEnabled && cfg.password && !cfg.generatedPassword),
    mode: process.env.INVOCATION_ID ? "systemd" : "daemon",
    urls
  };
}

function getStorageSummary(cfg) {
  let uploadsCount = 0;
  let uploadsBytes = 0;
  try {
    if (cfg.uploadDir && fs.existsSync(cfg.uploadDir)) {
      for (const name of fs.readdirSync(cfg.uploadDir)) {
        try {
          const st = fs.statSync(path.join(cfg.uploadDir, name));
          if (st.isFile()) { uploadsCount++; uploadsBytes += st.size; }
        } catch (e) {}
      }
    }
  } catch (e) {}
  let sessionsBytes = 0;
  try {
    if (cfg.sessionsPath && fs.existsSync(cfg.sessionsPath)) sessionsBytes = fs.statSync(cfg.sessionsPath).size;
  } catch (e) {}
  return { uploadsCount, uploadsBytes, sessionsBytes };
}

function sendJson(res, code, data, extraHeaders = {}) {
  res.writeHead(code, {
    "Content-Type": "application/json; charset=utf-8",
    "X-Content-Type-Options": "nosniff",
    ...extraHeaders
  });
  res.end(JSON.stringify(data));
}

function startServer(cfg) {
  agy.ensureSessionMarker(cfg);
  const bootId = crypto.randomBytes(6).toString("hex");
  const SID_MAX_AGE_MS = 7 * 24 * 3600 * 1000;
  const revokedPath = path.join(cfg.dataDir, ".revoked_sids.json");
  const revokedSids = new Map();
  try {
    if (fs.existsSync(revokedPath)) {
      const saved = JSON.parse(fs.readFileSync(revokedPath, "utf8"));
      const now = Date.now();
      if (saved && typeof saved === "object") {
        for (const [tok, exp] of Object.entries(saved)) {
          if (Number(exp) > now) revokedSids.set(tok, Number(exp));
        }
      }
    }
  } catch (_) {}
  const persistRevokedSids = () => {
    const now = Date.now();
    for (const [tok, exp] of revokedSids) {
      if (exp <= now) revokedSids.delete(tok);
    }
    while (revokedSids.size > 500) {
      const firstKey = revokedSids.keys().next().value;
      if (firstKey === undefined) break;
      revokedSids.delete(firstKey);
    }
    try {
      writeFileAtomic(revokedPath, JSON.stringify(Object.fromEntries(revokedSids)), { encoding: "utf8", mode: 0o600 });
    } catch (_) {}
  };
  const loginAttempts = new Map();
  const LOGIN_WINDOW_MS = 5 * 60 * 1000;
  const LOGIN_MAX_FAILS = 8;
  const checkLoginRateLimit = (ip) => {
    const now = Date.now();
    if (loginAttempts.size > 500) {
      for (const [k, v] of loginAttempts) {
        if (v.resetAt <= now) loginAttempts.delete(k);
      }
    }
    const rec = loginAttempts.get(ip);
    if (!rec || rec.resetAt <= now) return { limited: false, retryAfterSec: 0 };
    if (rec.count >= LOGIN_MAX_FAILS) {
      return { limited: true, retryAfterSec: Math.max(1, Math.ceil((rec.resetAt - now) / 1000)) };
    }
    return { limited: false, retryAfterSec: 0 };
  };
  const recordLoginFailure = (ip) => {
    const now = Date.now();
    const rec = loginAttempts.get(ip);
    if (!rec || rec.resetAt <= now) {
      loginAttempts.set(ip, { count: 1, resetAt: now + LOGIN_WINDOW_MS });
    } else {
      rec.count += 1;
    }
  };
  const secretPath = path.join(cfg.dataDir, ".session_secret");
  let sessionSecret = "";
  try {
    if (fs.existsSync(secretPath)) sessionSecret = fs.readFileSync(secretPath, "utf8").trim();
  } catch (e) {}
  if (!sessionSecret) {
    sessionSecret = crypto.randomBytes(32).toString("hex");
    try { writeFileAtomic(secretPath, sessionSecret, { encoding: "utf8", mode: 0o600 }); } catch (e) {}
  }
  const passHash = crypto.createHash("sha256").update(String(cfg.password || "")).digest("hex").slice(0, 12);
  const signSid = (payload) => crypto.createHmac("sha256", sessionSecret).update(`${payload}:${passHash}`).digest("hex");
  const makeAuthToken = () => {
    const payload = `${Date.now().toString(36)}.${crypto.randomBytes(12).toString("hex")}`;
    return `${payload}.${signSid(payload)}`;
  };
  const verifyAuthToken = (token) => {
    if (!token || typeof token !== "string") return false;
    const revExp = revokedSids.get(token);
    if (revExp && revExp > Date.now()) return false;
    const parts = token.split(".");
    if (parts.length !== 3) return false;
    const ts = parseInt(parts[0], 36);
    if (!Number.isFinite(ts) || Date.now() - ts > SID_MAX_AGE_MS) return false;
    return safeEqualStr(parts[2], signSid(`${parts[0]}.${parts[1]}`));
  };
  const activeStreams = new Map();
  const runRegistry = new Map();
  const idAliases = new Map();
  let gatewayMgr = null;
  const reviewMgr = reviewer.createReviewManager(cfg, {
    onReviewFinished: (entry, bCfg) => {
      if (!entry || !gatewayMgr || !bCfg?.reviewNotifyGateway) return;
      if (entry.trigger === "manual") return;
      const statusLabel = entry.ok ? (entry.changed ? "Memperbarui Brain" : "Tanpa perubahan") : "Gagal";
      const durSec = ((Number(entry.durationMs) || 0) / 1000).toFixed(1);
      const changeLines = Array.isArray(entry.changes) && entry.changes.length
        ? "\n" + entry.changes.map(c => `- ${c.label}`).join("\n")
        : "";
      const preview = String(entry.summary || "").replace(/\s+/g, " ").trim().slice(0, 400);
      const msg = [
        `Auto-Review (${statusLabel}): ${entry.sessionTitle || entry.sessionId}`,
        `Durasi: ${durSec}d${changeLines}`,
        preview ? `\n${preview}` : ""
      ].join("\n").trim();
      gatewayMgr.sendNotification(msg).catch(() => {});
    }
  });
  gatewayMgr = gatewayMod.createGatewayManager(cfg, {
    onRefine: (payload) => reviewMgr.runRefine(payload),
    onTurnStart: () => reviewMgr.noteTurnStarted(),
    onTurnEnd: (convId, ok) => {
      reviewMgr.noteTurnFinished();
      if (ok && convId) reviewMgr.enqueueIdleReview(convId);
    }
  });
  const cronMgr = cron.createCronManager(cfg, {
    onJobFinished: (entry) => {
      if (!entry) return;
      const statusLabel = entry.ok ? "Berhasil" : "Gagal";
      const durSec = ((Number(entry.durationMs) || 0) / 1000).toFixed(1);
      const preview = String(entry.output || "").replace(/\s+/g, " ").trim().slice(0, 600);
      const msg = [
        `Jadwal ${statusLabel}: ${entry.jobName || entry.jobId}`,
        `Pemicu: ${entry.trigger || "schedule"} · Durasi: ${durSec}d`,
        preview ? `\n${preview}` : ""
      ].join("\n").trim();
      gatewayMgr.sendNotification(msg).catch(() => {});
    }
  });
  const updater = updaterMod.createUpdater(cfg);
  const sharesDir = path.join(cfg.dataDir || path.join(cfg.projectRoot, "data"), "shares");
  const escShareHtml = (s) => String(s || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
  const renderShareMd = (raw) => {
    let text = String(raw || "").replace(/\r\n/g, "\n");
    const blocks = [];
    text = text.replace(/```([a-zA-Z0-9_-]*)\n([\s\S]*?)```/g, (_, lang, code) => {
      const idx = blocks.push(`<div class="code-box"><div class="code-head"><span>${escShareHtml(lang || "text")}</span><button type="button" onclick="copyCode(this)">Salin</button></div><pre><code>${escShareHtml(code.replace(/\n$/, ""))}</code></pre></div>`) - 1;
      return `@@CODE_${idx}@@`;
    });
    const inline = (s) => {
      let out = escShareHtml(s);
      out = out.replace(/`([^`\n]+)`/g, (_, c) => `<code>${c}</code>`);
      out = out.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
      out = out.replace(/(^|[\s(])\*([^*\n]+)\*(?=[\s).,!?:;]|$)/g, "$1<em>$2</em>");
      out = out.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, (_, label, href) => `<a href="${href}" target="_blank" rel="noopener noreferrer">${label}</a>`);
      return out;
    };
    const lines = text.split("\n");
    const out = [];
    let inUl = false;
    let inOl = false;
    const closeLists = () => {
      if (inUl) { out.push("</ul>"); inUl = false; }
      if (inOl) { out.push("</ol>"); inOl = false; }
    };
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const trimmed = line.trim();
      const cbMatch = trimmed.match(/^@@CODE_(\d+)@@$/);
      if (cbMatch) { closeLists(); out.push(blocks[Number(cbMatch[1])] || ""); continue; }
      if (!trimmed) { closeLists(); continue; }
      const h = line.match(/^(#{1,4})\s+(.+)$/);
      if (h) { closeLists(); const lvl = h[1].length; out.push(`<h${lvl}>${inline(h[2])}</h${lvl}>`); continue; }
      if (/^---+$/.test(trimmed)) { closeLists(); out.push("<hr/>"); continue; }
      const bq = line.match(/^>\s?(.*)$/);
      if (bq) { closeLists(); out.push(`<blockquote>${inline(bq[1])}</blockquote>`); continue; }
      const ul = line.match(/^[-*]\s+(.+)$/);
      if (ul) {
        if (inOl) { out.push("</ol>"); inOl = false; }
        if (!inUl) { out.push("<ul>"); inUl = true; }
        out.push(`<li>${inline(ul[1])}</li>`);
        continue;
      }
      const ol = line.match(/^\d+\.\s+(.+)$/);
      if (ol) {
        if (inUl) { out.push("</ul>"); inUl = false; }
        if (!inOl) { out.push("<ol>"); inOl = true; }
        out.push(`<li>${inline(ol[1])}</li>`);
        continue;
      }
      closeLists();
      out.push(`<p>${inline(line)}</p>`);
    }
    closeLists();
    return out.join("\n").replace(/@@CODE_(\d+)@@/g, (_, idx) => blocks[Number(idx)] || "");
  };
  const renderSharePageHtml = (item) => {
    const title = item.title || "Respons AGY Web";
    const createdStr = item.createdAt ? new Date(item.createdAt).toLocaleString("id-ID") : "";
    const modelStr = item.model ? String(item.model) : "";
    const metaParts = ["Dibagikan dari AGY Web", modelStr, createdStr].filter(Boolean).join(" · ");
    const rawJson = JSON.stringify(String(item.text || "")).replace(/</g, "\\u003c");
    return `<!DOCTYPE html>
<html lang="id">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>${escShareHtml(title)} · AGY Web</title>
<meta property="og:title" content="${escShareHtml(title)}" />
<meta property="og:description" content="Respons yang dibagikan dari AGY Web" />
<style>
  :root {
    --bg: #f6f7f9; --card: #ffffff; --text: #111827; --sub: #6b7280;
    --line: #e5e7eb; --pri: #2563eb; --pri-soft: #eff6ff; --code-bg: #f3f4f6;
  }
  @media (prefers-color-scheme: dark) {
    :root {
      --bg: #0d0f12; --card: #171a21; --text: #eceef2; --sub: #94a0b2;
      --line: #262b35; --pri: #8ab4f8; --pri-soft: #1c2f50; --code-bg: #12151a;
    }
  }
  * { box-sizing: border-box; }
  body { margin: 0; font-family: "Inter", system-ui, -apple-system, sans-serif; background: var(--bg); color: var(--text); line-height: 1.65; }
  .wrap { max-width: 780px; margin: 0 auto; padding: 20px 14px 48px; }
  .topbar { display: flex; align-items: center; justify-content: space-between; gap: 12px; margin-bottom: 14px; }
  .brand { display: inline-flex; align-items: center; gap: 8px; font-weight: 700; font-size: 14px; color: var(--text); }
  .spark { width: 26px; height: 26px; border-radius: 999px; background: var(--pri-soft); color: var(--pri); display: inline-flex; align-items: center; justify-content: center; font-size: 13px; }
  .btn { appearance: none; border: 1px solid var(--line); background: var(--card); color: var(--text); border-radius: 999px; padding: 7px 14px; font-size: 12.5px; font-weight: 600; cursor: pointer; }
  .btn:hover { border-color: var(--pri); color: var(--pri); }
  .card { background: var(--card); border: 1px solid var(--line); border-radius: 20px; padding: 20px; box-shadow: 0 2px 10px rgba(0,0,0,0.04); }
  .meta { font-size: 11.5px; color: var(--sub); border-bottom: 1px solid var(--line); padding-bottom: 12px; margin-bottom: 16px; }
  .content h1, .content h2, .content h3, .content h4 { margin: 1.15em 0 0.4em; line-height: 1.3; }
  .content h1 { font-size: 1.4rem; }
  .content h2 { font-size: 1.2rem; }
  .content h3 { font-size: 1.05rem; }
  .content p { margin: 0.55em 0; word-break: break-word; }
  .content ul, .content ol { margin: 0.5em 0 0.5em 1.3em; padding: 0; }
  .content li { margin: 0.25em 0; }
  .content blockquote { margin: 0.7em 0; padding: 6px 12px; border-left: 3px solid var(--pri); background: var(--pri-soft); border-radius: 0 8px 8px 0; }
  .content code { font-family: ui-monospace, SFMono-Regular, monospace; font-size: 0.88em; background: var(--code-bg); padding: 1px 5px; border-radius: 5px; }
  .content a { color: var(--pri); }
  .content hr { border: 0; border-top: 1px solid var(--line); margin: 1.1em 0; }
  .code-box { margin: 0.85em 0; border: 1px solid var(--line); border-radius: 12px; overflow: hidden; background: var(--code-bg); }
  .code-head { display: flex; justify-content: space-between; align-items: center; padding: 6px 10px; font-size: 11px; color: var(--sub); border-bottom: 1px solid var(--line); }
  .code-head button { border: 0; background: transparent; color: var(--pri); font-weight: 600; font-size: 11px; cursor: pointer; }
  .code-box pre { margin: 0; padding: 12px; overflow-x: auto; font-size: 12.5px; line-height: 1.5; }
  .code-box pre code { background: transparent; padding: 0; }
  .foot { margin-top: 16px; text-align: center; font-size: 11.5px; color: var(--sub); }
</style>
</head>
<body>
  <div class="wrap">
    <div class="topbar">
      <div class="brand"><span class="spark">✦</span><span>AGY Web</span></div>
      <button type="button" class="btn" id="copy-all">Salin Teks</button>
    </div>
    <article class="card">
      <div class="meta">${escShareHtml(metaParts)}</div>
      <div class="content">${renderShareMd(item.text || "")}</div>
    </article>
    <div class="foot">Tautan publik read-only · dibuat dengan AGY Web</div>
  </div>
<script>
const RAW = ${rawJson};
document.getElementById("copy-all").onclick = function () {
  const btn = this;
  const done = () => { btn.textContent = "Tersalin!"; setTimeout(() => btn.textContent = "Salin Teks", 1400); };
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(RAW).then(done).catch(() => {});
  }
};
function copyCode(btn) {
  const code = btn.closest(".code-box")?.querySelector("code")?.textContent || "";
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(code).then(() => {
      btn.textContent = "Tersalin!";
      setTimeout(() => btn.textContent = "Salin", 1200);
    }).catch(() => {});
  }
}
</script>
</body>
</html>`;
  };
  const pruneRuns = () => {
    if (runRegistry.size > 80) {
      const cutoff = Date.now() - 30 * 60 * 1000;
      for (const [k, v] of runRegistry) {
        if (!v.running && v.updatedAt < cutoff) runRegistry.delete(k);
      }
    }
    // Evict oldest aliases instead of clearing all active mappings.
    while (idAliases.size > 250) {
      const oldestKey = idAliases.keys().next().value;
      if (oldestKey === undefined) break;
      idAliases.delete(oldestKey);
    }
  };
  let cachedAgyVersion = "";
  const agyVersionPromise = agy.getAgyVersion(cfg).then(v => { cachedAgyVersion = v; return v; }).catch(() => "unknown");

  const isAuthed = (req) => {
    if (!cfg.authEnabled) return true;
    const c = parseCookies(req);
    return verifyAuthToken(c.agy_web_sid);
  };

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, `http://${req.headers.host || "localhost"}`);

    if (url.pathname.startsWith("/api/") && (req.method === "POST" || req.method === "PUT" || req.method === "PATCH" || req.method === "DELETE") && !isSameOriginReq(req)) {
      return sendJson(res, 403, { ok: false, error: "Forbidden cross-origin request." });
    }

    if (url.pathname === "/api/login" && req.method === "POST") {
      if (!cfg.authEnabled) return sendJson(res, 200, { ok: true, authEnabled: false });
      const clientIp = getClientIp(req);
      const rl = checkLoginRateLimit(clientIp);
      if (rl.limited) {
        return sendJson(res, 429, { ok: false, error: `Terlalu banyak percobaan gagal. Coba lagi dalam ${rl.retryAfterSec} detik.` }, {
          "Retry-After": String(rl.retryAfterSec)
        });
      }
      const { password } = await readJsonBody(req);
      if (safeEqualStr(password, cfg.password)) {
        loginAttempts.delete(clientIp);
        const sid = makeAuthToken();
        const secFlag = isHttpsReq(req) ? "; Secure" : "";
        return sendJson(res, 200, { ok: true }, {
          "Set-Cookie": `agy_web_sid=${sid}; HttpOnly; Path=/; SameSite=Lax; Max-Age=604800${secFlag}`
        });
      }
      recordLoginFailure(clientIp);
      return sendJson(res, 401, { ok: false, error: "Password salah." });
    }

    if (url.pathname === "/api/logout" && req.method === "POST") {
      const c = parseCookies(req);
      if (c.agy_web_sid) {
        revokedSids.set(c.agy_web_sid, Date.now() + SID_MAX_AGE_MS);
        persistRevokedSids();
      }
      const secFlag = isHttpsReq(req) ? "; Secure" : "";
      return sendJson(res, 200, { ok: true }, { "Set-Cookie": `agy_web_sid=; HttpOnly; Path=/; SameSite=Lax; Max-Age=0${secFlag}` });
    }

    if (url.pathname === "/api/session") {
      return sendJson(res, 200, { authenticated: isAuthed(req), authEnabled: cfg.authEnabled, bootId });
    }

    if (url.pathname.startsWith("/share/") && (req.method === "GET" || req.method === "HEAD")) {
      let shareId = "";
      try {
        shareId = decodeURIComponent(url.pathname.slice("/share/".length)).replace(/\/+$/, "");
      } catch (_) {
        res.writeHead(400, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" });
        return res.end("Tautan tidak valid.");
      }
      if (!/^[a-zA-Z0-9_-]{6,32}$/.test(shareId)) {
        res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" });
        return res.end("Tautan tidak ditemukan.");
      }
      const sharePath = path.join(sharesDir, `${shareId}.json`);
      if (!fs.existsSync(sharePath)) {
        res.writeHead(404, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" });
        return res.end(`<!DOCTYPE html><html lang="id"><head><meta charset="UTF-8"/><meta name="viewport" content="width=device-width,initial-scale=1"/><title>Tautan Tidak Ditemukan</title><style>body{font-family:system-ui,sans-serif;display:grid;place-items:center;min-height:100vh;margin:0;background:#f6f7f9;color:#111827}div{text-align:center;padding:24px}</style></head><body><div><h2>Tautan tidak ditemukan atau sudah dicabut.</h2><p style="color:#6b7280">Minta pengirim membuat tautan baru dari AGY Web.</p></div></body></html>`);
      }
      try {
        const item = JSON.parse(fs.readFileSync(sharePath, "utf8"));
        const html = renderSharePageHtml(item);
        res.writeHead(200, {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "public, max-age=60",
          "X-Content-Type-Options": "nosniff",
          "X-Frame-Options": "SAMEORIGIN",
          "Referrer-Policy": "no-referrer"
        });
        return res.end(req.method === "HEAD" ? undefined : html);
      } catch (e) {
        res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8", "X-Content-Type-Options": "nosniff" });
        return res.end("Gagal memuat tautan.");
      }
    }

    if (url.pathname.startsWith("/api/") && !isAuthed(req)) {
      return sendJson(res, 401, { ok: false, error: "Unauthorized" });
    }

    if (url.pathname === "/api/share" && req.method === "POST") {
      const body = await readJsonBody(req);
      let rawText = String(body.text || "").trim();
      let defaultTitle = "";
      let model = String(body.model || "").trim().slice(0, 80);
      let kind = "response";

      if (!rawText && body.sessionId) {
        const reqId = String(body.sessionId || "").trim();
        const resolvedId = idAliases.get(reqId) || reqId;
        const db = agy.loadChatSessions(cfg);
        const sess = db.sessions.find(x => x.id === resolvedId) || db.sessions.find(x => x.id === reqId);
        if (!sess) return sendJson(res, 404, { ok: false, error: "Percakapan tidak ditemukan." });
        defaultTitle = String(sess.title || "Percakapan AGY Web").trim();
        if (!model && sess.model) model = String(sess.model).trim().slice(0, 80);
        const parts = [];
        for (const m of (sess.messages || [])) {
          if (!m || !m.text) continue;
          const t = String(m.text).trim();
          if (!t) continue;
          if (m.role === "user") {
            parts.push(`### Anda\n\n${t}`);
          } else if (m.role === "assistant") {
            parts.push(`### AGY\n\n${t}`);
          }
        }
        rawText = parts.join("\n\n---\n\n").trim();
        kind = "conversation";
      }

      if (!rawText) return sendJson(res, 400, { ok: false, error: "Teks respons atau percakapan kosong." });
      if (rawText.length > 500000) return sendJson(res, 413, { ok: false, error: "Teks terlalu panjang untuk dibagikan." });
      const firstLine = rawText.split(/\r?\n/).find((l) => l.trim()) || "Respons AGY Web";
      const title = String(body.title || defaultTitle || firstLine).replace(/^#+\s*/, "").trim().slice(0, 100) || "Respons AGY Web";
      const id = crypto.randomBytes(6).toString("base64url").replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 10);
      try {
        fs.mkdirSync(sharesDir, { recursive: true });
        const payload = { id, title, model, kind, text: rawText, createdAt: Date.now() };
        writeFileAtomic(path.join(sharesDir, `${id}.json`), JSON.stringify(payload), { encoding: "utf8", mode: 0o644 });
        const rawProto = String(req.headers["x-forwarded-proto"] || (isHttpsReq(req) ? "https" : "http")).split(",")[0].trim().toLowerCase();
        const proto = rawProto === "https" ? "https" : "http";
        const rawHost = String(req.headers["x-forwarded-host"] || req.headers.host || "").split(",")[0].trim();
        const host = /^[a-zA-Z0-9.:-]+$/.test(rawHost) ? rawHost : "";
        const sharePath = `/share/${id}`;
        const shareUrl = host ? `${proto}://${host}${sharePath}` : sharePath;
        return sendJson(res, 200, { ok: true, id, title, kind, path: sharePath, url: shareUrl, createdAt: payload.createdAt });
      } catch (e) {
        return sendJson(res, 500, { ok: false, error: e.message || "Gagal membuat link publik." });
      }
    }

    if (url.pathname === "/api/share/delete" && req.method === "POST") {
      const body = await readJsonBody(req);
      const shareId = String(body.id || "").trim();
      if (!/^[a-zA-Z0-9_-]{6,32}$/.test(shareId)) {
        return sendJson(res, 400, { ok: false, error: "ID tautan tidak valid." });
      }
      const sharePath = path.join(sharesDir, `${shareId}.json`);
      try {
        if (fs.existsSync(sharePath)) fs.unlinkSync(sharePath);
        return sendJson(res, 200, { ok: true, id: shareId });
      } catch (e) {
        return sendJson(res, 500, { ok: false, error: e.message || "Gagal mencabut link." });
      }
    }

    if (url.pathname === "/api/server/restart" && req.method === "POST") {
      const isSystemd = Boolean(process.env.INVOCATION_ID);
      sendJson(res, 200, {
        ok: true,
        mode: isSystemd ? "systemd" : "daemon",
        message: "Server AGY Web sedang restart..."
      });
      scheduleServerRestart(cfg);
      return;
    }

    if (url.pathname === "/api/server/tunnel" && req.method === "GET") {
      const qt = getQuickTunnel(cfg);
      return sendJson(res, 200, qt.getStatus());
    }

    if (url.pathname === "/api/server/tunnel/start" && req.method === "POST") {
      const qt = getQuickTunnel(cfg);
      const st = await qt.start();
      return sendJson(res, st.url ? 200 : 500, { ...st, ok: Boolean(st.url) });
    }

    if (url.pathname === "/api/server/tunnel/stop" && req.method === "POST") {
      const qt = getQuickTunnel(cfg);
      return sendJson(res, 200, qt.stop());
    }

    if (url.pathname === "/api/server/lan-access" && req.method === "POST") {
      try {
        const body = await readJsonBody(req);
        const enabled = Boolean(body?.enabled);
        const clearPassword = Boolean(body?.clearPassword);
        const allowNoAuth = Boolean(body?.allowNoAuth);
        const rawPass = typeof body?.password === "string" ? body.password.trim() : "";
        if (rawPass && (rawPass.length < 4 || rawPass.length > 128)) {
          return sendJson(res, 400, { ok: false, error: "Password harus 4–128 karakter." });
        }
        if (/[\r\n]/.test(rawPass)) {
          return sendJson(res, 400, { ok: false, error: "Password tidak boleh mengandung baris baru." });
        }
        const existingCustomPass = (cfg.authEnabled && cfg.password && !cfg.generatedPassword)
          ? String(cfg.password)
          : "";
        let nextPassword = existingCustomPass;
        if (clearPassword) nextPassword = "";
        if (rawPass) nextPassword = rawPass;

        if (enabled && !nextPassword && !allowNoAuth) {
          return sendJson(res, 400, {
            ok: false,
            error: "Isi password akses (min. 4 karakter) atau centang 'Izinkan tanpa password' untuk Wi-Fi pribadi."
          });
        }

        const nextHost = enabled ? "0.0.0.0" : "127.0.0.1";
        const nextNoAuth = !nextPassword && allowNoAuth;
        updateEnvFile(cfg.envFilePath, {
          HOST: nextHost,
          AGY_WEB_PASSWORD: nextPassword || null,
          AGY_WEB_NO_AUTH: nextNoAuth ? "1" : null
        });

        const isSystemd = Boolean(process.env.INVOCATION_ID);
        sendJson(res, 200, {
          ok: true,
          restarting: true,
          mode: isSystemd ? "systemd" : "daemon",
          enabled,
          host: nextHost,
          authEnabled: Boolean(nextPassword),
          message: enabled
            ? "Akses HP / LAN disimpan. Server sedang restart..."
            : "Akses HP / LAN dimatikan. Server sedang restart..."
        });
        scheduleServerRestart(cfg, { host: nextHost, password: nextPassword, noAuth: nextNoAuth });
        return;
      } catch (e) {
        return sendJson(res, 500, { ok: false, error: e.message || "Gagal menyimpan pengaturan LAN." });
      }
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
      const ram = getHostRamMB();
      const disk = getHostDiskStats(cfg.workspaceDir || cfg.homeDir);
      const storage = getStorageSummary(cfg);
      const lanAccess = await getLanAccessInfo(cfg);
      return sendJson(res, 200, {
        ok: true,
        bootId,
        host: {
          hostname: os.hostname(),
          platform: `${os.platform()} ${os.arch()}`,
          user: (() => { try { return os.userInfo().username; } catch (e) { return "user"; } })(),
          nodeVersion: process.version,
          agyVersion: cachedAgyVersion || "1.x",
          workspaceDir: cfg.workspaceDir,
          cpuCount: os.cpus().length,
          loadAvg: os.loadavg().map(n => Number(n.toFixed(2))),
          uptimeSec: Math.round(os.uptime()),
          ram,
          disk,
          storage,
          lanAccess
        },
        agyLoggedIn: vaultInfo.loggedIn,
        agyEmail: vaultInfo.email,
        agyAccounts: vaultInfo.accounts,
        sessionStats: { count: db.sessions.length, ...totals },
        settings: settings.loadSettings(cfg)
      });
    }

    if (url.pathname === "/api/settings" && req.method === "GET") {
      return sendJson(res, 200, { ok: true, settings: settings.loadSettings(cfg) });
    }

    if (url.pathname === "/api/settings" && req.method === "POST") {
      const body = await readJsonBody(req);
      return sendJson(res, 200, { ok: true, settings: settings.saveSettings(cfg, body) });
    }

    if (url.pathname === "/api/storage/prune-uploads" && req.method === "POST") {
      let deleted = 0;
      let freedBytes = 0;
      try {
        if (cfg.uploadDir && fs.existsSync(cfg.uploadDir)) {
          for (const name of fs.readdirSync(cfg.uploadDir)) {
            const p = path.join(cfg.uploadDir, name);
            try {
              const st = fs.statSync(p);
              if (st.isFile()) {
                fs.unlinkSync(p);
                deleted++;
                freedBytes += st.size;
              }
            } catch (e) {}
          }
        }
        return sendJson(res, 200, { ok: true, deleted, freedBytes, disk: getHostDiskStats(cfg.workspaceDir || cfg.homeDir), storage: getStorageSummary(cfg) });
      } catch (e) {
        return sendJson(res, 500, { ok: false, error: e.message || "Gagal membersihkan cache upload." });
      }
    }

    if (url.pathname === "/api/settings/reset" && req.method === "POST") {
      const defaults = settings.getDefaultSettings(cfg);
      return sendJson(res, 200, { ok: true, settings: settings.saveSettings(cfg, defaults) });
    }

    if (url.pathname === "/api/update/check" && req.method === "GET") {
      const force = url.searchParams.get("force") === "1";
      return sendJson(res, 200, await updater.check(force));
    }

    if (url.pathname === "/api/update/history" && req.method === "GET") {
      const limit = parseInt(url.searchParams.get("limit") || "40", 10) || 40;
      return sendJson(res, 200, await updater.getHistory(limit));
    }

    if (url.pathname === "/api/update/apply" && req.method === "POST") {
      return sendJson(res, 200, await updater.apply());
    }

    if (url.pathname === "/api/gallery" && req.method === "GET") {
      try {
        const includeMissing = url.searchParams.get("missing") === "1";
        return sendJson(res, 200, gallery.scanGallery(cfg, agy, { includeMissing }));
      } catch (e) {
        return sendJson(res, 500, { ok: false, error: e.message || "Gagal memindai galeri." });
      }
    }

    if (url.pathname === "/api/gallery/delete" && req.method === "POST") {
      try {
        const body = await readJsonBody(req);
        const paths = Array.isArray(body.paths) ? body.paths : (body.path ? [body.path] : []);
        return sendJson(res, 200, gallery.deleteGalleryFiles(cfg, paths));
      } catch (e) {
        return sendJson(res, 400, { ok: false, error: e.message || "Gagal menghapus file galeri." });
      }
    }

    if (url.pathname === "/api/gallery/download" && req.method === "POST") {
      try {
        const ct = String(req.headers["content-type"] || "").toLowerCase();
        const raw = await readRawBody(req);
        let paths = [];
        if (ct.includes("application/x-www-form-urlencoded")) {
          const sp = new URLSearchParams(raw);
          const jsonPaths = sp.get("paths");
          if (jsonPaths) {
            try {
              const parsed = JSON.parse(jsonPaths);
              if (Array.isArray(parsed)) paths = parsed;
            } catch (e) {}
          } else {
            paths = sp.getAll("path");
          }
        } else {
          try {
            const parsed = JSON.parse(raw || "{}");
            if (Array.isArray(parsed.paths)) paths = parsed.paths;
            else if (parsed.path) paths = [parsed.path];
          } catch (e) {}
        }
        await gallery.streamGalleryDownload(req, res, paths);
        return;
      } catch (e) {
        if (!res.headersSent) {
          return sendJson(res, e.statusCode || 400, { ok: false, error: e.message || "Gagal mengunduh file galeri." });
        }
        if (!res.destroyed) res.destroy();
        return;
      }
    }

    if (url.pathname === "/api/files/list" && req.method === "GET") {
      try {
        const dir = url.searchParams.get("dir") || cfg.workspaceDir || cfg.homeDir;
        const showHidden = url.searchParams.get("hidden") === "1";
        return sendJson(res, 200, filesMgr.listDirectory(cfg, dir, showHidden));
      } catch (e) {
        return sendJson(res, 400, { ok: false, error: e.message || "Gagal membaca folder." });
      }
    }

    if (url.pathname === "/api/files/read" && req.method === "POST") {
      try {
        const { path: targetPath } = await readJsonBody(req);
        return sendJson(res, 200, filesMgr.readTextFile(targetPath));
      } catch (e) {
        return sendJson(res, 400, { ok: false, error: e.message || "Gagal membaca file." });
      }
    }

    if (url.pathname === "/api/files/save" && req.method === "POST") {
      try {
        const { path: targetPath, content } = await readJsonBody(req, 2 * 1024 * 1024);
        return sendJson(res, 200, filesMgr.writeTextFile(targetPath, content));
      } catch (e) {
        return sendJson(res, 400, { ok: false, error: e.message || "Gagal menyimpan file." });
      }
    }

    if (url.pathname === "/api/files/mkdir" && req.method === "POST") {
      try {
        const { dir, name } = await readJsonBody(req);
        return sendJson(res, 200, filesMgr.createFolder(dir, name));
      } catch (e) {
        return sendJson(res, 400, { ok: false, error: e.message || "Gagal membuat folder." });
      }
    }

    if (url.pathname === "/api/files/rename" && req.method === "POST") {
      try {
        const { path: targetPath, newName } = await readJsonBody(req);
        return sendJson(res, 200, filesMgr.renameEntry(cfg, targetPath, newName));
      } catch (e) {
        return sendJson(res, 400, { ok: false, error: e.message || "Gagal mengubah nama." });
      }
    }

    if (url.pathname === "/api/files/delete" && req.method === "POST") {
      try {
        const { path: targetPath } = await readJsonBody(req);
        return sendJson(res, 200, filesMgr.deleteEntry(cfg, targetPath));
      } catch (e) {
        return sendJson(res, 400, { ok: false, error: e.message || "Gagal menghapus item." });
      }
    }

    if (url.pathname === "/api/files/upload" && req.method === "POST") {
      const rawDir = path.resolve(cfg.workspaceDir || cfg.homeDir, url.searchParams.get("dir") || cfg.workspaceDir || cfg.homeDir);
      const safeName = path.basename(url.searchParams.get("name") || "file.bin").replace(/[^a-zA-Z0-9._-]/g, "_") || "file.bin";
      let targetDir = "";
      try {
        targetDir = filesMgr.resolveRealTarget(rawDir);
        if (!fs.statSync(targetDir).isDirectory()) throw new Error("Bukan folder");
      } catch (e) {
        return sendJson(res, 400, { ok: false, error: "Folder tujuan tidak valid." });
      }
      if (isBlockedUploadDir(cfg, targetDir)) {
        return sendJson(res, 403, { ok: false, error: "Upload ke folder sistem tidak diizinkan." });
      }
      const dest = path.join(targetDir, safeName);
      if (isExistingSymlink(dest)) {
        return sendJson(res, 400, { ok: false, error: "Target upload tidak boleh berupa symlink." });
      }
      const noFollowFlag = fs.constants.O_NOFOLLOW || 0;
      let fd;
      try {
        fd = fs.openSync(dest, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_TRUNC | noFollowFlag, 0o644);
      } catch (e) {
        return sendJson(res, 400, { ok: false, error: "Gagal membuka file tujuan." });
      }
      const ws = fs.createWriteStream(dest, { fd });
      let total = 0;
      let failed = false;
      const maxBytes = 95 * 1024 * 1024;
      await new Promise((resolve) => {
        req.on("data", (chunk) => {
          if (failed) return;
          total += chunk.length;
          if (total > maxBytes) {
            failed = true;
            try { ws.destroy(); fs.unlinkSync(dest); } catch (e) {}
            sendJson(res, 413, { ok: false, error: "Ukuran file melebihi batas 95 MB." });
            req.destroy();
            return resolve();
          }
          if (!ws.write(chunk)) {
            req.pause();
            ws.once("drain", () => { if (!failed) req.resume(); });
          }
        });
        req.on("end", () => {
          if (failed) return;
          ws.end(() => {
            if (!failed) {
              failed = true;
              sendJson(res, 200, { ok: true, name: safeName, path: dest, size: total });
              resolve();
            }
          });
        });
        const onFail = () => {
          if (failed) return;
          failed = true;
          try { ws.destroy(); fs.unlinkSync(dest); } catch (e) {}
          if (!res.headersSent) sendJson(res, 500, { ok: false, error: "Upload ke folder gagal." });
          resolve();
        };
        req.on("error", onFail);
        req.on("aborted", onFail);
        req.on("close", () => { if (!req.readableEnded && !failed) onFail(); });
        ws.on("error", onFail);
      });
      return;
    }

    if (url.pathname === "/api/cron/list" && req.method === "GET") {
      return sendJson(res, 200, cronMgr.list());
    }

    if (url.pathname === "/api/cron/save" && req.method === "POST") {
      const body = await readJsonBody(req);
      const d = cronMgr.save(body);
      return sendJson(res, d.ok ? 200 : 400, d);
    }

    if (url.pathname === "/api/cron/toggle" && req.method === "POST") {
      const { id, enabled } = await readJsonBody(req);
      const d = cronMgr.toggle(id, enabled);
      return sendJson(res, d.ok ? 200 : 404, d);
    }

    if (url.pathname === "/api/cron/delete" && req.method === "POST") {
      const { id } = await readJsonBody(req);
      const d = cronMgr.remove(id);
      return sendJson(res, d.ok ? 200 : 404, d);
    }

    if (url.pathname === "/api/cron/run" && req.method === "POST") {
      const { id } = await readJsonBody(req);
      const d = await cronMgr.executeJob(id, "manual");
      return sendJson(res, d.ok ? 200 : 400, d);
    }

    if (url.pathname === "/api/cron/history/delete" && req.method === "POST") {
      const { id } = await readJsonBody(req);
      const d = cronMgr.removeHistory(id);
      return sendJson(res, d.ok ? 200 : 404, d);
    }

    if (url.pathname === "/api/cron/history/clear" && req.method === "POST") {
      const { jobId } = await readJsonBody(req);
      const d = cronMgr.clearHistory(jobId || "");
      return sendJson(res, 200, d);
    }

    if (url.pathname === "/api/gateway/status" && req.method === "GET") {
      return sendJson(res, 200, gatewayMgr.getStatus());
    }

    if (url.pathname === "/api/gateway/config" && req.method === "POST") {
      const body = await readJsonBody(req);
      return sendJson(res, 200, gatewayMgr.saveConfig(body || {}));
    }

    if (url.pathname === "/api/gateway/telegram/test" && req.method === "POST") {
      const body = await readJsonBody(req);
      const d = await gatewayMgr.testTelegramToken(body?.token || "");
      return sendJson(res, d.ok ? 200 : 400, d);
    }

    if (url.pathname === "/api/gateway/telegram/start" && req.method === "POST") {
      const d = gatewayMgr.startTelegram();
      return sendJson(res, d.ok ? 200 : 400, d);
    }

    if (url.pathname === "/api/gateway/telegram/stop" && req.method === "POST") {
      const d = gatewayMgr.stopTelegram();
      return sendJson(res, 200, d);
    }

    if (url.pathname === "/api/gateway/whatsapp/install" && req.method === "POST") {
      gatewayMgr.installWaEngine();
      return sendJson(res, 200, { ok: true, installing: true });
    }

    if (url.pathname === "/api/gateway/whatsapp/start" && req.method === "POST") {
      const body = await readJsonBody(req);
      const d = await gatewayMgr.startWhatsApp({
        mode: body?.mode === "pairing" ? "pairing" : "qr",
        phoneNumber: body?.phoneNumber || ""
      });
      return sendJson(res, d.ok ? 200 : 400, d);
    }

    if (url.pathname === "/api/gateway/whatsapp/stop" && req.method === "POST") {
      const body = await readJsonBody(req);
      const d = gatewayMgr.stopWhatsApp(Boolean(body?.logout));
      return sendJson(res, 200, d);
    }

    if (url.pathname === "/api/backup/export" && req.method === "GET") {
      const bState = brain.getBrainState(cfg);
      const db = agy.loadChatSessions(cfg);
      const cronDb = cronMgr.list();
      const customSkills = [];
      for (const s of bState.skills || []) {
        if (s.editable) {
          try {
            customSkills.push({
              slug: s.slug || s.name,
              name: s.name,
              content: fs.readFileSync(s.path, "utf8")
            });
          } catch (e) {}
        }
      }
      const bundle = {
        format: "agy-web-backup-v1",
        exportedAt: new Date().toISOString(),
        settings: settings.loadSettings(cfg),
        brain: {
          config: bState.config,
          files: bState.files,
          customSkills
        },
        cron: { jobs: cronDb.jobs || [] },
        sessions: db.sessions || []
      };
      const fileName = `agy-web-backup-${new Date().toISOString().slice(0, 10)}.json`;
      res.writeHead(200, {
        "Content-Type": "application/json; charset=utf-8",
        "Content-Disposition": `attachment; filename="${fileName}"`,
        "Cache-Control": "no-store"
      });
      return res.end(JSON.stringify(bundle, null, 2));
    }

    if (url.pathname === "/api/backup/restore" && req.method === "POST") {
      const body = await readJsonBody(req, 15 * 1024 * 1024);
      if (!body || body.format !== "agy-web-backup-v1") {
        return sendJson(res, 400, { ok: false, error: "Format file cadangan tidak valid (wajib agy-web-backup-v1)." });
      }
      const mode = body.restoreMode === "replace" ? "replace" : "merge";
      let restoredSessions = 0;
      let restoredSkills = 0;
      if (body.settings && typeof body.settings === "object") {
        settings.saveSettings(cfg, body.settings);
      }
      if (body.brain && typeof body.brain === "object") {
        const bFiles = body.brain.files || {};
        brain.saveBrainState(cfg, {
          ...(typeof bFiles.soul === "string" ? { soul: bFiles.soul } : {}),
          ...(typeof bFiles.memory === "string" ? { memory: bFiles.memory } : {}),
          ...(typeof bFiles.user === "string" ? { user: bFiles.user } : {}),
          ...(body.brain.config ? { config: body.brain.config } : {})
        });
        for (const sk of (body.brain.customSkills || [])) {
          if (sk && (sk.slug || sk.name) && typeof sk.content === "string") {
            const rSk = brain.saveCustomSkill(cfg, { name: sk.slug || sk.name, content: sk.content });
            if (rSk.ok) restoredSkills++;
          }
        }
      }
      if (Array.isArray(body.sessions)) {
        const db = agy.loadChatSessions(cfg);
        if (mode === "replace") {
          db.sessions = body.sessions;
          restoredSessions = body.sessions.length;
        } else {
          const existingIds = new Set(db.sessions.map(s => s.id));
          for (const s of body.sessions) {
            if (s && s.id && !existingIds.has(s.id)) {
              db.sessions.push(s);
              existingIds.add(s.id);
              restoredSessions++;
            }
          }
        }
        agy.saveChatSessions(cfg, db);
      }
      return sendJson(res, 200, { ok: true, restoredSessions, restoredSkills });
    }

    if (url.pathname === "/api/diagnostics/logs" && req.method === "GET") {
      const hours = Math.max(1, Math.min(48, parseInt(url.searchParams.get("hours") || "1", 10) || 1));
      const limit = Math.max(20, Math.min(400, parseInt(url.searchParams.get("lines") || "120", 10) || 120));
      let logs = "";
      let source = "journalctl";
      const isSystemd = Boolean(process.env.INVOCATION_ID);
      if (isSystemd && process.platform === "linux") {
        const r = await agy.execAsync("journalctl", ["-u", "agy-web", "--since", `${hours} hours ago`, "-n", String(limit), "--no-pager"], { timeout: 6000, shell: false });
        if (r.ok) logs = r.stdout.trim();
      }
      if (!logs && cfg.logPath && fs.existsSync(cfg.logPath)) {
        source = cfg.logPath;
        try {
          const lines = fs.readFileSync(cfg.logPath, "utf8").split("\n");
          logs = lines.slice(-limit).join("\n").trim();
        } catch (e) {}
      }
      let diskTxt = "";
      if (process.platform !== "win32") {
        const df = await agy.execAsync("df", ["-h", cfg.dataDir], { timeout: 4000, shell: false });
        if (df.ok) diskTxt = df.stdout.trim();
      }
      return sendJson(res, 200, {
        ok: true,
        source,
        uptimeSec: Math.round(process.uptime()),
        activeStreams: activeStreams.size,
        disk: diskTxt,
        diskStats: getHostDiskStats(cfg.workspaceDir || cfg.homeDir),
        ram: getHostRamMB(),
        storage: getStorageSummary(cfg),
        logs: logs || "(belum ada log tercatat)"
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

    if (url.pathname === "/api/agy/analytics" && req.method === "GET") {
      const range = url.searchParams.get("range") || "today";
      const db = agy.loadChatSessions(cfg);
      return sendJson(res, 200, usageLog.getAnalytics(cfg, range, db.sessions || []));
    }

    if (url.pathname === "/api/agy/analytics/clear" && req.method === "POST") {
      return sendJson(res, 200, usageLog.clearUsageEvents(cfg));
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

    if (url.pathname === "/api/agy/brain" && req.method === "GET") {
      return sendJson(res, 200, brain.getBrainState(cfg));
    }

    if (url.pathname === "/api/agy/brain/save" && req.method === "POST") {
      const body = await readJsonBody(req);
      return sendJson(res, 200, brain.saveBrainState(cfg, body || {}));
    }

    if (url.pathname === "/api/agy/brain/reset-soul" && req.method === "POST") {
      return sendJson(res, 200, brain.saveBrainState(cfg, { soul: brain.DEFAULT_SOUL_MD }));
    }

    if (url.pathname === "/api/agy/brain/skill/read" && req.method === "POST") {
      const { path: targetPath } = await readJsonBody(req);
      const found = brain.scanSkills(cfg, true).find(s => s.path === targetPath);
      if (!found) return sendJson(res, 404, { ok: false, error: "Skill tidak ditemukan." });
      return sendJson(res, 200, { ok: true, skill: found });
    }

    if (url.pathname === "/api/agy/brain/skill/save" && req.method === "POST") {
      const body = await readJsonBody(req);
      const resSave = brain.saveCustomSkill(cfg, body || {});
      return sendJson(res, resSave.ok ? 200 : 400, { ...resSave, skills: brain.scanSkills(cfg, false) });
    }

    if (url.pathname === "/api/agy/brain/skill/delete" && req.method === "POST") {
      const { slug } = await readJsonBody(req);
      const resDel = brain.deleteCustomSkill(cfg, slug);
      return sendJson(res, resDel.ok ? 200 : 400, { ...resDel, skills: brain.scanSkills(cfg, false) });
    }

    if (url.pathname === "/api/agy/brain/export" && req.method === "GET") {
      const includeAllSkills = url.searchParams.get("all") === "1";
      const bundle = brain.buildBrainExportBundle(cfg, { includeAllSkills });
      const dateTag = new Date().toISOString().slice(0, 10);
      const filename = `agy-web-brain-backup-${dateTag}.json`;
      const payload = JSON.stringify(bundle, null, 2);
      res.writeHead(200, {
        "Content-Type": "application/json; charset=utf-8",
        "Content-Disposition": `attachment; filename="${filename}"`,
        "Cache-Control": "no-store",
        "Content-Length": Buffer.byteLength(payload, "utf8")
      });
      return res.end(payload);
    }

    if (url.pathname === "/api/agy/brain/export-file" && req.method === "GET") {
      const type = String(url.searchParams.get("type") || "").toLowerCase();
      const paths = brain.ensureBrainFiles(cfg);
      const map = {
        soul: { filePath: paths.soulPath, filename: "SOUL.md" },
        memory: { filePath: paths.memoryPath, filename: "MEMORY.md" },
        user: { filePath: paths.userPath, filename: "USER.md" }
      };
      const target = map[type];
      if (!target) return sendJson(res, 400, { ok: false, error: "Tipe file harus soul, memory, atau user." });
      const content = fs.readFileSync(target.filePath, "utf8");
      res.writeHead(200, {
        "Content-Type": "text/markdown; charset=utf-8",
        "Content-Disposition": `attachment; filename="${target.filename}"`,
        "Cache-Control": "no-store",
        "Content-Length": Buffer.byteLength(content, "utf8")
      });
      return res.end(content);
    }

    if (url.pathname === "/api/agy/brain/skill/export" && req.method === "POST") {
      const { path: targetPath, slug } = await readJsonBody(req);
      const all = brain.scanSkills(cfg, true);
      const found = targetPath
        ? all.find(s => s.path === targetPath)
        : all.find(s => s.slug === slug || s.name === slug);
      if (!found) return sendJson(res, 404, { ok: false, error: "Skill tidak ditemukan." });
      const safeSlug = String(found.slug || found.name || "skill").replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^-+|-+$/g, "") || "skill";
      const filename = `${safeSlug}-SKILL.md`;
      const content = String(found.content || "");
      res.writeHead(200, {
        "Content-Type": "text/markdown; charset=utf-8",
        "Content-Disposition": `attachment; filename="${filename}"`,
        "Cache-Control": "no-store",
        "Content-Length": Buffer.byteLength(content, "utf8")
      });
      return res.end(content);
    }

    if (url.pathname === "/api/agy/review/status" && req.method === "GET") {
      return sendJson(res, 200, reviewMgr.getStatus());
    }

    if (url.pathname === "/api/agy/refine" && req.method === "POST") {
      const body = await readJsonBody(req);
      const d = await reviewMgr.runRefine(body || {});
      return sendJson(res, d.ok ? 200 : (d.status || 500), d);
    }

    if (url.pathname === "/api/agy/review/history/delete" && req.method === "POST") {
      const body = await readJsonBody(req);
      const d = reviewMgr.removeHistory(body?.id);
      return sendJson(res, d.ok ? 200 : 400, d);
    }

    if (url.pathname === "/api/agy/review/history/clear" && req.method === "POST") {
      return sendJson(res, 200, reviewMgr.clearHistory());
    }

    if (url.pathname === "/api/agy/chat/sessions" && req.method === "GET") {
      const db = agy.loadChatSessions(cfg);
      const folders = Array.isArray(db.folders) ? db.folders : [];
      const list = [...db.sessions]
        .sort((a, b) => {
          const pa = a.pinned ? 1 : 0;
          const pb = b.pinned ? 1 : 0;
          if (pa !== pb) return pb - pa;
          return (b.updatedAt || "").localeCompare(a.updatedAt || "");
        })
        .map(ss => ({
          id: ss.id,
          title: ss.title,
          model: ss.model,
          pinned: Boolean(ss.pinned),
          folderId: ss.folderId || "",
          updatedAt: ss.updatedAt,
          messageCount: (ss.messages || []).length
        }));
      return sendJson(res, 200, { ok: true, sessions: list, folders });
    }

    if (url.pathname === "/api/agy/chat/folders/create" && req.method === "POST") {
      const body = await readJsonBody(req);
      const name = String(body.name || "").trim().slice(0, 60);
      if (!name) return sendJson(res, 400, { ok: false, error: "Nama folder wajib diisi." });
      const db = agy.loadChatSessions(cfg);
      if (!Array.isArray(db.folders)) db.folders = [];
      const now = new Date().toISOString();
      const folder = {
        id: `fld-${crypto.randomBytes(6).toString("hex")}`,
        name,
        createdAt: now,
        updatedAt: now
      };
      db.folders.push(folder);
      agy.saveChatSessions(cfg, db);
      return sendJson(res, 200, { ok: true, folder, folders: db.folders });
    }

    if (url.pathname === "/api/agy/chat/folders/rename" && req.method === "POST") {
      const body = await readJsonBody(req);
      const id = String(body.id || "").trim();
      const name = String(body.name || "").trim().slice(0, 60);
      if (!id || !name) return sendJson(res, 400, { ok: false, error: "ID dan nama folder wajib diisi." });
      const db = agy.loadChatSessions(cfg);
      if (!Array.isArray(db.folders)) db.folders = [];
      const folder = db.folders.find(f => f.id === id);
      if (!folder) return sendJson(res, 404, { ok: false, error: "Folder tidak ditemukan." });
      folder.name = name;
      folder.updatedAt = new Date().toISOString();
      agy.saveChatSessions(cfg, db);
      return sendJson(res, 200, { ok: true, folder, folders: db.folders });
    }

    if (url.pathname === "/api/agy/chat/folders/delete" && req.method === "POST") {
      const body = await readJsonBody(req);
      const id = String(body.id || "").trim();
      const deleteSessions = Boolean(body.deleteSessions);
      if (!id) return sendJson(res, 400, { ok: false, error: "ID folder wajib diisi." });
      const db = agy.loadChatSessions(cfg);
      if (!Array.isArray(db.folders)) db.folders = [];
      const idx = db.folders.findIndex(f => f.id === id);
      if (idx === -1) return sendJson(res, 404, { ok: false, error: "Folder tidak ditemukan." });
      db.folders.splice(idx, 1);
      let removedSessions = 0;
      if (deleteSessions) {
        const before = db.sessions.length;
        db.sessions = db.sessions.filter(s => s.folderId !== id);
        removedSessions = before - db.sessions.length;
      } else {
        for (const s of db.sessions) {
          if (s.folderId === id) delete s.folderId;
        }
      }
      agy.saveChatSessions(cfg, db);
      return sendJson(res, 200, { ok: true, folders: db.folders, removedSessions });
    }

    if (url.pathname === "/api/agy/chat/sessions/move" && req.method === "POST") {
      const body = await readJsonBody(req);
      const id = String(body.id || "").trim();
      const folderId = String(body.folderId || "").trim();
      if (!id) return sendJson(res, 400, { ok: false, error: "ID sesi wajib diisi." });
      const db = agy.loadChatSessions(cfg);
      const sess = db.sessions.find(x => x.id === id);
      if (!sess) return sendJson(res, 404, { ok: false, error: "Sesi tidak ditemukan." });
      if (folderId) {
        const exists = (db.folders || []).some(f => f.id === folderId);
        if (!exists) return sendJson(res, 404, { ok: false, error: "Folder tujuan tidak ditemukan." });
        sess.folderId = folderId;
      } else {
        delete sess.folderId;
      }
      agy.saveChatSessions(cfg, db);
      return sendJson(res, 200, { ok: true, folderId: sess.folderId || "", sessionId: sess.id });
    }

    if (url.pathname === "/api/agy/chat/sessions/search" && req.method === "POST") {
      const body = await readJsonBody(req);
      const qRaw = String(body.query || "").trim();
      const q = qRaw.toLowerCase();
      const limit = Math.max(1, Math.min(80, Number(body.limit) || 40));
      if (!q) return sendJson(res, 200, { ok: true, results: [] });
      let db;
      try {
        const stSess = cfg.sessionsPath && fs.existsSync(cfg.sessionsPath) ? fs.statSync(cfg.sessionsPath) : null;
        if (stSess && startServer._sessCache && startServer._sessCache.path === cfg.sessionsPath && startServer._sessCache.mtimeMs === stSess.mtimeMs) {
          db = startServer._sessCache.db;
        } else {
          db = agy.loadChatSessions(cfg);
          if (stSess) startServer._sessCache = { path: cfg.sessionsPath, mtimeMs: stSess.mtimeMs, db };
        }
      } catch (_) {
        db = agy.loadChatSessions(cfg);
      }
      const sorted = [...(db.sessions || [])].sort((a, b) => (b.updatedAt || "").localeCompare(a.updatedAt || ""));
      const results = [];
      for (const ss of sorted) {
        if (results.length >= limit) break;
        const title = String(ss.title || "Sesi tanpa judul");
        const msgs = Array.isArray(ss.messages) ? ss.messages : [];
        let matchedInSession = 0;
        for (let i = msgs.length - 1; i >= 0; i--) {
          if (results.length >= limit) break;
          const m = msgs[i];
          if (!m || !m.text) continue;
          const txt = String(m.text).replace(/\s+/g, " ").trim();
          const low = txt.toLowerCase();
          const pos = low.indexOf(q);
          if (pos === -1) continue;
          const start = Math.max(0, pos - 48);
          const end = Math.min(txt.length, pos + qRaw.length + 92);
          const snippet = (start > 0 ? "…" : "") + txt.slice(start, end) + (end < txt.length ? "…" : "");
          results.push({
            sessionId: ss.id,
            title,
            updatedAt: ss.updatedAt || "",
            msgIdx: i,
            role: m.role === "user" ? "user" : "assistant",
            snippet
          });
          matchedInSession++;
          if (matchedInSession >= 3) break;
        }
        if (matchedInSession === 0 && title.toLowerCase().includes(q) && results.length < limit) {
          results.push({
            sessionId: ss.id,
            title,
            updatedAt: ss.updatedAt || "",
            msgIdx: -1,
            role: "title",
            snippet: `${msgs.length} pesan dalam percakapan ini`
          });
        }
      }
      return sendJson(res, 200, { ok: true, results });
    }

    if (url.pathname === "/api/agy/chat/sessions/get" && req.method === "POST") {
      const { id } = await readJsonBody(req);
      const resolvedId = idAliases.get(id) || id;
      const db = agy.loadChatSessions(cfg);
      const sess = db.sessions.find(x => x.id === resolvedId) || db.sessions.find(x => x.id === id);
      if (!sess) return sendJson(res, 404, { ok: false, error: "Sesi tidak ditemukan." });
      const activeRun = Array.from(runRegistry.values()).find(r =>
        r.running && (r.id === sess.activeRunId || r.conversationId === sess.id || r.sessionId === sess.id)
      ) || null;
      if (!activeRun && (sess.activeRunId || (sess.messages || []).some(m => m && m.streaming))) {
        delete sess.activeRunId;
        for (const m of (sess.messages || [])) {
          if (m && m.streaming) {
            delete m.streaming;
            delete m.statusText;
            delete m.runId;
            if (!m.text) m.text = "*(Terhenti karena koneksi/restart server)*";
          }
        }
        agy.saveChatSessions(cfg, db);
      }
      return sendJson(res, 200, { ok: true, session: sess, running: Boolean(activeRun), activeRun });
    }

    if (url.pathname === "/api/agy/chat/run" && req.method === "GET") {
      const id = url.searchParams.get("id") || "";
      const run = runRegistry.get(id);
      if (!run) return sendJson(res, 404, { ok: false, error: "Run tidak ditemukan." });
      return sendJson(res, 200, { ok: true, run });
    }

    if (url.pathname === "/api/agy/chat/abort" && req.method === "POST") {
      const { conversationId, runId } = await readJsonBody(req);
      const runKey = /^[a-zA-Z0-9-]+$/.test(String(runId || "")) ? `run-${runId}` : "";
      const convKey = /^[a-zA-Z0-9-]+$/.test(String(conversationId || "")) ? String(conversationId) : "";
      let ch = (runKey && activeStreams.get(runKey)) || (convKey && activeStreams.get(convKey));
      if (!ch && convKey) {
        const matchRun = Array.from(runRegistry.values()).find(r => r.running && r.conversationId === convKey);
        if (matchRun) ch = activeStreams.get(`run-${matchRun.id}`);
      }
      if (ch) {
        ch._abortedByUser = true;
        try { ch.kill("SIGKILL"); } catch (e) {}
        if (ch._streamKey) activeStreams.delete(ch._streamKey);
      }
      if (runId && runRegistry.has(runId)) {
        const rr = runRegistry.get(runId);
        rr.running = false;
        rr.status = "aborted";
        rr.error = "Dihentikan oleh user";
        rr.updatedAt = Date.now();
      }
      return sendJson(res, 200, { ok: true });
    }

    if (url.pathname === "/api/agy/chat/sessions/pin" && req.method === "POST") {
      const { id, pinned } = await readJsonBody(req);
      const db = agy.loadChatSessions(cfg);
      const sess = db.sessions.find(x => x.id === id);
      if (!sess) return sendJson(res, 404, { ok: false, error: "Sesi tidak ditemukan." });
      const nextPinned = typeof pinned === "boolean" ? pinned : !Boolean(sess.pinned);
      if (nextPinned) {
        sess.pinned = true;
        sess.pinnedAt = new Date().toISOString();
      } else {
        delete sess.pinned;
        delete sess.pinnedAt;
      }
      agy.saveChatSessions(cfg, db);
      return sendJson(res, 200, { ok: true, pinned: Boolean(sess.pinned), session: sess });
    }

    if (url.pathname === "/api/agy/chat/sessions/export" && req.method === "GET") {
      const id = String(url.searchParams.get("id") || "").trim();
      const format = String(url.searchParams.get("format") || "md").toLowerCase() === "json" ? "json" : "md";
      const resolvedId = idAliases.get(id) || id;
      const db = agy.loadChatSessions(cfg);
      const sess = db.sessions.find(x => x.id === resolvedId) || db.sessions.find(x => x.id === id);
      if (!sess) return sendJson(res, 404, { ok: false, error: "Sesi tidak ditemukan." });
      const rawTitle = String(sess.title || `session-${String(sess.id || "").slice(0, 8)}`).trim();
      const safeTitle = rawTitle.toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60) || "session";
      if (format === "json") {
        const filename = `${safeTitle}-${String(sess.id || "").slice(0, 8)}.json`;
        const payload = JSON.stringify({
          format: "agy-web-session-export",
          version: 1,
          exportedAt: new Date().toISOString(),
          session: sess
        }, null, 2);
        res.writeHead(200, {
          "Content-Type": "application/json; charset=utf-8",
          "Content-Disposition": `attachment; filename="${filename}"`,
          "Cache-Control": "no-store",
          "Content-Length": Buffer.byteLength(payload, "utf8")
        });
        return res.end(payload);
      }
      const lines = [
        `# ${sess.title || "Percakapan AGY Web"}`,
        "",
        `- **ID:** \`${sess.id}\``,
        `- **Model:** \`${sess.model || "-"}\``,
        `- **Updated:** ${sess.updatedAt || "-"}`,
        `- **Pesan:** ${(sess.messages || []).length}`,
        "",
        "---",
        ""
      ];
      for (const m of (sess.messages || [])) {
        if (!m) continue;
        const roleLabel = m.role === "user" ? "User" : (m.isReviewNote ? "Review Note" : "Assistant");
        const ts = m.ts || m.timestamp || m.createdAt || "";
        lines.push(`## ${roleLabel}${ts ? ` (${ts})` : ""}`, "");
        if (m.attachments && Array.isArray(m.attachments) && m.attachments.length) {
          lines.push(`*Lampiran:* ${m.attachments.map(a => a.name || a.path || "file").join(", ")}`, "");
        }
        if (m.thinking) {
          lines.push("<details>", "<summary>Thinking</summary>", "", String(m.thinking).trim(), "", "</details>", "");
        }
        if (Array.isArray(m.toolCalls) && m.toolCalls.length) {
          lines.push("<details>", `<summary>Tool calls (${m.toolCalls.length})</summary>`, "");
          for (const tc of m.toolCalls) {
            const name = tc?.name || tc?.tool || "tool";
            lines.push(`- \`${name}\`${tc?.status ? ` (${tc.status})` : ""}`);
          }
          lines.push("", "</details>", "");
        }
        lines.push(String(m.text || "").trim(), "", "---", "");
      }
      const filename = `${safeTitle}-${String(sess.id || "").slice(0, 8)}.md`;
      const mdPayload = lines.join("\n");
      res.writeHead(200, {
        "Content-Type": "text/markdown; charset=utf-8",
        "Content-Disposition": `attachment; filename="${filename}"`,
        "Cache-Control": "no-store",
        "Content-Length": Buffer.byteLength(mdPayload, "utf8")
      });
      return res.end(mdPayload);
    }

    if (url.pathname === "/api/agy/chat/sessions/export-all" && req.method === "GET") {
      const db = agy.loadChatSessions(cfg);
      const dateTag = new Date().toISOString().slice(0, 10);
      const filename = `agy-web-sessions-backup-${dateTag}.json`;
      const payload = JSON.stringify({
        format: "agy-web-sessions-backup",
        version: 1,
        exportedAt: new Date().toISOString(),
        count: (db.sessions || []).length,
        sessions: db.sessions || []
      }, null, 2);
      res.writeHead(200, {
        "Content-Type": "application/json; charset=utf-8",
        "Content-Disposition": `attachment; filename="${filename}"`,
        "Cache-Control": "no-store",
        "Content-Length": Buffer.byteLength(payload, "utf8")
      });
      return res.end(payload);
    }

    if (url.pathname === "/api/agy/chat/sessions/import" && req.method === "POST") {
      const body = await readJsonBody(req, 25 * 1024 * 1024);
      if (!body || (typeof body !== "object" && !Array.isArray(body))) {
        return sendJson(res, 400, { ok: false, error: "Payload JSON tidak valid." });
      }
      const mode = String(body.mode || "duplicate").toLowerCase() === "overwrite" ? "overwrite" : "duplicate";
      let rawSessions = [];
      if (Array.isArray(body)) {
        rawSessions = body;
      } else if (Array.isArray(body.sessions)) {
        rawSessions = body.sessions;
      } else if (body.session && typeof body.session === "object") {
        rawSessions = [body.session];
      } else if (body.payload && typeof body.payload === "object") {
        if (Array.isArray(body.payload.sessions)) rawSessions = body.payload.sessions;
        else if (body.payload.session && typeof body.payload.session === "object") rawSessions = [body.payload.session];
        else if (Array.isArray(body.payload.messages)) rawSessions = [body.payload];
      } else if (Array.isArray(body.messages)) {
        rawSessions = [body];
      }

      if (!rawSessions.length) {
        return sendJson(res, 400, {
          ok: false,
          error: "Tidak ada sesi valid di file JSON. Pastikan hasil export AGY Web atau memiliki array messages."
        });
      }

      const db = agy.loadChatSessions(cfg);
      if (!Array.isArray(db.sessions)) db.sessions = [];
      const existingById = new Map(db.sessions.map((s, idx) => [s.id, idx]));
      const nowIso = new Date().toISOString();
      const imported = [];
      let skippedCount = 0;

      for (const raw of rawSessions) {
        if (!raw || typeof raw !== "object" || !Array.isArray(raw.messages)) {
          skippedCount++;
          continue;
        }
        const normalizedMsgs = [];
        for (const m of raw.messages) {
          if (!m || typeof m !== "object") continue;
          const rawRole = String(m.role || m.sender || "user").toLowerCase();
          const role = rawRole === "assistant" || rawRole === "model" || rawRole === "ai" || rawRole === "bot"
            ? "assistant"
            : "user";
          const text = typeof m.text === "string"
            ? m.text
            : (typeof m.content === "string" ? m.content : "");
          const msg = {
            role,
            text
          };
          if (m.ts || m.timestamp || m.createdAt) msg.ts = String(m.ts || m.timestamp || m.createdAt);
          if (typeof m.thinking === "string" && m.thinking) msg.thinking = m.thinking;
          if (typeof m.thinkingTokens === "number") msg.thinkingTokens = m.thinkingTokens;
          if (Array.isArray(m.toolCalls) && m.toolCalls.length) msg.toolCalls = m.toolCalls;
          if (Array.isArray(m.attachments) && m.attachments.length) msg.attachments = m.attachments;
          if (m.meta && typeof m.meta === "object") msg.meta = m.meta;
          if (m.isReviewNote) msg.isReviewNote = true;
          normalizedMsgs.push(msg);
        }

        const rawId = typeof raw.id === "string" && /^[a-zA-Z0-9_-]{4,80}$/.test(raw.id.trim())
          ? raw.id.trim()
          : "";
        let nextId = rawId || crypto.randomUUID();
        let overwriteIdx = -1;
        if (existingById.has(nextId)) {
          if (mode === "overwrite") {
            overwriteIdx = existingById.get(nextId);
          } else {
            nextId = crypto.randomUUID();
          }
        }

        const cleanSess = {
          id: nextId,
          title: String(raw.title || `Imported (${nextId.slice(0, 8)})`).trim().slice(0, 120) || "Sesi Impor",
          model: typeof raw.model === "string" ? raw.model.trim() : "",
          pinned: Boolean(raw.pinned),
          ...(raw.pinned && raw.pinnedAt ? { pinnedAt: String(raw.pinnedAt) } : {}),
          createdAt: typeof raw.createdAt === "string" && raw.createdAt ? raw.createdAt : nowIso,
          updatedAt: typeof raw.updatedAt === "string" && raw.updatedAt ? raw.updatedAt : nowIso,
          messages: normalizedMsgs
        };

        if (overwriteIdx >= 0) {
          db.sessions[overwriteIdx] = cleanSess;
        } else {
          db.sessions.push(cleanSess);
          existingById.set(cleanSess.id, db.sessions.length - 1);
        }
        imported.push({
          id: cleanSess.id,
          title: cleanSess.title,
          model: cleanSess.model,
          pinned: cleanSess.pinned,
          updatedAt: cleanSess.updatedAt,
          messageCount: cleanSess.messages.length
        });
      }

      if (!imported.length) {
        return sendJson(res, 400, { ok: false, error: "Tidak ada sesi valid yang berhasil diimpor." });
      }

      agy.saveChatSessions(cfg, db);
      return sendJson(res, 200, {
        ok: true,
        importedCount: imported.length,
        skippedCount,
        sessions: imported
      });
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
      const ws = settings.loadSettings(cfg);
      const d = await agy.compactSession(cfg, {
        ...body,
        replaceInPlace: body.replaceInPlace !== false,
        keepRecent: body.keepRecent !== undefined ? body.keepRecent : (ws.autoCompactKeepRecent || 0)
      });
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

    if (url.pathname === "/api/agy/chat/import/delete" && req.method === "POST") {
      const body = await readJsonBody(req);
      const d = importer.deleteHarnessSession(cfg, body);
      return sendJson(res, d.ok ? 200 : (d.status || 400), d);
    }

    if (url.pathname === "/api/agy/chat/import/delete-bulk" && req.method === "POST") {
      const body = await readJsonBody(req);
      const d = importer.deleteHarnessSessionsBulk(cfg, body?.items);
      return sendJson(res, d.ok ? 200 : (d.status || 400), d);
    }

    if (url.pathname === "/api/agy/slash" && req.method === "POST") {
      const body = await readJsonBody(req);
      const d = await agy.runSlashCommand(cfg, { ...body, activeStreamsCount: activeStreams.size });
      return sendJson(res, d.ok ? 200 : (d.status || 400), d);
    }

    if (url.pathname === "/api/tts/status" && req.method === "GET") {
      const bin = findEdgeTtsBin();
      return sendJson(res, 200, {
        ok: true,
        available: Boolean(bin),
        engine: bin ? "edge-tts" : "browser",
        voices: [
          { id: "id-ID-ArdiNeural", label: "Ardi (Cowok · ID)" },
          { id: "id-ID-GadisNeural", label: "Gadis (Cewek · ID)" }
        ]
      });
    }

    if (url.pathname === "/api/tts" && req.method === "POST") {
      const bin = findEdgeTtsBin();
      if (!bin) return sendJson(res, 503, { ok: false, error: "edge-tts tidak tersedia di server" });
      const body = await readJsonBody(req);
      const rawText = String(body.text || "").replace(/\s+/g, " ").trim().slice(0, 2500);
      if (!rawText) return sendJson(res, 400, { ok: false, error: "Teks kosong" });
      const allowedVoices = new Set(["id-ID-ArdiNeural", "id-ID-GadisNeural"]);
      const voice = allowedVoices.has(body.voice) ? body.voice : "id-ID-ArdiNeural";
      const rateMatch = String(body.rate || "+0%").match(/^([+-]?)(\d{1,2})%$/);
      let rate = "+0%";
      if (rateMatch) {
        const sign = rateMatch[1] === "-" ? -1 : 1;
        const val = Math.min(30, Math.max(-30, sign * parseInt(rateMatch[2], 10)));
        rate = (val >= 0 ? "+" : "") + val + "%";
      }
      const tmpFile = path.join(os.tmpdir(), `agy-tts-${crypto.randomBytes(6).toString("hex")}.mp3`);
      const cleanup = () => { try { if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile); } catch (e) {} };
      const proc = spawn(bin, ["--voice", voice, `--rate=${rate}`, "--text", rawText, "--write-media", tmpFile], {
        stdio: ["ignore", "ignore", "pipe"]
      });
      let errBuf = "";
      let finished = false;
      const timer = setTimeout(() => { try { proc.kill("SIGKILL"); } catch (e) {} }, 25000);
      proc.stderr.on("data", (d) => { if (errBuf.length < 500) errBuf += d.toString(); });
      req.on("close", () => { if (!finished) { try { proc.kill("SIGKILL"); } catch (e) {} cleanup(); } });
      proc.on("error", (err) => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        cleanup();
        sendJson(res, 500, { ok: false, error: err.message });
      });
      proc.on("close", (code) => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        if (code !== 0 || !fs.existsSync(tmpFile)) {
          cleanup();
          return sendJson(res, 500, { ok: false, error: errBuf.trim() || "Gagal membuat audio TTS" });
        }
        try {
          const st = fs.statSync(tmpFile);
          res.writeHead(200, {
            "Content-Type": "audio/mpeg",
            "Content-Length": st.size,
            "Cache-Control": "no-store"
          });
          const stream = fs.createReadStream(tmpFile);
          stream.on("close", cleanup);
          stream.on("error", cleanup);
          stream.pipe(res);
        } catch (e) {
          cleanup();
          sendJson(res, 500, { ok: false, error: e.message });
        }
      });
      return;
    }

    if (url.pathname === "/api/agy/upload/status" && req.method === "GET") {
      const safeId = (url.searchParams.get("uploadId") || "").replace(/[^a-zA-Z0-9_-]/g, "");
      if (!safeId) return sendJson(res, 200, { ok: true, offset: 0 });
      const partPath = path.join(cfg.uploadDir, `.part-${safeId}`);
      try {
        const st = fs.statSync(partPath);
        return sendJson(res, 200, { ok: true, offset: st.size || 0 });
      } catch (e) {
        return sendJson(res, 200, { ok: true, offset: 0 });
      }
    }

    if (url.pathname === "/api/agy/upload" && req.method === "POST") {
      const rawName = url.searchParams.get("name") || "file.bin";
      const safeName = path.basename(rawName).replace(/[^a-zA-Z0-9._-]/g, "_") || "file.bin";
      const maxBytes = 95 * 1024 * 1024;
      fs.mkdirSync(cfg.uploadDir, { recursive: true });

      const rawUploadId = url.searchParams.get("uploadId") || "";
      const safeUploadId = rawUploadId.replace(/[^a-zA-Z0-9_-]/g, "");
      if (safeUploadId) {
        const chunkIndex = parseInt(url.searchParams.get("chunkIndex") || "0", 10);
        const totalChunks = parseInt(url.searchParams.get("totalChunks") || "1", 10);
        const offset = parseInt(url.searchParams.get("offset") || "0", 10);
        const totalSize = parseInt(url.searchParams.get("totalSize") || "0", 10);
        const maxChunkBytes = 8 * 1024 * 1024;

        if (
          !Number.isFinite(chunkIndex) || chunkIndex < 0 ||
          !Number.isFinite(totalChunks) || totalChunks < 1 || totalChunks > 200 || chunkIndex >= totalChunks ||
          !Number.isFinite(offset) || offset < 0 ||
          !Number.isFinite(totalSize) || totalSize < 0 ||
          totalSize > maxBytes || offset > maxBytes
        ) {
          return sendJson(res, 400, { ok: false, error: "Parameter chunk tidak valid atau ukuran melebihi 95 MB." });
        }

        if (chunkIndex === 0) {
          try {
            const cutoff = Date.now() - 2 * 60 * 60 * 1000;
            for (const fn of fs.readdirSync(cfg.uploadDir)) {
              if (fn.startsWith(".part-")) {
                const fp = path.join(cfg.uploadDir, fn);
                try { if (fs.lstatSync(fp).mtimeMs < cutoff) fs.unlinkSync(fp); } catch (e) {}
              }
            }
          } catch (e) {}
        }

        const partPath = path.join(cfg.uploadDir, `.part-${safeUploadId}`);
        if (isExistingSymlink(partPath)) {
          return sendJson(res, 400, { ok: false, error: "Path chunk sementara tidak valid." });
        }
        const noFollowFlag = fs.constants.O_NOFOLLOW || 0;
        let pfd;
        try {
          pfd = fs.openSync(partPath, fs.constants.O_RDWR | fs.constants.O_CREAT | noFollowFlag, 0o600);
        } catch (e) {
          return sendJson(res, 400, { ok: false, error: "Gagal membuka chunk sementara." });
        }
        const ws = fs.createWriteStream(partPath, {
          fd: pfd,
          start: offset
        });
        let cLen = 0;
        let failed = false;
        await new Promise((resolve) => {
          const fail = (status, msg) => {
            if (failed) return;
            failed = true;
            try { ws.destroy(); } catch (e) {}
            try { req.destroy(); } catch (e) {}
            sendJson(res, status, { ok: false, error: msg });
            resolve();
          };
          req.on("data", (chunk) => {
            if (failed) return;
            cLen += chunk.length;
            if (cLen > maxChunkBytes || offset + cLen > maxBytes) {
              return fail(413, "Ukuran chunk/file melebihi batas 95 MB.");
            }
            if (!ws.write(chunk)) {
              req.pause();
              ws.once("drain", () => { if (!failed) req.resume(); });
            }
          });
          req.on("end", () => {
            if (failed) return;
            ws.end(() => resolve());
          });
          req.on("error", () => fail(500, "Chunk upload gagal."));
          ws.on("error", () => fail(500, "Gagal menulis chunk ke disk."));
        });
        if (failed) return;

        const isLast = url.searchParams.get("isLast") === "1"
          || (totalSize > 0 && offset + cLen >= totalSize)
          || (!url.searchParams.has("isLast") && chunkIndex === totalChunks - 1);
        if (isLast) {
          const dest = path.join(cfg.uploadDir, `${Date.now()}-${safeName}`);
          const finalSize = fs.statSync(partPath).size;
          fs.renameSync(partPath, dest);
          console.log(`[upload] ok name=${safeName} size=${finalSize} chunk=${chunkIndex + 1}`);
          return sendJson(res, 200, { ok: true, name: safeName, path: dest, size: finalSize });
        }
        return sendJson(res, 200, { ok: true, partial: true, chunkIndex, received: offset + cLen });
      }

      const dest = path.join(cfg.uploadDir, `${Date.now()}-${safeName}`);
      const ws = fs.createWriteStream(dest);
      let total = 0;
      let settled = false;
      const cleanup = () => {
        try { ws.destroy(); } catch (e) {}
        try { if (fs.existsSync(dest)) fs.unlinkSync(dest); } catch (e) {}
      };

      await new Promise((resolve) => {
        req.on("data", (chunk) => {
          if (settled) return;
          total += chunk.length;
          if (total > maxBytes) {
            settled = true;
            cleanup();
            sendJson(res, 413, { ok: false, error: "Ukuran file melebihi batas 95 MB." });
            req.destroy();
            return resolve();
          }
          if (!ws.write(chunk)) {
            req.pause();
            ws.once("drain", () => { if (!settled) req.resume(); });
          }
        });
        req.on("end", () => {
          if (settled) return;
          ws.end(() => {
            if (!settled) {
              settled = true;
              console.log(`[upload] ok name=${safeName} size=${total}`);
              sendJson(res, 200, { ok: true, name: safeName, path: dest, size: total });
              resolve();
            }
          });
        });
        const onFail = () => {
          if (settled) return;
          settled = true;
          cleanup();
          if (!res.headersSent) sendJson(res, 500, { ok: false, error: "Upload gagal." });
          resolve();
        };
        req.on("error", onFail);
        req.on("aborted", onFail);
        req.on("close", () => { if (!req.readableEnded && !settled) onFail(); });
        ws.on("error", onFail);
      });
      return;
    }

    if (url.pathname === "/api/media" && req.method === "GET") {
      const filePath = url.searchParams.get("path") || "";
      const dl = url.searchParams.get("dl") === "1";
      const cleanPath = filePath.replace(/#.*$/, "").replace(/^file:\/\/\/([a-zA-Z]:)/, "$1").replace(/^file:\/\//, "");
      if (!cleanPath || !path.isAbsolute(cleanPath)) {
        res.writeHead(400);
        return res.end("Invalid file path");
      }
      let stat;
      try {
        stat = fs.statSync(cleanPath);
      } catch (e) {
        res.writeHead(404);
        return res.end("File not found");
      }
      if (stat.isDirectory()) {
        if (dl) {
          res.writeHead(400);
          return res.end("Cannot download directory");
        }
        try {
          const raw = fs.readdirSync(cleanPath, { withFileTypes: true });
          const entries = raw
            .map(d => {
              const full = path.join(cleanPath, d.name);
              let size = 0;
              if (!d.isDirectory()) {
                try { size = fs.statSync(full).size; } catch (e) {}
              }
              return { name: d.name, isDir: d.isDirectory(), size, path: full };
            })
            .sort((a, b) => (a.isDir === b.isDir ? a.name.localeCompare(b.name) : a.isDir ? -1 : 1))
            .slice(0, 200);
          return sendJson(res, 200, { ok: true, isDirectory: true, path: cleanPath, entries });
        } catch (e) {
          res.writeHead(500);
          return res.end("Cannot read directory");
        }
      }
      if (!stat.isFile()) {
        res.writeHead(404);
        return res.end("File not found");
      }
      const ext = path.extname(cleanPath).toLowerCase();
      const mime = MIME_MEDIA[ext] || "application/octet-stream";
      const baseHeaders = {
        "Content-Type": mime,
        "Accept-Ranges": "bytes",
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
        ...(dl ? { "Content-Disposition": `attachment; filename="${path.basename(cleanPath).replace(/"/g, "")}"` } : {})
      };
      if (!dl && (ext === ".html" || ext === ".htm")) {
        // Sandbox active documents so inline previews cannot read same-origin cookies or APIs.
        baseHeaders["Content-Security-Policy"] = "sandbox allow-scripts allow-forms allow-popups";
      } else if (!dl && ext === ".svg") {
        baseHeaders["Content-Security-Policy"] = "default-src 'none'; style-src 'unsafe-inline'; sandbox";
      }

      const range = req.headers.range;
      if (range && !dl) {
        const m = range.match(/bytes=(\d+)-(\d*)/);
        if (m) {
          const start = parseInt(m[1], 10);
          const end = m[2] ? Math.min(parseInt(m[2], 10), stat.size - 1) : stat.size - 1;
          if (start >= stat.size || start > end) {
            res.writeHead(416, { "Content-Range": `bytes */${stat.size}` });
            return res.end();
          }
          res.writeHead(206, {
            ...baseHeaders,
            "Content-Range": `bytes ${start}-${end}/${stat.size}`,
            "Content-Length": end - start + 1
          });
          return fs.createReadStream(cleanPath, { start, end }).pipe(res);
        }
      }

      res.writeHead(200, {
        ...baseHeaders,
        "Content-Length": stat.size
      });
      return fs.createReadStream(cleanPath).pipe(res);
    }

    if (url.pathname === "/api/agy/chat/stream" && req.method === "POST") {
      const { message, model, conversationId, attachments, agentMode, addDirs, isBtw, folderId } = await readJsonBody(req);
      const attList = Array.isArray(attachments) ? attachments.filter(a => a && a.path) : [];
      if ((!message || !String(message).trim()) && attList.length === 0) {
        return sendJson(res, 400, { ok: false, error: "Pesan atau file tidak boleh kosong." });
      }
      if (!agy.readHostToken(cfg).trim()) {
        return sendJson(res, 400, { ok: false, error: "Belum ada akun AGY yang aktif. Login / pilih akun di Brankas dulu." });
      }

      const baseText = String(message || "").trim() || "Tolong periksa file yang saya kirim.";
      const attText = attList.length > 0
        ? "\n\n[Lampiran File dari User:\n" + attList.map(a => `- ${a.name} (${a.size || 0} bytes): ${a.path}`).join("\n") + "\nGunakan read_file / run_command / tool yang sesuai untuk membaca atau memproses file di atas.]"
        : "";
      const fullPrompt = baseText + attText;
      const chosenModel = /^[a-zA-Z0-9._-]+$/.test(String(model || "")) ? String(model) : "gemini-4-hydrogen-medium";
      const rawConvId = /^[a-zA-Z0-9-]+$/.test(String(conversationId || "")) ? String(conversationId) : "";

      const webSettings = settings.loadSettings(cfg);
      const dbCheck = agy.loadChatSessions(cfg);
      const rawFolderId = String(folderId || "").trim();
      const validFolderId = (rawFolderId && (dbCheck.folders || []).some(f => f.id === rawFolderId)) ? rawFolderId : "";
      let activeSess = rawConvId ? dbCheck.sessions.find(x => x.id === rawConvId) : null;
      let isSyntheticId = rawConvId.startsWith("fork-") || rawConvId.startsWith("cmp-") || rawConvId.startsWith("imp-") || Boolean(activeSess && activeSess.needsReseed);
      let cliConvId = (rawConvId && !isSyntheticId && !isBtw) ? rawConvId : "";

      const effMode = agentMode || webSettings.defaultApprovalMode || "auto";
      const chosenAgentMode = effMode === "plan" ? "plan" : (effMode === "accept-edits" ? "accept-edits" : "auto");
      const validDirs = Array.isArray(addDirs)
        ? addDirs.filter(d => typeof d === "string" && path.isAbsolute(d) && !d.includes("..")).slice(0, 5)
        : [];
      const dirFlags = [];
      for (const d of validDirs) { dirFlags.push("--add-dir", d); }

      const runId = crypto.randomBytes(8).toString("hex");
      const streamKey = rawConvId || `run-${runId}`;
      const prevChild = activeStreams.get(streamKey);
      if (prevChild) {
        prevChild._abortedByUser = true;
        try { prevChild.kill("SIGKILL"); } catch (e) {}
      }

      let currentSessId = isBtw ? "" : (rawConvId || `draft-${runId}`);
      const runRecord = {
        id: runId,
        sessionId: currentSessId,
        conversationId: rawConvId || cliConvId || "",
        running: true,
        status: "running",
        statusText: `Memulai ${chosenModel}...`,
        text: "",
        thinking: "",
        toolCalls: [],
        meta: "",
        usage: null,
        error: "",
        updatedAt: Date.now()
      };
      pruneRuns();
      runRegistry.set(runId, runRecord);

      res.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-transform",
        "Connection": "keep-alive",
        "X-Accel-Buffering": "no"
      });

      let clientDisconnected = false;
      const emit = (obj) => {
        runRecord.updatedAt = Date.now();
        try { if (!clientDisconnected && !res.writableEnded) res.write(`data: ${JSON.stringify(obj)}\n\n`); } catch (e) {}
      };
      const pingTimer = setInterval(() => {
        try { if (!clientDisconnected && !res.writableEnded) res.write(": keepalive\n\n"); } catch (e) {}
      }, 8000);
      res.on("close", () => {
        clearInterval(pingTimer);
        clientDisconnected = true;
      });

      emit({ type: "run_id", runId, sessionId: currentSessId });

      if (webSettings.autoCompactEnabled && !isBtw && activeSess && !rawConvId.startsWith("draft-")) {
        const msgCount = (activeSess.messages || []).length;
        const tokDelta = (activeSess.usageTotals?.total || 0) - (activeSess.lastCompactedAtTokens || 0);
        const needCompact = (msgCount >= webSettings.autoCompactThresholdMsgs || tokDelta >= webSettings.autoCompactMaxTokens)
          && msgCount > (webSettings.autoCompactKeepRecent + 2);
        if (needCompact) {
          emit({ type: "status", text: "Auto-compact konteks panjang..." });
          try {
            const cmp = await agy.compactSession(cfg, {
              id: activeSess.id,
              model: chosenModel,
              keepRecent: webSettings.autoCompactKeepRecent,
              replaceInPlace: true
            });
            if (cmp.ok && cmp.session) {
              const dbPostCmp = agy.loadChatSessions(cfg);
              const sCmp = dbPostCmp.sessions.find(x => x.id === activeSess.id);
              if (sCmp) {
                sCmp.lastCompactedAtTokens = activeSess.usageTotals?.total || 0;
                agy.saveChatSessions(cfg, dbPostCmp);
                activeSess = sCmp;
              } else {
                activeSess = cmp.session;
              }
              isSyntheticId = true;
              cliConvId = "";
              emit({ type: "compacted", session: activeSess });
            }
          } catch (e) {}
        }
      }

      const seedNote = (activeSess && (isSyntheticId || activeSess.seedSummary) && !cliConvId)
        ? `[Konteks Riwayat Sebelumnya (Lanjutkan percakapan ini secara konsisten):\n${activeSess.seedSummary || ""}]\n\n`
        : "";
      const webSysHint = "[Konteks Web UI: User membaca balasanmu di AGY Web UI yang SUDAH mendukung preview langsung gambar (.png/.jpg/.webp/.gif/.svg), video (.mp4/.webm/.mov), audio (.mp3/.wav/.ogg/.m4a), dan HTML/SVG. JANGAN bilang tidak bisa mengirim/memutar media di terminal. Jika ada file media lokal atau hasil unduhan, tampilkan dengan format markdown ![nama](file:///path/lengkap) untuk gambar atau [nama](file:///path/lengkap) untuk video/audio agar langsung ter-render/terputar di web.]";
      const brainBlock = !cliConvId ? brain.buildBrainPromptBlock(cfg) : "";
      const modeHint = chosenAgentMode === "accept-edits"
        ? "\n\n[Mode Persetujuan: Accept Edits — utamakan hanya membaca/mengedit file yang relevan. JANGAN memanggil run_command/terminal karena akses command dinonaktifkan di mode ini dan akan ditolak otomatis.]"
        : "";
      const planHint = chosenAgentMode === "plan"
        ? "\n\n[MODE PLAN AKTIF: DILARANG membuat, mengedit, menghapus file, atau memanggil run_command/terminal (akses command dinonaktifkan dan akan auto-denied). Gunakan tool read-only saja untuk riset, lalu sajikan rencana langkah demi langkah dan tunggu persetujuan user sebelum mengeksekusi apa pun.]"
        : "";

      const agyArgs = [
        ...(chosenAgentMode === "auto" ? ["--dangerously-skip-permissions"] : []),
        "--output-format", "stream-json",
        "--model", chosenModel,
        "--mode", chosenAgentMode,
        ...(() => {
          if (chosenAgentMode === "plan") {
            const p = path.join(cfg.dataDir, "mode-plan-settings.json");
            writeJsonIfChanged(p, {
              permissions: {
                allow: [
                  "read_file", "read_file(*)",
                  "view_file", "view_file(*)",
                  "grep_search", "grep_search(*)",
                  "find_by_name", "find_by_name(*)",
                  "list_dir", "list_dir(*)",
                  "search_web", "search_web(*)",
                  "read_url_content", "read_url_content(*)",
                  "list_resources", "read_resource"
                ],
                deny: [
                  "write_file", "write_file(*)",
                  "write_to_file", "write_to_file(*)",
                  "edit_file", "edit_file(*)",
                  "replace_file_content", "replace_file_content(*)",
                  "multi_replace_file_content", "multi_replace_file_content(*)",
                  "sed_file", "sed_file(*)",
                  "run_command", "run_command(*)",
                  "command", "command(*)",
                  "notebook_edit", "notebook_edit(*)",
                  "notebook_execution", "notebook_execution(*)"
                ]
              }
            });
            return ["--settings", p];
          }
          if (chosenAgentMode === "accept-edits") {
            const p = path.join(cfg.dataDir, "mode-edits-settings.json");
            writeJsonIfChanged(p, {
              permissions: {
                allow: [
                  "read_file", "read_file(*)",
                  "view_file", "view_file(*)",
                  "grep_search", "grep_search(*)",
                  "find_by_name", "find_by_name(*)",
                  "list_dir", "list_dir(*)",
                  "search_web", "search_web(*)",
                  "read_url_content", "read_url_content(*)",
                  "write_file", "write_file(*)",
                  "write_to_file", "write_to_file(*)",
                  "edit_file", "edit_file(*)",
                  "replace_file_content", "replace_file_content(*)",
                  "multi_replace_file_content", "multi_replace_file_content(*)",
                  "sed_file", "sed_file(*)"
                ],
                deny: ["run_command", "run_command(*)", "command", "command(*)", "notebook_execution", "notebook_execution(*)"]
              }
            });
            return ["--settings", p];
          }
          return [];
        })(),
        ...dirFlags,
        ...(cliConvId ? ["--conversation", cliConvId] : []),
        "-p", cliConvId ? `${fullPrompt}${modeHint}${planHint}` : `${fullPrompt}${seedNote ? `\n\n${seedNote}` : ""}\n\n${webSysHint}${brainBlock ? `\n\n${brainBlock}` : ""}${modeHint}${planHint}`
      ];

      let transcriptConvId = cliConvId || "";
      let transcriptOffsets = transcriptConvId
        ? agy.getTranscriptOffsets(cfg.agyHome, transcriptConvId)
        : { size: 0, fullSize: 0 };
      let transcriptReadCache = { logsDir: "", startOffset: -1, fullStartOffset: -1, size: -1, mtimeMs: -1, fullSize: -1, fullMtimeMs: -1, text: "" };

      const child = spawn(cfg.agyBin, agyArgs, {
        cwd: cfg.workspaceDir,
        env: agy.buildChildEnv(cfg),
        shell: agy.needsShell(cfg.agyBin)
      });

      child._streamKey = streamKey;
      activeStreams.set(streamKey, child);
      let reviewTurnReleased = false;
      const releaseReviewTurn = () => {
        if (!reviewTurnReleased) {
          reviewTurnReleased = true;
          reviewMgr.noteTurnFinished();
        }
      };
      reviewMgr.noteTurnStarted();

      const uiUserText = baseText + (attList.length ? "\n" + attList.map(a => `📎 ${a.name}`).join("  ") : "");
      if (!isBtw && currentSessId) {
        const dbInit = agy.loadChatSessions(cfg);
        let sess = dbInit.sessions.find(x => x.id === currentSessId);
        const nowInit = new Date().toISOString();
        if (!sess) {
          sess = {
            id: currentSessId,
            title: baseText.slice(0, 48) || "Sesi Chat",
            model: chosenModel,
            ...(validFolderId ? { folderId: validFolderId } : {}),
            createdAt: nowInit,
            updatedAt: nowInit,
            usageTotals: { input: 0, output: 0, thinking: 0, cache: 0, total: 0 },
            messages: []
          };
          dbInit.sessions.push(sess);
        }
        sess.model = chosenModel;
        sess.updatedAt = nowInit;
        sess.activeRunId = runId;
        sess.messages.push({ role: "user", text: uiUserText, ...(attList.length ? { attachments: attList } : {}) });
        sess.messages.push({
          role: "assistant",
          text: "",
          toolCalls: [],
          streaming: true,
          statusText: `Memulai ${chosenModel}...`,
          runId
        });
        agy.saveChatSessions(cfg, dbInit);
      }

      emit({ type: "status", text: `Memulai ${chosenModel}...` });

      let lineBuf = "";
      let errBuf = "";
      let detectedConvId = rawConvId || cliConvId;
      let streamText = "";
      let streamThinking = "";
      let emittedThinking = "";
      let finalRes = null;
      const toolCalls = [];
      const activeTools = new Map();

      const updateTranscriptConvId = (nextId) => {
        const safe = String(nextId || "").trim();
        if (!safe || !/^[a-zA-Z0-9-]+$/.test(safe)) return;
        if (safe === transcriptConvId) return;
        if (transcriptConvId) {
          transcriptOffsets = { size: 0, fullSize: 0 };
          transcriptReadCache = { logsDir: "", startOffset: -1, fullStartOffset: -1, size: -1, mtimeMs: -1, fullSize: -1, fullMtimeMs: -1, text: "" };
        }
        transcriptConvId = safe;
      };

      const syncThinking = (force = false, allowEmit = true) => {
        if (streamThinking) {
          runRecord.thinking = streamThinking;
          if (allowEmit && streamThinking !== emittedThinking) {
            if (streamThinking.startsWith(emittedThinking)) {
              emit({ type: "thinking", text: streamThinking.slice(emittedThinking.length) });
            } else {
              emit({ type: "thinking", text: streamThinking, replace: true });
            }
            emittedThinking = streamThinking;
          }
          return streamThinking;
        }
        if (!transcriptConvId) return emittedThinking;
        const txText = agy.readTranscriptThinking(cfg.agyHome, transcriptConvId, {
          startOffset: transcriptOffsets.size,
          fullStartOffset: transcriptOffsets.fullSize,
          cache: force ? null : transcriptReadCache
        });
        if (!txText) return emittedThinking;
        runRecord.thinking = txText;
        if (txText !== emittedThinking) {
          if (allowEmit) {
            runRecord.statusText = "Sedang berpikir...";
            if (!emittedThinking) {
              emit({ type: "thinking", text: txText });
            } else if (txText.startsWith(emittedThinking)) {
              emit({ type: "thinking", text: txText.slice(emittedThinking.length) });
            } else {
              emit({ type: "thinking", text: txText, replace: true });
            }
          }
          emittedThinking = txText;
        }
        return txText;
      };

      const syncConvIdInDb = (nextConvId) => {
        if (isBtw || !nextConvId) return;
        const canMigrate = currentSessId.startsWith("draft-") || isSyntheticId;
        if (!canMigrate || currentSessId === nextConvId) return;
        const dbMig = agy.loadChatSessions(cfg);
        const sess = dbMig.sessions.find(x => x.id === currentSessId);
        if (sess && !dbMig.sessions.some(x => x.id === nextConvId && x !== sess)) {
          idAliases.set(currentSessId, nextConvId);
          sess.id = nextConvId;
          delete sess.needsReseed;
          agy.saveChatSessions(cfg, dbMig);
          currentSessId = nextConvId;
          runRecord.sessionId = nextConvId;
        }
      };

      const finalizeTurnInDb = ({ text, thinking = "", tools = [], meta = "", usage = null, cliUsage = null, finalConvId = "" }) => {
        if (isBtw) return;
        const lookupId = finalConvId || currentSessId;
        if (!lookupId) return;
        const dbFin = agy.loadChatSessions(cfg);
        let sess = dbFin.sessions.find(x => x.id === currentSessId)
          || dbFin.sessions.find(x => x.id === lookupId)
          || dbFin.sessions.find(x => x.activeRunId === runId);
        const nowFin = new Date().toISOString();
        if (!sess) {
          sess = {
            id: lookupId,
            title: baseText.slice(0, 48) || "Sesi Chat",
            model: chosenModel,
            ...(validFolderId ? { folderId: validFolderId } : {}),
            createdAt: nowFin,
            updatedAt: nowFin,
            usageTotals: { input: 0, output: 0, thinking: 0, cache: 0, total: 0 },
            messages: [{ role: "user", text: uiUserText, ...(attList.length ? { attachments: attList } : {}) }]
          };
          dbFin.sessions.push(sess);
        }
        if (finalConvId && (sess.id.startsWith("draft-") || isSyntheticId) && !dbFin.sessions.some(x => x.id === finalConvId && x !== sess)) {
          idAliases.set(sess.id, finalConvId);
          sess.id = finalConvId;
          delete sess.needsReseed;
        }
        if (sess.activeRunId === runId) delete sess.activeRunId;
        sess.model = chosenModel;
        sess.updatedAt = nowFin;
        if (cliUsage) {
          sess.lastCliUsage = cliUsage;
        }
        if (usage) {
          sess.usageTotals = sess.usageTotals || { input: 0, output: 0, thinking: 0, cache: 0, total: 0 };
          sess.usageTotals.input += usage.input_tokens || 0;
          sess.usageTotals.output += usage.output_tokens || 0;
          sess.usageTotals.thinking += usage.thinking_tokens || 0;
          sess.usageTotals.cache += usage.cache_read_tokens || 0;
          sess.usageTotals.total += usage.total_tokens || 0;
        }
        const phIdx = (sess.messages || []).findIndex(m => m && m.runId === runId);
        const finalMsg = {
          role: "assistant",
          text,
          ...(thinking ? { thinking } : {}),
          toolCalls: tools,
          ...(meta ? { meta } : {}),
          ...(usage?.thinking_tokens ? { thinkingTokens: usage.thinking_tokens } : {})
        };
        if (phIdx >= 0) {
          sess.messages[phIdx] = finalMsg;
        } else {
          sess.messages.push(finalMsg);
        }
        agy.saveChatSessions(cfg, dbFin);
      };

      const handleNdjsonLine = (rawLine) => {
        const line = String(rawLine || "").trim();
        if (!line) return;
        try {
          const ev = JSON.parse(line);
          if (ev.conversation_id) {
            updateTranscriptConvId(ev.conversation_id);
            if (ev.conversation_id !== detectedConvId) {
              detectedConvId = ev.conversation_id;
              runRecord.conversationId = detectedConvId;
              syncConvIdInDb(detectedConvId);
              emit({ type: "conv_id", conversationId: detectedConvId });
            }
          }
          if (ev.event === "step_update" && ev.step_update) {
            const su = ev.step_update;
            if (su.conversation_id) {
              updateTranscriptConvId(su.conversation_id);
              if (su.conversation_id !== detectedConvId) {
                detectedConvId = su.conversation_id;
                runRecord.conversationId = detectedConvId;
                syncConvIdInDb(detectedConvId);
                emit({ type: "conv_id", conversationId: detectedConvId });
              }
            }
            if (su.step_type === "tool") {
              const ti = su.tool_info || {};
              const name = su.tool_name || ti.name || "tool";
              const idx = su.step_index;
              if (su.state === "ACTIVE") {
                const tc = { index: idx, name, parameters: ti.parameters || {}, state: "ACTIVE", output: "", duration: 0 };
                activeTools.set(idx, tc);
                runRecord.toolCalls.push(tc);
                runRecord.statusText = `Menjalankan ${name}...`;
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
                const rIdx = runRecord.toolCalls.findIndex(t => t.index === idx);
                if (rIdx >= 0) runRecord.toolCalls[rIdx] = tc;
                else runRecord.toolCalls.push(tc);
                toolCalls.push(tc);
                runRecord.statusText = "Menyusun jawaban...";
                emit({ type: "tool_done", tool: tc });
              }
            } else if (su.step_type === "thinking" || typeof su.thinking_delta === "string" || typeof su.thought_delta === "string") {
              const td = su.thinking_delta || su.thought_delta || su.text_delta || "";
              if (td) {
                const prevStreamThinking = streamThinking;
                streamThinking += td;
                runRecord.thinking = streamThinking;
                runRecord.statusText = "Sedang berpikir...";
                if (emittedThinking && !prevStreamThinking) {
                  emit({ type: "thinking", text: streamThinking, replace: true });
                } else {
                  emit({ type: "thinking", text: td });
                }
                emittedThinking = streamThinking;
              }
            } else if (su.step_type === "agent_response" && typeof su.text_delta === "string") {
              streamText += su.text_delta;
              runRecord.text = streamText;
              runRecord.statusText = "Mengetik...";
              emit({ type: "delta", text: su.text_delta });
            }
            if (su.state === "DONE") {
              syncThinking(false);
            }
          } else if (ev.event === "result" && ev.result) {
            finalRes = ev.result;
            if (finalRes.conversation_id) updateTranscriptConvId(finalRes.conversation_id);
            syncThinking(true);
          }
        } catch (e) {}
      };

      child.stdout.on("data", (chunk) => {
        lineBuf += chunk.toString();
        const lines = lineBuf.split("\n");
        lineBuf = lines.pop();
        for (const rawLine of lines) handleNdjsonLine(rawLine);
      });

      child.stderr.on("data", (c) => { errBuf += c.toString(); });
      child.on("error", (err) => {
        errBuf += `\nSpawn error: ${err.message}`;
      });

      if (res.listeners("close").length === 0) {
        res.on("close", () => {
          clearInterval(pingTimer);
          clientDisconnected = true;
        });
      }

      child.on("close", (code, signal) => {
        clearInterval(pingTimer);
        releaseReviewTurn();
        if (lineBuf.trim()) {
          handleNdjsonLine(lineBuf);
          lineBuf = "";
        }
        if (activeStreams.get(streamKey) === child) activeStreams.delete(streamKey);
        if (finalRes && finalRes.conversation_id) updateTranscriptConvId(finalRes.conversation_id);
        const finalThinking = syncThinking(true, !child._abortedByUser);
        if (child._abortedByUser) {
          runRecord.running = false;
          runRecord.status = "aborted";
          runRecord.error = "Dihentikan oleh user";
          runRecord.updatedAt = Date.now();
          finalizeTurnInDb({
            text: streamText ? `${streamText}\n\n*(Dihentikan oleh user)*` : "*(Dihentikan oleh user)*",
            thinking: finalThinking,
            tools: toolCalls,
            finalConvId: detectedConvId || currentSessId
          });
          if (!clientDisconnected && !res.writableEnded) try { res.end(); } catch (e) {}
          return;
        }
        if (finalRes && finalRes.status === "ERROR") {
          const errMsg = finalRes.error || "Harness AGY error";
          console.error(`[stream:${runId}] AGY error (code=${code}, sig=${signal}): ${errMsg}`);
          runRecord.running = false;
          runRecord.status = "error";
          runRecord.error = errMsg;
          runRecord.updatedAt = Date.now();
          finalizeTurnInDb({
            text: `Error: ${errMsg}`,
            thinking: finalThinking,
            tools: toolCalls,
            finalConvId: detectedConvId || currentSessId
          });
          try {
            usageLog.recordUsageEvent(cfg, {
              model: chosenModel,
              sessionId: detectedConvId || currentSessId || "",
              sessionTitle: baseText.slice(0, 60) || "Sesi Chat",
              userMessage: baseText.slice(0, 500),
              ok: false,
              error: errMsg,
              isDelta: true,
              durationMs: Math.max(0, Date.now() - runRecord.createdAt)
            });
          } catch (e) {}
          emit({ type: "error", error: errMsg });
          if (!clientDisconnected && !res.writableEnded) try { res.end(); } catch (e) {}
          return;
        }
        const cleanErr = agy.stripNoise(errBuf);
        const rawResp = (finalRes && typeof finalRes.response === "string") ? finalRes.response : "";
        const effectiveReply = rawResp || streamText;
        const abnormalExit = (code !== 0 && code !== null) || Boolean(signal);

        if ((!effectiveReply && (abnormalExit || !finalRes || cleanErr)) || (abnormalExit && !finalRes)) {
          const baseErr = cleanErr || (signal ? `Proses AGY berhenti karena sinyal ${signal}` : `Proses AGY berhenti abnormal (code ${code ?? "?"}) tanpa hasil akhir`);
          const errMsg = effectiveReply ? `${baseErr}\n\nTeks sebelum terhenti:\n${effectiveReply}` : baseErr;
          console.error(`[stream:${runId}] Abnormal exit code=${code} sig=${signal}: ${baseErr}`);
          runRecord.running = false;
          runRecord.status = "error";
          runRecord.error = errMsg;
          runRecord.updatedAt = Date.now();
          finalizeTurnInDb({
            text: `Error: ${errMsg}`,
            thinking: finalThinking,
            tools: toolCalls,
            finalConvId: detectedConvId || currentSessId
          });
          try {
            usageLog.recordUsageEvent(cfg, {
              model: chosenModel,
              sessionId: detectedConvId || currentSessId || "",
              sessionTitle: baseText.slice(0, 60) || "Sesi Chat",
              userMessage: baseText.slice(0, 500),
              ok: false,
              error: errMsg,
              isDelta: true,
              durationMs: Math.max(0, Date.now() - runRecord.createdAt)
            });
          } catch (e) {}
          emit({ type: "error", error: errMsg });
          if (!clientDisconnected && !res.writableEnded) try { res.end(); } catch (e) {}
          return;
        }

        const replyText = effectiveReply || (toolCalls.length > 0 ? "*(Tool selesai dijalankan tanpa teks ringkasan akhir)*" : "(Tidak ada teks jawaban dari model)");
        const realConvId = (finalRes && finalRes.conversation_id) || detectedConvId;
        const finalConvId = isBtw ? rawConvId : realConvId;
        const turnDurationMs = Math.max(0, Date.now() - runRecord.createdAt);
        const dur = turnDurationMs / 1000;
        const rawUsage = finalRes ? finalRes.usage : null;
        const curCliUsage = rawUsage ? {
          input: Number(rawUsage.input_tokens || 0),
          output: Number(rawUsage.output_tokens || 0),
          thinking: Number(rawUsage.thinking_tokens || 0),
          cache: Number(rawUsage.cache_read_tokens || 0),
          total: Number(rawUsage.total_tokens || 0)
        } : null;
        const prevCliUsage = (cliConvId && !isSyntheticId && !isBtw && activeSess && activeSess.lastCliUsage) ? activeSess.lastCliUsage : null;
        const isMonoUsage = curCliUsage && prevCliUsage
          && curCliUsage.total >= Number(prevCliUsage.total || 0)
          && curCliUsage.input >= Number(prevCliUsage.input || 0)
          && curCliUsage.output >= Number(prevCliUsage.output || 0)
          && curCliUsage.cache >= Number(prevCliUsage.cache || 0);
        const usage = curCliUsage ? (isMonoUsage ? {
          input_tokens: curCliUsage.input - Number(prevCliUsage.input || 0),
          output_tokens: curCliUsage.output - Number(prevCliUsage.output || 0),
          thinking_tokens: Math.max(0, curCliUsage.thinking - Number(prevCliUsage.thinking || 0)),
          cache_read_tokens: curCliUsage.cache - Number(prevCliUsage.cache || 0),
          total_tokens: Math.max(
            (curCliUsage.input - Number(prevCliUsage.input || 0)) + (curCliUsage.output - Number(prevCliUsage.output || 0)),
            curCliUsage.total - Number(prevCliUsage.total || 0)
          )
        } : {
          input_tokens: curCliUsage.input,
          output_tokens: curCliUsage.output,
          thinking_tokens: curCliUsage.thinking,
          cache_read_tokens: curCliUsage.cache,
          total_tokens: curCliUsage.total
        }) : null;
        const thinkTxt = usage && usage.thinking_tokens ? ` (${Number(usage.thinking_tokens).toLocaleString("id-ID")} think)` : "";
        const tokTxt = usage ? ` · ${Number(usage.total_tokens || 0).toLocaleString("id-ID")} tok${thinkTxt}` : "";
        const meta = `${chosenModel}${chosenAgentMode ? " · " + chosenAgentMode : ""} · ${Number(dur || 0).toFixed(1)}s${tokTxt}`;

        if (!isBtw && (finalConvId || currentSessId)) {
          finalizeTurnInDb({
            text: replyText,
            thinking: finalThinking,
            tools: toolCalls,
            meta,
            usage,
            cliUsage: curCliUsage,
            finalConvId: finalConvId || currentSessId
          });
        }
        try {
          usageLog.recordUsageEvent(cfg, {
            model: chosenModel,
            sessionId: finalConvId || currentSessId || "",
            sessionTitle: baseText.slice(0, 60) || "Sesi Chat",
            userMessage: baseText.slice(0, 500),
            assistantPreview: agy.extractLegacyReasoning(replyText).text.trim().slice(0, 500),
            input: usage?.input_tokens || 0,
            output: usage?.output_tokens || 0,
            thinking: usage?.thinking_tokens || 0,
            cache: usage?.cache_read_tokens || 0,
            total: usage?.total_tokens || 0,
            durationMs: turnDurationMs,
            isDelta: true,
            ok: true
          });
        } catch (e) {}

        const outConvId = isBtw ? rawConvId : (realConvId || finalConvId || currentSessId);
        runRecord.running = false;
        runRecord.status = "done";
        runRecord.sessionId = outConvId || "";
        runRecord.conversationId = outConvId || "";
        runRecord.text = replyText;
        runRecord.thinking = finalThinking;
        runRecord.meta = meta;
        runRecord.usage = usage;
        runRecord.statusText = "Siap";
        runRecord.updatedAt = Date.now();
        console.log(`[stream:${runId}] done model=${chosenModel} conv=${outConvId || "-"} dur=${Number(dur || 0).toFixed(1)}s tools=${toolCalls.length}`);
        if (!isBtw && outConvId) {
          reviewMgr.enqueueIdleReview(outConvId);
        }

        emit({
          type: "done",
          conversationId: outConvId,
          response: replyText,
          ...(finalThinking ? { thinking: finalThinking } : {}),
          toolCalls,
          meta,
          usage
        });
        if (!clientDisconnected && !res.writableEnded) try { res.end(); } catch (e) {}
      });
      return;
    }

    const PWA_STATIC = {
      "/manifest.webmanifest": { file: "manifest.webmanifest", type: "application/manifest+json; charset=utf-8", cache: "no-store, no-cache, must-revalidate" },
      "/sw.js": { file: "sw.js", type: "application/javascript; charset=utf-8", cache: "no-store, no-cache, must-revalidate" },
      "/icon-192.png": { file: "icon-192.png", type: "image/png", cache: "public, max-age=86400" },
      "/icon-512.png": { file: "icon-512.png", type: "image/png", cache: "public, max-age=86400" },
      "/icon-maskable-512.png": { file: "icon-maskable-512.png", type: "image/png", cache: "public, max-age=86400" },
      "/favicon.ico": { file: "icon-192.png", type: "image/png", cache: "public, max-age=86400" }
    };
    const pwaEntry = PWA_STATIC[url.pathname];
    if (pwaEntry && (req.method === "GET" || req.method === "HEAD")) {
      const pwaPath = path.join(cfg.projectRoot, "public", pwaEntry.file);
      if (fs.existsSync(pwaPath)) {
        const data = fs.readFileSync(pwaPath);
        const headers = {
          "Content-Type": pwaEntry.type,
          "Cache-Control": pwaEntry.cache,
          "Content-Length": data.length
        };
        if (url.pathname === "/sw.js") headers["Service-Worker-Allowed"] = "/";
        res.writeHead(200, headers);
        return res.end(req.method === "HEAD" ? undefined : data);
      }
    }

    const htmlPath = path.join(cfg.projectRoot, "public", "index.html");
    const stHtml = fs.statSync(htmlPath);
    if (!startServer._htmlCache || startServer._htmlCache.path !== htmlPath || startServer._htmlCache.mtimeMs !== stHtml.mtimeMs) {
      const rawBuf = fs.readFileSync(htmlPath);
      const etag = `"${crypto.createHash("sha1").update(rawBuf).digest("hex").slice(0, 16)}"`;
      startServer._htmlCache = { path: htmlPath, mtimeMs: stHtml.mtimeMs, raw: rawBuf, gz: zlib.gzipSync(rawBuf), etag };
    }
    const baseHtmlHeaders = {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-cache",
      "ETag": startServer._htmlCache.etag,
      "Vary": "Accept-Encoding",
      "X-Content-Type-Options": "nosniff",
      "X-Frame-Options": "SAMEORIGIN",
      "Referrer-Policy": "same-origin"
    };
    if (String(req.headers["if-none-match"] || "") === startServer._htmlCache.etag) {
      res.writeHead(304, baseHtmlHeaders);
      return res.end();
    }
    const acceptEnc = String(req.headers["accept-encoding"] || "");
    if (/\bgzip\b/i.test(acceptEnc)) {
      res.writeHead(200, {
        ...baseHtmlHeaders,
        "Content-Encoding": "gzip",
        "Content-Length": startServer._htmlCache.gz.length
      });
      return res.end(req.method === "HEAD" ? undefined : startServer._htmlCache.gz);
    }
    res.writeHead(200, {
      ...baseHtmlHeaders,
      "Content-Length": startServer._htmlCache.raw.length
    });
    return res.end(req.method === "HEAD" ? undefined : startServer._htmlCache.raw);
  });

  server.on("upgrade", (req, socket, head) => {
    socket.write("HTTP/1.1 404 Not Found\r\n\r\n");
    return socket.destroy();
  });

  server.requestTimeout = 0;
  server.headersTimeout = 0;
  server.stopAllStreams = () => {
    try { cronMgr.stop(); } catch (e) {}
    try { gatewayMgr.shutdown(); } catch (e) {}
    for (const ch of activeStreams.values()) {
      ch._abortedByUser = true;
      try { ch.kill("SIGKILL"); } catch (e) {}
    }
    activeStreams.clear();
  };
  server.on("close", () => {
    try { cronMgr.stop(); } catch (e) {}
    try { gatewayMgr.shutdown(); } catch (e) {}
  });

  server.listen(cfg.port, cfg.host, async () => {
    try { gatewayMgr.autoStart(); } catch (e) {}
    const shownHost = cfg.host === "0.0.0.0" ? "127.0.0.1" : cfg.host;
    const lanInfo = await getLanAccessInfo(cfg);
    console.log("");
    console.log(`  AGY Web running at http://${shownHost}:${cfg.port}`);
    console.log(`  Bind      : ${cfg.host}:${cfg.port}`);
    if (lanInfo.isLoopback) {
      console.log(`  Akses HP  : jalankan dengan --host 0.0.0.0 untuk akses LAN/Wi-Fi`);
    } else if (lanInfo.urls.length > 0) {
      for (const item of lanInfo.urls) {
        const lbl = item.kind === "tailscale" ? "Tailscale" : (item.kind === "public" ? "Public   " : "LAN (HP) ");
        console.log(`  ${lbl} : ${item.url}`);
      }
    }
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
