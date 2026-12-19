"use strict";

const fs = require("fs");
const path = require("path");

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
  const clean = path.resolve(String(targetPath || ""));
  const st = fs.statSync(clean);
  if (!st.isFile()) throw new Error("Target bukan file.");
  if (st.size > maxBytes) throw new Error(`File terlalu besar untuk editor teks (${Math.round(st.size / 1024)} KB, maks ${Math.round(maxBytes / 1024)} KB).`);
  const buf = fs.readFileSync(clean);
  const sample = buf.subarray(0, Math.min(buf.length, 4096));
  if (sample.includes(0)) throw new Error("File biner tidak dapat diedit sebagai teks.");
  return { ok: true, path: clean, name: path.basename(clean), size: st.size, content: buf.toString("utf8") };
}

function writeTextFile(targetPath, content) {
  const clean = path.resolve(String(targetPath || ""));
  fs.mkdirSync(path.dirname(clean), { recursive: true });
  fs.writeFileSync(clean, String(content || ""), "utf8");
  const st = fs.statSync(clean);
  return { ok: true, path: clean, size: st.size };
}

function createFolder(parentDir, name) {
  const cleanName = String(name || "").trim().replace(/[\\/]/g, "");
  if (!cleanName || cleanName === "." || cleanName === "..") throw new Error("Nama folder tidak valid.");
  const full = path.join(path.resolve(String(parentDir || "/")), cleanName);
  if (fs.existsSync(full)) throw new Error("Folder/file dengan nama tersebut sudah ada.");
  fs.mkdirSync(full, { recursive: true });
  return { ok: true, path: full };
}

function renameEntry(targetPath, newName) {
  const cleanTarget = path.resolve(String(targetPath || ""));
  const cleanNew = String(newName || "").trim().replace(/[\\/]/g, "");
  if (!cleanNew || cleanNew === "." || cleanNew === "..") throw new Error("Nama baru tidak valid.");
  if (cleanTarget === "/" || cleanTarget === "/root") throw new Error("Folder sistem tidak boleh diubah namanya.");
  const dest = path.join(path.dirname(cleanTarget), cleanNew);
  if (fs.existsSync(dest)) throw new Error("Nama tujuan sudah dipakai.");
  fs.renameSync(cleanTarget, dest);
  return { ok: true, path: dest };
}

function deleteEntry(cfg, targetPath) {
  const cleanTarget = path.resolve(String(targetPath || ""));
  const protectedSet = new Set(["/", "/etc", "/usr", "/bin", "/lib", "/var", "/opt", cfg.homeDir, cfg.projectRoot, cfg.dataDir]);
  if (protectedSet.has(cleanTarget)) throw new Error("Path sistem dilindungi dan tidak boleh dihapus.");
  const st = fs.lstatSync(cleanTarget);
  if (st.isDirectory()) fs.rmSync(cleanTarget, { recursive: true, force: true });
  else fs.unlinkSync(cleanTarget);
  return { ok: true };
}

module.exports = {
  listDirectory,
  readTextFile,
  writeTextFile,
  createFolder,
  renameEntry,
  deleteEntry
};
