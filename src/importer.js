"use strict";

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const agy = require("./agy");

let sqliteMod = null;
try {
  sqliteMod = require("node:sqlite");
} catch (e) {
  sqliteMod = null;
}

function openSqliteRo(dbPath) {
  if (!sqliteMod || !sqliteMod.DatabaseSync) return null;
  if (!fs.existsSync(dbPath)) return null;
  try {
    return new sqliteMod.DatabaseSync(dbPath, { readOnly: true });
  } catch (e) {
    return null;
  }
}

function cleanWebContextPrefix(text) {
  let s = String(text || "")
    .replace(/<\/?USER_REQUEST>/gi, "")
    .replace(/<ADDITIONAL_METADATA>[\s\S]*$/i, "")
    .trim()
    .replace(/^\[Konteks Web (?:Dashboard|UI):[\s\S]*?\]\s*(?:\n+)?User:\s*/i, "")
    .replace(/^\[Konteks Riwayat Sebelumnya[\s\S]*?\]:?\s*/i, "")
    .trim();
  // Handle truncated prefix in conversation_summaries.db (cut off before closing ']')
  if (/^\[Konteks (?:Web (?:Dashboard|UI)|Riwayat Sebelumnya)/i.test(s)) {
    return "";
  }
  return s;
}

function extractTranscriptSnippet(dbPath, convId) {
  try {
    const agyDir = path.dirname(dbPath);
    const tp = path.join(agyDir, "brain", String(convId), ".system_generated", "logs", "transcript.jsonl");
    if (!fs.existsSync(tp)) return "";
    const fd = fs.openSync(tp, "r");
    const buf = Buffer.alloc(16384);
    const bytes = fs.readSync(fd, buf, 0, buf.length, 0);
    fs.closeSync(fd);
    const lines = buf.toString("utf8", 0, bytes).split("\n");
    for (const line of lines) {
      if (!line.trim()) continue;
      try {
        const obj = JSON.parse(line);
        if (obj.type === "USER_INPUT" || obj.source === "USER_EXPLICIT") {
          const cleaned = cleanWebContextPrefix(obj.content || "");
          if (cleaned) return cleaned;
        }
      } catch (e) {}
    }
  } catch (e) {}
  return "";
}

function buildSeedSummary(messages, extraNote = "") {
  const snippet = (messages || [])
    .slice(-12)
    .map(m => `${m.role === "user" ? "User" : "Assistant"}: ${String(m.text || "").slice(0, 800)}`)
    .join("\n\n");
  return [extraNote, snippet].filter(Boolean).join("\n\n").slice(0, 8000);
}

function isInsideDir(baseDir, targetPath) {
  try {
    const realBase = fs.realpathSync(baseDir);
    const realTarget = fs.realpathSync(targetPath);
    return realTarget === realBase || realTarget.startsWith(realBase + path.sep);
  } catch (e) {
    return false;
  }
}

function collectFilesRec(rootDir, matchFn, maxDepth = 4, limit = 60) {
  const out = [];
  if (!fs.existsSync(rootDir)) return out;
  const walk = (dir, depth) => {
    if (depth > maxDepth || out.length >= limit * 2) return;
    let entries = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (e) {
      return;
    }
    for (const ent of entries) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) walk(full, depth + 1);
      else if (ent.isFile() && matchFn(ent.name, full)) {
        try {
          const st = fs.statSync(full);
          out.push({ path: full, mtimeMs: st.mtimeMs, size: st.size });
        } catch (e) {}
      }
    }
  };
  walk(rootDir, 0);
  return out.sort((a, b) => b.mtimeMs - a.mtimeMs).slice(0, limit);
}

function toIsoSafe(val) {
  if (!val && val !== 0) return new Date().toISOString();
  if (typeof val === "number") {
    const ms = val > 1e12 ? val : val * 1000;
    const d = new Date(ms);
    return isNaN(d.getTime()) ? new Date().toISOString() : d.toISOString();
  }
  const d = new Date(String(val));
  return isNaN(d.getTime()) ? new Date().toISOString() : d.toISOString();
}

function scanAntigravityDb(dbPath, sourceKey, sourceLabel, nativeResume) {
  const db = openSqliteRo(dbPath);
  if (!db) return [];
  const list = [];
  try {
    const rows = db.prepare(`
      SELECT conversation_id, title, preview, step_count, last_modified_time, workspace_uris
      FROM conversation_summaries
      ORDER BY last_modified_time DESC
      LIMIT 60
    `).all();
    const seenIds = new Set();
    for (const r of rows) {
      if (!r.conversation_id || seenIds.has(r.conversation_id)) continue;
      seenIds.add(r.conversation_id);
      let title = cleanWebContextPrefix(r.title || "");
      let preview = cleanWebContextPrefix(r.preview || "");
      if (!title || !preview) {
        const snippet = extractTranscriptSnippet(dbPath, r.conversation_id);
        if (snippet) {
          if (!title) title = snippet.split("\n")[0];
          if (!preview) preview = snippet.replace(/\s+/g, " ");
        }
      }
      if (!title && preview) title = preview.split("\n")[0].slice(0, 64);
      if (!title) title = `Session ${String(r.conversation_id).slice(0, 8)}`;
      // Skip internal auto-summarizer / trivial test noise
      if (/^(?:Ringkas percakapan berikut|Jawab OK$)/i.test(title)) continue;
      list.push({
        source: sourceKey,
        sourceLabel,
        nativeResume,
        sourceId: r.conversation_id,
        title: title.slice(0, 72),
        preview: preview.slice(0, 140),
        workspace: String(r.workspace_uris || "").replace(/^file:\/\//, ""),
        messageCount: Number(r.step_count || 0),
        updatedAt: toIsoSafe(r.last_modified_time)
      });
    }
  } catch (e) {
  } finally {
    try { db.close(); } catch (e) {}
  }
  return list;
}

function scanHermesSessions(homeDir) {
  const dbPath = path.join(homeDir, ".hermes", "state.db");
  const db = openSqliteRo(dbPath);
  if (!db) return [];
  const list = [];
  try {
    const rows = db.prepare(`
      SELECT id, title, model, cwd, started_at, last_activity_at, message_count, source
      FROM sessions
      WHERE COALESCE(message_count, 0) > 0
      ORDER BY COALESCE(last_activity_at, started_at) DESC
      LIMIT 50
    `).all();
    for (const r of rows) {
      const title = (r.title || `Hermes (${r.source || "cli"}) ${String(r.id).slice(0, 8)}`).slice(0, 72);
      list.push({
        source: "hermes",
        sourceLabel: "Hermes Agent",
        nativeResume: false,
        sourceId: r.id,
        title,
        preview: `${r.model || "hermes"} · ${r.message_count} pesan`,
        workspace: r.cwd || "",
        messageCount: Number(r.message_count || 0),
        updatedAt: toIsoSafe(r.last_activity_at || r.started_at)
      });
    }
  } catch (e) {
  } finally {
    try { db.close(); } catch (e) {}
  }
  return list;
}

function extractClaudeText(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter(b => b && b.type === "text" && typeof b.text === "string")
    .map(b => b.text)
    .join("\n")
    .trim();
}

function scanClaudeCode(homeDir) {
  const root = path.join(homeDir, ".claude", "projects");
  const files = collectFilesRec(root, (name) => name.endsWith(".jsonl"), 3, 40);
  const out = [];
  for (const f of files) {
    try {
      const raw = fs.readFileSync(f.path, "utf8");
      const lines = raw.split("\n").filter(Boolean);
      let title = "";
      let cwd = "";
      let count = 0;
      for (const l of lines) {
        try {
          const obj = JSON.parse(l);
          if (!cwd && obj.cwd) cwd = obj.cwd;
          if ((obj.type === "user" || obj.type === "assistant") && !obj.isMeta && obj.message) {
            const txt = extractClaudeText(obj.message.content);
            if (txt) {
              count++;
              if (!title && obj.type === "user") title = txt.split("\n")[0].slice(0, 68);
            }
          }
        } catch (e) {}
      }
      if (count === 0) continue;
      out.push({
        source: "claude-code",
        sourceLabel: "Claude Code",
        nativeResume: false,
        sourceId: path.relative(root, f.path),
        title: title || path.basename(f.path, ".jsonl"),
        preview: `${count} pesan · ${path.basename(f.path)}`,
        workspace: cwd,
        messageCount: count,
        updatedAt: new Date(f.mtimeMs).toISOString()
      });
    } catch (e) {}
  }
  return out;
}

function scanCodexCli(homeDir) {
  const root = path.join(homeDir, ".codex", "sessions");
  const files = collectFilesRec(root, (name) => name.endsWith(".jsonl"), 4, 40);
  const out = [];
  for (const f of files) {
    try {
      const raw = fs.readFileSync(f.path, "utf8");
      const lines = raw.split("\n").filter(Boolean);
      let title = "";
      let cwd = "";
      let count = 0;
      for (const l of lines) {
        try {
          const obj = JSON.parse(l);
          if (obj.type === "session_meta" && obj.payload?.cwd) cwd = obj.payload.cwd;
          if (obj.type === "event_msg" && obj.payload?.type === "user_message" && obj.payload.message) {
            count++;
            if (!title) title = String(obj.payload.message).split("\n")[0].slice(0, 68);
          } else if (obj.type === "response_item" && obj.payload?.type === "message") {
            const role = obj.payload.role;
            if (role === "user" || role === "assistant") {
              const parts = Array.isArray(obj.payload.content) ? obj.payload.content : [];
              const txt = parts.map(p => p?.text || "").join("\n").trim();
              if (txt) {
                count++;
                if (!title && role === "user") title = txt.split("\n")[0].slice(0, 68);
              }
            }
          }
        } catch (e) {}
      }
      if (count === 0) continue;
      out.push({
        source: "codex-cli",
        sourceLabel: "Codex CLI",
        nativeResume: false,
        sourceId: path.relative(root, f.path),
        title: title || path.basename(f.path, ".jsonl"),
        preview: `${count} pesan · Codex`,
        workspace: cwd,
        messageCount: count,
        updatedAt: new Date(f.mtimeMs).toISOString()
      });
    } catch (e) {}
  }
  return out;
}

function scanGeminiCli(homeDir) {
  const root = path.join(homeDir, ".gemini", "tmp");
  const files = collectFilesRec(root, (name, full) => name.endsWith(".json") && full.includes(`${path.sep}chats${path.sep}`), 4, 40);
  const out = [];
  for (const f of files) {
    try {
      const data = JSON.parse(fs.readFileSync(f.path, "utf8"));
      const msgs = Array.isArray(data.messages) ? data.messages : [];
      if (msgs.length === 0) continue;
      const firstUser = msgs.find(m => m.type === "user" && m.content);
      const title = firstUser ? String(firstUser.content).split("\n")[0].slice(0, 68) : path.basename(f.path, ".json");
      out.push({
        source: "gemini-cli",
        sourceLabel: "Gemini CLI",
        nativeResume: false,
        sourceId: path.relative(root, f.path),
        title,
        preview: `${msgs.length} pesan · Gemini CLI`,
        workspace: data.projectRoot || "",
        messageCount: msgs.length,
        updatedAt: toIsoSafe(data.lastUpdated || data.startTime || f.mtimeMs)
      });
    } catch (e) {}
  }
  return out;
}

async function discoverAllSessions(cfg) {
  const existing = agy.loadChatSessions(cfg);
  const existingIds = new Set();
  const importedSourceKeys = new Set();
  for (const s of existing.sessions) {
    existingIds.add(s.id);
    if (s.importedFrom?.source && s.importedFrom?.id) {
      importedSourceKeys.add(`${s.importedFrom.source}:${s.importedFrom.id}`);
    }
  }

  let agyCliList = scanAntigravityDb(
    path.join(cfg.agyHome, "conversation_summaries.db"),
    "agy-cli",
    "Antigravity CLI",
    true
  );

  // Fallback for Node < 22.5 without node:sqlite: parse `agy conversations list`
  if (agyCliList.length === 0) {
    const r = await agy.execAsync(cfg.agyBin, ["conversations", "list", "--limit", "50", "--sort", "age"], {
      cwd: cfg.homeDir,
      timeout: 12000,
      env: agy.buildChildEnv(cfg)
    });
    const out = agy.stripNoise(r.stdout);
    for (const line of out.split("\n")) {
      const m = line.match(/^([0-9a-f-]{36})\s+([0-9.]+\s+[KMG]?B)\s+(\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2})\s+(idle|active)\s+(.+)$/i);
      if (m) {
        const title = cleanWebContextPrefix(m[5]);
        agyCliList.push({
          source: "agy-cli",
          sourceLabel: "Antigravity CLI",
          nativeResume: true,
          sourceId: m[1],
          title: title || `CLI ${m[1].slice(0, 8)}`,
          preview: `${m[2]} · ${m[4]}`,
          workspace: "",
          messageCount: 0,
          updatedAt: toIsoSafe(m[3].replace(" ", "T"))
        });
      }
    }
  }

  const agyIdeHome = process.env.AGY_IDE_HOME || path.join(cfg.homeDir, ".gemini", "antigravity");
  const agyIdeList = scanAntigravityDb(
    path.join(agyIdeHome, "conversation_summaries.db"),
    "agy-ide",
    "Antigravity App/IDE",
    false
  );

  const hermesList = scanHermesSessions(cfg.homeDir);
  const claudeList = scanClaudeCode(cfg.homeDir);
  const codexList = scanCodexCli(cfg.homeDir);
  const geminiList = scanGeminiCli(cfg.homeDir);

  const combined = [
    ...agyCliList,
    ...agyIdeList,
    ...hermesList,
    ...claudeList,
    ...codexList,
    ...geminiList
  ].map(item => {
    const already = item.source === "agy-cli"
      ? existingIds.has(item.sourceId)
      : importedSourceKeys.has(`${item.source}:${item.sourceId}`);
    return { ...item, alreadyImported: already };
  }).sort((a, b) => (b.updatedAt || "").localeCompare(a.updatedAt || ""));

  return {
    ok: true,
    sqliteSupported: Boolean(sqliteMod && sqliteMod.DatabaseSync),
    counts: {
      "agy-cli": agyCliList.length,
      "agy-ide": agyIdeList.length,
      hermes: hermesList.length,
      "claude-code": claudeList.length,
      "codex-cli": codexList.length,
      "gemini-cli": geminiList.length
    },
    sessions: combined
  };
}

function readAntigravityMessages(dbPath, convId, metaLabel) {
  const db = openSqliteRo(dbPath);
  const messages = [];
  let title = "";
  let preview = "";
  if (!db) return { title, preview, messages };

  try {
    const sum = db.prepare("SELECT title, preview FROM conversation_summaries WHERE conversation_id = ?").get(convId);
    if (sum) {
      title = cleanWebContextPrefix(sum.title || "");
      preview = cleanWebContextPrefix(sum.preview || "");
    }
    const hasFts = db.prepare("SELECT count(*) AS c FROM sqlite_master WHERE name = 'conversations_fts'").get();
    if (hasFts && hasFts.c > 0) {
      const chunks = db.prepare("SELECT chunk_index, user_body, agent_body FROM conversations_fts WHERE conversation_id = ? ORDER BY chunk_index ASC").all(convId);
      for (const ch of chunks) {
        const u = cleanWebContextPrefix(ch.user_body || "");
        const a = String(ch.agent_body || "").trim();
        if (u) messages.push({ role: "user", text: u });
        if (a) messages.push({ role: "assistant", text: a, toolCalls: [], meta: metaLabel });
      }
    }
  } catch (e) {
  } finally {
    try { db.close(); } catch (e) {}
  }
  return { title, preview, messages };
}

function readBrainArtifactsSummary(brainDir, convId) {
  const dir = path.join(brainDir, convId);
  if (!fs.existsSync(dir)) return "";
  const parts = [];
  for (const fname of ["task.md", "implementation_plan.md", "walkthrough.md"]) {
    const p = path.join(dir, fname);
    if (fs.existsSync(p)) {
      try {
        const txt = fs.readFileSync(p, "utf8").trim();
        if (txt) parts.push(`### ${fname}\n${txt.slice(0, 1800)}`);
      } catch (e) {}
    }
  }
  return parts.join("\n\n");
}

function parseGenericTranscript(rawContent) {
  const raw = String(rawContent || "").trim();
  const messages = [];

  if (raw.startsWith("{") || raw.startsWith("[")) {
    try {
      const parsed = JSON.parse(raw);
      const arr = Array.isArray(parsed)
        ? parsed
        : Array.isArray(parsed.messages)
          ? parsed.messages
          : Array.isArray(parsed.conversation)
            ? parsed.conversation
            : null;
      if (arr) {
        for (const item of arr) {
          const r = String(item.role || item.type || item.author?.role || "").toLowerCase();
          const role = (r === "user" || r === "human") ? "user" : (r === "assistant" || r === "model" || r === "gemini" || r === "ai") ? "assistant" : "";
          let txt = item.text || item.content || "";
          if (Array.isArray(item.parts)) txt = item.parts.map(p => p?.text || p).join("\n");
          if (Array.isArray(txt)) txt = extractClaudeText(txt);
          if (role && String(txt).trim()) {
            messages.push({ role, text: String(txt).trim(), ...(role === "assistant" ? { toolCalls: [], meta: "Imported" } : {}) });
          }
        }
        if (messages.length > 0) return messages;
      }
    } catch (e) {}
  }

  // Try JSONL lines
  if (raw.startsWith("{")) {
    const jsonlMsgs = [];
    for (const line of raw.split("\n")) {
      const t = line.trim();
      if (!t.startsWith("{")) continue;
      try {
        const obj = JSON.parse(t);
        if (obj.message && (obj.type === "user" || obj.type === "assistant")) {
          const txt = extractClaudeText(obj.message.content);
          if (txt) jsonlMsgs.push({ role: obj.type, text: txt, ...(obj.type === "assistant" ? { toolCalls: [], meta: "Imported JSONL" } : {}) });
        } else if ((obj.role === "user" || obj.role === "assistant") && (obj.content || obj.text)) {
          jsonlMsgs.push({ role: obj.role, text: String(obj.content || obj.text).trim(), ...(obj.role === "assistant" ? { toolCalls: [], meta: "Imported JSONL" } : {}) });
        }
      } catch (e) {}
    }
    if (jsonlMsgs.length > 0) return jsonlMsgs;
  }

  // Try User: / Assistant: markdown markers or plain transcript
  const blockRe = /^(?:###\s*)?(User|Human|Assistant|AI|Model)\s*:\s*([\s\S]*?)(?=^(?:###\s*)?(?:User|Human|Assistant|AI|Model)\s*:|(?![\s\S]))/gim;
  let m;
  while ((m = blockRe.exec(raw)) !== null) {
    const who = m[1].toLowerCase();
    const role = (who === "user" || who === "human") ? "user" : "assistant";
    const body = m[2].trim();
    if (body) messages.push({ role, text: body, ...(role === "assistant" ? { toolCalls: [], meta: "Imported Text" } : {}) });
  }
  if (messages.length > 0) return messages;

  if (raw) {
    messages.push({
      role: "assistant",
      text: `📥 **Konteks Sesi Diimpor:**\n\n${raw.slice(0, 12000)}`,
      toolCalls: [],
      meta: "Imported Note"
    });
  }
  return messages;
}

function importSession(cfg, { source, sourceId, title, content }) {
  const db = agy.loadChatSessions(cfg);
  const now = new Date().toISOString();

  if (source === "agy-cli") {
    const id = String(sourceId || "").trim();
    if (!/^[a-zA-Z0-9-]+$/.test(id)) return { ok: false, status: 400, error: "ID sesi CLI tidak valid." };
    const existing = db.sessions.find(s => s.id === id);
    if (existing) return { ok: true, alreadyExisted: true, session: existing };

    const extracted = readAntigravityMessages(
      path.join(cfg.agyHome, "conversation_summaries.db"),
      id,
      "Imported · Antigravity CLI"
    );
    const fallbackBanner = extracted.messages.length === 0
      ? [{
          role: "assistant",
          text: `🔗 **Sesi Antigravity CLI tersambung (\`${id.slice(0, 8)}...\`)**\n\n${extracted.preview ? `Ringkasan terakhir: ${extracted.preview}\n\n` : ""}Kirim pesan berikutnya untuk melanjutkan percakapan ini secara native via \`--conversation ${id}\`.`,
          toolCalls: [],
          meta: "Antigravity CLI · Native Resume"
        }]
      : [];

    const sessTitle = (title || extracted.title || `CLI ${id.slice(0, 8)}`).slice(0, 72);
    const sess = {
      id,
      title: sessTitle,
      model: "gemini-4-hydrogen-medium",
      importedFrom: { source: "agy-cli", id },
      createdAt: now,
      updatedAt: now,
      usageTotals: { input: 0, output: 0, thinking: 0, cache: 0, total: 0 },
      messages: extracted.messages.length > 0 ? extracted.messages : fallbackBanner
    };
    db.sessions.push(sess);
    agy.saveChatSessions(cfg, db);
    return { ok: true, session: sess };
  }

  // Dedupe non-native imports if same source+sourceId already exists
  if (source !== "paste" && sourceId) {
    const existing = db.sessions.find(s => s.importedFrom?.source === source && s.importedFrom?.id === sourceId);
    if (existing) return { ok: true, alreadyExisted: true, session: existing };
  }

  let messages = [];
  let finalTitle = String(title || "").trim();
  let extraSeed = "";

  if (source === "agy-ide") {
    const id = String(sourceId || "").trim();
    if (!/^[a-zA-Z0-9-]+$/.test(id)) return { ok: false, status: 400, error: "ID sesi IDE tidak valid." };
    const agyIdeHome = process.env.AGY_IDE_HOME || path.join(cfg.homeDir, ".gemini", "antigravity");
    const extracted = readAntigravityMessages(
      path.join(agyIdeHome, "conversation_summaries.db"),
      id,
      "Imported · Antigravity IDE"
    );
    const artifacts = readBrainArtifactsSummary(path.join(agyIdeHome, "brain"), id);
    if (!finalTitle) finalTitle = extracted.title || `IDE ${id.slice(0, 8)}`;
    messages = [...extracted.messages];
    if (artifacts) {
      extraSeed = artifacts;
      messages.push({
        role: "assistant",
        text: `📦 **Artefak Sesi Antigravity App/IDE (\`${id.slice(0, 8)}\`):**\n\n${artifacts}`,
        toolCalls: [],
        meta: "Antigravity IDE · Imported"
      });
    } else if (messages.length === 0) {
      const desc = extracted.preview || "(Sesi dari Antigravity App/IDE)";
      extraSeed = `Judul: ${finalTitle}\nRingkasan: ${desc}`;
      messages.push({
        role: "assistant",
        text: `📥 **Sesi Antigravity App/IDE Diimpor: ${finalTitle}**\n\n${desc}`,
        toolCalls: [],
        meta: "Antigravity IDE · Imported"
      });
    }
  } else if (source === "hermes") {
    const dbPath = path.join(cfg.homeDir, ".hermes", "state.db");
    const hdb = openSqliteRo(dbPath);
    if (!hdb) return { ok: false, status: 400, error: "Database Hermes tidak tersedia / node:sqlite tidak didukung." };
    try {
      const sRow = hdb.prepare("SELECT id, title, model, cwd FROM sessions WHERE id = ?").get(String(sourceId || ""));
      if (!sRow) return { ok: false, status: 404, error: "Sesi Hermes tidak ditemukan." };
      if (!finalTitle) finalTitle = sRow.title || `Hermes ${sRow.id.slice(0, 8)}`;
      const msgRows = hdb.prepare(`
        SELECT role, content FROM messages
        WHERE session_id = ? AND role IN ('user', 'assistant') AND content IS NOT NULL AND trim(content) != ''
        ORDER BY id ASC LIMIT 200
      `).all(sRow.id);
      messages = msgRows.map(m => ({
        role: m.role === "user" ? "user" : "assistant",
        text: String(m.content).trim(),
        ...(m.role !== "user" ? { toolCalls: [], meta: `Imported · Hermes (${sRow.model || "cli"})` } : {})
      }));
      if (sRow.cwd) extraSeed = `Workspace asal (Hermes): ${sRow.cwd}`;
    } finally {
      try { hdb.close(); } catch (e) {}
    }
  } else if (source === "claude-code") {
    const root = path.join(cfg.homeDir, ".claude", "projects");
    const full = path.resolve(root, String(sourceId || ""));
    if (!isInsideDir(root, full)) return { ok: false, status: 400, error: "Path sesi Claude Code tidak valid." };
    const lines = fs.readFileSync(full, "utf8").split("\n").filter(Boolean);
    for (const l of lines) {
      try {
        const obj = JSON.parse(l);
        if ((obj.type === "user" || obj.type === "assistant") && !obj.isMeta && obj.message) {
          const txt = extractClaudeText(obj.message.content);
          if (txt) {
            if (!finalTitle && obj.type === "user") finalTitle = txt.split("\n")[0].slice(0, 68);
            messages.push({ role: obj.type, text: txt, ...(obj.type === "assistant" ? { toolCalls: [], meta: "Imported · Claude Code" } : {}) });
          }
        }
      } catch (e) {}
    }
  } else if (source === "codex-cli") {
    const root = path.join(cfg.homeDir, ".codex", "sessions");
    const full = path.resolve(root, String(sourceId || ""));
    if (!isInsideDir(root, full)) return { ok: false, status: 400, error: "Path sesi Codex CLI tidak valid." };
    const lines = fs.readFileSync(full, "utf8").split("\n").filter(Boolean);
    for (const l of lines) {
      try {
        const obj = JSON.parse(l);
        if (obj.type === "response_item" && obj.payload?.type === "message" && (obj.payload.role === "user" || obj.payload.role === "assistant")) {
          const parts = Array.isArray(obj.payload.content) ? obj.payload.content : [];
          const txt = parts.map(p => p?.text || "").join("\n").trim();
          if (txt) {
            if (!finalTitle && obj.payload.role === "user") finalTitle = txt.split("\n")[0].slice(0, 68);
            messages.push({ role: obj.payload.role, text: txt, ...(obj.payload.role === "assistant" ? { toolCalls: [], meta: "Imported · Codex CLI" } : {}) });
          }
        }
      } catch (e) {}
    }
  } else if (source === "gemini-cli") {
    const root = path.join(cfg.homeDir, ".gemini", "tmp");
    const full = path.resolve(root, String(sourceId || ""));
    if (!isInsideDir(root, full)) return { ok: false, status: 400, error: "Path sesi Gemini CLI tidak valid." };
    const data = JSON.parse(fs.readFileSync(full, "utf8"));
    for (const m of (data.messages || [])) {
      const txt = typeof m.content === "string" ? m.content.trim() : JSON.stringify(m.content || "");
      if (!txt) continue;
      const role = m.type === "user" ? "user" : "assistant";
      if (!finalTitle && role === "user") finalTitle = txt.split("\n")[0].slice(0, 68);
      messages.push({ role, text: txt, ...(role === "assistant" ? { toolCalls: [], meta: "Imported · Gemini CLI" } : {}) });
    }
  } else if (source === "paste") {
    messages = parseGenericTranscript(content);
    if (!finalTitle) {
      const u = messages.find(m => m.role === "user");
      finalTitle = u ? u.text.split("\n")[0].slice(0, 60) : "Sesi Impor";
    }
  } else {
    return { ok: false, status: 400, error: `Sumber harness '${source}' tidak dikenali.` };
  }

  if (messages.length === 0) {
    return { ok: false, status: 400, error: "Tidak ada pesan yang bisa diekstrak dari sesi tersebut." };
  }

  const newId = `imp-${String(source).replace(/[^a-z0-9]/gi, "")}-${crypto.randomUUID()}`;
  const sess = {
    id: newId,
    title: (finalTitle || `Import (${source})`).slice(0, 72),
    model: "gemini-4-hydrogen-medium",
    importedFrom: { source, id: sourceId || newId },
    needsReseed: true,
    seedSummary: buildSeedSummary(messages, extraSeed),
    createdAt: now,
    updatedAt: now,
    usageTotals: { input: 0, output: 0, thinking: 0, cache: 0, total: 0 },
    messages: messages.slice(-150)
  };
  db.sessions.push(sess);
  agy.saveChatSessions(cfg, db);
  return { ok: true, session: sess };
}

function deleteHarnessSession(cfg, { source, sourceId }) {
  const src = String(source || "").trim();
  const id = String(sourceId || "").trim();
  if (src !== "agy-cli" && src !== "agy-ide") {
    return { ok: false, status: 400, error: "Penghapusan dari server hanya didukung untuk sesi Antigravity CLI dan Antigravity IDE." };
  }
  if (!/^[0-9a-zA-Z_-]{6,80}$/.test(id)) {
    return { ok: false, status: 400, error: "ID sesi tidak valid." };
  }

  const baseHome = src === "agy-cli"
    ? cfg.agyHome
    : (process.env.AGY_IDE_HOME || path.join(cfg.homeDir, ".gemini", "antigravity"));

  let deletedFromDb = false;
  let deletedFiles = 0;

  // 1. Delete summary row from conversation_summaries.db (if node:sqlite is available)
  const dbPath = path.join(baseHome, "conversation_summaries.db");
  if (sqliteMod && sqliteMod.DatabaseSync && fs.existsSync(dbPath)) {
    let db = null;
    try {
      db = new sqliteMod.DatabaseSync(dbPath);
      const info = db.prepare("DELETE FROM conversation_summaries WHERE conversation_id = ?").run(id);
      deletedFromDb = Boolean(info && info.changes > 0);
    } catch (e) {
    } finally {
      try { if (db) db.close(); } catch (e) {}
    }
  }

  // 2. Delete brain/<id> folder if strictly inside brain/
  const brainRoot = path.join(baseHome, "brain");
  const brainTarget = path.join(brainRoot, id);
  if (fs.existsSync(brainTarget) && isInsideDir(brainRoot, brainTarget)) {
    try {
      fs.rmSync(brainTarget, { recursive: true, force: true });
      deletedFiles += 1;
    } catch (e) {}
  }

  // 3. Delete matching files inside conversations/ and presence/
  for (const sub of ["conversations", "presence"]) {
    const dir = path.join(baseHome, sub);
    if (!fs.existsSync(dir)) continue;
    try {
      for (const name of fs.readdirSync(dir)) {
        if (name === id || name.startsWith(id + ".")) {
          const full = path.join(dir, name);
          if (isInsideDir(dir, full)) {
            fs.rmSync(full, { recursive: true, force: true });
            deletedFiles += 1;
          }
        }
      }
    } catch (e) {}
  }

  // 4. Remove corresponding imported web session if present
  let removedWebSession = false;
  try {
    const webDb = agy.loadChatSessions(cfg);
    const before = webDb.sessions.length;
    webDb.sessions = webDb.sessions.filter(s => s.id !== id && !(s.importedFrom && s.importedFrom.id === id && s.importedFrom.source === src));
    if (webDb.sessions.length < before) {
      agy.saveChatSessions(cfg, webDb);
      removedWebSession = true;
    }
  } catch (e) {}

  if (!deletedFromDb && deletedFiles === 0 && !removedWebSession) {
    return { ok: false, status: 404, error: "File atau catatan sesi tidak ditemukan di server." };
  }
  return { ok: true, deletedFromDb, deletedFiles, removedWebSession };
}

function deleteHarnessSessionsBulk(cfg, items) {
  const list = Array.isArray(items) ? items.slice(0, 200) : [];
  if (!list.length) {
    return { ok: false, status: 400, error: "Tidak ada sesi yang dipilih untuk dihapus." };
  }
  const deleted = [];
  const failed = [];
  for (const it of list) {
    const source = String(it?.source || "").trim();
    const sourceId = String(it?.sourceId || "").trim();
    const res = deleteHarnessSession(cfg, { source, sourceId });
    if (res && res.ok) {
      deleted.push({ source, sourceId, ...res });
    } else {
      failed.push({ source, sourceId, error: res?.error || "Gagal hapus" });
    }
  }
  return {
    ok: deleted.length > 0 || failed.length === 0,
    deletedCount: deleted.length,
    failedCount: failed.length,
    deleted,
    failed
  };
}

module.exports = {
  discoverAllSessions,
  importSession,
  deleteHarnessSession,
  deleteHarnessSessionsBulk
};
