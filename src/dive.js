"use strict";

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

/**
 * AgyDive Android Accessibility Bridge Manager (zero-dependency).
 *
 * Menyimpan Pairing Token secara lokal di data/dive_config.json (chmod 0600)
 * dan mengelola antrean perintah poll -> execute -> result untuk APK AgyDive.
 */
function createDiveManager(cfg) {
  const configPath = path.join(cfg.dataDir, "dive_config.json");
  const queues = new Map();     // deviceId -> [cmd]
  const waiters = new Map();    // cmdId -> { resolve, timer }
  const devices = new Map();    // deviceId -> { deviceId, model, lastSeen, paused, lastResult }
  const voiceInbox = [];        // ring buffer perintah suara dari Floating Bubble (max 30)

  function loadConfig() {
    try {
      if (fs.existsSync(configPath)) {
        const raw = JSON.parse(fs.readFileSync(configPath, "utf8"));
        if (raw && typeof raw.token === "string" && raw.token.length >= 16) return raw;
      }
    } catch (_) {}
    const fresh = {
      token: crypto.randomBytes(18).toString("hex"),
      createdAt: new Date().toISOString()
    };
    saveConfig(fresh);
    return fresh;
  }

  function saveConfig(next) {
    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    const tmp = `${configPath}.tmp.${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify(next, null, 2) + "\n", { mode: 0o600 });
    fs.renameSync(tmp, configPath);
    if (process.platform !== "win32") {
      try { fs.chmodSync(configPath, 0o600); } catch (_) {}
    }
  }

  let state = loadConfig();

  function getToken() {
    return state.token;
  }

  function rotateToken() {
    state = {
      token: crypto.randomBytes(18).toString("hex"),
      createdAt: new Date().toISOString()
    };
    saveConfig(state);
    return state;
  }

  function verifyBearer(req) {
    const auth = String(req.headers.authorization || "");
    if (!auth.startsWith("Bearer ")) return false;
    const got = Buffer.from(auth.slice(7).trim());
    const exp = Buffer.from(String(state.token || ""));
    if (!exp.length || got.length !== exp.length) return false;
    return crypto.timingSafeEqual(got, exp);
  }

  function sanitizeDeviceId(raw) {
    return String(raw || "default").replace(/[^a-zA-Z0-9._-]/g, "").slice(0, 64) || "default";
  }

  function listDevices() {
    const now = Date.now();
    const out = [];
    for (const info of devices.values()) {
      const ageMs = now - Date.parse(info.lastSeen || 0);
      out.push({ ...info, online: Number.isFinite(ageMs) && ageMs < 25000 });
    }
    out.sort((a, b) => (b.online - a.online) || String(b.lastSeen || "").localeCompare(String(a.lastSeen || "")));
    return out;
  }

  function getStatus() {
    return {
      ok: true,
      token: state.token,
      createdAt: state.createdAt,
      devices: listDevices(),
      voiceCount: voiceInbox.length,
      latestVoice: voiceInbox[0] || null
    };
  }

  function poll(deviceIdRaw, meta = {}) {
    const deviceId = sanitizeDeviceId(deviceIdRaw);
    const prev = devices.get(deviceId) || { deviceId };
    devices.set(deviceId, {
      ...prev,
      deviceId,
      model: String(meta.model || prev.model || "Android").slice(0, 64),
      paused: Boolean(meta.paused),
      lastSeen: new Date().toISOString()
    });
    const q = queues.get(deviceId) || [];
    return q.length ? q.shift() : null;
  }

  function submitResult(deviceIdRaw, cmdId, result, meta = {}) {
    const deviceId = sanitizeDeviceId(deviceIdRaw);
    const prev = devices.get(deviceId) || { deviceId };
    const safeResult = result && typeof result === "object" ? result : {};
    // Jangan simpan base64 gambar di memory daftar device
    const summaryResult = {
      ok: Boolean(safeResult.ok),
      error: safeResult.error ? String(safeResult.error).slice(0, 80) : undefined,
      package: safeResult.package ? String(safeResult.package).slice(0, 80) : undefined,
      count: typeof safeResult.count === "number" ? safeResult.count : undefined,
      bytes: typeof safeResult.bytes === "number" ? safeResult.bytes : undefined
    };
    devices.set(deviceId, {
      ...prev,
      deviceId,
      model: String(meta.model || prev.model || "Android").slice(0, 64),
      paused: Boolean(safeResult.paused),
      lastSeen: new Date().toISOString(),
      lastResult: summaryResult
    });
    const w = waiters.get(String(cmdId || ""));
    if (w) {
      clearTimeout(w.timer);
      waiters.delete(String(cmdId || ""));
      w.resolve(safeResult);
    }
  }

  function sendCommand(payload = {}) {
    const action = String(payload.action || "").trim().toLowerCase();
    const allowed = new Set(["read_screen", "screenshot", "tap", "tap_text", "swipe", "type_text", "press_key", "open_app", "health"]);
    if (!allowed.has(action)) {
      return Promise.resolve({ ok: false, error: `Aksi tidak didukung: ${action}` });
    }
    const list = listDevices();
    const deviceId = payload.deviceId
      ? sanitizeDeviceId(payload.deviceId)
      : (list.find(d => d.online)?.deviceId || list[0]?.deviceId || "default");
    const id = crypto.randomBytes(6).toString("hex");
    const cmd = { ...payload, action, id };
    delete cmd.deviceId;
    delete cmd.timeoutMs;
    const q = queues.get(deviceId) || [];
    if (q.length >= 16) q.shift();
    q.push(cmd);
    queues.set(deviceId, q);

    const waitMs = Math.min(25000, Math.max(1500, Number(payload.timeoutMs || 15000)));
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        waiters.delete(id);
        resolve({ ok: false, error: "timeout_waiting_device" });
      }, waitMs);
      waiters.set(id, { resolve: (result) => resolve({ ok: true, id, deviceId, result }), timer });
    });
  }

  function pushVoicePrompt(deviceIdRaw, prompt, meta = {}) {
    const clean = String(prompt || "").trim().slice(0, 1000);
    if (!clean) return { ok: false, error: "Prompt kosong" };
    const entry = {
      id: crypto.randomBytes(5).toString("hex"),
      deviceId: sanitizeDeviceId(deviceIdRaw),
      model: String(meta.model || "Android").slice(0, 64),
      prompt: clean,
      at: new Date().toISOString()
    };
    voiceInbox.unshift(entry);
    while (voiceInbox.length > 30) voiceInbox.pop();
    return { ok: true, entry };
  }

  function listVoicePrompts() {
    return voiceInbox.slice(0, 30);
  }

  return {
    getToken,
    rotateToken,
    verifyBearer,
    getStatus,
    listDevices,
    poll,
    submitResult,
    sendCommand,
    pushVoicePrompt,
    listVoicePrompts
  };
}

module.exports = { createDiveManager };
