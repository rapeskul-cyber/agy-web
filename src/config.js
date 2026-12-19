"use strict";

const fs = require("fs");
const path = require("path");
const os = require("os");
const crypto = require("crypto");

const PROJECT_ROOT = path.resolve(__dirname, "..");
const IS_WIN = process.platform === "win32";

/** Load key=value pairs from .env without overriding already-set environment variables. */
function loadDotEnv(envPath) {
  if (!fs.existsSync(envPath)) return;
  const raw = fs.readFileSync(envPath, "utf8");
  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (!(key in process.env)) process.env[key] = val;
  }
}

/** Parse CLI flags and subcommands (run, start, stop, restart, status, logs, setup, help). */
function parseCliArgs(argv) {
  const out = { command: "run" };
  const cmds = new Set(["run", "start", "stop", "restart", "status", "logs", "setup", "help"]);
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (i === 0 && cmds.has(a)) {
      out.command = a;
      if (a === "help") out.help = true;
    } else if (a === "-h" || a === "--help") out.help = true;
    else if (a === "--setup") out.command = "setup";
    else if (a === "--no-auth") out.noAuth = true;
    else if ((a === "-p" || a === "--port") && argv[i + 1]) out.port = argv[++i];
    else if ((a === "-H" || a === "--host") && argv[i + 1]) out.host = argv[++i];
    else if ((a === "-d" || a === "--dir") && argv[i + 1]) out.dir = argv[++i];
    else if (a === "--password" && argv[i + 1]) out.password = argv[++i];
    else if (a === "--data-dir" && argv[i + 1]) out.dataDir = argv[++i];
    else if (a === "--agy-bin" && argv[i + 1]) out.agyBin = argv[++i];
    else if (a.startsWith("--port=")) out.port = a.slice(7);
    else if (a.startsWith("--host=")) out.host = a.slice(7);
    else if (a.startsWith("--dir=")) out.dir = a.slice(6);
    else if (a.startsWith("--password=")) out.password = a.slice(11);
    else if (a.startsWith("--data-dir=")) out.dataDir = a.slice(11);
    else if (a.startsWith("--agy-bin=")) out.agyBin = a.slice(10);
  }
  return out;
}

function isExecutableFile(p) {
  try {
    const st = fs.statSync(p);
    if (!st.isFile()) return false;
    if (!IS_WIN) fs.accessSync(p, fs.constants.X_OK);
    return true;
  } catch (e) {
    return false;
  }
}

/** Resolve the official agy CLI binary path across Termux, Linux, macOS, and Windows. */
function resolveAgyBin(explicit) {
  if (explicit) return explicit;
  const pathDirs = (process.env.PATH || "").split(path.delimiter).filter(Boolean);
  const home = os.homedir();
  const names = IS_WIN ? ["agy.exe", "agy.cmd", "agy.bat", "agy"] : ["agy"];
  const candidates = [];

  for (const d of pathDirs) {
    for (const n of names) candidates.push(path.join(d, n));
  }

  if (IS_WIN) {
    const appData = process.env.APPDATA || path.join(home, "AppData", "Roaming");
    const localAppData = process.env.LOCALAPPDATA || path.join(home, "AppData", "Local");
    for (const dir of [
      path.join(home, ".gemini", "antigravity-cli", "bin"),
      path.join(home, ".local", "bin"),
      path.join(appData, "npm"),
      path.join(localAppData, "Programs", "antigravity-cli")
    ]) {
      for (const n of names) candidates.push(path.join(dir, n));
    }
  } else {
    candidates.push(
      "/data/data/com.termux/files/usr/bin/agy",
      "/usr/local/bin/agy",
      "/opt/homebrew/bin/agy",
      "/usr/bin/agy",
      path.join(home, ".local", "bin", "agy"),
      path.join(home, ".gemini", "antigravity-cli", "bin", "agy")
    );
  }

  for (const c of candidates) {
    if (isExecutableFile(c)) return c;
  }
  return "agy";
}

function resolveWritableDataDir(explicit) {
  if (explicit) {
    fs.mkdirSync(explicit, { recursive: true });
    return path.resolve(explicit);
  }
  const localData = path.join(PROJECT_ROOT, "data");
  const isLocalClone = fs.existsSync(path.join(PROJECT_ROOT, ".git"));
  if (isLocalClone) {
    try {
      fs.mkdirSync(localData, { recursive: true });
      fs.accessSync(localData, fs.constants.W_OK);
      return localData;
    } catch (e) {}
  }
  const userData = path.join(os.homedir(), ".agy-web");
  fs.mkdirSync(userData, { recursive: true });
  return userData;
}

function createConfig(argv = process.argv.slice(2)) {
  const homeDir = os.homedir();
  // Precedence: explicit env > cwd .env > ~/.agy-web/.env > repo .env
  loadDotEnv(path.join(process.cwd(), ".env"));
  loadDotEnv(path.join(homeDir, ".agy-web", ".env"));
  loadDotEnv(path.join(PROJECT_ROOT, ".env"));

  const cli = parseCliArgs(argv);

  const host = cli.host || process.env.HOST || "127.0.0.1";
  const port = Math.max(1, Math.min(65535, parseInt(cli.port || process.env.PORT || "8095", 10) || 8095));
  const workspaceInput = cli.dir || process.env.WORKSPACE_DIR || process.cwd() || homeDir;
  const workspaceDir = fs.existsSync(workspaceInput) ? path.resolve(workspaceInput) : homeDir;

  const agyHome = path.resolve(process.env.AGY_HOME || path.join(homeDir, ".gemini", "antigravity-cli"));
  const agyTokenPath = path.join(agyHome, "antigravity-oauth-token-unified");
  const agySessionMarker = path.join(agyHome, "antigravity-oauth-token-unified-session");
  const agyBin = resolveAgyBin(cli.agyBin || process.env.AGY_BIN || "");

  const dataDir = resolveWritableDataDir(cli.dataDir || process.env.AGY_WEB_DATA_DIR || "");
  const uploadDir = path.join(dataDir, "uploads");
  fs.mkdirSync(uploadDir, { recursive: true });

  const envFilePath = fs.existsSync(path.join(PROJECT_ROOT, ".git"))
    ? path.join(PROJECT_ROOT, ".env")
    : path.join(dataDir, ".env");

  const noAuth = Boolean(cli.noAuth || process.env.AGY_WEB_NO_AUTH === "1");
  const envPass = cli.password || process.env.AGY_WEB_PASSWORD || "";
  const isLoopback = host === "127.0.0.1" || host === "localhost" || host === "::1";

  let authEnabled = false;
  let password = "";
  let generatedPassword = false;

  if (!noAuth) {
    if (envPass) {
      authEnabled = true;
      password = envPass;
    } else if (!isLoopback) {
      authEnabled = true;
      password = crypto.randomBytes(8).toString("hex");
      generatedPassword = true;
    }
  }

  return {
    command: cli.command,
    help: Boolean(cli.help),
    isWin: IS_WIN,
    projectRoot: PROJECT_ROOT,
    envFilePath,
    host,
    port,
    homeDir,
    tmpDir: os.tmpdir(),
    workspaceDir,
    dataDir,
    uploadDir,
    pidPath: path.join(dataDir, "agy-web.pid"),
    logPath: path.join(dataDir, "agy-web.log"),
    vaultPath: path.join(dataDir, "agy_vault.json"),
    sessionsPath: path.join(dataDir, "agy_chat_sessions.json"),
    authSessionsPath: path.join(dataDir, "agy_auth_sessions.json"),
    settingsPath: path.join(dataDir, "agy_web_settings.json"),
    cronPath: path.join(dataDir, "agy_cron_jobs.json"),
    defaultVncUrl: process.env.AGY_VNC_URL || "",
    agyHome,
    agyTokenPath,
    agySessionMarker,
    agyBin,
    authEnabled,
    password,
    generatedPassword,
    isLoopback
  };
}

module.exports = { createConfig, resolveAgyBin };
