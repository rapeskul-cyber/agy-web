"use strict";

const fs = require("fs");
const path = require("path");
const zlib = require("zlib");

const CREATED_TOOLS = new Set([
  "write_file",
  "create_file",
  "generate_image",
  "write_to_file",
  "save_file"
]);

const EDITED_TOOLS = new Set([
  "edit_file",
  "replace_file_content",
  "multi_replace_file_content",
  "patch_file"
]);

const IMAGE_EXTS = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif", ".svg", ".bmp", ".avif"]);
const VIDEO_EXTS = new Set([".mp4", ".webm", ".mov", ".mkv", ".m4v"]);
const AUDIO_EXTS = new Set([".mp3", ".wav", ".ogg", ".m4a", ".aac", ".flac", ".opus"]);
const DOC_EXTS = new Set([
  ".html", ".htm", ".pdf", ".md", ".markdown", ".txt", ".csv",
  ".doc", ".docx", ".xls", ".xlsx", ".ppt", ".pptx", ".odt", ".ods", ".odp", ".rtf"
]);

const FILE_URL_RE = /file:\/\/(\/[^\s)\]>'"`]+|[a-zA-Z]:\/[^\s)\]>'"`]+)/g;
const POSIX_SYSTEM_DIRS = ["/etc", "/usr", "/bin", "/sbin", "/lib", "/lib64", "/boot", "/dev", "/proc", "/sys"];
const MAX_DELETE_BATCH = 500;
const MAX_DOWNLOAD_BATCH = 200;
const MAX_UINT32 = 0xffffffff;

const MIME_DOWNLOAD = {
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
  ".csv": "text/csv; charset=utf-8"
};

let crcTableCache = null;
function getCrcTable() {
  if (crcTableCache) return crcTableCache;
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[i] = c >>> 0;
  }
  crcTableCache = table;
  return table;
}

function updateCrc32(prev, buf) {
  if (typeof zlib.crc32 === "function") {
    return zlib.crc32(buf, prev >>> 0) >>> 0;
  }
  const table = getCrcTable();
  let crc = (prev ^ 0xffffffff) >>> 0;
  for (let i = 0; i < buf.length; i++) {
    crc = table[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function normalizeFilePath(raw) {
  let s = String(raw || "").trim();
  if (!s) return "";
  s = s.replace(/^<|>$/g, "");
  s = s.replace(/#.*$/, "").replace(/\?.*$/, "");
  s = s.replace(/^file:\/\/\/([a-zA-Z]:)/, "$1");
  s = s.replace(/^file:\/\/\//, "/");
  s = s.replace(/^file:\/\//, "");
  s = s.replace(/[.,;:]+$/, "");
  try {
    s = decodeURIComponent(s);
  } catch (e) {}
  if (!s || (!s.startsWith("/") && !/^[a-zA-Z]:[\\/]/.test(s))) return "";
  if (/^\/(dev|proc|sys)(\/|$)/.test(s)) return "";
  return path.resolve(s);
}

function isSameOrInside(target, dir) {
  if (!target || !dir) return false;
  const normTarget = process.platform === "win32" ? target.toLowerCase() : target;
  const normDir = process.platform === "win32" ? dir.toLowerCase() : dir;
  if (normTarget === normDir) return true;
  const sep = normDir.endsWith(path.sep) ? "" : path.sep;
  return normTarget.startsWith(normDir + sep);
}

function isStrictlyInside(target, dir) {
  if (!target || !dir) return false;
  const normTarget = process.platform === "win32" ? target.toLowerCase() : target;
  const normDir = process.platform === "win32" ? dir.toLowerCase() : dir;
  if (normTarget === normDir) return false;
  const sep = normDir.endsWith(path.sep) ? "" : path.sep;
  return normTarget.startsWith(normDir + sep);
}

function resolveCandidatePaths(clean) {
  const out = [clean];
  try {
    const parentReal = fs.realpathSync(path.dirname(clean));
    const viaRealParent = path.join(parentReal, path.basename(clean));
    if (viaRealParent !== clean) out.push(viaRealParent);
  } catch (e) {}
  return out;
}

/**
 * Determine whether a file path must be protected from deletion via Gallery.
 * Files inside cfg.uploadDir (individual uploads) and user workspaces remain deletable,
 * while OS system folders, AGY Web core/data files, and CLI auth tokens are protected.
 */
function checkGalleryProtection(cfg, targetPath) {
  const clean = normalizeFilePath(targetPath);
  if (!clean) return { protected: true, reason: "Path file tidak valid." };

  const uploadDir = path.resolve(cfg.uploadDir || cfg.uploadsDir || path.join(cfg.dataDir || "", "uploads"));
  const dataDir = cfg.dataDir ? path.resolve(cfg.dataDir) : "";
  const projectRoot = cfg.projectRoot ? path.resolve(cfg.projectRoot) : "";
  const homeDir = cfg.homeDir ? path.resolve(cfg.homeDir) : "";
  const workspaceDir = cfg.workspaceDir ? path.resolve(cfg.workspaceDir) : "";
  const exactProtected = new Set(
    [
      "/",
      homeDir,
      workspaceDir,
      projectRoot,
      dataDir,
      uploadDir,
      cfg.envFilePath,
      cfg.vaultPath,
      cfg.sessionsPath,
      cfg.authSessionsPath,
      cfg.settingsPath,
      cfg.cronPath,
      cfg.pidPath,
      dataDir ? path.join(dataDir, ".session_secret") : "",
      cfg.agyHome,
      cfg.agyTokenPath,
      cfg.agySessionMarker
    ]
      .filter(Boolean)
      .map(p => path.resolve(p))
  );

  for (const cand of resolveCandidatePaths(clean)) {
    if (exactProtected.has(cand)) {
      return { protected: true, reason: "Path inti sistem atau AGY Web dilindungi." };
    }
    if (process.platform !== "win32") {
      for (const sysDir of POSIX_SYSTEM_DIRS) {
        if (isSameOrInside(cand, sysDir)) {
          return { protected: true, reason: "File sistem OS dilindungi." };
        }
      }
    }
    // Allow deleting individual uploaded files inside uploadDir.
    if (isStrictlyInside(cand, uploadDir)) {
      continue;
    }
    if (dataDir && isSameOrInside(cand, dataDir)) {
      return { protected: true, reason: "Data internal AGY Web dilindungi." };
    }
    if (projectRoot && isSameOrInside(cand, projectRoot)) {
      return { protected: true, reason: "File aplikasi AGY Web dilindungi." };
    }
  }
  return { protected: false, reason: "" };
}

function classifyCategory(ext) {
  if (IMAGE_EXTS.has(ext)) return "image";
  if (VIDEO_EXTS.has(ext)) return "video";
  if (AUDIO_EXTS.has(ext)) return "audio";
  if (DOC_EXTS.has(ext)) return "doc";
  return "code";
}

function pickPrimarySource(sources) {
  if (sources.has("created")) return "created";
  if (sources.has("edited")) return "edited";
  if (sources.has("linked")) return "linked";
  return "upload";
}

function extractToolFilePath(params) {
  if (!params || typeof params !== "object") return "";
  return (
    params.Path ||
    params.TargetFile ||
    params.path ||
    params.OutputPath ||
    params.output_path ||
    params.file_path ||
    params.AbsolutePath ||
    params.Destination ||
    ""
  );
}

/**
 * Scan chat sessions for files created, edited, linked, or uploaded.
 * Zero file-content reads (stat metadata only) for fast listing.
 */
function scanGallery(cfg, agy, opts = {}) {
  const includeMissing = Boolean(opts.includeMissing);
  const maxItems = Math.min(500, Math.max(50, Number(opts.limit) || 400));
  const uploadsRoot = path.resolve(cfg.uploadDir || cfg.uploadsDir || path.join(cfg.dataDir || "", "uploads"));
  const db = agy.loadChatSessions(cfg);
  const sessions = Array.isArray(db?.sessions) ? db.sessions : [];

  const map = new Map();

  function record(rawPath, source, session, roleTime) {
    const clean = normalizeFilePath(rawPath);
    if (!clean) return;
    let effectiveSource = source;
    if (uploadsRoot && (clean === uploadsRoot || clean.startsWith(uploadsRoot + path.sep))) {
      effectiveSource = "upload";
    }
    let rec = map.get(clean);
    if (!rec) {
      rec = {
        path: clean,
        sources: new Set(),
        sessions: new Map(),
        latestAt: 0,
        refs: 0
      };
      map.set(clean, rec);
    }
    rec.sources.add(effectiveSource);
    rec.refs += 1;
    const ts = Number(roleTime) || 0;
    if (ts > rec.latestAt) rec.latestAt = ts;
    if (session && session.id) {
      const prev = rec.sessions.get(session.id);
      if (!prev || ts > prev.updatedAt) {
        rec.sessions.set(session.id, {
          id: session.id,
          title: String(session.title || "Sesi Tanpa Judul").slice(0, 80),
          updatedAt: ts
        });
      }
    }
  }

  for (const s of sessions) {
    const sTime = Date.parse(s.updatedAt || s.createdAt || "") || 0;
    const msgs = Array.isArray(s.messages) ? s.messages : [];
    for (const m of msgs) {
      if (!m || typeof m !== "object") continue;
      const mTime = Number(m.meta?.ts || m.ts) || sTime;

      if (m.meta && Array.isArray(m.meta.attachments)) {
        for (const att of m.meta.attachments) {
          if (att && att.path) record(att.path, "upload", s, mTime);
        }
      }
      if (Array.isArray(m.attachments)) {
        for (const att of m.attachments) {
          if (att && att.path) record(att.path, "upload", s, mTime);
        }
      }

      if (m.role === "assistant") {
        if (Array.isArray(m.toolCalls)) {
          for (const tc of m.toolCalls) {
            if (!tc || typeof tc !== "object") continue;
            const tName = String(tc.name || "");
            if (CREATED_TOOLS.has(tName)) {
              record(extractToolFilePath(tc.parameters), "created", s, mTime);
            } else if (EDITED_TOOLS.has(tName)) {
              record(extractToolFilePath(tc.parameters), "edited", s, mTime);
            }
          }
        }
        const text = String(m.text || "");
        if (text.includes("file://")) {
          FILE_URL_RE.lastIndex = 0;
          let match;
          while ((match = FILE_URL_RE.exec(text))) {
            record(match[1], "linked", s, mTime);
          }
        }
      }
    }
  }

  const items = [];
  const counts = {
    all: 0,
    image: 0,
    video: 0,
    audio: 0,
    doc: 0,
    code: 0,
    missing: 0
  };
  let totalBytes = 0;

  for (const rec of map.values()) {
    let exists = false;
    let size = 0;
    let mtimeMs = rec.latestAt;
    let mtime = mtimeMs ? new Date(mtimeMs).toISOString() : "";
    try {
      const st = fs.statSync(rec.path);
      if (!st.isFile()) continue; // skip directories
      exists = true;
      size = st.size || 0;
      if (st.mtimeMs) {
        mtimeMs = st.mtimeMs;
        mtime = st.mtime.toISOString();
      }
    } catch (e) {
      exists = false;
    }

    if (!exists) {
      counts.missing += 1;
      if (!includeMissing) continue;
    }

    const name = path.basename(rec.path);
    const ext = path.extname(name).toLowerCase();
    const category = classifyCategory(ext);
    const sources = [...rec.sources];
    const primarySource = pickPrimarySource(rec.sources);
    const sessionList = [...rec.sessions.values()].sort((a, b) => b.updatedAt - a.updatedAt);
    const prot = checkGalleryProtection(cfg, rec.path);

    counts.all += 1;
    counts[category] = (counts[category] || 0) + 1;
    if (exists) totalBytes += size;

    items.push({
      path: rec.path,
      name,
      dir: path.dirname(rec.path),
      ext,
      category,
      primarySource,
      sources,
      exists,
      size,
      mtimeMs,
      mtime,
      refs: rec.refs,
      protected: prot.protected,
      protectedReason: prot.reason,
      sessionId: sessionList[0]?.id || "",
      sessionTitle: sessionList[0]?.title || "",
      sessionCount: sessionList.length,
      sessionIds: sessionList.map(x => x.id),
      sessions: sessionList.slice(0, 5)
    });
  }

  items.sort((a, b) => (b.mtimeMs || 0) - (a.mtimeMs || 0));

  return {
    ok: true,
    items: items.slice(0, maxItems),
    truncated: items.length > maxItems,
    counts,
    totalBytes,
    scannedSessions: sessions.length
  };
}

/**
 * Permanently delete selected regular files (or symlinks) from server disk.
 * Never deletes directories or protected system/AGY Web files.
 */
function deleteGalleryFiles(cfg, rawPaths) {
  if (!Array.isArray(rawPaths) || rawPaths.length === 0) {
    throw new Error("Pilih minimal 1 file untuk dihapus.");
  }

  const unique = [];
  const seen = new Set();
  for (const raw of rawPaths) {
    const clean = normalizeFilePath(raw);
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    unique.push(clean);
    if (unique.length >= MAX_DELETE_BATCH) break;
  }
  if (unique.length === 0) {
    throw new Error("Tidak ada path file valid yang dipilih.");
  }

  const deleted = [];
  const skipped = [];
  const failed = [];
  let freedBytes = 0;

  for (const clean of unique) {
    const name = path.basename(clean) || clean;
    const prot = checkGalleryProtection(cfg, clean);
    if (prot.protected) {
      skipped.push({ path: clean, name, reason: prot.reason });
      continue;
    }

    let lst;
    try {
      lst = fs.lstatSync(clean);
    } catch (e) {
      if (e && e.code === "ENOENT") {
        skipped.push({ path: clean, name, reason: "File sudah tidak ada di server." });
      } else {
        failed.push({ path: clean, name, reason: e.message || "Gagal memeriksa file." });
      }
      continue;
    }

    if (lst.isDirectory()) {
      skipped.push({ path: clean, name, reason: "Folder tidak dapat dihapus dari Galeri." });
      continue;
    }
    if (!lst.isFile() && !lst.isSymbolicLink()) {
      skipped.push({ path: clean, name, reason: "Bukan file reguler." });
      continue;
    }

    const size = lst.isFile() ? (lst.size || 0) : 0;
    try {
      fs.unlinkSync(clean);
      deleted.push({ path: clean, name, size });
      freedBytes += size;
    } catch (e) {
      failed.push({ path: clean, name, reason: e.message || "Gagal menghapus file." });
    }
  }

  return {
    ok: true,
    deleted,
    skipped,
    failed,
    deletedCount: deleted.length,
    freedBytes
  };
}

function sanitizeZipEntryName(rawName, usedNames) {
  let base = path.basename(String(rawName || "file"));
  base = base.replace(/[\x00-\x1f\x7f\\/]+/g, "_").trim();
  if (!base || base === "." || base === "..") base = "file";

  const ext = path.extname(base);
  const stem = ext ? base.slice(0, -ext.length) : base;
  let candidate = base;
  let counter = 2;
  while (usedNames.has(candidate.toLowerCase())) {
    candidate = `${stem} (${counter})${ext}`;
    counter += 1;
  }
  usedNames.add(candidate.toLowerCase());
  return candidate;
}

function toDosDateTime(mtime) {
  const d = mtime instanceof Date && !Number.isNaN(mtime.getTime()) ? mtime : new Date();
  let year = d.getFullYear();
  if (year < 1980) year = 1980;
  if (year > 2107) year = 2107;
  const dosTime =
    ((d.getHours() & 0x1f) << 11) |
    ((d.getMinutes() & 0x3f) << 5) |
    (Math.floor(d.getSeconds() / 2) & 0x1f);
  const dosDate =
    (((year - 1980) & 0x7f) << 9) |
    (((d.getMonth() + 1) & 0x0f) << 5) |
    (d.getDate() & 0x1f);
  return { dosTime, dosDate };
}

function safeHeaderFilename(name) {
  return String(name || "download")
    .replace(/[\r\n\x00-\x1f"\\]+/g, "_")
    .trim() || "download";
}

function buildContentDisposition(filename) {
  const ascii = safeHeaderFilename(filename).replace(/[^\x20-\x7e]/g, "_");
  const encoded = encodeURIComponent(safeHeaderFilename(filename)).replace(/['()*]/g, c => "%" + c.charCodeAt(0).toString(16).toUpperCase());
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}

function makeArchiveFilename() {
  const d = new Date();
  const pad = n => String(n).padStart(2, "0");
  return `agy-gallery-${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}.zip`;
}

function writeChunk(res, buf) {
  if (res.destroyed || res.writableEnded) return Promise.resolve(false);
  if (res.write(buf)) return Promise.resolve(true);
  return new Promise((resolve) => {
    const onDone = () => {
      res.removeListener("drain", onDrain);
      res.removeListener("close", onClose);
      res.removeListener("error", onClose);
    };
    const onDrain = () => { onDone(); resolve(true); };
    const onClose = () => { onDone(); resolve(false); };
    res.once("drain", onDrain);
    res.once("close", onClose);
    res.once("error", onClose);
  });
}

function collectDownloadEntries(rawPaths) {
  if (!Array.isArray(rawPaths) || rawPaths.length === 0) return [];
  const entries = [];
  const seen = new Set();
  for (const raw of rawPaths) {
    const clean = normalizeFilePath(raw);
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    let st;
    try {
      st = fs.statSync(clean);
    } catch (e) {
      continue;
    }
    if (!st.isFile()) continue;
    entries.push({ path: clean, name: path.basename(clean), size: st.size || 0, mtime: st.mtime });
    if (entries.length >= MAX_DOWNLOAD_BATCH) break;
  }
  return entries;
}

/**
 * Stream 1 selected file directly or 2+ selected files as an uncompressed (STORE)
 * ZIP archive using bit-3 Data Descriptors and UTF-8 entry names (zero RAM buffering, zero deps).
 */
async function streamGalleryDownload(req, res, rawPaths) {
  const entries = collectDownloadEntries(rawPaths);
  if (entries.length === 0) {
    const err = new Error("Tidak ada file valid yang dapat diunduh.");
    err.statusCode = 400;
    throw err;
  }

  if (entries.length === 1) {
    const ent = entries[0];
    const ext = path.extname(ent.name).toLowerCase();
    res.writeHead(200, {
      "Content-Type": MIME_DOWNLOAD[ext] || "application/octet-stream",
      "Content-Length": ent.size,
      "Content-Disposition": buildContentDisposition(ent.name),
      "Cache-Control": "no-store",
      "X-Accel-Buffering": "no"
    });
    const rs = fs.createReadStream(ent.path);
    res.once("close", () => { if (!res.writableEnded && !rs.destroyed) rs.destroy(); });
    rs.on("error", () => { if (!res.destroyed) res.destroy(); });
    rs.pipe(res);
    return;
  }

  let estTotal = 0;
  for (const ent of entries) {
    if (ent.size > MAX_UINT32) {
      const err = new Error(`File "${ent.name}" melebihi batas 4 GB untuk arsip ZIP standar.`);
      err.statusCode = 400;
      throw err;
    }
    estTotal += ent.size + 256;
  }
  if (estTotal > MAX_UINT32) {
    const err = new Error("Total ukuran file terpilih melebihi batas 4 GB untuk satu arsip ZIP. Unduh secara bertahap.");
    err.statusCode = 400;
    throw err;
  }

  res.writeHead(200, {
    "Content-Type": "application/zip",
    "Content-Disposition": buildContentDisposition(makeArchiveFilename()),
    "Cache-Control": "no-store",
    "X-Accel-Buffering": "no"
  });

  const usedNames = new Set();
  const centralRecords = [];
  let offset = 0;
  let aborted = false;
  const onAbort = () => { if (!res.writableEnded) aborted = true; };
  res.once("close", onAbort);
  req.once("aborted", onAbort);

  for (const ent of entries) {
    if (aborted || res.destroyed) break;
    const entryName = sanitizeZipEntryName(ent.name, usedNames);
    const nameBuf = Buffer.from(entryName, "utf8");
    const { dosTime, dosDate } = toDosDateTime(ent.mtime);
    const localHeaderOffset = offset;

    // Local File Header (flag 0x0808 = bit 3 data descriptor + bit 11 UTF-8)
    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(20, 4);
    lfh.writeUInt16LE(0x0808, 6);
    lfh.writeUInt16LE(0, 8); // STORE (no compression)
    lfh.writeUInt16LE(dosTime, 10);
    lfh.writeUInt16LE(dosDate, 12);
    lfh.writeUInt32LE(0, 14);
    lfh.writeUInt32LE(0, 18);
    lfh.writeUInt32LE(0, 22);
    lfh.writeUInt16LE(nameBuf.length, 26);
    lfh.writeUInt16LE(0, 28);

    if (!(await writeChunk(res, lfh)) || !(await writeChunk(res, nameBuf))) {
      aborted = true;
      break;
    }
    offset += lfh.length + nameBuf.length;

    let crc = 0;
    let written = 0;
    const rs = fs.createReadStream(ent.path);
    try {
      for await (const chunk of rs) {
        if (aborted || res.destroyed) {
          rs.destroy();
          aborted = true;
          break;
        }
        crc = updateCrc32(crc, chunk);
        written += chunk.length;
        if (!(await writeChunk(res, chunk))) {
          rs.destroy();
          aborted = true;
          break;
        }
      }
    } catch (e) {
      rs.destroy();
      aborted = true;
      break;
    }
    if (aborted || res.destroyed) break;
    offset += written;

    // Data Descriptor (PK\x07\x08)
    const dd = Buffer.alloc(16);
    dd.writeUInt32LE(0x08074b50, 0);
    dd.writeUInt32LE(crc >>> 0, 4);
    dd.writeUInt32LE(written >>> 0, 8);
    dd.writeUInt32LE(written >>> 0, 12);
    if (!(await writeChunk(res, dd))) {
      aborted = true;
      break;
    }
    offset += dd.length;

    centralRecords.push({
      nameBuf,
      dosTime,
      dosDate,
      crc: crc >>> 0,
      size: written >>> 0,
      offset: localHeaderOffset >>> 0
    });
  }

  if (aborted || res.destroyed) {
    if (!res.destroyed && !res.writableEnded) res.destroy();
    return;
  }

  const cdStart = offset;
  let cdSize = 0;
  for (const rec of centralRecords) {
    const cdh = Buffer.alloc(46);
    cdh.writeUInt32LE(0x02014b50, 0);
    cdh.writeUInt16LE(20, 4); // version made by
    cdh.writeUInt16LE(20, 6); // version needed
    cdh.writeUInt16LE(0x0808, 8); // bit 3 + UTF-8
    cdh.writeUInt16LE(0, 10); // STORE
    cdh.writeUInt16LE(rec.dosTime, 12);
    cdh.writeUInt16LE(rec.dosDate, 14);
    cdh.writeUInt32LE(rec.crc, 16);
    cdh.writeUInt32LE(rec.size, 20);
    cdh.writeUInt32LE(rec.size, 24);
    cdh.writeUInt16LE(rec.nameBuf.length, 28);
    cdh.writeUInt16LE(0, 30); // extra length
    cdh.writeUInt16LE(0, 32); // comment length
    cdh.writeUInt16LE(0, 34); // disk number start
    cdh.writeUInt16LE(0, 36); // internal attrs
    cdh.writeUInt32LE(0, 38); // external attrs
    cdh.writeUInt32LE(rec.offset, 42);
    if (!(await writeChunk(res, cdh)) || !(await writeChunk(res, rec.nameBuf))) {
      if (!res.destroyed) res.destroy();
      return;
    }
    cdSize += cdh.length + rec.nameBuf.length;
  }

  // End of Central Directory Record
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(centralRecords.length, 8);
  eocd.writeUInt16LE(centralRecords.length, 10);
  eocd.writeUInt32LE(cdSize >>> 0, 12);
  eocd.writeUInt32LE(cdStart >>> 0, 16);
  eocd.writeUInt16LE(0, 20);
  await writeChunk(res, eocd);
  res.removeListener("close", onAbort);
  req.removeListener("aborted", onAbort);
  res.end();
}

module.exports = {
  scanGallery,
  deleteGalleryFiles,
  streamGalleryDownload,
  checkGalleryProtection
};
