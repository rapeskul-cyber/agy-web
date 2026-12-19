"use strict";

const fs = require("fs");
const path = require("path");
const os = require("os");
const net = require("net");
const tls = require("tls");
const http = require("http");
const https = require("https");
const crypto = require("crypto");
const { spawn, spawnSync, execFileSync } = require("child_process");

const IS_TERMUX = Boolean(
  process.env.TERMUX_VERSION ||
  (process.env.PREFIX && process.env.PREFIX.includes("com.termux"))
);

const KASMVNC_WWW_DIRS = [
  "/usr/share/kasmvnc/www",
  "/usr/local/share/kasmvnc/www",
  "/opt/kasmvnc/www"
];

const NOVNC_CANDIDATE_DIRS = [
  "/usr/share/novnc",
  "/usr/share/webapps/novnc",
  "/opt/novnc",
  process.env.PREFIX ? path.join(process.env.PREFIX, "share", "novnc") : "",
  path.join(os.homedir(), "noVNC"),
  path.join(os.homedir(), "novnc")
].filter(Boolean);

const STATIC_MIME = {
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".wav": "audio/wav",
  ".mp3": "audio/mpeg",
  ".ogg": "audio/ogg",
  ".oga": "audio/ogg",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf"
};

const WS_MAGIC = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const kasmProbeCache = new Map();

function escHtml(str) {
  return String(str || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function isExecutableFile(filePath) {
  try {
    fs.accessSync(filePath, fs.constants.X_OK);
    return fs.statSync(filePath).isFile();
  } catch (e) {
    return false;
  }
}

function findBin(names) {
  const fallbackDirs = [
    process.env.PREFIX ? path.join(process.env.PREFIX, "bin") : "",
    "/usr/local/bin",
    "/usr/bin",
    "/bin"
  ].filter(Boolean);

  for (const name of names) {
    try {
      const out = execFileSync("which", [name], {
        encoding: "utf8",
        timeout: 1200,
        stdio: ["ignore", "pipe", "ignore"]
      }).trim();
      if (out) {
        const p = out.split(/\r?\n/)[0].trim();
        if (p) return p;
      }
    } catch (e) {}
    for (const dir of fallbackDirs) {
      const candidate = path.join(dir, name);
      if (isExecutableFile(candidate)) return candidate;
    }
  }
  return "";
}

function isKasmVncBinary(binPath) {
  if (!binPath) return false;
  if (kasmProbeCache.has(binPath)) return kasmProbeCache.get(binPath);
  let ok = false;
  try {
    const r = spawnSync(binPath, ["-version"], {
      encoding: "utf8",
      timeout: 1500,
      stdio: ["ignore", "pipe", "pipe"]
    });
    const combined = `${r.stdout || ""}\n${r.stderr || ""}`;
    ok = /kasmvnc/i.test(combined);
  } catch (e) {
    const combined = `${e.stdout || ""}\n${e.stderr || ""}\n${e.message || ""}`;
    ok = /kasmvnc/i.test(combined);
  }
  kasmProbeCache.set(binPath, ok);
  return ok;
}

function findKasmWwwDir() {
  for (const dir of KASMVNC_WWW_DIRS) {
    try {
      if (fs.existsSync(path.join(dir, "vnc.html")) || fs.existsSync(path.join(dir, "index.html"))) {
        return dir;
      }
    } catch (e) {}
  }
  return "";
}

function findNovncDir() {
  for (const dir of NOVNC_CANDIDATE_DIRS) {
    try {
      if (fs.existsSync(path.join(dir, "vnc.html")) || fs.existsSync(path.join(dir, "vnc_lite.html"))) {
        return dir;
      }
    } catch (e) {}
  }
  return "";
}

function isSameOriginUpgrade(req) {
  const origin = req.headers.origin;
  if (!origin) return true;
  try {
    const originHost = new URL(origin).host.toLowerCase();
    const reqHost = String(req.headers.host || "").trim().toLowerCase();
    const fwdHost = String(req.headers["x-forwarded-host"] || "").split(",")[0].trim().toLowerCase();
    if (!originHost) return false;
    return originHost === reqHost || (Boolean(fwdHost) && originHost === fwdHost);
  } catch (e) {
    return false;
  }
}

function probeHttpPort(port, useTls, timeoutMs = 240) {
  return new Promise((resolve) => {
    let settled = false;
    let buf = "";
    const finish = (ok, status = 0, engine = "") => {
      if (settled) return;
      settled = true;
      resolve({ ok, status, engine });
    };
    const sock = useTls
      ? tls.connect({ host: "127.0.0.1", port, rejectUnauthorized: false })
      : net.connect({ host: "127.0.0.1", port });
    sock.setTimeout(timeoutMs);
    const parseAndFinish = () => {
      const m = buf.match(/^HTTP\/\d\.\d\s+(\d{3})/i);
      if (!m) return finish(false);
      const status = Number(m[1]);
      const srvMatch = buf.match(/^server:\s*([^\r\n]+)/im);
      const srv = srvMatch ? srvMatch[1].trim() : "";
      const isKasm = /kasmvnc/i.test(srv);
      const isKnownVnc = isKasm || /websockify|novnc/i.test(srv);
      const okStatus = [200, 301, 302, 303, 307, 308, 401].includes(status);
      if (okStatus || isKnownVnc) {
        return finish(true, status, isKasm ? "KasmVNC" : "WebVNC");
      }
      return finish(false, status, "");
    };
    sock.on("connect", () => {
      try {
        sock.write(`GET / HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: close\r\n\r\n`);
      } catch (e) {
        finish(false);
      }
    });
    sock.on("data", (chunk) => {
      buf += chunk.toString("latin1");
      if (buf.includes("\r\n\r\n") || buf.length >= 2048) {
        try { sock.destroy(); } catch (e) {}
        parseAndFinish();
      }
    });
    sock.on("end", () => parseAndFinish());
    sock.on("timeout", () => { try { sock.destroy(); } catch (e) {} parseAndFinish(); });
    sock.on("error", () => finish(false));
    sock.on("close", () => { if (!settled) parseAndFinish(); });
  });
}

function probeRfbPort(port, timeoutMs = 220) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (ok, banner = "") => {
      if (settled) return;
      settled = true;
      resolve({ ok, banner });
    };
    const sock = net.connect({ host: "127.0.0.1", port });
    sock.setTimeout(timeoutMs);
    sock.on("data", (chunk) => {
      const banner = chunk.toString("ascii", 0, 16).trim();
      try { sock.destroy(); } catch (e) {}
      finish(banner.startsWith("RFB "), banner);
    });
    sock.on("connect", () => {
      setTimeout(() => {
        if (!settled) {
          try { sock.destroy(); } catch (e) {}
          finish(false);
        }
      }, timeoutMs);
    });
    sock.on("timeout", () => { try { sock.destroy(); } catch (e) {} finish(false); });
    sock.on("error", () => finish(false));
  });
}

function canBindPort(port) {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.unref();
    srv.once("error", () => resolve(false));
    srv.listen(port, "127.0.0.1", () => {
      srv.close(() => resolve(true));
    });
  });
}

async function findFreeTcpPort(preferredPorts = [6080, 6081, 6901, 6902, 6903, 6904, 6905, 6910, 6911, 6912]) {
  for (const p of preferredPorts) {
    if (await canBindPort(p)) return p;
  }
  return await new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      srv.close(() => resolve(addr.port));
    });
  });
}

function findFreeDisplay() {
  const tmpRoots = Array.from(new Set([os.tmpdir(), "/tmp"].filter(Boolean)));
  for (let d = 1; d <= 15; d++) {
    const busy = tmpRoots.some((root) => {
      const sock = path.join(root, ".X11-unix", `X${d}`);
      const lock = path.join(root, `.X${d}-lock`);
      return fs.existsSync(sock) || fs.existsSync(lock);
    });
    if (!busy) {
      return { displayNum: d, display: `:${d}`, port: 5900 + d };
    }
  }
  return { displayNum: 1, display: ":1", port: 5901 };
}

function cleanupDisplayFiles(display) {
  const m = String(display || "").match(/^:(\d+)$/);
  if (!m) return;
  const num = m[1];
  const tmpRoots = Array.from(new Set([os.tmpdir(), "/tmp"].filter(Boolean)));
  for (const root of tmpRoots) {
    for (const p of [path.join(root, `.X${num}-lock`), path.join(root, ".X11-unix", `X${num}`)]) {
      try { if (fs.existsSync(p)) fs.unlinkSync(p); } catch (e) {}
    }
  }
}

function pickDesktopSessionCmd() {
  if (findBin(["startxfce4"])) return "startxfce4";
  if (findBin(["xfce4-session"])) return "xfce4-session";
  if (findBin(["openbox-session"])) return "openbox-session";
  if (findBin(["fluxbox"])) return "fluxbox";
  if (findBin(["icewm-session"])) return "icewm-session";
  if (findBin(["lxsession"])) return "lxsession";
  if (findBin(["xterm"])) return "xterm";
  return "";
}

function readLogTail(logPath, maxLines = 6) {
  try {
    if (!fs.existsSync(logPath)) return "";
    const txt = fs.readFileSync(logPath, "utf8");
    const lines = txt.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
    return lines.slice(-maxLines).join(" | ").slice(0, 320);
  } catch (e) {
    return "";
  }
}

function createVncManager(cfg) {
  const pidPath = path.join(cfg.dataDir, "agy_vnc.json");
  const managed = {
    xvncProc: null,
    x11vncProc: null,
    sessionProc: null,
    display: "",
    rfbPort: 0,
    webPort: 0,
    protocol: "",
    engine: "",
    startedAt: 0,
    lastError: ""
  };

  function writeManagedState() {
    try {
      fs.writeFileSync(pidPath, JSON.stringify({
        xvncPid: managed.xvncProc?.pid || 0,
        sessionPid: managed.sessionProc?.pid || 0,
        x11vncPid: managed.x11vncProc?.pid || 0,
        display: managed.display,
        rfbPort: managed.rfbPort,
        webPort: managed.webPort,
        protocol: managed.protocol,
        engine: managed.engine
      }));
    } catch (e) {}
  }

  function readManagedState() {
    try {
      if (fs.existsSync(pidPath)) return JSON.parse(fs.readFileSync(pidPath, "utf8"));
    } catch (e) {}
    return null;
  }

  function isPidAlive(pid) {
    if (!pid || pid <= 0) return false;
    try { process.kill(pid, 0); return true; } catch (e) { return false; }
  }

  function getCapabilities() {
    const xvncBin = findBin(["Xvnc"]);
    const kasmXvnc = (xvncBin && isKasmVncBinary(xvncBin)) ? xvncBin : "";
    const kasmWwwDir = findKasmWwwDir();
    const xtigervncBin = findBin(["Xtigervnc"]) || (xvncBin && !kasmXvnc ? xvncBin : "");
    return {
      kasmXvnc,
      kasmWwwDir,
      kasmReady: Boolean(kasmXvnc && kasmWwwDir),
      kasmvncserver: findBin(["kasmvncserver"]),
      novncDir: findNovncDir(),
      xtigervnc: xtigervncBin,
      tigervncserver: findBin(["tigervncserver", "vncserver"]),
      xvfb: findBin(["Xvfb"]),
      x11vnc: findBin(["x11vnc"]),
      sessionCmd: pickDesktopSessionCmd()
    };
  }

  let backendCache = { ts: 0, val: null, inflight: null, inflightToken: null };
  function invalidateProbeCache() {
    backendCache.ts = 0;
    backendCache.val = null;
  }

  async function probeBackend(force = false) {
    if (!force && backendCache.val && Date.now() - backendCache.ts < (backendCache.val.running ? 4000 : 600)) {
      return backendCache.val;
    }
    if (!force && backendCache.inflight) return backendCache.inflight;

    const token = {};
    backendCache.inflightToken = token;
    const p = (async () => {
      try {
        if (managed.xvncProc && managed.xvncProc.exitCode === null && managed.webPort) {
          const v = {
            running: true,
            kind: "web",
            protocol: managed.protocol || "http",
            host: "127.0.0.1",
            port: managed.webPort,
            engine: managed.engine || "KasmVNC"
          };
          backendCache.ts = Date.now();
          backendCache.val = v;
          return v;
        }

        const saved = readManagedState();
        const webCandidates = [managed.webPort, saved?.webPort, 6080, 6081, 6901, 5800, 5801].filter(Boolean);
        const seenWeb = new Set();
        for (const port of webCandidates) {
          if (seenWeb.has(port)) continue;
          seenWeb.add(port);
          const isManagedPort = port === managed.webPort || port === saved?.webPort;
          const protoOrder = (isManagedPort && saved?.protocol !== "https")
            ? [false, true]
            : [true, false];
          for (const useTls of protoOrder) {
            const res = await probeHttpPort(port, useTls);
            if (res.ok) {
              const v = {
                running: true,
                kind: "web",
                protocol: useTls ? "https" : "http",
                host: "127.0.0.1",
                port,
                engine: res.engine || (isManagedPort ? (saved?.engine || "KasmVNC") : "WebVNC")
              };
              backendCache.ts = Date.now();
              backendCache.val = v;
              return v;
            }
          }
        }

        if (managed.xvncProc && managed.xvncProc.exitCode === null && managed.rfbPort) {
          const v = {
            running: true,
            kind: "rfb",
            protocol: "rfb",
            host: "127.0.0.1",
            port: managed.rfbPort,
            engine: managed.engine || "Xtigervnc",
            banner: "RFB 003.008"
          };
          backendCache.ts = Date.now();
          backendCache.val = v;
          return v;
        }

        const rfbCandidates = [managed.rfbPort, saved?.rfbPort, 5901, 5900, 5902].filter(Boolean);
        const seenRfb = new Set();
        for (const port of rfbCandidates) {
          if (seenRfb.has(port)) continue;
          seenRfb.add(port);
          const res = await probeRfbPort(port);
          if (res.ok) {
            const v = {
              running: true,
              kind: "rfb",
              protocol: "rfb",
              host: "127.0.0.1",
              port,
              engine: saved?.engine || "Xtigervnc",
              banner: res.banner
            };
            backendCache.ts = Date.now();
            backendCache.val = v;
            return v;
          }
        }

        const none = { running: false, kind: "none", protocol: "", host: "", port: 0, engine: "" };
        backendCache.ts = Date.now();
        backendCache.val = none;
        return none;
      } finally {
        if (backendCache.inflightToken === token) {
          backendCache.inflightToken = null;
          backendCache.inflight = null;
        }
      }
    })();

    if (backendCache.inflightToken === token) {
      backendCache.inflight = p;
    }
    return p;
  }

  async function getStatus() {
    const caps = getCapabilities();
    const backend = (await probeBackend()) || { running: false, kind: "none", protocol: "", host: "", port: 0, engine: "" };
    const saved = readManagedState();
    const liveManaged = Boolean((managed.xvncProc && managed.xvncProc.exitCode === null) || (saved && isPidAlive(saved.xvncPid)));
    return {
      ok: true,
      running: backend.running,
      engine: backend.running ? (backend.engine || managed.engine || saved?.engine || "") : "",
      backend,
      managedByAgy: liveManaged,
      display: managed.display || saved?.display || "",
      lastError: managed.lastError || "",
      installed: {
        kasmvnc: caps.kasmReady,
        kasmServer: Boolean(caps.kasmXvnc || caps.kasmvncserver),
        kasmWww: Boolean(caps.kasmWwwDir),
        novnc: Boolean(caps.novncDir),
        xtigervnc: Boolean(caps.xtigervnc),
        xvfbX11vnc: Boolean(caps.xvfb && caps.x11vnc),
        desktop: caps.sessionCmd || ""
      }
    };
  }

  async function waitForHttp(port, useTls, timeoutMs = 6500, procRef = null) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (procRef && procRef.exitCode !== null) return false;
      const p = await probeHttpPort(port, useTls, 220);
      if (p.ok) return true;
      await new Promise(r => setTimeout(r, 180));
    }
    return false;
  }

  async function waitForRfb(port, timeoutMs = 5000, procRef = null) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (procRef && procRef.exitCode !== null) return false;
      const p = await probeRfbPort(port, 180);
      if (p.ok) return true;
      await new Promise(r => setTimeout(r, 150));
    }
    return false;
  }

  function spawnDesktopSession(display, sessionCmd, logFd, keepAlive = false) {
    if (!sessionCmd) return null;
    const runtimeDir = path.join(os.tmpdir(), `agy-vnc-runtime-${process.getuid ? process.getuid() : "user"}`);
    try { fs.mkdirSync(runtimeDir, { recursive: true, mode: 0o700 }); } catch (e) {}
    const env = { ...process.env, DISPLAY: display, XDG_RUNTIME_DIR: runtimeDir };
    delete env.SESSION_MANAGER;
    delete env.DBUS_SESSION_BUS_ADDRESS;
    if (!env.HOME) env.HOME = os.homedir() || "/root";
    const dbusRun = findBin(["dbus-run-session"]);
    const wrappedCmd = keepAlive ? `${sessionCmd}; while true; do sleep 3600; done` : sessionCmd;
    const cmd = dbusRun || "sh";
    const args = dbusRun ? ["--", "sh", "-c", wrappedCmd] : ["-c", wrappedCmd];
    const ch = spawn(cmd, args, { detached: true, stdio: ["ignore", logFd, logFd], env });
    ch.unref();
    return ch;
  }

  async function startManaged(opts = {}) {
    invalidateProbeCache();
    const existing = await probeBackend(true);
    if (existing.running) {
      return { ok: true, alreadyRunning: true, ...(await getStatus()) };
    }
    if (process.platform === "win32") {
      return { ok: false, error: "Built-in headless VNC hanya mendukung host Linux/macOS X11; di Windows gunakan TightVNC atau KasmVNC eksternal dan isi URL VNC di Pengaturan." };
    }

    const caps = getCapabilities();
    const logPath = path.join(cfg.dataDir, "agy_vnc.log");
    const logFd = fs.openSync(logPath, "a");
    const free = findFreeDisplay();
    const geom = /^\d{3,4}x\d{3,4}$/.test(String(opts.geometry || "")) ? String(opts.geometry) : "1280x720";
    managed.lastError = "";

    try {
      // Priority 1: KasmVNC (built-in HTML5/WebSocket UI, WebP/QOI adaptive compression, no separate noVNC/websockify needed)
      if (caps.kasmReady) {
        const wsPort = await findFreeTcpPort();
        const xvnc = spawn(caps.kasmXvnc, [
          free.display,
          "-desktop", "AGY-Desktop",
          "-interface", "127.0.0.1",
          "-websocketPort", String(wsPort),
          "-rfbport", "-1",
          "-sslOnly", "0",
          "-DisableBasicAuth", "1",
          "-SecurityTypes", "None",
          "-BlacklistThreshold", "0",
          "-AlwaysShared",
          "-noreset",
          "-AcceptSetDesktopSize", "0",
          "-CompareFB", "2",
          "-FrameRate", "60",
          "-DynamicQualityMin", "7",
          "-DynamicQualityMax", "9",
          "-TreatLossless", "10",
          "-httpd", caps.kasmWwwDir,
          "-geometry", geom,
          "-depth", "24"
        ], { detached: true, stdio: ["ignore", logFd, logFd] });
        xvnc.unref();
        managed.xvncProc = xvnc;
        managed.display = free.display;
        managed.rfbPort = 0;
        managed.webPort = wsPort;
        managed.protocol = "http";
        managed.engine = "KasmVNC";
        managed.startedAt = Date.now();
        xvnc.on("exit", (code) => {
          if (managed.xvncProc === xvnc) {
            managed.xvncProc = null;
            if (code) managed.lastError = `KasmVNC keluar (code ${code})`;
          }
        });

        const ready = await waitForHttp(wsPort, false, 7000, xvnc);
        if (!ready) {
          const tail = readLogTail(logPath);
          throw new Error(`KasmVNC gagal membuka WebSocket port ${wsPort}.${tail ? ` Log: ${tail}` : ""}`);
        }
        managed.sessionProc = spawnDesktopSession(free.display, caps.sessionCmd, logFd, true);
        writeManagedState();
        invalidateProbeCache();
        try { fs.closeSync(logFd); } catch (e) {}
        return { ok: true, ...(await getStatus()) };
      }

      if (!caps.novncDir) {
        try { fs.closeSync(logFd); } catch (e) {}
        return {
          ok: false,
          error: IS_TERMUX
            ? "Paket noVNC belum terpasang. Jalankan di Termux: git clone --depth 1 https://github.com/novnc/noVNC.git ~/noVNC"
            : "KasmVNC (atau noVNC + TigerVNC) belum terpasang. Install KasmVNC (.deb dari github.com/kasmtech/KasmVNC/releases) atau fallback: sudo apt update && sudo apt install -y tigervnc-standalone-server novnc xfce4 dbus-x11"
        };
      }

      // Priority 2: TigerVNC (Xtigervnc / Termux Xvnc) + noVNC
      if (caps.xtigervnc) {
        const xvnc = spawn(caps.xtigervnc, [
          free.display,
          "-desktop", "AGY-Desktop",
          "-localhost",
          "-SecurityTypes", "None",
          "-UseBlacklist=0",
          "-AlwaysShared",
          "-rfbport", String(free.port),
          "-geometry", geom,
          "-depth", "24"
        ], { detached: true, stdio: ["ignore", logFd, logFd] });
        xvnc.unref();
        managed.xvncProc = xvnc;
        managed.display = free.display;
        managed.rfbPort = free.port;
        managed.webPort = 0;
        managed.protocol = "rfb";
        managed.engine = "Xtigervnc";
        managed.startedAt = Date.now();
        xvnc.on("exit", (code) => {
          if (managed.xvncProc === xvnc) {
            managed.xvncProc = null;
            if (code) managed.lastError = `Xtigervnc keluar (code ${code})`;
          }
        });

        const ready = await waitForRfb(free.port, 5000, xvnc);
        if (!ready) {
          const tail = readLogTail(logPath);
          throw new Error(`Xtigervnc gagal membuka port RFB.${tail ? ` Log: ${tail}` : ""}`);
        }
        managed.sessionProc = spawnDesktopSession(free.display, caps.sessionCmd, logFd, false);
        writeManagedState();
        invalidateProbeCache();
        try { fs.closeSync(logFd); } catch (e) {}
        return { ok: true, ...(await getStatus()) };
      }

      // Priority 3: Xvfb + x11vnc + noVNC
      if (caps.xvfb && caps.x11vnc) {
        const xvfb = spawn(caps.xvfb, [free.display, "-screen", "0", `${geom}x24`], {
          detached: true, stdio: ["ignore", logFd, logFd]
        });
        xvfb.unref();
        managed.xvncProc = xvfb;
        managed.display = free.display;
        managed.rfbPort = free.port;
        managed.webPort = 0;
        managed.protocol = "rfb";
        managed.engine = "Xvfb+x11vnc";
        managed.startedAt = Date.now();
        await new Promise(r => setTimeout(r, 700));
        managed.sessionProc = spawnDesktopSession(free.display, caps.sessionCmd, logFd, false);
        const x11vnc = spawn(caps.x11vnc, [
          "-display", free.display,
          "-localhost",
          "-rfbport", String(free.port),
          "-nopw",
          "-forever",
          "-shared"
        ], { detached: true, stdio: ["ignore", logFd, logFd] });
        x11vnc.unref();
        managed.x11vncProc = x11vnc;
        const ready = await waitForRfb(free.port, 5000, x11vnc);
        try { fs.closeSync(logFd); } catch (e) {}
        if (!ready) throw new Error("x11vnc gagal membuka port RFB tepat waktu.");
        writeManagedState();
        return { ok: true, ...(await getStatus()) };
      }

      try { fs.closeSync(logFd); } catch (e) {}
      return {
        ok: false,
        error: IS_TERMUX
          ? "Tidak ada VNC server terpasang (Xvnc / Xtigervnc). Jalankan di Termux: pkg install -y x11-repo && pkg install -y tigervnc xfce4"
          : "Tidak ada VNC server terpasang (KasmVNC / Xtigervnc / Xvfb+x11vnc). Install KasmVNC atau: sudo apt update && sudo apt install -y tigervnc-standalone-server novnc xfce4 dbus-x11"
      };
    } catch (e) {
      try { fs.closeSync(logFd); } catch (e) {}
      managed.lastError = e.message || String(e);
      stopManaged();
      return { ok: false, error: managed.lastError };
    }
  }

  function killPidOrGroup(pid, sig = "SIGTERM") {
    if (!pid || pid <= 0) return;
    try { process.kill(-pid, sig); } catch (e) {
      try { process.kill(pid, sig); } catch (e2) {}
    }
  }

  function stopManaged() {
    invalidateProbeCache();
    const saved = readManagedState();
    const pids = [
      managed.x11vncProc?.pid || saved?.x11vncPid || 0,
      managed.sessionProc?.pid || saved?.sessionPid || 0,
      managed.xvncProc?.pid || saved?.xvncPid || 0
    ].filter((p, i, arr) => p > 0 && arr.indexOf(p) === i);
    const oldDisplay = managed.display || saved?.display || "";

    for (const pid of pids) killPidOrGroup(pid, "SIGTERM");

    if (pids.length || oldDisplay) {
      const t = setTimeout(() => {
        for (const pid of pids) {
          if (isPidAlive(pid)) killPidOrGroup(pid, "SIGKILL");
        }
        const anyAlive = pids.some(p => isPidAlive(p));
        if (!anyAlive && oldDisplay && managed.display !== oldDisplay) {
          cleanupDisplayFiles(oldDisplay);
        }
      }, 1200);
      t.unref?.();
    }

    managed.x11vncProc = null;
    managed.sessionProc = null;
    managed.xvncProc = null;
    managed.display = "";
    managed.rfbPort = 0;
    managed.webPort = 0;
    managed.protocol = "";
    managed.engine = "";
    try { if (fs.existsSync(pidPath)) fs.unlinkSync(pidPath); } catch (e) {}
    return { ok: true };
  }

  function renderLauncherHtml(status) {
    const inst = status.installed || {};
    const canAutoStart = Boolean(inst.kasmvnc || (inst.novnc && (inst.xtigervnc || inst.xvfbX11vnc)));
    let installHint = "";
    if (IS_TERMUX) {
      const pkgItems = [];
      if (!inst.xtigervnc && !inst.xvfbX11vnc) pkgItems.push("tigervnc");
      if (!inst.desktop) pkgItems.push("xfce4");
      const parts = [];
      if (pkgItems.length) parts.push(`pkg install -y x11-repo && pkg install -y ${pkgItems.join(" ")}`);
      if (!inst.novnc) parts.push("git clone --depth 1 https://github.com/novnc/noVNC.git ~/noVNC");
      installHint = parts.join(" && ");
    } else if (!inst.kasmvnc) {
      const missingItems = [];
      if (!inst.novnc) missingItems.push("novnc");
      if (!inst.xtigervnc && !inst.xvfbX11vnc) missingItems.push("tigervnc-standalone-server");
      if (!inst.desktop) missingItems.push("xfce4 dbus-x11");
      if (missingItems.length) {
        installHint = `Install KasmVNC (.deb dari github.com/kasmtech/KasmVNC/releases) atau fallback: sudo apt update && sudo apt install -y ${missingItems.join(" ")}`;
      }
    }

    const engineLabel = inst.kasmvnc
      ? "KasmVNC"
      : inst.xtigervnc
        ? "Xtigervnc"
        : inst.xvfbX11vnc
          ? "Xvfb+x11vnc"
          : "Belum";
    const webUiLabel = inst.kasmvnc
      ? "KasmVNC Web"
      : inst.novnc
        ? "noVNC"
        : "Belum";

    return `<!DOCTYPE html>
<html lang="id">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>AGY Web · Desktop VNC</title>
  <style>
    * { box-sizing: border-box; }
    body {
      margin: 0; font-family: system-ui, -apple-system, sans-serif;
      background: #f8f9fa; color: #111827; min-height: 100vh;
      display: flex; align-items: center; justify-content: center; padding: 20px;
    }
    .card {
      width: 100%; max-width: 480px; background: #ffffff;
      border: 1px solid #e5e7eb; border-radius: 20px; padding: 24px;
      box-shadow: 0 4px 18px rgba(17, 24, 39, 0.06);
    }
    h1 { margin: 0 0 6px; font-size: 18px; }
    p { margin: 0 0 16px; color: #6b7280; font-size: 13px; line-height: 1.5; }
    .chips { display: flex; flex-wrap: wrap; gap: 6px; margin-bottom: 16px; }
    .chip {
      font-size: 11px; padding: 4px 10px; border-radius: 999px;
      border: 1px solid #e5e7eb; background: #f3f4f6; color: #374151;
    }
    .chip.ok { background: #ecfdf5; border-color: #a7f3d0; color: #065f46; }
    .btn {
      width: 100%; border: 0; border-radius: 999px; padding: 11px 16px;
      font-size: 13px; font-weight: 600; cursor: pointer;
      background: #111827; color: #ffffff;
    }
    .btn:disabled { opacity: 0.6; cursor: wait; }
    .cmd {
      margin-top: 12px; padding: 10px 12px; border-radius: 12px;
      background: #f3f4f6; border: 1px solid #e5e7eb;
      font-family: ui-monospace, monospace; font-size: 11.5px; word-break: break-word;
    }
    .err {
      margin-top: 12px; padding: 10px 12px; border-radius: 12px;
      background: #fef2f2; color: #b91c1c; font-size: 12px; display: none;
      word-break: break-word;
    }
  </style>
</head>
<body>
  <div class="card">
    <h1>Desktop VNC Built-in</h1>
    <p>Berjalan langsung di domain AGY Web ini (<code style="font-size:12px">/vnc/</code>) dengan prioritas <strong>KasmVNC</strong> (WebP/QOI &amp; WebSocket bawaan) serta fallback TigerVNC + noVNC.</p>
    <div class="chips">
      <span class="chip ${inst.kasmvnc || inst.xtigervnc || inst.xvfbX11vnc ? "ok" : ""}">Engine: ${escHtml(engineLabel)}</span>
      <span class="chip ${inst.kasmvnc || inst.novnc ? "ok" : ""}">Web UI: ${escHtml(webUiLabel)}</span>
      <span class="chip ${inst.desktop ? "ok" : ""}">Desktop: ${escHtml(inst.desktop || "Minimal")}</span>
    </div>
    ${canAutoStart
      ? `<button id="startBtn" class="btn" onclick="startVnc()">Nyalakan Desktop ${escHtml(inst.kasmvnc ? "KasmVNC" : "VNC")} Sekarang</button>`
      : `<button id="startBtn" class="btn" onclick="location.reload()">Cek Ulang Status VNC</button>`}
    ${installHint ? `<div class="cmd">${escHtml(installHint)}</div>` : ""}
    <div id="errBox" class="err">${escHtml(status.lastError || "")}</div>
  </div>
  <script>
    const errBox = document.getElementById("errBox");
    if (errBox.textContent.trim()) errBox.style.display = "block";
    async function startVnc() {
      const btn = document.getElementById("startBtn");
      btn.disabled = true;
      btn.textContent = "Menyalakan Desktop Virtual...";
      errBox.style.display = "none";
      try {
        const r = await fetch("/api/vnc/start", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
        const d = await r.json();
        if (!d.ok) throw new Error(d.error || "Gagal menyalakan VNC");
        location.replace("/vnc/");
      } catch (e) {
        errBox.textContent = e.message || "Gagal menyalakan VNC";
        errBox.style.display = "block";
        btn.disabled = false;
        btn.textContent = "Coba Lagi";
      }
    }
  </script>
</body>
</html>`;
  }

  function proxyHttpToBackend(req, res, url, backend) {
    const stripped = url.pathname.replace(/^\/vnc(?=\/|$)/, "") || "/";
    const targetPath = stripped + (url.search || "");
    const headers = { ...req.headers };
    delete headers["accept-encoding"];
    delete headers["cookie"];
    delete headers["authorization"];
    delete headers["proxy-authorization"];
    headers.host = `127.0.0.1:${backend.port}`;
    if (headers.origin) headers.origin = `${backend.protocol}://127.0.0.1:${backend.port}`;
    if (headers.referer) headers.referer = `${backend.protocol}://127.0.0.1:${backend.port}/`;

    const isHeadToKasm = backend.engine === "KasmVNC" && req.method === "HEAD";
    const mod = backend.protocol === "https" ? https : http;
    const preq = mod.request({
      host: "127.0.0.1",
      port: backend.port,
      method: isHeadToKasm ? "GET" : req.method,
      path: targetPath,
      headers,
      rejectUnauthorized: false
    }, (pres) => {
      const outHeaders = { ...pres.headers };
      delete outHeaders["x-frame-options"];
      delete outHeaders["content-security-policy"];
      delete outHeaders["cross-origin-opener-policy"];
      delete outHeaders["cross-origin-embedder-policy"];
      const ctype = String(outHeaders["content-type"] || "");
      if (ctype.includes("text/html")) outHeaders["cache-control"] = "no-store";
      if (outHeaders.location && typeof outHeaders.location === "string" && outHeaders.location.startsWith("/") && !outHeaders.location.startsWith("/vnc")) {
        outHeaders.location = "/vnc" + outHeaders.location;
      }
      res.writeHead(pres.statusCode || 200, outHeaders);
      if (isHeadToKasm) {
        pres.destroy();
        return res.end();
      }
      pres.pipe(res);
    });
    preq.on("error", (err) => {
      if (!res.headersSent) res.writeHead(502, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("VNC backend error: " + (err.message || "unavailable"));
    });
    if (isHeadToKasm) return preq.end();
    req.pipe(preq);
  }

  function serveStaticNovnc(req, res, url, novncDir) {
    let rel = url.pathname.replace(/^\/vnc\/?/, "");
    if (!rel || rel === "index.html") {
      const hasFile = fs.existsSync(path.join(novncDir, "vnc.html")) ? "vnc.html" : "vnc_lite.html";
      res.writeHead(302, {
        Location: `/vnc/${hasFile}?autoconnect=1&resize=scale&reconnect=1&path=${encodeURIComponent("vnc/websockify")}`,
        "Cache-Control": "no-store"
      });
      return res.end();
    }
    try { rel = decodeURIComponent(rel); } catch (e) { res.writeHead(400); return res.end("Bad request"); }
    const resolvedRoot = path.resolve(novncDir);
    const full = path.resolve(resolvedRoot, rel);
    if (full !== resolvedRoot && !full.startsWith(resolvedRoot + path.sep)) {
      res.writeHead(403);
      return res.end("Forbidden");
    }
    let st;
    try { st = fs.statSync(full); } catch (e) { res.writeHead(404); return res.end("Not found"); }
    if (!st.isFile()) { res.writeHead(404); return res.end("Not found"); }

    const ext = path.extname(full).toLowerCase();
    res.writeHead(200, {
      "Content-Type": STATIC_MIME[ext] || "application/octet-stream",
      "Content-Length": st.size,
      "Cache-Control": ext === ".html" ? "no-cache" : "public, max-age=3600"
    });
    fs.createReadStream(full).pipe(res);
  }

  async function handleHttp(req, res, url, isAuthedFn) {
    if (!isAuthedFn(req)) {
      res.writeHead(302, { Location: "/" });
      return res.end();
    }
    if (url.pathname === "/vnc") {
      res.writeHead(302, { Location: "/vnc/" + (url.search || ""), "Cache-Control": "no-store" });
      return res.end();
    }

    const backend = await probeBackend();
    if (backend.running && backend.kind === "web") {
      if (
        backend.engine === "KasmVNC" &&
        (req.method === "GET") &&
        (url.pathname === "/vnc/" || url.pathname === "/vnc/index.html" || url.pathname === "/vnc/vnc.html") &&
        (!url.searchParams.has("path") || !url.searchParams.has("resize"))
      ) {
        const sp = new URLSearchParams(url.searchParams);
        if (!sp.has("autoconnect")) sp.set("autoconnect", "1");
        if (!sp.has("resize")) sp.set("resize", "scale");
        if (!sp.has("reconnect")) sp.set("reconnect", "1");
        if (!sp.has("path")) sp.set("path", "vnc/websockify");
        res.writeHead(302, {
          Location: `/vnc/vnc.html?${sp.toString()}`,
          "Cache-Control": "no-store"
        });
        return res.end();
      }
      return proxyHttpToBackend(req, res, url, backend);
    }

    if (backend.running && backend.kind === "rfb") {
      const novncDir = findNovncDir();
      if (novncDir) {
        return serveStaticNovnc(req, res, url, novncDir);
      }
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
      return res.end(renderLauncherHtml(await getStatus()));
    }

    const st = await getStatus();
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
    return res.end(renderLauncherHtml(st));
  }

  function proxyWsToWebBackend(req, clientSocket, head, backend) {
    const u = new URL(req.url, "http://localhost");
    const stripped = u.pathname.replace(/^\/vnc(?=\/|$)/, "") || "/websockify";
    const targetPath = stripped + (u.search || "");
    const upstream = backend.protocol === "https"
      ? tls.connect({ host: "127.0.0.1", port: backend.port, rejectUnauthorized: false })
      : net.connect({ host: "127.0.0.1", port: backend.port });

    clientSocket.setNoDelay(true);
    upstream.setNoDelay(true);

    let connected = false;
    upstream.on("connect", () => {
      connected = true;
      const lines = [`${req.method || "GET"} ${targetPath} HTTP/1.1`];
      for (let i = 0; i < req.rawHeaders.length; i += 2) {
        const k = req.rawHeaders[i];
        const v = req.rawHeaders[i + 1];
        const kl = k.toLowerCase();
        if (kl === "cookie" || kl === "authorization" || kl === "proxy-authorization") continue;
        if (kl === "host") lines.push(`Host: 127.0.0.1:${backend.port}`);
        else if (kl === "origin") lines.push(`Origin: ${backend.protocol}://127.0.0.1:${backend.port}`);
        else lines.push(`${k}: ${v}`);
      }
      upstream.write(lines.join("\r\n") + "\r\n\r\n");
      if (head && head.length) upstream.write(head);
      upstream.pipe(clientSocket);
      clientSocket.pipe(upstream);
    });

    const cleanup = () => {
      try { clientSocket.destroy(); } catch (e) {}
      try { upstream.destroy(); } catch (e) {}
    };
    upstream.on("error", () => {
      if (!connected && !clientSocket.destroyed) {
        try { clientSocket.write("HTTP/1.1 502 Bad Gateway\r\n\r\n"); } catch (e) {}
      }
      cleanup();
    });
    clientSocket.on("error", cleanup);
    upstream.on("close", cleanup);
    clientSocket.on("close", cleanup);
  }

  function encodeWsFrame(opcode, payloadBuf) {
    const payload = payloadBuf || Buffer.alloc(0);
    const len = payload.length;
    let header;
    if (len < 126) {
      header = Buffer.from([0x80 | opcode, len]);
    } else if (len <= 65535) {
      header = Buffer.allocUnsafe(4);
      header[0] = 0x80 | opcode;
      header[1] = 126;
      header.writeUInt16BE(len, 2);
    } else {
      header = Buffer.allocUnsafe(10);
      header[0] = 0x80 | opcode;
      header[1] = 127;
      header.writeUInt32BE(Math.floor(len / 0x100000000), 2);
      header.writeUInt32BE(len >>> 0, 6);
    }
    return Buffer.concat([header, payload]);
  }

  function bridgeWsToRfb(req, clientSocket, head, rfbPort) {
    const wsKey = req.headers["sec-websocket-key"];
    if (!wsKey) {
      clientSocket.write("HTTP/1.1 400 Bad Request\r\n\r\n");
      return clientSocket.destroy();
    }
    const accept = crypto.createHash("sha1").update(String(wsKey).trim() + WS_MAGIC).digest("base64");
    const protoHdr = String(req.headers["sec-websocket-protocol"] || "");
    const wantsBinary = protoHdr.split(",").map(s => s.trim().toLowerCase()).includes("binary");

    const rfb = net.connect({ host: "127.0.0.1", port: rfbPort });
    clientSocket.setNoDelay(true);
    rfb.setNoDelay(true);

    let closed = false;
    const cleanup = () => {
      if (closed) return;
      closed = true;
      try { clientSocket.destroy(); } catch (e) {}
      try { rfb.destroy(); } catch (e) {}
    };

    rfb.on("error", cleanup);
    rfb.on("close", cleanup);
    clientSocket.on("error", cleanup);
    clientSocket.on("close", cleanup);

    rfb.on("connect", () => {
      const respLines = [
        "HTTP/1.1 101 Switching Protocols",
        "Upgrade: websocket",
        "Connection: Upgrade",
        `Sec-WebSocket-Accept: ${accept}`
      ];
      if (wantsBinary) respLines.push("Sec-WebSocket-Protocol: binary");
      clientSocket.write(respLines.join("\r\n") + "\r\n\r\n");

      let wsBuf = head && head.length ? Buffer.from(head) : Buffer.alloc(0);
      const processFrames = () => {
        while (wsBuf.length >= 2) {
          const b0 = wsBuf[0];
          const b1 = wsBuf[1];
          const opcode = b0 & 0x0f;
          const masked = (b1 & 0x80) !== 0;
          let len = b1 & 0x7f;
          let offset = 2;
          if (len === 126) {
            if (wsBuf.length < 4) return;
            len = wsBuf.readUInt16BE(2);
            offset = 4;
          } else if (len === 127) {
            if (wsBuf.length < 10) return;
            const hi = wsBuf.readUInt32BE(2);
            const lo = wsBuf.readUInt32BE(6);
            len = hi * 0x100000000 + lo;
            offset = 10;
          }
          const maskLen = masked ? 4 : 0;
          if (wsBuf.length < offset + maskLen + len) return;

          const maskKey = masked ? wsBuf.subarray(offset, offset + 4) : null;
          const payload = Buffer.from(wsBuf.subarray(offset + maskLen, offset + maskLen + len));
          wsBuf = wsBuf.subarray(offset + maskLen + len);

          if (masked) {
            for (let i = 0; i < payload.length; i++) payload[i] ^= maskKey[i & 3];
          }

          if (opcode === 0x8) {
            try { clientSocket.write(encodeWsFrame(0x8, Buffer.alloc(0))); } catch (e) {}
            return cleanup();
          }
          if (opcode === 0x9) {
            try { clientSocket.write(encodeWsFrame(0xA, payload)); } catch (e) {}
            continue;
          }
          if (opcode === 0xA) continue;
          if (opcode === 0x1 || opcode === 0x2 || opcode === 0x0) {
            if (payload.length > 0) {
              const ok = rfb.write(payload);
              if (!ok) {
                clientSocket.pause();
                rfb.once("drain", () => { if (!closed) clientSocket.resume(); });
              }
            }
          }
        }
      };

      if (wsBuf.length) processFrames();
      clientSocket.on("data", (chunk) => {
        wsBuf = wsBuf.length ? Buffer.concat([wsBuf, chunk]) : chunk;
        processFrames();
      });

      rfb.on("data", (chunk) => {
        if (closed) return;
        const frame = encodeWsFrame(0x2, chunk);
        const ok = clientSocket.write(frame);
        if (!ok) {
          rfb.pause();
          clientSocket.once("drain", () => { if (!closed) rfb.resume(); });
        }
      });
    });
  }

  async function handleUpgrade(req, socket, head, isAuthedFn) {
    let pathname = "";
    try { pathname = new URL(req.url, "http://localhost").pathname; } catch (e) { return socket.destroy(); }
    if (!pathname.startsWith("/vnc") && pathname !== "/websockify") return socket.destroy();
    if (!isAuthedFn(req)) {
      socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
      return socket.destroy();
    }
    if (!isSameOriginUpgrade(req)) {
      socket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
      return socket.destroy();
    }
    const backend = await probeBackend();
    if (backend.running && backend.kind === "web") {
      return proxyWsToWebBackend(req, socket, head, backend);
    }
    if (backend.running && backend.kind === "rfb") {
      return bridgeWsToRfb(req, socket, head, backend.port);
    }
    socket.write("HTTP/1.1 503 Service Unavailable\r\n\r\n");
    return socket.destroy();
  }

  return {
    getStatus,
    startManaged,
    stopManaged,
    handleHttp,
    handleUpgrade
  };
}

module.exports = { createVncManager };
