"use strict";

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const MAX_EVENTS = 2000;

function getUsagePath(cfg) {
  return path.join(cfg.dataDir, "agy_usage_events.json");
}

function loadUsageEvents(cfg) {
  try {
    const p = getUsagePath(cfg);
    if (!fs.existsSync(p)) return [];
    const d = JSON.parse(fs.readFileSync(p, "utf8"));
    return Array.isArray(d.events) ? d.events : [];
  } catch (e) {
    return [];
  }
}

function saveUsageEvents(cfg, events) {
  const p = getUsagePath(cfg);
  const trimmed = (Array.isArray(events) ? events : []).slice(0, MAX_EVENTS);
  const crypto = require("crypto");
  const tmp = path.join(path.dirname(p), `.${path.basename(p)}.tmp.${process.pid}.${crypto.randomBytes(4).toString("hex")}`);
  fs.writeFileSync(tmp, JSON.stringify({ events: trimmed }, null, 2));
  try {
    fs.renameSync(tmp, p);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch (_) {}
    throw e;
  }
}

function getModelRates(model) {
  const m = String(model || "").toLowerCase();
  if (m.includes("helium") || m.includes("flash") || m.includes("lite")) {
    return { input: 0.30, cache: 0.075, output: 1.50 };
  }
  return { input: 1.25, cache: 0.31, output: 5.00 };
}

function estimateCost(model, t) {
  const r = getModelRates(model);
  // In agy CLI stream-json, input_tokens excludes cache_read_tokens (total = input + output).
  const uncachedIn = Math.max(0, Number(t.input || 0));
  const cachedIn = Math.max(0, Number(t.cache || 0));
  const outTotal = Math.max(0, Number(t.output || 0)) + Math.max(0, Number(t.thinking || 0));
  const cost = (uncachedIn * r.input + cachedIn * r.cache + outTotal * r.output) / 1e6;
  const savings = (cachedIn * Math.max(0, r.input - r.cache)) / 1e6;
  return { cost, savings };
}

function normalizeLegacyEvents(allEvents) {
  const asc = [...(Array.isArray(allEvents) ? allEvents : [])].sort((a, b) => (a.ts || 0) - (b.ts || 0));
  const lastCumBySess = new Map();
  const normalized = new Map();
  for (const ev of asc) {
    if (!ev) continue;
    if (ev.isDelta === true) {
      normalized.set(ev, ev);
      continue;
    }
    if (ev.ok === false || !ev.sessionId) {
      normalized.set(ev, { ...ev, legacyCumDur: (ev.durationMs || 0) > 0 });
      continue;
    }
    const cur = {
      input: Number(ev.input || 0),
      output: Number(ev.output || 0),
      thinking: Number(ev.thinking || 0),
      cache: Number(ev.cache || 0),
      total: Number(ev.total || 0)
    };
    const prev = lastCumBySess.get(ev.sessionId);
    const isMono = prev && cur.total >= prev.total && cur.input >= prev.input && cur.output >= prev.output && cur.cache >= prev.cache;
    lastCumBySess.set(ev.sessionId, cur);
    if (isMono) {
      const dIn = cur.input - prev.input;
      const dOut = cur.output - prev.output;
      const dThink = Math.max(0, cur.thinking - prev.thinking);
      const dCache = cur.cache - prev.cache;
      const dTot = Math.max(dIn + dOut, cur.total - prev.total);
      normalized.set(ev, {
        ...ev,
        input: dIn,
        output: dOut,
        thinking: dThink,
        cache: dCache,
        total: dTot,
        legacyCumDur: true
      });
    } else {
      normalized.set(ev, { ...ev, legacyCumDur: true });
    }
  }
  return allEvents.map(ev => normalized.get(ev) || ev);
}

function recordUsageEvent(cfg, ev) {
  const events = loadUsageEvents(cfg);
  const item = {
    id: crypto.randomBytes(6).toString("hex"),
    ts: ev.ts || Date.now(),
    model: String(ev.model || "unknown"),
    sessionId: String(ev.sessionId || ""),
    sessionTitle: String(ev.sessionTitle || "Sesi Chat").slice(0, 80),
    userMessage: String(ev.userMessage || "").slice(0, 500),
    assistantPreview: String(ev.assistantPreview || "").slice(0, 500),
    accountEmail: String(ev.accountEmail || ""),
    input: Number(ev.input || 0),
    output: Number(ev.output || 0),
    thinking: Number(ev.thinking || 0),
    cache: Number(ev.cache || 0),
    total: Number(ev.total || 0),
    durationMs: Math.max(0, Math.round(Number(ev.durationMs || 0))),
    isDelta: ev.isDelta === true,
    ok: ev.ok !== false,
    error: ev.ok === false ? String(ev.error || "Error").slice(0, 400) : ""
  };
  events.unshift(item);
  saveUsageEvents(cfg, events);
  return item;
}

function getRangeStartMs(range, now = Date.now()) {
  const r = String(range || "today").toLowerCase();
  if (r === "today") {
    const d = new Date(now);
    d.setHours(0, 0, 0, 0);
    return d.getTime();
  }
  if (r === "24h") return now - 24 * 3600 * 1000;
  if (r === "7d") return now - 7 * 86400 * 1000;
  if (r === "30d") return now - 30 * 86400 * 1000;
  if (r === "60d") return now - 60 * 86400 * 1000;
  return 0;
}

function buildSessionTurns(msgs) {
  const list = Array.isArray(msgs) ? msgs : [];
  const turns = [];
  let pendingUser = "";
  for (const m of list) {
    if (!m || !m.text) continue;
    const text = String(m.text);
    if (m.role === "user") {
      if (pendingUser) turns.push({ user: pendingUser, assistant: "" });
      pendingUser = text;
    } else if (m.role === "assistant") {
      if (pendingUser || turns.length > 0) {
        turns.push({ user: pendingUser, assistant: text });
        pendingUser = "";
      }
    }
  }
  if (pendingUser) turns.push({ user: pendingUser, assistant: "" });
  return turns;
}

function getAnalytics(cfg, range = "today", sessionsList = []) {
  const now = Date.now();
  const sinceMs = getRangeStartMs(range, now);
  const allEvents = normalizeLegacyEvents(loadUsageEvents(cfg));
  const recordedSessIds = new Set(allEvents.map(e => e.sessionId).filter(Boolean));
  const sessLookup = new Map();
  const sessTurnsCache = new Map();
  for (const s of Array.isArray(sessionsList) ? sessionsList : []) {
    if (s && s.id) sessLookup.set(s.id, s);
  }
  const getTurns = (s) => {
    if (!sessTurnsCache.has(s.id)) sessTurnsCache.set(s.id, buildSessionTurns(s.messages));
    return sessTurnsCache.get(s.id);
  };

  // Pre-assign session turns chronologically for legacy events missing userMessage/assistantPreview
  const rawFiltered = allEvents.filter(e => (e.ts || 0) >= sinceMs);
  const bySessEvents = new Map();
  for (const e of rawFiltered) {
    if (!e.sessionId || !sessLookup.has(e.sessionId)) continue;
    if (!bySessEvents.has(e.sessionId)) bySessEvents.set(e.sessionId, []);
    bySessEvents.get(e.sessionId).push(e);
  }
  const fallbackByEvent = new Map();
  for (const [sid, evs] of bySessEvents.entries()) {
    const s = sessLookup.get(sid);
    const turns = getTurns(s);
    if (!turns.length) continue;
    const asc = [...evs].sort((a, b) => (a.ts || 0) - (b.ts || 0));
    const used = new Set();
    asc.forEach((e, idx) => {
      if (e.userMessage && (e.assistantPreview || e.ok === false)) return;
      const hint = String(e.sessionTitle || "").trim().toLowerCase();
      let pickIdx = -1;
      if (hint && hint.length >= 3) {
        pickIdx = turns.findIndex((t, ti) => !used.has(ti) && t.user && t.user.toLowerCase().includes(hint.slice(0, 32)));
      }
      if (pickIdx < 0) {
        const mapped = Math.min(turns.length - 1, Math.max(0, turns.length - asc.length + idx));
        pickIdx = !used.has(mapped) ? mapped : turns.findIndex((_, ti) => !used.has(ti));
      }
      if (pickIdx >= 0) {
        used.add(pickIdx);
        fallbackByEvent.set(e, turns[pickIdx]);
      }
    });
  }

  const filtered = rawFiltered.map(e => {
    const s = e.sessionId ? sessLookup.get(e.sessionId) : null;
    if (!s) return { ...e, sessionExists: false };
    const turn = fallbackByEvent.get(e) || null;
    return {
      ...e,
      sessionExists: true,
      sessionTitle: s.title ? String(s.title).slice(0, 80) : e.sessionTitle,
      userMessage: e.userMessage || (turn && turn.user ? turn.user.slice(0, 500) : ""),
      assistantPreview: e.assistantPreview || (e.ok !== false && turn && turn.assistant ? turn.assistant.slice(0, 500) : "")
    };
  });

  // Include historical session totals not yet captured by per-turn event log
  const backfillEvents = [];
  for (const s of Array.isArray(sessionsList) ? sessionsList : []) {
    if (!s || !s.id || recordedSessIds.has(s.id)) continue;
    const ut = s.usageTotals || {};
    if (!ut.total && !ut.input && !ut.output) continue;
    const ts = new Date(s.updatedAt || s.createdAt || 0).getTime();
    if (!ts || ts < sinceMs) continue;
    const msgs = Array.isArray(s.messages) ? s.messages : [];
    const turnCount = Math.max(1, msgs.filter(m => m && m.role === "assistant").length);
    const lastUser = [...msgs].reverse().find(m => m && m.role === "user" && m.text);
    const lastAsst = [...msgs].reverse().find(m => m && m.role === "assistant" && m.text);
    backfillEvents.push({
      id: `hist-${s.id.slice(0, 8)}`,
      ts,
      model: s.model || "gemini-4-hydrogen-medium",
      sessionId: s.id,
      sessionExists: true,
      sessionTitle: String(s.title || "Sesi Riwayat").slice(0, 80),
      userMessage: lastUser ? String(lastUser.text).slice(0, 500) : "",
      assistantPreview: lastAsst ? String(lastAsst.text).slice(0, 500) : "",
      accountEmail: "",
      input: Number(ut.input || 0),
      output: Number(ut.output || 0),
      thinking: Number(ut.thinking || 0),
      cache: Number(ut.cache || 0),
      total: Number(ut.total || 0),
      durationMs: 0,
      ok: true,
      error: "",
      reqCount: turnCount,
      isBackfill: true
    });
  }

  const combined = [...filtered, ...backfillEvents].sort((a, b) => (b.ts || 0) - (a.ts || 0));

  let totalRequests = 0;
  let successRequests = 0;
  let errorRequests = 0;
  let inputTokens = 0;
  let cachedTokens = 0;
  let outputTokens = 0;
  let thinkingTokens = 0;
  let totalTokens = 0;
  let estCostUsd = 0;
  let cacheSavingsUsd = 0;
  let durSum = 0;
  let durCnt = 0;

  const modelMap = new Map();
  const sessMap = new Map();
  const errors = [];

  for (const ev of combined) {
    const cnt = ev.reqCount || 1;
    totalRequests += cnt;
    if (ev.ok === false) {
      errorRequests += cnt;
      errors.push(ev);
    } else {
      successRequests += cnt;
    }

    inputTokens += ev.input || 0;
    cachedTokens += ev.cache || 0;
    outputTokens += ev.output || 0;
    thinkingTokens += ev.thinking || 0;
    totalTokens += ev.total || 0;

    const { cost, savings } = estimateCost(ev.model, ev);
    estCostUsd += cost;
    cacheSavingsUsd += savings;

    if (ev.durationMs > 0 && !ev.legacyCumDur) {
      durSum += ev.durationMs;
      durCnt += 1;
    }

    const mKey = ev.model || "unknown";
    if (!modelMap.has(mKey)) {
      modelMap.set(mKey, {
        model: mKey, requests: 0, errors: 0, input: 0, cache: 0, output: 0, thinking: 0, total: 0, estCostUsd: 0, cacheSavingsUsd: 0
      });
    }
    const mm = modelMap.get(mKey);
    mm.requests += cnt;
    if (ev.ok === false) mm.errors += cnt;
    mm.input += ev.input || 0;
    mm.cache += ev.cache || 0;
    mm.output += ev.output || 0;
    mm.thinking += ev.thinking || 0;
    mm.total += ev.total || 0;
    mm.estCostUsd += cost;
    mm.cacheSavingsUsd += savings;

    if (ev.sessionId) {
      if (!sessMap.has(ev.sessionId)) {
        sessMap.set(ev.sessionId, {
          sessionId: ev.sessionId,
          sessionExists: sessLookup.has(ev.sessionId),
          title: ev.sessionTitle || "Sesi Chat",
          model: mKey,
          requests: 0,
          total: 0,
          input: 0,
          cache: 0,
          output: 0,
          lastTs: ev.ts || 0
        });
      }
      const sm = sessMap.get(ev.sessionId);
      sm.requests += cnt;
      sm.total += ev.total || 0;
      sm.input += ev.input || 0;
      sm.cache += ev.cache || 0;
      sm.output += ev.output || 0;
      if ((ev.ts || 0) > sm.lastTs) sm.lastTs = ev.ts || 0;
    }
  }

  const byModel = [...modelMap.values()]
    .map(m => ({
      ...m,
      cacheHitPct: (m.input + m.cache) > 0 ? Math.min(100, Math.round((m.cache / (m.input + m.cache)) * 100)) : 0
    }))
    .sort((a, b) => b.total - a.total || b.requests - a.requests);

  const topSessions = [...sessMap.values()]
    .sort((a, b) => b.total - a.total || b.requests - a.requests)
    .slice(0, 15);

  const cacheHitPct = (inputTokens + cachedTokens) > 0 ? Math.min(100, Math.round((cachedTokens / (inputTokens + cachedTokens)) * 100)) : 0;

  return {
    ok: true,
    range: String(range || "today").toLowerCase(),
    overview: {
      totalRequests,
      successRequests,
      errorRequests,
      inputTokens,
      cachedTokens,
      outputTokens,
      thinkingTokens,
      totalTokens,
      estCostUsd,
      cacheSavingsUsd,
      cacheHitPct,
      avgDurationMs: durCnt > 0 ? Math.round(durSum / durCnt) : 0
    },
    byModel,
    topSessions,
    recent: combined.slice(0, 50),
    errors: errors.slice(0, 50)
  };
}

function clearUsageEvents(cfg) {
  saveUsageEvents(cfg, []);
  return { ok: true };
}

module.exports = { recordUsageEvent, getAnalytics, clearUsageEvents };
