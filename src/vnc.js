"use strict";

const fs = require("fs");
const path = require("path");
const os = require("os");
const net = require("net");
const tls = require("tls");
const http = require("http");
const https = require("https");
const crypto = require("crypto");
const { spawn, execFileSync } = require("child_process");

const IS_TERMUX = Boolean(
  process.env.TERMUX_VERSION ||
  (process.env.PREFIX && process.env.PREFIX.includes("com.termux"))
);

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

function findBin(names) {
  for (const name of names) {
    try {
      const out = execFileSync("which", [name], {
        encoding: "utf8",
        timeout: 1200,
        stdio: ["ignore", "pipe", "ignore"]
      }).trim();
      if (out) return out.split(/\r?\n/)[0].trim();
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

function probeHttpPort(port, useTls, timeoutMs = 180) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      resolve(ok);
    };
    const sock = useTls
      ? tls.connect({ host: "127.0.0.1", port, rejectUnauthorized: false })
      : net.connect({ host: "127.0.0.1", port });
    sock.setTimeout(timeoutMs);
    sock.on("connect", () => {
      try { sock.write("HEAD / HTTP/1.0\r\nHost: 127.0.0.1\r\n\r\n"); } catch (e) { finish(false); }
    });
    sock.on("data", (chunk) => {
      const txt = chunk.toString("latin1", 0, 16);
      try { sock.destroy(); } catch (e) {}
      finish(txt.startsWith("HTTP/"));
    });
    sock.on("timeout", () => { try { sock.destroy(); } catch (e) {} finish(false); });
    sock.on("error", () => finish(false));
    sock.on("close", () => finish(false));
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

function createVncManager(cfg) {
  const pidPath = path.join(cfg.dataDir, "agy_vnc.json");
  const managed = {
    xvncProc: null,
    x11vncProc: null,
    sessionProc: null,
    display: "",
    rfbPort: 0,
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
    return {
      novncDir: findNovncDir(),
      xtigervnc: findBin(["Xtigervnc", "Xvnc"]),
      tigervncserver: findBin(["tigervncserver", "vncserver"]),
      kasmvncserver: findBin(["kasmvncserver"]),
      xvfb: findBin(["Xvfb"]),
      x11vnc: findBin(["x11vnc"]),
      sessionCmd: pickDesktopSessionCmd()
    };
  }

  let backendCache = { ts: 0, val: null, inflight: null };
  function invalidateProbeCache() {
    backendCache.ts = 0;
    backendCache.val = null;
  }

  async function probeBackend(force = false) {
    if (!force && backendCache.val && Date.now() - backendCache.ts < (backendCache.val.running ? 4000 : 600)) {
      return backendCache.val;
    }
    if (!force && backendCache.inflight) return backendCache.inflight;

    backendCache.inflight = (async () => {
      try {
        const webPorts = [6080, 6081, 6901, 5800, 5801];
        for (const port of webPorts) {
          if (await probeHttpPort(port, true)) {
            const v = { running: true, kind: "web", protocol: "https", host: "127.0.0.1", port };
            backendCache = { ts: Date.now(), val: v, inflight: null };
            return v;
          }
          if (await probeHttpPort(port, false)) {
            const v = { running: true, kind: "web", protocol: "http", host: "127.0.0.1", port };
            backendCache = { ts: Date.now(), val: v, inflight: null };
            return v;
          }
        }

        if (managed.xvncProc && managed.xvncProc.exitCode === null && managed.rfbPort) {
          const v = { running: true, kind: "rfb", protocol: "rfb", host: "127.0.0.1", port: managed.rfbPort, banner: "RFB 003.008" };
          backendCache = { ts: Date.now(), val: v, inflight: null };
          return v;
        }

        const saved = readManagedState();
        const rfbCandidates = [managed.rfbPort, saved?.rfbPort, 5901, 5900, 5902].filter(Boolean);
        const seen = new Set();
        for (const port of rfbCandidates) {
          if (seen.has(port)) continue;
          seen.add(port);
          const res = await probeRfbPort(port);
          if (res.ok) {
            const v = { running: true, kind: "rfb", protocol: "rfb", host: "127.0.0.1", port, banner: res.banner };
            backendCache = { ts: Date.now(), val: v, inflight: null };
            return v;
          }
        }
        const none = { running: false, kind: "none", protocol: "", host: "", port: 0 };
        backendCache = { ts: Date.now(), val: none, inflight: null };
        return none;
      } finally {
        backendCache.inflight = null;
      }
    })();

    return backendCache.inflight;
  }

  async function getStatus() {
    const caps = getCapabilities();
    const backend = await probeBackend();
    const saved = readManagedState();
    const liveManaged = Boolean((managed.xvncProc && managed.xvncProc.exitCode === null) || (saved && isPidAlive(saved.xvncPid)));
    return {
      ok: true,
      running: backend.running,
      backend,
      managedByAgy: liveManaged,
      display: managed.display || saved?.display || "",
      lastError: managed.lastError || "",
      installed: {
        novnc: Boolean(caps.novncDir),
        xtigervnc: Boolean(caps.xtigervnc),
        xvfbX11vnc: Boolean(caps.xvfb && caps.x11vnc),
        kasmvnc: Boolean(caps.kasmvncserver),
        desktop: caps.sessionCmd || ""
      }
    };
  }

  async function waitForRfb(port, timeoutMs = 4500) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const p = await probeRfbPort(port, 180);
      if (p.ok) return true;
      await new Promise(r => setTimeout(r, 150));
    }
    return false;
  }

  function spawnDesktopSession(display, sessionCmd, logFd) {
    if (!sessionCmd) return null;
    const runtimeDir = path.join(os.tmpdir(), `agy-vnc-runtime-${process.getuid ? process.getuid() : "user"}`);
    try { fs.mkdirSync(runtimeDir, { recursive: true, mode: 0o700 }); } catch (e) {}
    const env = { ...process.env, DISPLAY: display, XDG_RUNTIME_DIR: runtimeDir };
    delete env.SESSION_MANAGER;
    delete env.DBUS_SESSION_BUS_ADDRESS;
    const dbusRun = findBin(["dbus-run-session"]);
    const cmd = dbusRun || "sh";
    const args = dbusRun ? ["--", sessionCmd] : ["-c", sessionCmd];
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
      return { ok: false, error: "Built-in headless VNC hanya mendukung host Linux/macOS X11; di Windows gunakan TightVNC di port 5900 atau isi URL VNC manual di Pengaturan." };
    }

    const caps = getCapabilities();
    if (!caps.novncDir) {
      return {
        ok: false,
        error: IS_TERMUX
          ? "Paket noVNC belum terpasang. Jalankan di Termux: git clone --depth 1 https://github.com/novnc/noVNC.git ~/noVNC"
          : "Paket noVNC belum terpasang. Jalankan di server: sudo apt update && sudo apt install -y tigervnc-standalone-server novnc xfce4 dbus-x11"
      };
    }

    const logPath = path.join(cfg.dataDir, "agy_vnc.log");
    const logFd = fs.openSync(logPath, "a");
    const free = findFreeDisplay();
    const geom = /^\d{3,4}x\d{3,4}$/.test(String(opts.geometry || "")) ? String(opts.geometry) : "1280x720";
    managed.lastError = "";

    try {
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
        managed.engine = "Xtigervnc";
        managed.startedAt = Date.now();
        xvnc.on("exit", (code) => {
          if (managed.xvncProc === xvnc) {
            managed.xvncProc = null;
            if (code) managed.lastError = `Xtigervnc keluar (code ${code})`;
          }
        });

        const ready = await waitForRfb(free.port, 5000);
        if (!ready) {
          throw new Error("Xtigervnc gagal membuka port RFB tepat waktu. Cek log Desktop VNC.");
        }
        managed.sessionProc = spawnDesktopSession(free.display, caps.sessionCmd, logFd);
        writeManagedState();
        invalidateProbeCache();
        try { fs.closeSync(logFd); } catch (e) {}
        return { ok: true, ...(await getStatus()) };
      }

      if (caps.xvfb && caps.x11vnc) {
        const xvfb = spawn(caps.xvfb, [free.display, "-screen", "0", `${geom}x24`], {
          detached: true, stdio: ["ignore", logFd, logFd]
        });
        xvfb.unref();
        managed.xvncProc = xvfb;
        managed.display = free.display;
        managed.rfbPort = free.port;
        managed.engine = "Xvfb+x11vnc";
        managed.startedAt = Date.now();
        await new Promise(r => setTimeout(r, 700));
        managed.sessionProc = spawnDesktopSession(free.display, caps.sessionCmd, logFd);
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
        const ready = await waitForRfb(free.port, 5000);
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
          : "Tidak ada VNC server terpasang (Xtigervnc / Xvfb+x11vnc). Jalankan: sudo apt update && sudo apt install -y tigervnc-standalone-server novnc xfce4 dbus-x11"
      };
    } catch (e) {
      try { fs.closeSync(logFd); } catch (e) {}
      managed.lastError = e.message || String(e);
      stopManaged();
      return { ok: false, error: managed.lastError };
    }
  }

  function killPidOrGroup(pid) {
    if (!pid || pid <= 0) return;
    try { process.kill(-pid, "SIGTERM"); } catch (e) {
      try { process.kill(pid, "SIGTERM"); } catch (e2) {}
    }
  }

  function stopManaged() {
    invalidateProbeCache();
    const saved = readManagedState();
    killPidOrGroup(managed.x11vncProc?.pid || saved?.x11vncPid);
    killPidOrGroup(managed.sessionProc?.pid || saved?.sessionPid);
    killPidOrGroup(managed.xvncProc?.pid || saved?.xvncPid);
    managed.x11vncProc = null;
    managed.sessionProc = null;
    managed.xvncProc = null;
    managed.display = "";
    managed.rfbPort = 0;
    managed.engine = "";
    try { if (fs.existsSync(pidPath)) fs.unlinkSync(pidPath); } catch (e) {}
    return { ok: true };
  }

  function renderLauncherHtml(status) {
    const inst = status.installed || {};
    const canAutoStart = (inst.novnc && (inst.xtigervnc || inst.xvfbX11vnc));
    const missingItems = [];
    let installHint = "";
    if (IS_TERMUX) {
      const pkgItems = [];
      if (!inst.xtigervnc && !inst.xvfbX11vnc) pkgItems.push("tigervnc");
      if (!inst.desktop) pkgItems.push("xfce4");
      const parts = [];
      if (pkgItems.length) parts.push(`pkg install -y x11-repo &amp;&amp; pkg install -y ${pkgItems.join(" ")}`);
      if (!inst.novnc) parts.push("git clone --depth 1 https://github.com/novnc/noVNC.git ~/noVNC");
      installHint = parts.join(" &amp;&amp; ");
    } else {
      if (!inst.novnc) missingItems.push("novnc");
      if (!inst.xtigervnc && !inst.xvfbX11vnc) missingItems.push("tigervnc-standalone-server");
      if (!inst.desktop) missingItems.push("xfce4 dbus-x11");
      installHint = missingItems.length
        ? `sudo apt update &amp;&amp; sudo apt install -y ${missingItems.join(" ")}`
        : "";
    }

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
      font-family: ui-monospace, monospace; font-size: 11.5px; word-break: break-all;
    }
    .err {
      margin-top: 12px; padding: 10px 12px; border-radius: 12px;
      background: #fef2f2; color: #b91c1c; font-size: 12px; display: none;
    }
  </style>
</head>
<body>
  <div class="card">
    <h1>Desktop VNC Built-in</h1>
    <p>Berjalan langsung di domain AGY Web ini (<code style="font-size:12px">/vnc/</code>) tanpa perlu tunnel atau domain eksternal lain.</p>
    <div class="chips">
      <span class="chip ${inst.novnc ? "ok" : ""}">noVNC: ${inst.novnc ? "Siap" : "Belum"}</span>
      <span class="chip ${inst.xtigervnc || inst.xvfbX11vnc ? "ok" : ""}">VNC Server: ${inst.xtigervnc ? "Xtigervnc" : inst.xvfbX11vnc ? "Xvfb+x11vnc" : "Belum"}</span>
      <span class="chip ${inst.desktop ? "ok" : ""}">Desktop: ${inst.desktop || "Minimal"}</span>
    </div>
    ${canAutoStart
      ? `<button id="startBtn" class="btn" onclick="startVnc()">Nyalakan Desktop VNC Sekarang</button>`
      : `<button id="startBtn" class="btn" onclick="location.reload()">Cek Ulang Status VNC</button>`}
    ${installHint ? `<div class="cmd">${installHint}</div>` : ""}
    <div id="errBox" class="err">${status.lastError ? String(status.lastError).replace(/[<>&]/g, "") : ""}</div>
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
    headers.host = `127.0.0.1:${backend.port}`;
    if (headers.origin) headers.origin = `${backend.protocol}://127.0.0.1:${backend.port}`;
    if (headers.referer) headers.referer = `${backend.protocol}://127.0.0.1:${backend.port}/`;

    const mod = backend.protocol === "https" ? https : http;
    const preq = mod.request({
      host: "127.0.0.1",
      port: backend.port,
      method: req.method,
      path: targetPath,
      headers,
      rejectUnauthorized: false
    }, (pres) => {
      const outHeaders = { ...pres.headers };
      delete outHeaders["x-frame-options"];
      delete outHeaders["content-security-policy"];
      if (outHeaders.location && typeof outHeaders.location === "string" && outHeaders.location.startsWith("/") && !outHeaders.location.startsWith("/vnc")) {
        outHeaders.location = "/vnc" + outHeaders.location;
      }
      res.writeHead(pres.statusCode || 200, outHeaders);
      pres.pipe(res);
    });
    preq.on("error", (err) => {
      if (!res.headersSent) res.writeHead(502, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("VNC backend error: " + (err.message || "unavailable"));
    });
    req.pipe(preq);
  }

  function serveStaticNovnc(req, res, url, novncDir) {
    let rel = url.pathname.replace(/^\/vnc\/?/, "");
    if (!rel || rel === "index.html") {
      const hasFile = fs.existsSync(path.join(novncDir, "vnc.html")) ? "vnc.html" : "vnc_lite.html";
      res.writeHead(302, {
        Location: `/vnc/${hasFile}?autoconnect=1&resize=scale&reconnect=1&path=${encodeURIComponent("vnc/websockify")}`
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
      res.writeHead(302, { Location: "/vnc/" + (url.search || "") });
      return res.end();
    }

    const backend = await probeBackend();
    if (backend.running && backend.kind === "web") {
      return proxyHttpToBackend(req, res, url, backend);
    }

    if (backend.running && backend.kind === "rfb") {
      const novncDir = findNovncDir();
      if (novncDir) {
        return serveStaticNovnc(req, res, url, novncDir);
      }
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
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

    upstream.on("connect", () => {
      const lines = [`${req.method || "GET"} ${targetPath} HTTP/1.1`];
      for (let i = 0; i < req.rawHeaders.length; i += 2) {
        const k = req.rawHeaders[i];
        const v = req.rawHeaders[i + 1];
        const kl = k.toLowerCase();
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
    upstream.on("error", cleanup);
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
