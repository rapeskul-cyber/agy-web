#!/usr/bin/env node
"use strict";

const fs = require("fs");
const { spawn } = require("child_process");
const { createConfig } = require("../src/config");
const { startServer } = require("../src/server");
const { runSetupWizard } = require("../src/setup");

const argv = process.argv.slice(2);
const cfg = createConfig(argv);

function isPidAlive(pid) {
  if (!pid || !Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === "EPERM";
  }
}

function readRunningPid() {
  try {
    const raw = fs.readFileSync(cfg.pidPath, "utf8").trim();
    const pid = parseInt(raw, 10);
    if (isPidAlive(pid)) return pid;
    try { fs.unlinkSync(cfg.pidPath); } catch (e) {}
    return null;
  } catch (e) {
    return null;
  }
}

function stripSubcommand(args) {
  const cmds = new Set(["run", "start", "stop", "restart", "status", "logs", "setup", "help"]);
  return args.length > 0 && cmds.has(args[0]) ? args.slice(1) : args;
}

async function stopDaemon() {
  const pid = readRunningPid();
  if (!pid) {
    console.log("AGY Web sedang mati (tidak ada proses aktif).");
    return false;
  }
  try { process.kill(pid, "SIGTERM"); } catch (e) {}
  const deadline = Date.now() + 3500;
  while (Date.now() < deadline && isPidAlive(pid)) {
    await new Promise(r => setTimeout(r, 150));
  }
  if (isPidAlive(pid)) {
    try { process.kill(pid, "SIGKILL"); } catch (e) {}
  }
  try { fs.unlinkSync(cfg.pidPath); } catch (e) {}
  console.log(`AGY Web dimatikan (PID ${pid}).`);
  return true;
}

async function startDaemon() {
  const existing = readRunningPid();
  const shownHost = cfg.host === "0.0.0.0" ? "127.0.0.1" : cfg.host;
  if (existing) {
    console.log(`AGY Web sudah berjalan (PID ${existing}) di http://${shownHost}:${cfg.port}`);
    return;
  }
  try {
    const chk = await fetch(`http://${shownHost}:${cfg.port}/api/session`);
    if (chk.ok) {
      console.log(`Port ${cfg.port} sudah aktif melayani AGY Web di http://${shownHost}:${cfg.port}`);
      return;
    }
  } catch (e) {}

  const outFd = fs.openSync(cfg.logPath, "a");
  const child = spawn(process.execPath, [__filename, "run", ...stripSubcommand(argv)], {
    cwd: cfg.projectRoot,
    detached: true,
    stdio: ["ignore", outFd, outFd],
    windowsHide: true
  });
  fs.closeSync(outFd);
  child.unref();

  fs.writeFileSync(cfg.pidPath, String(child.pid));

  let ready = false;
  const deadline = Date.now() + 3500;
  while (Date.now() < deadline) {
    if (!isPidAlive(child.pid)) break;
    try {
      const r = await fetch(`http://${shownHost}:${cfg.port}/api/session`);
      if (r.ok) { ready = true; break; }
    } catch (e) {}
    await new Promise(r => setTimeout(r, 200));
  }

  if (ready) {
    console.log(`AGY Web aktif (PID ${child.pid}) -> http://${shownHost}:${cfg.port}`);
    console.log(`Log: ${cfg.logPath}`);
  } else if (isPidAlive(child.pid)) {
    console.log(`AGY Web dimulai (PID ${child.pid}) -> http://${shownHost}:${cfg.port}`);
  } else {
    try { fs.unlinkSync(cfg.pidPath); } catch (e) {}
    console.error(`Gagal menjalankan AGY Web. Cek log: ${cfg.logPath}`);
    process.exit(1);
  }
}

async function showStatus() {
  const pid = readRunningPid();
  const shownHost = cfg.host === "0.0.0.0" ? "127.0.0.1" : cfg.host;
  let httpOk = false;
  try {
    const r = await fetch(`http://${shownHost}:${cfg.port}/api/session`);
    httpOk = r.ok;
  } catch (e) {}

  if (pid || httpOk) {
    console.log(`Status : AKTIF${pid ? ` (PID ${pid})` : ""}`);
    console.log(`URL    : http://${shownHost}:${cfg.port}`);
    console.log(`Log    : ${cfg.logPath}`);
  } else {
    console.log("Status : MATI");
    console.log("Jalankan: agy-web start");
  }
}

function showLogs() {
  if (!fs.existsSync(cfg.logPath)) {
    console.log("Belum ada log:", cfg.logPath);
    return;
  }
  const lines = fs.readFileSync(cfg.logPath, "utf8").split(/\r?\n/);
  console.log(lines.slice(-40).join("\n"));
}

function runForeground(targetCfg) {
  const srv = startServer(targetCfg);
  try { fs.writeFileSync(targetCfg.pidPath, String(process.pid)); } catch (e) {}
  const cleanup = () => {
    try {
      const cur = fs.readFileSync(targetCfg.pidPath, "utf8").trim();
      if (cur === String(process.pid)) fs.unlinkSync(targetCfg.pidPath);
    } catch (e) {}
    try { srv.close(); } catch (e) {}
    process.exit(0);
  };
  process.on("SIGINT", cleanup);
  process.on("SIGTERM", cleanup);
}

if (cfg.help) {
  console.log(`
AGY Web - Open-source Web UI for Google Antigravity CLI (agy)

Usage:
  agy-web [command] [options]

Commands:
  run                     Run server in foreground (default)
  start                   Start server in background (daemon)
  stop                    Stop background server
  restart                 Restart background server
  status                  Check server running status
  logs                    Show recent server logs
  setup                   Interactive quick setup wizard (saves .env)
  help                    Show this help message

Options:
  -p, --port <port>       HTTP port (default: 8095 or PORT env)
  -H, --host <host>       Bind address (default: 127.0.0.1 or HOST env)
  -d, --dir <path>        Default workspace directory (default: cwd)
      --password <pass>   Enable login screen with this password
      --no-auth           Disable login gate (use only on trusted localhost/Tailscale)
      --data-dir <path>   Directory to store sessions, vault, and uploads
      --agy-bin <path>    Path to official agy CLI binary
  -h, --help              Show this help message
`);
  process.exit(0);
}

(async () => {
  if (cfg.command === "start") return startDaemon();
  if (cfg.command === "stop") return stopDaemon();
  if (cfg.command === "restart") {
    await stopDaemon();
    return startDaemon();
  }
  if (cfg.command === "status") return showStatus();
  if (cfg.command === "logs") return showLogs();
  if (cfg.command === "setup") {
    const res = await runSetupWizard(cfg);
    if (!res) return;
    const nextCfg = createConfig([
      "--host", res.host,
      "--port", String(res.port),
      "--dir", res.workspaceDir,
      ...(res.password ? ["--password", res.password] : [])
    ]);
    return runForeground(nextCfg);
  }
  runForeground(cfg);
})().catch((err) => {
  console.error("Error:", err.message);
  process.exit(1);
});
