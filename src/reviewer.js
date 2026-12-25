"use strict";

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { spawn } = require("child_process");

const agy = require("./agy");
const brain = require("./brain");

const MAX_HISTORY_ITEMS = 40;
const POLL_INTERVAL_MS = 15000;
const REVIEW_TIMEOUT_MS = 180000;
const MAX_TRANSCRIPT_CHARS = 38000;

function writeAtomic(filePath, content) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, `.${path.basename(filePath)}.tmp.${process.pid}.${crypto.randomBytes(4).toString("hex")}`);
  fs.writeFileSync(tmp, content, "utf8");
  try {
    fs.renameSync(tmp, filePath);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch (_) {}
    throw e;
  }
}

function sha1Short(text) {
  return crypto.createHash("sha1").update(String(text || ""), "utf8").digest("hex").slice(0, 12);
}

function getReviewHistoryPath(cfg) {
  const paths = brain.ensureBrainFiles(cfg);
  return path.join(paths.brainDir, "review_history.json");
}

function loadReviewHistory(cfg) {
  try {
    const p = getReviewHistoryPath(cfg);
    if (!fs.existsSync(p)) return [];
    const data = JSON.parse(fs.readFileSync(p, "utf8"));
    return Array.isArray(data) ? data : (Array.isArray(data?.history) ? data.history : []);
  } catch (_) {
    return [];
  }
}

function saveReviewHistory(cfg, list) {
  const trimmed = (Array.isArray(list) ? list : []).slice(0, MAX_HISTORY_ITEMS);
  writeAtomic(getReviewHistoryPath(cfg), JSON.stringify(trimmed, null, 2));
  return trimmed;
}

function snapshotBrainFiles(cfg) {
  const paths = brain.ensureBrainFiles(cfg);
  const snap = {
    memory: { exists: false, hash: "", len: 0 },
    user: { exists: false, hash: "", len: 0 },
    skills: {}
  };
  const readInfo = (fp) => {
    try {
      if (!fs.existsSync(fp)) return { exists: false, hash: "", len: 0 };
      const content = fs.readFileSync(fp, "utf8");
      return { exists: true, hash: sha1Short(content), len: content.length };
    } catch (_) {
      return { exists: false, hash: "", len: 0 };
    }
  };
  snap.memory = readInfo(paths.memoryPath);
  snap.user = readInfo(paths.userPath);

  const walk = (dir, depth = 0) => {
    if (!fs.existsSync(dir) || depth > 3) return;
    let ents = [];
    try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { return; }
    for (const ent of ents) {
      if (ent.name.startsWith(".")) continue;
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        walk(full, depth + 1);
      } else if (ent.isFile()) {
        const rel = path.relative(paths.skillsDir, full).replace(/\\/g, "/");
        snap.skills[rel] = readInfo(full);
      }
    }
  };
  walk(paths.skillsDir);
  return snap;
}

function diffBrainSnapshots(before, after) {
  const changes = [];
  const fmtDelta = (label, b, a) => {
    const diff = a.len - b.len;
    const sign = diff > 0 ? `+${diff}` : String(diff);
    return `${label} (${sign} chars)`;
  };
  if (before.memory.hash !== after.memory.hash) {
    changes.push({ target: "MEMORY.md", action: before.memory.exists ? "updated" : "created", label: fmtDelta("MEMORY.md", before.memory, after.memory) });
  }
  if (before.user.hash !== after.user.hash) {
    changes.push({ target: "USER.md", action: before.user.exists ? "updated" : "created", label: fmtDelta("USER.md", before.user, after.user) });
  }
  const allSkillFiles = new Set([...Object.keys(before.skills || {}), ...Object.keys(after.skills || {})]);
  for (const rel of Array.from(allSkillFiles).sort()) {
    const b = before.skills[rel];
    const a = after.skills[rel];
    if (!b && a) {
      changes.push({ target: `skills/${rel}`, action: "created", label: `Skill baru: ${rel} (+${a.len} chars)` });
    } else if (b && !a) {
      changes.push({ target: `skills/${rel}`, action: "deleted", label: `Skill dihapus: ${rel}` });
    } else if (b && a && b.hash !== a.hash) {
      changes.push({ target: `skills/${rel}`, action: "updated", label: fmtDelta(`Skill: ${rel}`, b, a) });
    }
  }
  return changes;
}

function msgText(m) {
  if (!m) return "";
  if (typeof m.text === "string") return m.text.trim();
  if (typeof m.content === "string") return m.content.trim();
  return "";
}

function filterReviewableMessages(messages) {
  return (Array.isArray(messages) ? messages : []).filter(m => {
    if (!m || (m.role !== "user" && m.role !== "assistant")) return false;
    if (m.streaming || m.isReviewNote) return false;
    const txt = msgText(m);
    const hasTools = Array.isArray(m.toolCalls) && m.toolCalls.length > 0;
    return Boolean(txt || hasTools);
  });
}

function formatReviewChangeItem(ch) {
  const target = String(ch?.target || "");
  const action = String(ch?.action || "updated");
  const verb = action === "created" ? "created" : (action === "deleted" ? "deleted" : "patched");
  if (target.startsWith("skills/")) {
    const rel = target.slice("skills/".length);
    const parts = rel.split("/").filter(Boolean);
    const slug = parts[0] || rel;
    const sub = parts.slice(1).join("/");
    if (sub && sub !== "SKILL.md") {
      return `Skill '${slug}' ${verb} (${sub})`;
    }
    return `Skill '${slug}' ${verb}`;
  }
  if (target === "MEMORY.md" || target === "USER.md") {
    return `${target} ${action === "created" ? "created" : "updated"}`;
  }
  return String(ch?.label || `${target} ${verb}`);
}

function formatReviewLine(entry) {
  if (!entry) return "";
  if (!entry.ok) {
    const errShort = String(entry.summary || "Gagal").replace(/\s+/g, " ").trim().slice(0, 140);
    return `⚠️ Self-improvement review failed: ${errShort}`;
  }
  if (Array.isArray(entry.changes) && entry.changes.length) {
    return `💾 Self-improvement review: ${entry.changes.map(formatReviewChangeItem).join(" · ")}`;
  }
  return "💾 Self-improvement review: No new updates needed.";
}

function appendReviewNoteToSession(cfg, sessionId, noteMsg) {
  const cleanId = String(sessionId || "").trim();
  if (!cleanId || !noteMsg) return false;
  try {
    const db = agy.loadChatSessions(cfg);
    const sess = (db.sessions || []).find(s => s.id === cleanId);
    if (!sess) return false;
    if (!Array.isArray(sess.messages)) sess.messages = [];
    if (noteMsg.reviewId && sess.messages.some(m => m && m.reviewId === noteMsg.reviewId)) {
      return false;
    }
    sess.messages.push(noteMsg);
    sess.updatedAt = new Date().toISOString();
    agy.saveChatSessions(cfg, db);
    return true;
  } catch (e) {
    console.warn("[review] failed to append review note to session:", e?.message || e);
    return false;
  }
}

function countUserTurns(messages) {
  return filterReviewableMessages(messages).filter(m => m.role === "user").length;
}

function digestTranscript(messages, tail = 24) {
  const clean = filterReviewableMessages(messages);
  if (!clean.length) return "";

  const keepCount = Math.min(clean.length, Math.max(4, tail));
  const older = clean.slice(0, clean.length - keepCount);
  const recent = clean.slice(clean.length - keepCount);

  const sections = [];
  if (older.length > 0) {
    const lines = [];
    for (const m of older) {
      const txt = msgText(m).replace(/\s+/g, " ");
      if (m.role === "user" && txt) {
        lines.push(`USER: ${txt.slice(0, 260)}`);
      } else if (m.role === "assistant") {
        const toolNames = Array.isArray(m.toolCalls) && m.toolCalls.length
          ? m.toolCalls.map(t => t?.name || "?").slice(0, 8).join(", ")
          : "";
        if (toolNames) lines.push(`ASSISTANT[tools: ${toolNames}]`);
        if (txt) lines.push(`ASSISTANT: ${txt.slice(0, 200)}`);
      }
    }
    if (lines.length) {
      sections.push("[Ringkasan percakapan lebih lama]\n" + lines.join("\n").slice(0, 10000));
    }
  }

  const recentBlocks = recent.map((m, idx) => {
    const roleLabel = m.role === "user" ? "USER" : "ASSISTANT";
    const toolNames = Array.isArray(m.toolCalls) && m.toolCalls.length
      ? `\n[Tools: ${m.toolCalls.map(t => t?.name || "?").slice(0, 12).join(", ")}]`
      : "";
    const txt = msgText(m).slice(0, 2400);
    return `### #${older.length + idx + 1} ${roleLabel}${toolNames}\n${txt}`;
  });
  sections.push("[Transkrip terbaru]\n" + recentBlocks.join("\n\n"));

  const joined = sections.join("\n\n---\n\n");
  if (joined.length <= MAX_TRANSCRIPT_CHARS) return joined;
  return joined.slice(joined.length - MAX_TRANSCRIPT_CHARS);
}

function loadSessionTranscript(cfg, sessionId) {
  const cleanId = String(sessionId || "").trim();
  if (!cleanId) return null;
  const db = agy.loadChatSessions(cfg);
  const sess = (db.sessions || []).find(s => s.id === cleanId);
  if (sess) {
    const msgs = filterReviewableMessages(sess.messages);
    return {
      sessionId: sess.id,
      title: String(sess.title || "Sesi Chat").slice(0, 80),
      messages: msgs,
      msgCount: msgs.length,
      userTurns: countUserTurns(msgs),
      hash: sha1Short(msgs.slice(-8).map(m => `${m.role}:${msgText(m).slice(0, 400)}`).join("\n")),
      source: "web"
    };
  }
  return null;
}

function buildReviewPrompt({ cfg, transcript, focus, reviewMemory, reviewSkills, explicit }) {
  const paths = brain.ensureBrainFiles(cfg);
  const existingSkills = brain.scanSkills(cfg, false)
    .filter(s => s.source === "brain")
    .map(s => `- ${s.name} (${s.path}): ${s.description}`)
    .slice(0, 40);

  const scopeParts = [];
  if (reviewMemory) {
    scopeParts.push([
      "**1. Memori Persisten (TWO distinct stores — pilih TEPAT SATU per fakta):**",
      `- \`${paths.userPath}\` (**USER.md**): siapa user, preferensi komunikasi, gaya kerja, aturan tetap yang user minta secara umum.`,
      `- \`${paths.memoryPath}\` (**MEMORY.md**): fakta lingkungan/server/proyek — path penting, port, konfigurasi, quirk tool, konvensi repo.`,
      "- Satu fakta masuk ke **SATU** file saja (jangan duplikasi ke keduanya agar tidak cepat penuh).",
      "- **Grounding wajib:** hanya simpan fakta yang benar-benar terbukti dari pesan user atau output tool di transkrip. Jangan menebak sifat user atau menjadikan request sekali pakai sebagai aturan permanen.",
      "- **Read-before-write:** baca file terkait dengan `read_file` sebelum mengedit, lalu pakai `edit_file` / `write_file` secara bedah tanpa menghapus fakta lama yang masih valid."
    ].join("\n"));
  }
  if (reviewSkills) {
    scopeParts.push([
      `**${reviewMemory ? "2" : "1"}. Library Skill (\`${paths.skillsDir}/<nama-skill>/SKILL.md\`):**`,
      "- Target bentuk: skill **class-level** yang reusable (prosedur + perintah + urutan + pitfall umum + alasan WHY).",
      "- Prioritas: (1) perbarui skill brain yang sudah ada jika topiknya cocok (baca `SKILL.md` dulu dengan `read_file`), atau (2) buat skill baru `SKILL.md` dengan frontmatter YAML `name` & `description` bila ada alur berulang/teknik baru yang bernilai.",
      "- Sinyal kuat: koreksi gaya/format/alur kerja dari user, teknik/workaround non-trivial, atau skill lama yang ternyata salah/kurang lengkap.",
      "- **Jangan simpan sebagai skill:** error lingkungan sementara (command not found, token belum diset), klaim negatif tentang tool ('tool X rusak'), narasi tugas sekali pakai, tanggal/ID insiden, atau kegagalan yang belum berhasil dipecahkan.",
      "- Jangan menulis password/API token plaintext ke file skill.",
      existingSkills.length
        ? `\nDaftar skill custom saat ini:\n${existingSkills.join("\n")}`
        : "\nBelum ada skill custom di folder brain."
    ].join("\n"));
  }

  const headerMode = explicit
    ? "User secara eksplisit menjalankan perintah `/refine` untuk mengevaluasi sesi ini."
    : "Ini adalah auto-review latar belakang saat sistem idle setelah percakapan selesai.";
  const focusBlock = focus
    ? `\n**Fokus khusus dari user:** ${focus}\n`
    : "";

  return [
    headerMode,
    "Tugasmu: tinjau transkrip percakapan di bawah dan perbarui file Brain yang relevan bila ada pembelajaran nyata yang layak disimpan.",
    focusBlock,
    "**BATASAN KEAMANAN KETAT (WAJIB):**",
    `- Kamu **HANYA** boleh menulis atau mengedit file di dalam \`${paths.brainDir}/\` (\`MEMORY.md\`, \`USER.md\`, atau \`skills/<slug>/SKILL.md\`).`,
    "- **DILARANG** mengubah kode proyek, config server, atau file apa pun di luar folder brain tersebut.",
    "- **DILARANG** menjalankan perintah terminal (sudah diblokir).",
    "- Jangan menyalin password atau secret sensitif baru ke file skill/USER.",
    "",
    scopeParts.join("\n\n"),
    "",
    "**Format jawaban akhir (singkat, dalam Bahasa Indonesia):**",
    "- Jika ada perubahan: sebutkan poin singkat per file yang diubah (apa yang ditambah/diperbaiki dan alasannya).",
    "- Jika memang tidak ada pelajaran baru yang layak disimpan: balas persis `Tidak ada pembaruan baru yang perlu disimpan.` dan berhenti.",
    "",
    "---",
    "TRANSKRIP PERCAKAPAN:",
    transcript
  ].filter(Boolean).join("\n");
}

function ensureReviewSettingsFile(cfg) {
  const settingsPath = path.join(cfg.dataDir, "review-settings.json");
  const payload = {
    permissions: {
      allow: [
        "read_file", "read_file(*)",
        "view_file", "view_file(*)",
        "grep_search", "grep_search(*)",
        "find_by_name", "find_by_name(*)",
        "list_dir", "list_dir(*)",
        "write_file", "write_file(*)",
        "write_to_file", "write_to_file(*)",
        "edit_file", "edit_file(*)",
        "replace_file_content", "replace_file_content(*)",
        "multi_replace_file_content", "multi_replace_file_content(*)",
        "sed_file", "sed_file(*)"
      ],
      deny: [
        "run_command", "run_command(*)",
        "command", "command(*)",
        "notebook_edit", "notebook_edit(*)",
        "notebook_execution", "notebook_execution(*)"
      ]
    }
  };
  const next = JSON.stringify(payload);
  try {
    if (fs.existsSync(settingsPath) && fs.readFileSync(settingsPath, "utf8") === next) return settingsPath;
  } catch (_) {}
  writeAtomic(settingsPath, next);
  return settingsPath;
}

function createReviewManager(cfg, opts = {}) {
  const onReviewFinished = typeof opts.onReviewFinished === "function" ? opts.onReviewFinished : null;

  let liveTurns = 0;
  let quietSince = null;
  let activeRun = null;
  const pending = new Map();
  const lastReviewed = new Map();

  // Hydrate lastReviewed from persisted history so restarts do not re-review unchanged idle sessions.
  for (const h of loadReviewHistory(cfg)) {
    if (h && h.sessionId && h.ok && !lastReviewed.has(h.sessionId)) {
      lastReviewed.set(h.sessionId, {
        msgCount: Number(h.msgCount) || 0,
        hash: String(h.transcriptHash || ""),
        reviewedAt: h.finishedAt || ""
      });
    }
  }

  function noteTurnStarted() {
    liveTurns += 1;
    quietSince = null;
    cancelActiveAutoReview("live_turn_started");
  }

  function noteTurnFinished() {
    liveTurns = Math.max(0, liveTurns - 1);
    if (liveTurns === 0) {
      quietSince = Date.now();
    }
  }

  function cancelActiveAutoReview(reason = "cancelled") {
    if (!activeRun || activeRun.trigger !== "idle" || activeRun.cancelled) return false;
    activeRun.cancelled = true;
    activeRun.cancelReason = reason;
    const ch = activeRun.child;
    if (ch && !ch.killed) {
      try { ch.kill("SIGTERM"); } catch (_) {}
      setTimeout(() => {
        try { if (ch.exitCode === null && !ch.killed) ch.kill("SIGKILL"); } catch (_) {}
      }, 2000).unref?.();
    }
    console.log(`[review] cancelled active idle review (session=${String(activeRun.sessionId || "").slice(0, 8)}, reason=${reason})`);
    return true;
  }

  function enqueueIdleReview(sessionId, extra = {}) {
    const cleanId = String(sessionId || "").trim();
    if (!cleanId) return { queued: false, reason: "no_session" };
    const bCfg = brain.loadBrainConfig(cfg);
    if (!bCfg.enabled || !bCfg.autoReviewEnabled) return { queued: false, reason: "disabled" };
    if (!bCfg.reviewMemory && !bCfg.reviewSkills) return { queued: false, reason: "no_scope" };

    const snap = loadSessionTranscript(cfg, cleanId);
    if (!snap) return { queued: false, reason: "session_not_found" };
    const minTurns = Math.max(1, Number(bCfg.reviewMinTurns) || 2);
    if (snap.userTurns < minTurns) return { queued: false, reason: "too_short" };

    const prev = lastReviewed.get(cleanId);
    if (prev && prev.hash && prev.hash === snap.hash && prev.msgCount === snap.msgCount) {
      return { queued: false, reason: "already_reviewed" };
    }

    const existing = pending.get(cleanId);
    const enqueuedAt = existing ? existing.enqueuedAt : Date.now();
    pending.set(cleanId, {
      sessionId: cleanId,
      sessionTitle: snap.title,
      msgCount: snap.msgCount,
      hash: snap.hash,
      enqueuedAt,
      focus: String(extra.focus || "").trim().slice(0, 300)
    });
    console.log(`[review] idle review queued (session=${cleanId.slice(0, 8)}, queued=${pending.size}, coalesced=${Boolean(existing)})`);
    return { queued: true, coalesced: Boolean(existing), queuedCount: pending.size };
  }

  function spawnAgyReview(prompt, model, runState) {
    const settingsPath = ensureReviewSettingsFile(cfg);
    const paths = brain.ensureBrainFiles(cfg);
    const chosenModel = /^[a-zA-Z0-9._-]+$/.test(String(model || "")) ? String(model) : "gemini-4-hydrogen-low";
    const args = [
      "--dangerously-skip-permissions",
      "--output-format", "json",
      "--model", chosenModel,
      "--add-dir", paths.brainDir,
      "--settings", settingsPath,
      "-p", prompt
    ];
    return new Promise((resolve) => {
      let stdout = "";
      let stderr = "";
      let done = false;
      const finish = (res) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve(res);
      };
      let child;
      try {
        child = spawn(cfg.agyBin, args, {
          cwd: cfg.workspaceDir,
          env: agy.buildChildEnv(cfg),
          shell: agy.needsShell(cfg.agyBin)
        });
      } catch (e) {
        return finish({ ok: false, error: e.message || "Gagal menjalankan proses agy." });
      }
      runState.child = child;
      const timer = setTimeout(() => {
        runState.timedOut = true;
        try { child.kill("SIGTERM"); } catch (_) {}
        setTimeout(() => { try { if (child.exitCode === null) child.kill("SIGKILL"); } catch (_) {} }, 2000).unref?.();
      }, REVIEW_TIMEOUT_MS);
      if (timer.unref) timer.unref();

      child.stdout.on("data", (d) => { if (stdout.length < 400000) stdout += d.toString(); });
      child.stderr.on("data", (d) => { if (stderr.length < 50000) stderr += d.toString(); });
      child.on("error", (err) => finish({ ok: false, error: err.message || "Spawn error" }));
      child.on("close", (code, signal) => {
        if (runState.cancelled) return finish({ ok: false, cancelled: true, error: "Dibatalkan karena turn baru dimulai." });
        if (runState.timedOut) return finish({ ok: false, error: "Review timeout (> 3 menit)." });
        const cleanOut = agy.stripNoise(stdout);
        let text = cleanOut;
        let ok = code === 0;
        try {
          const parsed = JSON.parse(cleanOut);
          if (parsed && typeof parsed === "object") {
            if (parsed.status === "ERROR") {
              ok = false;
              text = parsed.error || cleanOut;
            } else if (typeof parsed.response === "string") {
              text = parsed.response;
              ok = true;
            }
          }
        } catch (_) {}
        const cleanErr = agy.stripNoise(stderr);
        if (!ok && !text) text = cleanErr || `Exit code ${code ?? signal ?? "?"}`;
        finish({ ok, text: String(text || "").trim(), error: ok ? "" : String(text || cleanErr || "Review gagal.").slice(0, 600) });
      });
    });
  }

  async function executeReview({ sessionId, focus = "", trigger = "manual", model = "", reviewMemory, reviewSkills }) {
    const bCfg = brain.loadBrainConfig(cfg);
    const useMemory = reviewMemory !== undefined ? Boolean(reviewMemory) : (bCfg.reviewMemory !== false);
    const useSkills = reviewSkills !== undefined ? Boolean(reviewSkills) : (bCfg.reviewSkills !== false);
    if (!useMemory && !useSkills) {
      return { ok: false, status: 400, error: "Minimal salah satu cakupan review (Memory atau Skills) harus aktif." };
    }
    const snap = loadSessionTranscript(cfg, sessionId);
    if (!snap || !snap.messages.length) {
      return { ok: false, status: 400, error: "Belum ada percakapan di sesi ini untuk direview." };
    }
    if (activeRun) {
      if (trigger === "manual" && activeRun.trigger === "idle") {
        // Explicit /refine pre-empts an automatic idle review so the user never waits behind background work.
        cancelActiveAutoReview("preempted_by_manual_refine");
        for (let i = 0; i < 12 && activeRun; i++) {
          await new Promise(r => setTimeout(r, 150));
        }
      } else {
        return { ok: false, status: 409, running: true, error: `Review lain sedang berjalan (${activeRun.trigger}: ${activeRun.sessionTitle}). Coba lagi sebentar.` };
      }
    }
    if (activeRun) {
      return { ok: false, status: 409, running: true, error: "Review lain masih berjalan. Tunggu sebentar." };
    }

    const chosenModel = /^[a-zA-Z0-9._-]+$/.test(String(model || ""))
      ? String(model)
      : (bCfg.reviewModel || "gemini-4-hydrogen-low");
    const transcript = digestTranscript(snap.messages, 24);
    const prompt = buildReviewPrompt({
      cfg,
      transcript,
      focus: String(focus || "").trim().slice(0, 300),
      reviewMemory: useMemory,
      reviewSkills: useSkills,
      explicit: trigger === "manual"
    });

    const runState = {
      id: "rev-" + crypto.randomBytes(5).toString("hex"),
      trigger,
      sessionId: snap.sessionId,
      sessionTitle: snap.title,
      focus: String(focus || "").trim().slice(0, 300),
      model: chosenModel,
      startedAt: new Date().toISOString(),
      t0: Date.now(),
      cancelled: false,
      timedOut: false,
      child: null
    };
    activeRun = runState;
    pending.delete(snap.sessionId);

    const beforeSnap = snapshotBrainFiles(cfg);
    let result;
    try {
      result = await spawnAgyReview(prompt, chosenModel, runState);
    } finally {
      if (activeRun === runState) activeRun = null;
    }

    if (result.cancelled) {
      return { ok: false, cancelled: true, error: result.error };
    }

    const afterSnap = snapshotBrainFiles(cfg);
    const changes = diffBrainSnapshots(beforeSnap, afterSnap);
    if (changes.some(c => c.target === "MEMORY.md" || c.target === "USER.md")) {
      try {
        if (brain.loadBrainConfig(cfg).syncGeminiMd) brain.syncToGeminiMd(cfg);
      } catch (_) {}
    }

    const durationMs = Math.max(0, Date.now() - runState.t0);
    const finishedAt = new Date().toISOString();
    const ok = Boolean(result.ok);
    const changed = changes.length > 0;
    const rawSummary = String(result.text || result.error || "").trim();
    const entry = {
      id: runState.id,
      trigger,
      sessionId: snap.sessionId,
      sessionTitle: snap.title,
      msgCount: snap.msgCount,
      transcriptHash: snap.hash,
      focus: runState.focus,
      model: chosenModel,
      ok,
      changed,
      changes,
      summary: (rawSummary || (changed ? "Pembaruan Brain berhasil diterapkan." : "Tidak ada pembaruan baru yang perlu disimpan.")).slice(0, 2500),
      startedAt: runState.startedAt,
      finishedAt,
      durationMs
    };

    if (ok) {
      lastReviewed.set(snap.sessionId, { msgCount: snap.msgCount, hash: snap.hash, reviewedAt: finishedAt });
    }
    const reviewLine = formatReviewLine(entry);
    entry.reviewLine = reviewLine;

    let chatNote = null;
    if (trigger === "manual" || changed || !ok) {
      const detailParts = [];
      if (entry.focus) detailParts.push(`Fokus: *${entry.focus}*`);
      if (rawSummary && (trigger === "manual" || changed || !ok)) detailParts.push(rawSummary.slice(0, 1200));
      chatNote = {
        role: "assistant",
        text: reviewLine,
        ...(detailParts.length ? { reviewDetail: detailParts.join("\n\n") } : {}),
        isReviewNote: true,
        reviewId: entry.id,
        reviewTrigger: trigger,
        reviewOk: ok,
        reviewChanged: changed,
        reviewDurationMs: durationMs,
        reviewCreatedAt: finishedAt,
        meta: trigger === "manual" ? "/refine" : "Auto-Review"
      };
      appendReviewNoteToSession(cfg, snap.sessionId, chatNote);
    }

    const hist = loadReviewHistory(cfg);
    hist.unshift(entry);
    saveReviewHistory(cfg, hist);

    if (onReviewFinished && (trigger === "manual" || changed || !ok)) {
      try {
        Promise.resolve(onReviewFinished(entry, bCfg)).catch(() => {});
      } catch (_) {}
    }

    return { ok: true, runOk: ok, entry, chatNote };
  }

  async function runRefine(payload = {}) {
    return executeReview({
      sessionId: payload.sessionId || payload.id || "",
      focus: payload.focus || "",
      trigger: "manual",
      model: payload.model || "",
      reviewMemory: payload.reviewMemory,
      reviewSkills: payload.reviewSkills
    });
  }

  function popDispatchable() {
    if (!pending.size) return null;
    const bCfg = brain.loadBrainConfig(cfg);
    if (!bCfg.enabled || !bCfg.autoReviewEnabled) {
      if (pending.size > 0) {
        console.log(`[review] dropping ${pending.size} queued idle review(s): auto-review disabled`);
        pending.clear();
      }
      return null;
    }
    const now = Date.now();
    const maxAgeMs = Math.max(5, Number(bCfg.reviewMaxAgeMinutes) || 30) * 60 * 1000;
    const settleMs = Math.max(5, Number(bCfg.reviewIdleSettleSec) || 180) * 1000;

    let candidate = null;
    for (const item of pending.values()) {
      if (now - item.enqueuedAt >= maxAgeMs) {
        if (!candidate || item.enqueuedAt < candidate.enqueuedAt) candidate = item;
      }
    }
    if (!candidate) {
      if (liveTurns > 0 || quietSince === null) return null;
      if (now - quietSince < settleMs) return null;
      for (const item of pending.values()) {
        if (!candidate || item.enqueuedAt < candidate.enqueuedAt) candidate = item;
      }
    }
    if (candidate) pending.delete(candidate.sessionId);
    return candidate;
  }

  const pollTimer = setInterval(() => {
    if (activeRun || !pending.size) return;
    const item = popDispatchable();
    if (!item) return;
    console.log(`[review] dispatching idle review (session=${item.sessionId.slice(0, 8)}, waited=${Math.round((Date.now() - item.enqueuedAt) / 1000)}s, remaining=${pending.size})`);
    executeReview({
      sessionId: item.sessionId,
      focus: item.focus,
      trigger: "idle"
    }).catch((err) => {
      console.error("[review] idle review error:", err?.message || err);
    });
  }, POLL_INTERVAL_MS);
  if (pollTimer.unref) pollTimer.unref();

  function getStatus() {
    const bCfg = brain.loadBrainConfig(cfg);
    const now = Date.now();
    return {
      ok: true,
      config: {
        enabled: bCfg.enabled,
        autoReviewEnabled: bCfg.autoReviewEnabled,
        reviewIdleSettleSec: bCfg.reviewIdleSettleSec,
        reviewMaxAgeMinutes: bCfg.reviewMaxAgeMinutes,
        reviewMinTurns: bCfg.reviewMinTurns,
        reviewMemory: bCfg.reviewMemory,
        reviewSkills: bCfg.reviewSkills,
        reviewModel: bCfg.reviewModel,
        reviewNotifyWeb: bCfg.reviewNotifyWeb,
        reviewNotifyGateway: bCfg.reviewNotifyGateway
      },
      liveTurns,
      quietForSec: liveTurns > 0 || quietSince === null ? 0 : Math.floor((now - quietSince) / 1000),
      running: Boolean(activeRun),
      activeJob: activeRun ? {
        id: activeRun.id,
        trigger: activeRun.trigger,
        sessionId: activeRun.sessionId,
        sessionTitle: activeRun.sessionTitle,
        focus: activeRun.focus,
        model: activeRun.model,
        startedAt: activeRun.startedAt,
        elapsedSec: Math.floor((now - activeRun.t0) / 1000)
      } : null,
      queuedCount: pending.size,
      pendingSessions: Array.from(pending.values()).map(p => ({
        sessionId: p.sessionId,
        sessionTitle: p.sessionTitle,
        msgCount: p.msgCount,
        enqueuedAt: new Date(p.enqueuedAt).toISOString(),
        waitingSec: Math.floor((now - p.enqueuedAt) / 1000)
      })),
      history: loadReviewHistory(cfg).slice(0, 30)
    };
  }

  function removeHistory(id) {
    const cleanId = String(id || "").trim();
    const list = loadReviewHistory(cfg);
    const next = list.filter(h => h.id !== cleanId);
    if (next.length === list.length) return { ok: false, error: "Riwayat review tidak ditemukan." };
    saveReviewHistory(cfg, next);
    return { ok: true };
  }

  function clearHistory() {
    saveReviewHistory(cfg, []);
    return { ok: true };
  }

  return {
    noteTurnStarted,
    noteTurnFinished,
    cancelActiveAutoReview,
    enqueueIdleReview,
    runRefine,
    getStatus,
    removeHistory,
    clearHistory,
    stop: () => clearInterval(pollTimer)
  };
}

module.exports = {
  createReviewManager,
  digestTranscript,
  diffBrainSnapshots,
  formatReviewLine
};
