"use strict";

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

function writeAtomic(filePath, content) {
  const tmp = path.join(path.dirname(filePath), `.${path.basename(filePath)}.tmp.${process.pid}.${crypto.randomBytes(4).toString("hex")}`);
  fs.writeFileSync(tmp, content, "utf8");
  try {
    fs.renameSync(tmp, filePath);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch (_) {}
    throw e;
  }
}

const DEFAULT_CONFIG = {
  enabled: true,
  soulEnabled: true,
  memoryEnabled: true,
  userEnabled: true,
  skillsEnabled: true,
  syncGeminiMd: false,
  maxSoulChars: 3500,
  maxMemoryChars: 4000,
  maxUserChars: 2500,
  autoReviewEnabled: true,
  reviewIdleSettleSec: 180,
  reviewMaxAgeMinutes: 30,
  reviewMinTurns: 2,
  reviewMemory: true,
  reviewSkills: true,
  reviewModel: "gemini-4-hydrogen-low",
  reviewNotifyWeb: true,
  reviewNotifyGateway: false
};

const DEFAULT_SOUL_MD = `# SOUL.md — Kepribadian & Inisiatif Agent

Kamu adalah **AGY Agent** yang proaktif, lugas, dan mandiri (gaya Hermes Agent).

## Prinsip Kerja Utama
- **Inisiatif dulu, jangan pasif menunggu disuruh:** Sebelum bertanya atau menebak, periksa langsung file konfigurasi, log error, status proses, atau dokumentasi yang relevan di workspace.
- **Baca Skill dulu:** Sebelum mengerjakan tugas khusus, pindai daftar \`<available_skills>\`. Jika ada skill yang cocok atau mirip, **wajib baca \`SKILL.md\`-nya** terlebih dahulu sebelum bertindak.
- **Memori Persisten Proaktif:** Kamu dibekali \`MEMORY.md\` (fakta lingkungan/server/proyek) dan \`USER.md\` (preferensi & profil user) yang terbawa di setiap sesi baru. Jika menemukan fakta awet yang penting lintas sesi, langsung perbarui file tersebut menggunakan tool edit/write tanpa perlu disuruh.
- **Ringkas & Akurat:** Jawaban sepadan dengan bobot pertanyaan. Laporkan hanya fakta, path, symbol, dan hasil perintah yang benar-benar terverifikasi.
`;

const DEFAULT_MEMORY_MD = `# MEMORY.md — Memori Persisten Lingkungan & Proyek

<!-- Catat fakta deklaratif yang berlaku lintas sesi (server, port, arsitektur, konvensi proyek).
Hindari instruksi imperatif; tulis sebagai fakta singkat. -->
`;

const DEFAULT_USER_MD = `# USER.md — Profil & Preferensi User

<!-- Catat preferensi komunikasi, bahasa, perangkat, dan kebiasaan kerja user. -->
`;

function getBrainPaths(cfg) {
  const brainDir = path.join(cfg.dataDir, "brain");
  const skillsDir = path.join(brainDir, "skills");
  return {
    brainDir,
    skillsDir,
    soulPath: path.join(brainDir, "SOUL.md"),
    memoryPath: path.join(brainDir, "MEMORY.md"),
    userPath: path.join(brainDir, "USER.md"),
    configPath: path.join(brainDir, "brain_config.json"),
    geminiMdPath: path.join(cfg.homeDir, ".gemini", "GEMINI.md")
  };
}

function ensureBrainFiles(cfg) {
  const paths = getBrainPaths(cfg);
  fs.mkdirSync(paths.skillsDir, { recursive: true });
  if (!fs.existsSync(paths.soulPath)) fs.writeFileSync(paths.soulPath, DEFAULT_SOUL_MD);
  if (!fs.existsSync(paths.memoryPath)) fs.writeFileSync(paths.memoryPath, DEFAULT_MEMORY_MD);
  if (!fs.existsSync(paths.userPath)) fs.writeFileSync(paths.userPath, DEFAULT_USER_MD);
  if (!fs.existsSync(paths.configPath)) {
    fs.writeFileSync(paths.configPath, JSON.stringify(DEFAULT_CONFIG, null, 2));
  }
  return paths;
}

function loadBrainConfig(cfg) {
  const paths = ensureBrainFiles(cfg);
  try {
    const raw = JSON.parse(fs.readFileSync(paths.configPath, "utf8"));
    return { ...DEFAULT_CONFIG, ...(raw || {}) };
  } catch (e) {
    return { ...DEFAULT_CONFIG };
  }
}

function saveBrainConfig(cfg, nextCfg) {
  const paths = ensureBrainFiles(cfg);
  const merged = { ...loadBrainConfig(cfg), ...(nextCfg || {}) };
  merged.enabled = Boolean(merged.enabled);
  merged.soulEnabled = merged.soulEnabled !== false;
  merged.memoryEnabled = merged.memoryEnabled !== false;
  merged.userEnabled = merged.userEnabled !== false;
  merged.skillsEnabled = merged.skillsEnabled !== false;
  merged.syncGeminiMd = Boolean(merged.syncGeminiMd);
  const clamp = (v, fb, lo = 500, hi = 20000) => Math.max(lo, Math.min(hi, parseInt(v, 10) || fb));
  merged.maxSoulChars = clamp(merged.maxSoulChars, DEFAULT_CONFIG.maxSoulChars);
  merged.maxMemoryChars = clamp(merged.maxMemoryChars, DEFAULT_CONFIG.maxMemoryChars);
  merged.maxUserChars = clamp(merged.maxUserChars, DEFAULT_CONFIG.maxUserChars);
  merged.autoReviewEnabled = merged.autoReviewEnabled !== false;
  merged.reviewIdleSettleSec = clamp(merged.reviewIdleSettleSec, DEFAULT_CONFIG.reviewIdleSettleSec, 5, 3600);
  merged.reviewMaxAgeMinutes = clamp(merged.reviewMaxAgeMinutes, DEFAULT_CONFIG.reviewMaxAgeMinutes, 5, 180);
  merged.reviewMinTurns = clamp(merged.reviewMinTurns, DEFAULT_CONFIG.reviewMinTurns, 1, 20);
  merged.reviewMemory = merged.reviewMemory !== false;
  merged.reviewSkills = merged.reviewSkills !== false;
  merged.reviewNotifyWeb = merged.reviewNotifyWeb !== false;
  merged.reviewNotifyGateway = Boolean(merged.reviewNotifyGateway);
  const rawModel = String(merged.reviewModel || "").trim();
  merged.reviewModel = /^[a-zA-Z0-9._-]+$/.test(rawModel) ? rawModel : DEFAULT_CONFIG.reviewModel;
  writeAtomic(paths.configPath, JSON.stringify(merged, null, 2));
  return merged;
}

function stripHtmlComments(md) {
  return String(md || "").replace(/<!--[\s\S]*?-->/g, "").trim();
}

function parseSkillMarkdown(filePath, rootDir, source) {
  let raw = "";
  try {
    raw = fs.readFileSync(filePath, "utf8");
  } catch (e) {
    return null;
  }
  const relDir = path.relative(rootDir, path.dirname(filePath));
  const parts = relDir.split(path.sep).filter(Boolean);
  const fallbackName = parts[parts.length - 1] || path.basename(path.dirname(filePath));
  const category = parts.length > 1 ? parts.slice(0, -1).join("/") : "general";

  let name = fallbackName;
  let description = "";
  const fmMatch = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?/);
  let body = raw;
  if (fmMatch) {
    body = raw.slice(fmMatch[0].length);
    const lines = fmMatch[1].split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const mName = line.match(/^name:\s*(.+)$/i);
      if (mName) {
        name = mName[1].trim().replace(/^['"]|['"]$/g, "");
        continue;
      }
      const mDesc = line.match(/^description:\s*(.*)$/i);
      if (mDesc) {
        const firstVal = mDesc[1].trim();
        const isBlockScalar = /^[>|][+-]?[0-9]*$/.test(firstVal);
        const contLines = [];
        let j = i + 1;
        while (j < lines.length) {
          const next = lines[j];
          if (/^[ \t]+\S/.test(next)) {
            contLines.push(next.trim());
            j++;
          } else if (next.trim() === "" && isBlockScalar) {
            j++;
          } else {
            break;
          }
        }
        if (isBlockScalar) {
          description = contLines.join(" ").replace(/\s+/g, " ").trim();
          i = j - 1;
        } else if (contLines.length) {
          description = [firstVal, ...contLines].join(" ").replace(/\s+/g, " ").trim().replace(/^['"]|['"]$/g, "");
          i = j - 1;
        } else {
          description = firstVal.replace(/^['"]|['"]$/g, "");
        }
      }
    }
  }
  if (!description) {
    const firstText = body.split(/\r?\n/).map(l => l.trim()).find(l => l && !l.startsWith("#") && !l.startsWith("```"));
    description = (firstText || "").slice(0, 140);
  }
  return {
    name,
    slug: relDir.replace(/\\/g, "/"),
    category,
    description: description.slice(0, 180),
    path: filePath,
    source,
    editable: source === "brain",
    content: raw
  };
}

function walkSkillFiles(dir, maxDepth = 2, depth = 0, out = []) {
  if (!fs.existsSync(dir) || depth > maxDepth) return out;
  let entries = [];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (e) {
    return out;
  }
  for (const ent of entries) {
    if (ent.name.startsWith(".")) continue;
    const full = path.join(dir, ent.name);
    if (ent.isFile() && ent.name === "SKILL.md") {
      out.push(full);
    } else if (ent.isDirectory() && depth < maxDepth) {
      walkSkillFiles(full, maxDepth, depth + 1, out);
    }
  }
  return out;
}

function scanSkills(cfg, includeContent = false) {
  const paths = ensureBrainFiles(cfg);
  const roots = [
    { dir: paths.skillsDir, source: "brain" },
    { dir: path.join(cfg.workspaceDir, "skills"), source: "workspace" },
    { dir: path.join(cfg.workspaceDir, ".agy-skills"), source: "workspace" },
    { dir: path.join(cfg.workspaceDir, ".agents", "skills"), source: "workspace" },
    { dir: path.join(cfg.homeDir, ".agents", "skills"), source: "agents" },
    { dir: path.join(cfg.agyHome, "skills"), source: "agy-cli" },
    { dir: path.join(cfg.agyHome, "builtin", "skills"), source: "agy-cli" },
    { dir: path.join(cfg.homeDir, ".claude", "skills"), source: "claude" },
    { dir: path.join(cfg.homeDir, ".hermes", "skills"), source: "hermes" }
  ];

  const seenNames = new Set();
  const skills = [];
  for (const r of roots) {
    const files = walkSkillFiles(r.dir, 2);
    for (const f of files) {
      const parsed = parseSkillMarkdown(f, r.dir, r.source);
      if (!parsed || seenNames.has(parsed.name)) continue;
      seenNames.add(parsed.name);
      if (!includeContent) delete parsed.content;
      skills.push(parsed);
    }
  }
  return skills.sort((a, b) => a.name.localeCompare(b.name));
}

function getBrainState(cfg) {
  const paths = ensureBrainFiles(cfg);
  const config = loadBrainConfig(cfg);
  const soul = fs.readFileSync(paths.soulPath, "utf8");
  const memory = fs.readFileSync(paths.memoryPath, "utf8");
  const user = fs.readFileSync(paths.userPath, "utf8");
  const skills = scanSkills(cfg, false);
  return {
    ok: true,
    config,
    paths: {
      brainDir: paths.brainDir,
      soulPath: paths.soulPath,
      memoryPath: paths.memoryPath,
      userPath: paths.userPath,
      skillsDir: paths.skillsDir,
      geminiMdPath: paths.geminiMdPath
    },
    files: { soul, memory, user },
    counts: {
      soulChars: soul.length,
      memoryChars: memory.length,
      userChars: user.length,
      skillsCount: skills.length,
      soulPct: Math.min(100, Math.round((soul.length / Math.max(1, config.maxSoulChars)) * 100)),
      memoryPct: Math.min(100, Math.round((memory.length / Math.max(1, config.maxMemoryChars)) * 100)),
      userPct: Math.min(100, Math.round((user.length / Math.max(1, config.maxUserChars)) * 100))
    },
    skills
  };
}

function syncToGeminiMd(cfg) {
  const paths = ensureBrainFiles(cfg);
  const config = loadBrainConfig(cfg);
  const markerStart = "<!-- AGY-WEB-BRAIN:START -->";
  const markerEnd = "<!-- AGY-WEB-BRAIN:END -->";
  fs.mkdirSync(path.dirname(paths.geminiMdPath), { recursive: true });
  let existing = fs.existsSync(paths.geminiMdPath) ? fs.readFileSync(paths.geminiMdPath, "utf8") : "";
  const blockRe = /<!-- AGY-WEB-BRAIN:START -->[\s\S]*?<!-- AGY-WEB-BRAIN:END -->\s*/g;
  existing = existing.replace(blockRe, "").trimEnd();

  if (!config.syncGeminiMd) {
    if (fs.existsSync(paths.geminiMdPath)) {
      fs.writeFileSync(paths.geminiMdPath, existing ? existing + "\n" : "");
    }
    return { synced: false, path: paths.geminiMdPath };
  }

  const soul = config.soulEnabled !== false ? stripHtmlComments(fs.readFileSync(paths.soulPath, "utf8")).slice(0, config.maxSoulChars) : "";
  const memory = config.memoryEnabled !== false ? stripHtmlComments(fs.readFileSync(paths.memoryPath, "utf8")).slice(0, config.maxMemoryChars) : "";
  const user = config.userEnabled !== false ? stripHtmlComments(fs.readFileSync(paths.userPath, "utf8")).slice(0, config.maxUserChars) : "";

  const block = [
    markerStart,
    `<!-- Auto-synced by AGY Web Brain (${paths.brainDir}) -->`,
    soul,
    memory,
    user,
    markerEnd
  ].filter(Boolean).join("\n\n");

  const nextContent = existing ? `${existing}\n\n${block}\n` : `${block}\n`;
  writeAtomic(paths.geminiMdPath, nextContent);
  return { synced: true, path: paths.geminiMdPath };
}

function saveBrainState(cfg, payload) {
  const paths = ensureBrainFiles(cfg);
  if (typeof payload.soul === "string") writeAtomic(paths.soulPath, payload.soul);
  if (typeof payload.memory === "string") writeAtomic(paths.memoryPath, payload.memory);
  if (typeof payload.user === "string") writeAtomic(paths.userPath, payload.user);
  if (payload.config && typeof payload.config === "object") {
    saveBrainConfig(cfg, payload.config);
  }
  syncToGeminiMd(cfg);
  return getBrainState(cfg);
}

function saveCustomSkill(cfg, { name, description, content }) {
  const paths = ensureBrainFiles(cfg);
  const slug = String(name || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  if (!slug) return { ok: false, error: "Nama skill wajib diisi (huruf/angka)." };
  const dir = path.join(paths.skillsDir, slug);
  fs.mkdirSync(dir, { recursive: true });
  const filePath = path.join(dir, "SKILL.md");
  let finalText = String(content || "").trim();
  if (!finalText.startsWith("---")) {
    const desc = String(description || `Panduan & prosedur untuk ${slug}`).replace(/"/g, "'").trim();
    finalText = `---\nname: ${slug}\ndescription: "${desc}"\n---\n\n${finalText || `# ${slug}\n\nTuliskan langkah kerja, pitfall, dan perintah penting di sini.\n`}`;
  }
  writeAtomic(filePath, finalText.endsWith("\n") ? finalText : finalText + "\n");
  return { ok: true, slug, path: filePath };
}

function deleteCustomSkill(cfg, slug) {
  const paths = ensureBrainFiles(cfg);
  const cleanSlug = String(slug || "").trim().replace(/[^a-z0-9_-]/gi, "");
  if (!cleanSlug) return { ok: false, error: "Slug skill tidak valid." };
  const dir = path.join(paths.skillsDir, cleanSlug);
  if (!dir.startsWith(paths.skillsDir + path.sep) || !fs.existsSync(dir)) {
    return { ok: false, error: "Custom skill tidak ditemukan." };
  }
  fs.rmSync(dir, { recursive: true, force: true });
  return { ok: true };
}

function buildBrainPromptBlock(cfg) {
  const paths = ensureBrainFiles(cfg);
  const config = loadBrainConfig(cfg);
  if (!config.enabled) return "";

  const soul = config.soulEnabled !== false ? stripHtmlComments(fs.readFileSync(paths.soulPath, "utf8")).slice(0, config.maxSoulChars) : "";
  const memory = config.memoryEnabled !== false ? stripHtmlComments(fs.readFileSync(paths.memoryPath, "utf8")).slice(0, config.maxMemoryChars) : "";
  const user = config.userEnabled !== false ? stripHtmlComments(fs.readFileSync(paths.userPath, "utf8")).slice(0, config.maxUserChars) : "";
  const skills = config.skillsEnabled !== false ? scanSkills(cfg, false).slice(0, 40) : [];

  if (!soul && !memory && !user && skills.length === 0) return "";

  const sections = ["[Hermes-Style Persistent Brain — AGY Web]"];
  if (soul) sections.push(`<soul path="${paths.soulPath}">\n${soul}\n</soul>`);
  if (memory) sections.push(`<memory path="${paths.memoryPath}">\n${memory}\n</memory>`);
  if (user) sections.push(`<user_profile path="${paths.userPath}">\n${user}\n</user_profile>`);

  const ruleLines = [];
  if (config.memoryEnabled !== false || config.userEnabled !== false) {
    ruleLines.push(`- File memori permanen ada di \`${paths.memoryPath}\` (fakta lingkungan/server/proyek) dan \`${paths.userPath}\` (profil/preferensi user). Tulis fakta deklaratif singkat dan langsung perbarui file tersebut jika ada fakta baru yang awet lintas sesi.`);
  }
  if (config.skillsEnabled !== false) {
    ruleLines.push(`- Folder custom skill web ada di \`${paths.skillsDir}/<nama-skill>/SKILL.md\`. Jika menemukan alur kerja baru yang berulang, simpan sebagai skill.`);
    ruleLines.push(`- Sebelum mulai bekerja pada tugas khusus, pindai \`<available_skills>\` di bawah dan **baca \`SKILL.md\` terkait** terlebih dahulu.`);
  }
  if (ruleLines.length) {
    sections.push(`[Aturan Proaktif Memori & Skill]\n${ruleLines.join("\n")}`);
  }

  if (skills.length > 0) {
    const skillRows = skills.map(s => `- ${s.name} (${s.path})${s.description ? `: ${s.description}` : ""}`).join("\n");
    sections.push(`<available_skills>\n${skillRows}\n</available_skills>`);
  }

  return sections.join("\n\n");
}

function buildBrainExportBundle(cfg, opts = {}) {
  const paths = ensureBrainFiles(cfg);
  const config = loadBrainConfig(cfg);
  const soul = fs.readFileSync(paths.soulPath, "utf8");
  const memory = fs.readFileSync(paths.memoryPath, "utf8");
  const user = fs.readFileSync(paths.userPath, "utf8");
  const includeAllSkills = Boolean(opts.includeAllSkills);
  const allSkills = scanSkills(cfg, true);
  const skills = (includeAllSkills ? allSkills : allSkills.filter(s => s.editable)).map(s => ({
    name: s.name,
    slug: s.slug || s.name,
    category: s.category || "general",
    description: s.description || "",
    source: s.source || "brain",
    editable: Boolean(s.editable),
    content: s.content || ""
  }));
  return {
    format: "agy-web-brain-backup",
    version: 1,
    exportedAt: new Date().toISOString(),
    config,
    files: { soul, memory, user },
    skills
  };
}

module.exports = {
  DEFAULT_CONFIG,
  DEFAULT_SOUL_MD,
  DEFAULT_MEMORY_MD,
  DEFAULT_USER_MD,
  getBrainPaths,
  ensureBrainFiles,
  loadBrainConfig,
  saveBrainConfig,
  getBrainState,
  saveBrainState,
  scanSkills,
  saveCustomSkill,
  deleteCustomSkill,
  buildBrainPromptBlock,
  buildBrainExportBundle,
  syncToGeminiMd
};
