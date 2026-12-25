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
  const pollWaiters = new Map(); // deviceId -> { resolve, timer }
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

  function pruneDevices() {
    const cutoff = Date.now() - 24 * 60 * 60 * 1000;
    for (const [id, info] of devices.entries()) {
      const ts = Date.parse(info.lastSeen || 0);
      if (Number.isFinite(ts) && ts < cutoff) {
        devices.delete(id);
        queues.delete(id);
      }
    }
  }

  function listDevices() {
    pruneDevices();
    const now = Date.now();
    const out = [];
    for (const info of devices.values()) {
      const ageMs = now - Date.parse(info.lastSeen || 0);
      out.push({ ...info, online: Number.isFinite(ageMs) && ageMs < 35000 });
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

  function pollWait(deviceIdRaw, meta = {}, waitMs = 0) {
    const deviceId = sanitizeDeviceId(deviceIdRaw);
    const immediate = poll(deviceId, meta);
    if (immediate) return { promise: Promise.resolve(immediate), cancel: () => {} };
    const ms = Math.min(20000, Math.max(0, Number(waitMs) || 0));
    if (ms <= 0) return { promise: Promise.resolve(null), cancel: () => {} };

    const prevWaiter = pollWaiters.get(deviceId);
    if (prevWaiter) {
      clearTimeout(prevWaiter.timer);
      pollWaiters.delete(deviceId);
      prevWaiter.resolve(null);
    }

    let settled = false;
    let cancelFn = () => {};
    const promise = new Promise((resolve) => {
      const done = (val) => {
        if (settled) return;
        settled = true;
        pollWaiters.delete(deviceId);
        resolve(val || null);
      };
      const timer = setTimeout(() => done(null), ms);
      if (timer.unref) timer.unref();
      pollWaiters.set(deviceId, { resolve: done, timer });
      cancelFn = () => {
        clearTimeout(timer);
        done(null);
      };
    });
    return { promise, cancel: cancelFn };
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

    // Bangunkan long-poll client seketika bila sedang menunggu
    const pw = pollWaiters.get(deviceId);
    if (pw) {
      clearTimeout(pw.timer);
      pollWaiters.delete(deviceId);
      const nextCmd = q.shift() || null;
      pw.resolve(nextCmd);
    }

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
    pollWait,
    submitResult,
    sendCommand,
    pushVoicePrompt,
    listVoicePrompts
  };
}

module.exports = { createDiveManager };
