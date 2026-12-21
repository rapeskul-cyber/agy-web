"use strict";

const fs = require("fs");

/**
 * Load persistent web preferences (approval mode, confirmations, auto-compact, VNC URL).
 */
function getDefaultSettings(cfg) {
  return {
    defaultApprovalMode: "auto",
    confirmChatActions: false,
    autoCompactEnabled: false,
    autoCompactThresholdMsgs: 40,
    autoCompactMaxTokens: 150000,
    autoCompactKeepRecent: 12,
    vncUrl: cfg.defaultVncUrl || ""
  };
}

function loadSettings(cfg) {
  const defaults = getDefaultSettings(cfg);
  try {
    if (!cfg.settingsPath || !fs.existsSync(cfg.settingsPath)) return defaults;
    const raw = JSON.parse(fs.readFileSync(cfg.settingsPath, "utf8"));
    return { ...defaults, ...(raw || {}) };
  } catch (e) {
    return defaults;
  }
}

function saveSettings(cfg, patch) {
  const cur = loadSettings(cfg);
  const next = { ...cur, ...(patch || {}) };
  next.defaultApprovalMode = ["auto", "accept-edits", "plan"].includes(next.defaultApprovalMode)
    ? next.defaultApprovalMode
    : "auto";
  next.confirmChatActions = Boolean(next.confirmChatActions);
  next.autoCompactEnabled = Boolean(next.autoCompactEnabled);
  next.autoCompactThresholdMsgs = Math.max(10, Math.min(200, parseInt(next.autoCompactThresholdMsgs, 10) || 40));
  next.autoCompactMaxTokens = Math.max(20000, Math.min(1000000, parseInt(next.autoCompactMaxTokens, 10) || 150000));
  next.autoCompactKeepRecent = Math.max(2, Math.min(50, parseInt(next.autoCompactKeepRecent, 10) || 12));
  const rawVnc = String(next.vncUrl || "").trim();
  next.vncUrl = rawVnc === "" ? "" : (/^(https?:\/\/|\/)/i.test(rawVnc) ? rawVnc : cur.vncUrl);

  if (cfg.settingsPath) {
    const path = require("path");
    const crypto = require("crypto");
    const tmp = path.join(path.dirname(cfg.settingsPath), `.${path.basename(cfg.settingsPath)}.tmp.${process.pid}.${crypto.randomBytes(4).toString("hex")}`);
    fs.writeFileSync(tmp, JSON.stringify(next, null, 2));
    try {
      fs.renameSync(tmp, cfg.settingsPath);
    } catch (e) {
      try { fs.unlinkSync(tmp); } catch (_) {}
      throw e;
    }
  }
  return next;
}

module.exports = { getDefaultSettings, loadSettings, saveSettings };
