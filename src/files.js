"use strict";

const fs = require("fs");
const path = require("path");

const crypto = require("crypto");

/**
 * Helper to write files atomically via unique temp file + rename.
 */
function writeFileAtomic(filePath, content, encoding = "utf8") {
  const dir = path.dirname(filePath);
  const tmp = path.join(dir, `.${path.basename(filePath)}.tmp.${process.pid}.${crypto.randomBytes(4).toString("hex")}`);
  fs.writeFileSync(tmp, content, encoding);
  try {
    fs.renameSync(tmp, filePath);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch (_) {}
    throw e;
  }
}

function getProtectedSet(cfg) {
  const raw = ["/", "/etc", "/usr", "/bin", "/lib", "/lib64", "/sbin", "/var", "/opt", "/proc", "/sys", "/dev", cfg.homeDir, cfg.projectRoot, cfg.dataDir].filter(Boolean);
  const out = new Set();
  for (const p of raw) {
    const abs = path.resolve(p);
    out.add(abs);
    try { out.add(fs.realpathSync(abs)); } catch (_) {}
  }
  return out;
}

function resolveRealTarget(targetPath) {
  const clean = path.resolve(String(targetPath || ""));
  if (fs.existsSync(clean)) return fs.realpathSync(clean);
  const parent = path.dirname(clean);
  const realParent = fs.existsSync(parent) ? fs.realpathSync(parent) : parent;
  return path.join(realParent, path.basename(clean));
}

/**
 * List files and folders for the Workspace File Manager.
 */
function listDirectory(cfg, reqDir, showHidden = false) {
  const base = cfg.workspaceDir || cfg.homeDir || "/";
  const target = path.resolve(base, String(reqDir || base));
  const st = fs.statSync(target);
  if (!st.isDirectory()) throw new Error(`Bukan folder: ${target}`);
  const real = fs.realpathSync(target);
  const parent = path.dirname(real);
  const raw = fs.readdirSync(real, { withFileTypes: true });
  const items = [];
  for (const ent of raw) {
    const hidden = ent.name.startsWith(".");
    if (hidden && !showHidden) continue;
    const full = path.join(real, ent.name);
    let size = 0;
    let mtime = "";
    try {
      const lst = fs.lstatSync(full);
      if (!ent.isDirectory()) size = lst.size || 0;
      mtime = lst.mtime ? lst.mtime.toISOString() : "";
    } catch (e) {}
    items.push({
      name: ent.name,
      path: full,
      isDir: ent.isDirectory(),
      isSymlink: ent.isSymbolicLink(),
      hidden,
      size,
      mtime
    });
  }
  items.sort((a, b) => (a.isDir !== b.isDir ? (a.isDir ? -1 : 1) : a.name.localeCompare(b.name)));
  return {
    ok: true,
    current: real,
    parent: parent !== real ? parent : null,
    home: cfg.homeDir,
    workspace: cfg.workspaceDir,
    items: items.slice(0, 500),
    truncated: items.length > 500
  };
}

function readTextFile(targetPath, maxBytes = 512 * 1024) {
  const clean = resolveRealTarget(targetPath);
  const st = fs.statSync(clean);
  if (!st.isFile()) throw new Error("Target bukan file.");
  if (st.size > maxBytes) throw new Error(`File terlalu besar untuk editor teks (${Math.round(st.size / 1024)} KB, maks ${Math.round(maxBytes / 1024)} KB).`);
  const buf = fs.readFileSync(clean);
  const sample = buf.subarray(0, Math.min(buf.length, 4096));
  if (sample.includes(0)) throw new Error("File biner tidak dapat diedit sebagai teks.");
  return { ok: true, path: clean, name: path.basename(clean), size: st.size, content: buf.toString("utf8") };
}

function writeTextFile(targetPath, content) {
  const clean = resolveRealTarget(targetPath);
  fs.mkdirSync(path.dirname(clean), { recursive: true });
  writeFileAtomic(clean, String(content || ""), "utf8");
  const st = fs.statSync(clean);
  return { ok: true, path: clean, size: st.size };
}

function createFolder(parentDir, name) {
  const cleanName = String(name || "").trim().replace(/[\\/]/g, "");
  if (!cleanName || cleanName === "." || cleanName === "..") throw new Error("Nama folder tidak valid.");
  const full = path.join(resolveRealTarget(parentDir || "/"), cleanName);
  if (fs.existsSync(full)) throw new Error("Folder/file dengan nama tersebut sudah ada.");
  fs.mkdirSync(full, { recursive: true });
  return { ok: true, path: full };
}

function renameEntry(cfgOrPath, targetOrNewName, maybeNewName) {
  const hasCfg = typeof cfgOrPath === "object" && cfgOrPath !== null;
  const cfg = hasCfg ? cfgOrPath : {};
  const targetPath = hasCfg ? targetOrNewName : cfgOrPath;
  const newName = hasCfg ? maybeNewName : targetOrNewName;
  const rawTarget = path.resolve(String(targetPath || ""));
  const cleanTarget = fs.lstatSync(rawTarget).isSymbolicLink() ? rawTarget : resolveRealTarget(rawTarget);
  const cleanNew = String(newName || "").trim().replace(/[\\/]/g, "");
  if (!cleanNew || cleanNew === "." || cleanNew === "..") throw new Error("Nama baru tidak valid.");
  const protectedSet = getProtectedSet(cfg);
  if (protectedSet.has(rawTarget) || protectedSet.has(cleanTarget)) {
    throw new Error("Folder sistem tidak boleh diubah namanya.");
  }
  const dest = path.join(path.dirname(cleanTarget), cleanNew);
  if (fs.existsSync(dest)) throw new Error("Nama tujuan sudah dipakai.");
  fs.renameSync(cleanTarget, dest);
  return { ok: true, path: dest };
}

function deleteEntry(cfg, targetPath) {
  const rawTarget = path.resolve(String(targetPath || ""));
  const protectedSet = getProtectedSet(cfg);
  const st = fs.lstatSync(rawTarget);
  const checkPaths = [rawTarget];
  if (!st.isSymbolicLink()) {
    try { checkPaths.push(fs.realpathSync(rawTarget)); } catch (_) {}
  }
  for (const p of checkPaths) {
    if (protectedSet.has(p)) {
      throw new Error("Path sistem dilindungi dan tidak boleh dihapus.");
    }
  }
  if (st.isSymbolicLink()) {
    // Only unlink the symlink itself, never recurse into its target.
    fs.unlinkSync(rawTarget);
  } else if (st.isDirectory()) {
    fs.rmSync(rawTarget, { recursive: true, force: true });
  } else {
    fs.unlinkSync(rawTarget);
  }
  return { ok: true };
}

module.exports = {
  getProtectedSet,
  resolveRealTarget,
  listDirectory,
  readTextFile,
  writeTextFile,
  createFolder,
  renameEntry,
  deleteEntry
};
