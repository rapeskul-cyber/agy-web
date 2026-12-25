"use strict";

const fs = require("fs");
const crypto = require("crypto");
const agy = require("./agy");

/**
 * Lightweight persistent scheduler for AGY prompts & shell commands.
 */
function loadCronDb(cfg) {
  try {
    if (!cfg.cronPath || !fs.existsSync(cfg.cronPath)) return { jobs: [], history: [] };
    const d = JSON.parse(fs.readFileSync(cfg.cronPath, "utf8"));
    return {
      jobs: Array.isArray(d.jobs) ? d.jobs : [],
      history: Array.isArray(d.history) ? d.history : []
    };
  } catch (e) {
    return { jobs: [], history: [] };
  }
}

function saveCronDb(cfg, db) {
  if (!cfg.cronPath) return;
  const trimmed = {
    jobs: Array.isArray(db.jobs) ? db.jobs : [],
    history: (Array.isArray(db.history) ? db.history : []).slice(0, 60)
  };
  const path = require("path");
  const tmp = path.join(path.dirname(cfg.cronPath), `.${path.basename(cfg.cronPath)}.tmp.${process.pid}.${crypto.randomBytes(4).toString("hex")}`);
  fs.writeFileSync(tmp, JSON.stringify(trimmed, null, 2));
  try {
    fs.renameSync(tmp, cfg.cronPath);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch (_) {}
    throw e;
  }
}

function computeNextRunAt(job, fromMs = Date.now()) {
  if (!job.enabled) return null;
  if (job.scheduleKind === "daily" && /^\d{2}:\d{2}$/.test(job.timeOfDay || "")) {
    const [hh, mm] = job.timeOfDay.split(":").map(Number);
    const d = new Date(fromMs);
    const cand = new Date(d.getFullYear(), d.getMonth(), d.getDate(), hh, mm, 0, 0).getTime();
    return cand > fromMs ? cand : cand + 24 * 60 * 60 * 1000;
  }
  const mins = Math.max(1, Math.min(10080, parseInt(job.intervalMinutes, 10) || 60));
  return fromMs + mins * 60 * 1000;
}

function createCronManager(cfg, opts = {}) {
  const runningIds = new Set();
  const onJobFinished = typeof opts.onJobFinished === "function" ? opts.onJobFinished : null;
  let hasEnabledJobs = loadCronDb(cfg).jobs.some(j => j && j.enabled);

  async function executeJob(jobId, trigger = "schedule") {
    const db = loadCronDb(cfg);
    const job = db.jobs.find(j => j.id === jobId);
    if (!job) return { ok: false, error: "Jadwal tidak ditemukan." };
    if (runningIds.has(jobId)) return { ok: false, error: "Jadwal ini sedang berjalan." };

    runningIds.add(jobId);
    const startedAt = new Date().toISOString();
    const t0 = Date.now();
    let ok = false;
    let output = "";

    try {
      if (job.taskType === "command") {
        const res = await agy.execAsync("bash", ["-lc", String(job.payload || "")], {
          cwd: cfg.workspaceDir,
          timeout: 120000,
          shell: false,
          env: process.env
        });
        ok = res.ok;
        output = [res.stdout, res.stderr].filter(Boolean).join("\n").trim() || (ok ? "(selesai tanpa output)" : `Exit code ${res.code}`);
      } else {
        const chosenModel = /^[a-zA-Z0-9._-]+$/.test(String(job.model || "")) ? String(job.model) : "gemini-4-hydrogen-low";
        const args = ["--dangerously-skip-permissions", "--output-format", "json", "--model", chosenModel, "-p", String(job.payload || "")];
        const res = await agy.execAsync(cfg.agyBin, args, {
          cwd: cfg.workspaceDir,
          timeout: 180000,
          env: agy.buildChildEnv(cfg)
        });
        ok = res.ok;
        let text = agy.stripNoise(res.stdout);
        try {
          const parsed = JSON.parse(text);
          if (parsed && parsed.response) text = parsed.response;
        } catch (e) {}
        output = text || agy.stripNoise(res.stderr) || (ok ? "(kosong)" : "Gagal menjalankan prompt AGY");
      }
    } catch (e) {
      ok = false;
      output = e.message || "Error eksekusi jadwal";
    } finally {
      runningIds.delete(jobId);
    }

    const durationMs = Date.now() - t0;
    const finishedAt = new Date().toISOString();
    const dbAfter = loadCronDb(cfg);
    const target = dbAfter.jobs.find(j => j.id === jobId);
    if (target) {
      target.lastRunAt = finishedAt;
      target.lastStatus = ok ? "ok" : "error";
      target.lastSummary = output.slice(0, 1200);
      target.nextRunAt = computeNextRunAt(target, Date.now());
    }
    const entry = {
      id: crypto.randomBytes(6).toString("hex"),
      jobId,
      jobName: job.name,
      taskType: job.taskType,
      trigger,
      ok,
      startedAt,
      finishedAt,
      durationMs,
      output: output.slice(0, 4000)
    };
    dbAfter.history.unshift(entry);
    saveCronDb(cfg, dbAfter);
    if (onJobFinished) {
      try {
        Promise.resolve(onJobFinished(entry)).catch(() => {});
      } catch (_) {}
    }
    return { ok: true, runOk: ok, output: output.slice(0, 4000), durationMs };
  }

  function list() {
    const db = loadCronDb(cfg);
    return {
      ok: true,
      jobs: db.jobs.map(j => ({ ...j, running: runningIds.has(j.id) })),
      history: db.history.slice(0, 30)
    };
  }

  function save(payload) {
    const name = String(payload?.name || "").trim();
    const taskPayload = String(payload?.payload || "").trim();
    if (!name || !taskPayload) return { ok: false, error: "Nama dan isi tugas wajib diisi." };

    const db = loadCronDb(cfg);
    const now = new Date().toISOString();
    const scheduleKind = payload.scheduleKind === "daily" ? "daily" : "interval";
    const intervalMinutes = Math.max(1, Math.min(10080, parseInt(payload.intervalMinutes, 10) || 60));
    const timeOfDay = /^\d{2}:\d{2}$/.test(String(payload.timeOfDay || "")) ? String(payload.timeOfDay) : "08:00";
    const taskType = payload.taskType === "command" ? "command" : "prompt";
    const enabled = payload.enabled !== false;
    const model = /^[a-zA-Z0-9._-]+$/.test(String(payload.model || "")) ? String(payload.model) : "gemini-4-hydrogen-low";

    let job = payload.id ? db.jobs.find(j => j.id === payload.id) : null;
    if (!job) {
      job = {
        id: "cron-" + crypto.randomBytes(6).toString("hex"),
        createdAt: now,
        lastRunAt: null,
        lastStatus: null,
        lastSummary: ""
      };
      db.jobs.unshift(job);
    }
    job.name = name.slice(0, 80);
    job.taskType = taskType;
    job.payload = taskPayload;
    job.model = model;
    job.scheduleKind = scheduleKind;
    job.intervalMinutes = intervalMinutes;
    job.timeOfDay = timeOfDay;
    job.enabled = enabled;
    job.updatedAt = now;
    job.nextRunAt = computeNextRunAt(job, Date.now());
    saveCronDb(cfg, db);
    hasEnabledJobs = db.jobs.some(j => j && j.enabled);
    return { ok: true, job };
  }

  function toggle(id, enabled) {
    const db = loadCronDb(cfg);
    const job = db.jobs.find(j => j.id === id);
    if (!job) return { ok: false, error: "Jadwal tidak ditemukan." };
    job.enabled = Boolean(enabled);
    job.nextRunAt = computeNextRunAt(job, Date.now());
    saveCronDb(cfg, db);
    hasEnabledJobs = db.jobs.some(j => j && j.enabled);
    return { ok: true, job };
  }

  function remove(id) {
    const db = loadCronDb(cfg);
    const before = db.jobs.length;
    db.jobs = db.jobs.filter(j => j.id !== id);
    if (db.jobs.length === before) return { ok: false, error: "Jadwal tidak ditemukan." };
    saveCronDb(cfg, db);
    hasEnabledJobs = db.jobs.some(j => j && j.enabled);
    return { ok: true };
  }

  function removeHistory(id) {
    const db = loadCronDb(cfg);
    const before = db.history.length;
    db.history = db.history.filter(h => h.id !== id);
    if (db.history.length === before) return { ok: false, error: "Riwayat tidak ditemukan." };
    saveCronDb(cfg, db);
    return { ok: true };
  }

  function clearHistory(jobId = "") {
    const db = loadCronDb(cfg);
    if (jobId) {
      db.history = db.history.filter(h => h.jobId !== jobId);
    } else {
      db.history = [];
    }
    saveCronDb(cfg, db);
    return { ok: true };
  }

  const timer = setInterval(() => {
    if (!hasEnabledJobs) return;
    const now = Date.now();
    const db = loadCronDb(cfg);
    hasEnabledJobs = db.jobs.some(j => j && j.enabled);
    if (!hasEnabledJobs) return;
    let dirty = false;
    for (const job of db.jobs) {
      if (!job.enabled) continue;
      if (!job.nextRunAt) {
        job.nextRunAt = computeNextRunAt(job, now);
        dirty = true;
        continue;
      }
      if (job.nextRunAt <= now && !runningIds.has(job.id)) {
        job.nextRunAt = computeNextRunAt(job, now);
        dirty = true;
        executeJob(job.id, "schedule").catch(() => {});
      }
    }
    if (dirty) saveCronDb(cfg, db);
  }, 30000);
  if (timer.unref) timer.unref();

  return { list, save, toggle, remove, removeHistory, clearHistory, executeJob, stop: () => clearInterval(timer) };
}

module.exports = { createCronManager };
