#!/usr/bin/env node
"use strict";

const fs = require("fs");
const path = require("path");
const { spawn, execFileSync } = require("child_process");
const { createConfig } = require("../src/config");
const { startServer } = require("../src/server");
const { runSetupWizard, box, C } = require("../src/setup");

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

function findStrayDaemonPids() {
  if (process.platform === "win32") return [];
  try {
    const out = execFileSync("ps", ["-eo", "pid=,args="], { encoding: "utf8" });
    const selfBin = path.resolve(__filename);
    const pids = [];
    for (const line of out.split(/\r?\n/)) {
      const m = line.trim().match(/^(\d+)\s+(.+)$/);
      if (!m) continue;
      const pid = parseInt(m[1], 10);
      const args = m[2];
      if (!pid || pid === process.pid) continue;
      if (args.includes(selfBin) && /\srun(\s|$)/.test(args)) {
        pids.push(pid);
      }
    }
    return pids;
  } catch (e) {
    return [];
  }
}

async function isPortResponsive(targetCfg) {
  const shownHost = targetCfg.host === "0.0.0.0" ? "127.0.0.1" : targetCfg.host;
  try {
    const r = await fetch(`http://${shownHost}:${targetCfg.port}/api/session`);
    return r.ok || r.status === 401;
  } catch (e) {
    return false;
  }
}

async function killPidCleanly(pid) {
  try { process.kill(pid, "SIGTERM"); } catch (e) {}
  const deadline = Date.now() + 3500;
  while (Date.now() < deadline && isPidAlive(pid)) {
    await new Promise(r => setTimeout(r, 150));
  }
  if (isPidAlive(pid)) {
    try { process.kill(pid, "SIGKILL"); } catch (e) {}
  }
}

async function stopDaemon() {
  const pid = readRunningPid();
  let stopped = [];
  if (pid) {
    await killPidCleanly(pid);
    try { fs.unlinkSync(cfg.pidPath); } catch (e) {}
    stopped.push(pid);
  }
  if (await isPortResponsive(cfg)) {
    const strays = findStrayDaemonPids();
    for (const spid of strays) {
      if (stopped.includes(spid)) continue;
      await killPidCleanly(spid);
      stopped.push(spid);
    }
    try { fs.unlinkSync(cfg.pidPath); } catch (e) {}
  }
  if (stopped.length === 0) {
    console.log("AGY Web sedang mati (tidak ada proses aktif).");
    return false;
  }
  console.log(`AGY Web dimatikan (PID ${stopped.join(", ")}).`);
  return true;
}

async function startDaemon(targetCfg = cfg) {
  const existing = readRunningPid();
  const shownHost = targetCfg.host === "0.0.0.0" ? "127.0.0.1" : targetCfg.host;
  if (existing) {
    console.log(`AGY Web sudah berjalan (PID ${existing}) di http://${shownHost}:${targetCfg.port}`);
    return;
  }
  try {
    const chk = await fetch(`http://${shownHost}:${targetCfg.port}/api/session`);
    if (chk.ok) {
      console.log(`Port ${targetCfg.port} sudah aktif melayani AGY Web di http://${shownHost}:${targetCfg.port}`);
      return;
    }
  } catch (e) {}

  const outFd = fs.openSync(targetCfg.logPath, "a");
  const child = spawn(process.execPath, [__filename, "run", ...stripSubcommand(argv)], {
    cwd: targetCfg.projectRoot,
    detached: true,
    stdio: ["ignore", outFd, outFd],
    windowsHide: true
  });
  fs.closeSync(outFd);
  child.unref();

  fs.writeFileSync(targetCfg.pidPath, String(child.pid));

  let ready = false;
  const deadline = Date.now() + 3500;
  while (Date.now() < deadline) {
    if (!isPidAlive(child.pid)) break;
    try {
      const r = await fetch(`http://${shownHost}:${targetCfg.port}/api/session`);
      if (r.ok) { ready = true; break; }
    } catch (e) {}
    await new Promise(r => setTimeout(r, 200));
  }

  if (ready) {
    console.log(`AGY Web aktif (PID ${child.pid}) -> http://${shownHost}:${targetCfg.port}`);
    console.log(`Log: ${targetCfg.logPath}`);
  } else if (isPidAlive(child.pid)) {
    console.log(`AGY Web dimulai (PID ${child.pid}) -> http://${shownHost}:${targetCfg.port}`);
  } else {
    try { fs.unlinkSync(targetCfg.pidPath); } catch (e) {}
    console.error(`Gagal menjalankan AGY Web. Cek log: ${targetCfg.logPath}`);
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

  box("AGY Web Status", `Node ${process.version} · ${process.platform}`);
  if (pid || httpOk) {
    console.log(`  Status : ${C.green}● AKTIF${C.reset}${pid ? ` (PID ${pid})` : ""}`);
    console.log(`  URL    : ${C.cyan}http://${shownHost}:${cfg.port}${C.reset}`);
    console.log(`  Log    : ${cfg.logPath}\n`);
  } else {
    console.log(`  Status : ${C.red}○ MATI${C.reset}`);
    console.log(`  Start  : ${C.cyan}agy-web start${C.reset}\n`);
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
    try { srv.stopAllStreams?.(); } catch (e) {}
    try { srv.closeAllConnections?.(); } catch (e) {}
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
    if (res.mode === "background") {
      return startDaemon(nextCfg);
    }
    return runForeground(nextCfg);
  }
  runForeground(cfg);
})().catch((err) => {
  console.error("Error:", err.message);
  process.exit(1);
});
