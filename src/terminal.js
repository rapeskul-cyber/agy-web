"use strict";

const fs = require("fs");
const path = require("path");
const os = require("os");
const crypto = require("crypto");
const { spawn, execFileSync } = require("child_process");

const WS_MAGIC = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const MAX_SESSIONS = 6;
const MAX_WS_PAYLOAD = 1024 * 1024; // 1 MiB
const HEARTBEAT_MS = 25000;
const HEARTBEAT_TIMEOUT_MS = 80000;

// Framed Python PTY bridge:
// - stdin (Node -> Python): [tag:1B][len:4B uint32BE][payload:len B]
//     tag 0: raw bytes to PTY master
//     tag 1: resize [cols:2B uint16BE][rows:2B uint16BE]
// - stdout (Python -> Node): raw PTY master bytes
const PY_PTY_SCRIPT = String.raw`
import errno, fcntl, os, pty, select, signal, struct, sys, termios, time

def set_nonblock(fd):
    flags = fcntl.fcntl(fd, fcntl.F_GETFL)
    fcntl.fcntl(fd, fcntl.F_SETFL, flags | os.O_NONBLOCK)

def clamp(val, lo, hi):
    return max(lo, min(hi, int(val)))

def set_winsize(fd, rows, cols):
    rows = clamp(rows, 4, 200)
    cols = clamp(cols, 10, 500)
    fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))

def kill_group(pid, sig):
    try:
        os.killpg(pid, sig)
    except OSError:
        pass

def reap_child(pid):
    try:
        wpid, status = os.waitpid(pid, os.WNOHANG)
        if wpid == pid:
            if os.WIFEXITED(status):
                return os.WEXITSTATUS(status)
            if os.WIFSIGNALED(status):
                return 128 + os.WTERMSIG(status)
            return 0
    except ChildProcessError:
        return 0
    except OSError:
        return 0
    return None

def main():
    shell = sys.argv[1]
    cwd = sys.argv[2]
    cols = clamp(sys.argv[3], 10, 500)
    rows = clamp(sys.argv[4], 4, 200)

    shell_base = os.path.basename(shell)
    if shell_base in ("bash", "zsh", "fish", "ksh"):
        argv = [shell, "-il"]
    else:
        argv = [shell, "-i"]

    env = dict(os.environ)
    env["TERM"] = "xterm-256color"
    env["COLORTERM"] = "truecolor"
    env.pop("AGY_WEB_PASSWORD", None)
    if "LANG" not in env or not env["LANG"]:
        env["LANG"] = "C.UTF-8"
    if not env.get("HOME"):
        try:
            import pwd
            env["HOME"] = pwd.getpwuid(os.getuid()).pw_dir
        except Exception:
            env["HOME"] = cwd
    try:
        import pwd
        pw = pwd.getpwuid(os.getuid())
        env["USER"] = pw.pw_name
        env["LOGNAME"] = pw.pw_name
    except Exception:
        pass

    master_fd, slave_fd = pty.openpty()
    set_winsize(slave_fd, rows, cols)

    pid = os.fork()
    if pid == 0:
        try:
            os.setsid()
            os.close(master_fd)
            try:
                fcntl.ioctl(slave_fd, termios.TIOCSCTTY, 0)
            except OSError:
                pass
            os.dup2(slave_fd, 0)
            os.dup2(slave_fd, 1)
            os.dup2(slave_fd, 2)
            if slave_fd > 2:
                os.close(slave_fd)
            try:
                os.chdir(cwd)
            except OSError:
                os.chdir("/")
            signal.signal(signal.SIGHUP, signal.SIG_DFL)
            signal.signal(signal.SIGINT, signal.SIG_DFL)
            signal.signal(signal.SIGQUIT, signal.SIG_DFL)
            signal.signal(signal.SIGTERM, signal.SIG_DFL)
            signal.signal(signal.SIGPIPE, signal.SIG_DFL)
            os.execvpe(shell, argv, env)
        except Exception as exc:
            try:
                os.write(2, (str(exc) + "\n").encode("utf-8", "replace"))
            except Exception:
                pass
            os._exit(127)

    os.close(slave_fd)
    set_nonblock(master_fd)
    in_fd = 0
    out_fd = 1
    set_nonblock(in_fd)
    set_nonblock(out_fd)

    stop_requested = [False]
    def on_term(_sig, _frame):
        stop_requested[0] = True

    signal.signal(signal.SIGTERM, on_term)
    signal.signal(signal.SIGINT, on_term)
    signal.signal(signal.SIGHUP, on_term)
    signal.signal(signal.SIGPIPE, signal.SIG_IGN)

    in_buf = bytearray()
    pty_wbuf = bytearray()
    out_wbuf = bytearray()
    in_eof = False
    pty_eof = False
    exit_code = None

    def drain_in_frames():
        while len(in_buf) >= 5:
            tag = in_buf[0]
            plen = struct.unpack_from(">I", in_buf, 1)[0]
            if plen > 1048576:
                stop_requested[0] = True
                return
            if len(in_buf) < 5 + plen:
                return
            payload = bytes(in_buf[5:5 + plen])
            del in_buf[:5 + plen]
            if tag == 0 and payload:
                pty_wbuf.extend(payload)
            elif tag == 1 and len(payload) >= 4:
                new_cols, new_rows = struct.unpack_from(">HH", payload, 0)
                try:
                    set_winsize(master_fd, new_rows, new_cols)
                    kill_group(pid, signal.SIGWINCH)
                except OSError:
                    pass

    try:
        while True:
            if stop_requested[0] or in_eof:
                break
            if exit_code is None:
                exit_code = reap_child(pid)
            if pty_eof and not out_wbuf:
                break

            rlist = []
            wlist = []
            if not in_eof and len(pty_wbuf) < 262144:
                rlist.append(in_fd)
            if not pty_eof and len(out_wbuf) < 262144:
                rlist.append(master_fd)
            if pty_wbuf and not pty_eof:
                wlist.append(master_fd)
            if out_wbuf:
                wlist.append(out_fd)

            if not rlist and not wlist:
                time.sleep(0.02)
                continue

            try:
                rfds, wfds, _ = select.select(rlist, wlist, [], 0.25)
            except InterruptedError:
                continue

            if in_fd in rfds:
                try:
                    data = os.read(in_fd, 65536)
                    if not data:
                        in_eof = True
                    else:
                        in_buf.extend(data)
                        drain_in_frames()
                except BlockingIOError:
                    pass
                except OSError:
                    in_eof = True

            if master_fd in rfds:
                try:
                    data = os.read(master_fd, 65536)
                    if not data:
                        pty_eof = True
                    else:
                        out_wbuf.extend(data)
                except BlockingIOError:
                    pass
                except OSError as e:
                    if e.errno in (errno.EIO, errno.EBADF):
                        pty_eof = True
                    else:
                        raise

            if master_fd in wfds and pty_wbuf:
                try:
                    written = os.write(master_fd, pty_wbuf[:65536])
                    del pty_wbuf[:written]
                except BlockingIOError:
                    pass
                except OSError:
                    pty_eof = True

            if out_fd in wfds and out_wbuf:
                try:
                    written = os.write(out_fd, out_wbuf[:65536])
                    del out_wbuf[:written]
                except BlockingIOError:
                    pass
                except OSError:
                    stop_requested[0] = True
    finally:
        try:
            os.close(master_fd)
        except OSError:
            pass
        if exit_code is None:
            kill_group(pid, signal.SIGHUP)
            deadline = time.monotonic() + 0.45
            while time.monotonic() < deadline:
                exit_code = reap_child(pid)
                if exit_code is not None:
                    break
                time.sleep(0.03)
        if exit_code is None:
            kill_group(pid, signal.SIGKILL)
            deadline = time.monotonic() + 0.3
            while time.monotonic() < deadline:
                exit_code = reap_child(pid)
                if exit_code is not None:
                    break
                time.sleep(0.03)

    sys.exit(0 if exit_code is None else int(exit_code) & 0xFF)

if __name__ == "__main__":
    main()
`;

function clampInt(val, lo, hi, fallback) {
  const n = parseInt(val, 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(lo, Math.min(hi, n));
}

function isExecutableFile(p) {
  if (!p) return false;
  try {
    const st = fs.statSync(p);
    if (!st.isFile()) return false;
    if (process.platform !== "win32") fs.accessSync(p, fs.constants.X_OK);
    return true;
  } catch (e) {
    return false;
  }
}

function findPythonWithPty() {
  if (process.platform === "win32") return "";
  for (const name of ["python3", "python"]) {
    try {
      const resolved = execFileSync("which", [name], { encoding: "utf8", timeout: 1500 }).trim().split(/\r?\n/)[0].trim();
      if (!resolved) continue;
      execFileSync(resolved, ["-c", "import pty, fcntl, termios, struct, select"], { stdio: "ignore", timeout: 2500 });
      return resolved;
    } catch (e) {}
  }
  return "";
}

function resolveShell() {
  const candidates = [
    process.env.SHELL,
    "/bin/bash",
    "/usr/bin/bash",
    "/data/data/com.termux/files/usr/bin/bash",
    "/bin/sh",
    "/usr/bin/sh",
    "/data/data/com.termux/files/usr/bin/sh"
  ].filter(Boolean);
  for (const c of candidates) {
    if (isExecutableFile(c)) return c;
  }
  return "/bin/sh";
}

function resolveCwd(requested, cfg) {
  const candidates = [];
  if (requested && typeof requested === "string" && path.isAbsolute(requested)) {
    candidates.push(path.resolve(requested));
  }
  if (cfg.workspaceDir) candidates.push(cfg.workspaceDir);
  if (cfg.homeDir) candidates.push(cfg.homeDir);
  candidates.push("/root", "/");
  for (const c of candidates) {
    try {
      if (fs.statSync(c).isDirectory()) return c;
    } catch (e) {}
  }
  return "/";
}

function getIdentityInfo() {
  const isRoot = typeof process.getuid === "function" ? process.getuid() === 0 : false;
  let user = isRoot ? "root" : "user";
  try {
    const info = os.userInfo();
    if (info && info.username) user = info.username;
  } catch (e) {}
  let host = "server";
  try {
    host = os.hostname() || "server";
  } catch (e) {}
  return { user, isRoot, host };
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

function encodeWsFrame(opcode, payloadBuf) {
  const payload = payloadBuf ? (Buffer.isBuffer(payloadBuf) ? payloadBuf : Buffer.from(payloadBuf)) : Buffer.alloc(0);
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

function framePtyPacket(tag, payloadBuf) {
  const payload = payloadBuf || Buffer.alloc(0);
  const hdr = Buffer.allocUnsafe(5);
  hdr[0] = tag & 0xff;
  hdr.writeUInt32BE(payload.length, 1);
  return payload.length ? Buffer.concat([hdr, payload]) : hdr;
}

function encodeResizePacket(cols, rows) {
  const p = Buffer.allocUnsafe(4);
  p.writeUInt16BE(clampInt(cols, 10, 500, 80), 0);
  p.writeUInt16BE(clampInt(rows, 4, 200, 24), 2);
  return framePtyPacket(1, p);
}

function escapeHtml(s) {
  return String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function renderTerminalHtml(info) {
  const safeUser = escapeHtml(info.isRoot ? "root" : info.user);
  const safeUserHost = escapeHtml(`${info.user}@${info.host}`);
  const initMeta = JSON.stringify({
    user: info.user,
    isRoot: info.isRoot,
    host: info.host,
    cwd: info.cwd,
    shell: info.shell,
    supported: info.supported,
    reason: info.reason || ""
  }).replace(/</g, "\\u003c");

  return `<!DOCTYPE html>
<html lang="id">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=1.0, viewport-fit=cover, interactive-widget=resizes-content" />
  <title>Terminal ${safeUser} · AGY Web</title>
  <link id="xterm-css" rel="stylesheet" href="https://cdn.jsdelivr.net/npm/@xterm/xterm@5.5.0/css/xterm.min.css" />
  <style>
    :root {
      color-scheme: light;
      --bg: #ffffff;
      --surf: #f6f7f9;
      --surf-high: #f1f3f5;
      --outline: #e5e7eb;
      --text: #111827;
      --subtext: #6b7280;
      --accent: #2563eb;
      --accent-soft: #eff6ff;
      --accent-text: #1d4ed8;
      --ok: #059669;
      --err: #dc2626;
      --err-soft: #fef2f2;
      --key-bg: #ffffff;
      --key-active: #18181b;
      --key-active-fg: #ffffff;
    }
    [data-theme="charcoal"] {
      color-scheme: dark;
      --bg: #0d0f12; --surf: #171a21; --surf-high: #20242d; --outline: #262b35;
      --text: #eceef2; --subtext: #94a0b2; --accent: #8ab4f8; --accent-soft: #1c2f50; --accent-text: #d3e3fd;
      --ok: #34d399; --err: #f87171; --err-soft: #3f181c;
      --key-bg: #20242d; --key-active: #8ab4f8; --key-active-fg: #062e6f;
    }
    [data-theme="sage"] {
      color-scheme: dark;
      --bg: #111411; --surf: #1d211d; --surf-high: #262b26; --outline: #353b34;
      --text: #e2e3de; --subtext: #9fa89c; --accent: #a6d3a0; --accent-soft: #284f29; --accent-text: #c1efbb;
      --ok: #6ee7b7; --err: #f28b82; --err-soft: #6e2329;
      --key-bg: #262b26; --key-active: #a6d3a0; --key-active-fg: #113814;
    }
    [data-theme="ocean"] {
      color-scheme: dark;
      --bg: #0f131a; --surf: #1b202a; --surf-high: #242a37; --outline: #313847;
      --text: #e2e4ea; --subtext: #9aa4b8; --accent: #8ab4f8; --accent-soft: #1d4278; --accent-text: #d3e3fd;
      --ok: #6ee7b7; --err: #f28b82; --err-soft: #5c1f24;
      --key-bg: #242a37; --key-active: #8ab4f8; --key-active-fg: #062e6f;
    }
    [data-theme="peach"] {
      color-scheme: dark;
      --bg: #171210; --surf: #251e1a; --surf-high: #302722; --outline: #423630;
      --text: #ede0db; --subtext: #b7a49c; --accent: #ffb59b; --accent-soft: #6e311b; --accent-text: #ffdbcf;
      --ok: #6ee7b7; --err: #f28b82; --err-soft: #5c1f24;
      --key-bg: #302722; --key-active: #ffb59b; --key-active-fg: #571f09;
    }
    [data-theme="violet"] {
      color-scheme: dark;
      --bg: #131117; --surf: #211e28; --surf-high: #2b2734; --outline: #3d3847;
      --text: #e6e0e9; --subtext: #afa8ba; --accent: #d0bcff; --accent-soft: #4a3382; --accent-text: #eaddff;
      --ok: #6ee7b7; --err: #f28b82; --err-soft: #5c1f24;
      --key-bg: #2b2734; --key-active: #d0bcff; --key-active-fg: #381e72;
    }
    * { box-sizing: border-box; }
    html, body {
      margin: 0;
      padding: 0;
      width: 100%;
      height: 100%;
      overflow: hidden;
      background: var(--bg);
      color: var(--text);
      font-family: "Inter", system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
    }
    #app {
      display: flex;
      flex-direction: column;
      width: 100%;
      height: 100%;
      overflow: hidden;
    }
    #topbar {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      padding: 6px 12px;
      background: var(--surf);
      border-bottom: 1px solid var(--outline);
      font-size: 12px;
      flex-shrink: 0;
      min-height: 40px;
    }
    body.embedded #topbar { display: none; }
    .tb-left, .tb-right { display: flex; align-items: center; gap: 6px; min-width: 0; }
    .dot {
      width: 7px; height: 7px; border-radius: 999px; flex-shrink: 0;
      background: var(--subtext);
    }
    .dot.ok { background: var(--ok); }
    .dot.err { background: var(--err); }
    .title { font-weight: 600; white-space: nowrap; }
    .badge {
      font-family: "JetBrains Mono", ui-monospace, SFMono-Regular, monospace;
      font-size: 10.5px;
      font-weight: 600;
      padding: 1px 6px;
      border-radius: 999px;
      background: var(--surf-high);
      color: var(--subtext);
      border: 1px solid var(--outline);
      white-space: nowrap;
    }
    .badge.root {
      background: var(--err-soft);
      color: var(--err);
      border-color: transparent;
    }
    .meta {
      font-family: "JetBrains Mono", ui-monospace, SFMono-Regular, monospace;
      font-size: 11px;
      color: var(--subtext);
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .tb-btn {
      appearance: none;
      border: 1px solid var(--outline);
      background: var(--bg);
      color: var(--text);
      font-size: 11px;
      font-weight: 500;
      padding: 4px 8px;
      border-radius: 8px;
      cursor: pointer;
      white-space: nowrap;
      text-decoration: none;
    }
    .tb-btn:hover { background: var(--surf-high); }
    .tb-btn.active {
      background: var(--accent-soft);
      color: var(--accent-text);
      border-color: transparent;
    }
    #term-stage {
      position: relative;
      flex: 1;
      min-height: 0;
      width: 100%;
      background: var(--bg);
      padding: 6px 8px 4px;
      overflow: hidden;
    }
    #terminal {
      width: 100%;
      height: 100%;
      overflow: hidden;
    }
    .xterm { height: 100%; }
    .xterm-viewport { scrollbar-width: thin; }
    #fallback {
      display: none;
      flex-direction: column;
      width: 100%;
      height: 100%;
      gap: 6px;
      font-family: "JetBrains Mono", ui-monospace, SFMono-Regular, monospace;
      font-size: 12.5px;
    }
    #fallback-out {
      flex: 1;
      margin: 0;
      padding: 8px;
      overflow: auto;
      white-space: pre-wrap;
      word-break: break-word;
      background: var(--surf);
      border: 1px solid var(--outline);
      border-radius: 10px;
      color: var(--text);
    }
    #fallback-form { display: flex; gap: 6px; }
    #fallback-in {
      flex: 1;
      padding: 7px 10px;
      border-radius: 8px;
      border: 1px solid var(--outline);
      background: var(--bg);
      color: var(--text);
      font-family: inherit;
      font-size: 13px;
      outline: none;
    }
    #overlay {
      display: none;
      position: absolute;
      left: 12px;
      right: 12px;
      bottom: 12px;
      padding: 10px 12px;
      border-radius: 12px;
      background: var(--surf);
      border: 1px solid var(--outline);
      box-shadow: 0 8px 24px rgba(0, 0, 0, 0.14);
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      font-size: 12px;
      z-index: 10;
    }
    #overlay.show { display: flex; }
    #overlay-msg { color: var(--text); min-width: 0; overflow: hidden; text-overflow: ellipsis; }
    #keybar {
      display: none;
      align-items: center;
      gap: 5px;
      padding: 5px 8px calc(5px + env(safe-area-inset-bottom, 0px));
      background: var(--surf);
      border-top: 1px solid var(--outline);
      overflow-x: auto;
      -webkit-overflow-scrolling: touch;
      flex-shrink: 0;
      scrollbar-width: none;
    }
    #keybar::-webkit-scrollbar { display: none; }
    #keybar.show { display: flex; }
    .vk {
      appearance: none;
      flex: 0 0 auto;
      min-width: 34px;
      height: 30px;
      padding: 0 8px;
      border-radius: 8px;
      border: 1px solid var(--outline);
      background: var(--key-bg);
      color: var(--text);
      font-family: "JetBrains Mono", ui-monospace, SFMono-Regular, monospace;
      font-size: 11.5px;
      font-weight: 600;
      cursor: pointer;
      user-select: none;
      -webkit-user-select: none;
      touch-action: manipulation;
    }
    .vk:active { opacity: 0.7; }
    .vk.active {
      background: var(--key-active);
      color: var(--key-active-fg);
      border-color: transparent;
    }
    @media (max-width: 560px) {
      .hide-sm { display: none !important; }
    }
  </style>
</head>
<body>
  <div id="app">
    <div id="topbar">
      <div class="tb-left">
        <span id="status-dot" class="dot"></span>
        <span class="title">Terminal</span>
        <span id="user-badge" class="badge${info.isRoot ? " root" : ""}">${safeUser}</span>
        <span id="meta-label" class="meta hide-sm">${safeUserHost}</span>
      </div>
      <div class="tb-right">
        <button type="button" id="btn-keys" class="tb-btn" title="Tampilkan tombol cepat">Keys</button>
        <button type="button" id="btn-paste" class="tb-btn" title="Tempel dari clipboard">Tempel</button>
        <button type="button" id="btn-clear" class="tb-btn hide-sm" title="Bersihkan layar">Clear</button>
        <button type="button" id="btn-reconnect" class="tb-btn">Sesi Baru</button>
        <a href="/" class="tb-btn hide-sm">Kembali</a>
      </div>
    </div>

    <div id="term-stage">
      <div id="terminal"></div>
      <div id="fallback">
        <pre id="fallback-out"></pre>
        <form id="fallback-form">
          <input id="fallback-in" type="text" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="Mode darurat (ketik perintah lalu Enter)..." />
          <button type="submit" class="tb-btn">Kirim</button>
        </form>
      </div>
      <div id="overlay">
        <span id="overlay-msg">Koneksi terputus.</span>
        <button type="button" id="btn-overlay-retry" class="tb-btn active">Sambung Ulang</button>
      </div>
    </div>

    <div id="keybar" aria-label="Tombol cepat terminal">
      <button type="button" class="vk" data-seq="\\x1b">ESC</button>
      <button type="button" class="vk" data-seq="\\t">TAB</button>
      <button type="button" class="vk" id="vk-ctrl" data-mod="ctrl">CTRL</button>
      <button type="button" class="vk" id="vk-alt" data-mod="alt">ALT</button>
      <button type="button" class="vk" data-seq="\\x1b[A" aria-label="Panah atas">↑</button>
      <button type="button" class="vk" data-seq="\\x1b[B" aria-label="Panah bawah">↓</button>
      <button type="button" class="vk" data-seq="\\x1b[D" aria-label="Panah kiri">←</button>
      <button type="button" class="vk" data-seq="\\x1b[C" aria-label="Panah kanan">→</button>
      <button type="button" class="vk" data-seq="\\x03">^C</button>
      <button type="button" class="vk" data-seq="\\x04">^D</button>
      <button type="button" class="vk" data-seq="\\x0c">^L</button>
      <button type="button" class="vk" data-seq="|">|</button>
      <button type="button" class="vk" data-seq="/">/</button>
      <button type="button" class="vk" data-seq="-">-</button>
      <button type="button" class="vk" data-seq="~">~</button>
      <button type="button" class="vk" id="vk-paste">Tempel</button>
    </div>
  </div>

  <script>
    (function() {
      const INIT = ${initMeta};
      const params = new URLSearchParams(location.search);
      const isEmbed = params.get("embed") === "1";
      if (isEmbed) document.body.classList.add("embedded");

      const THEMES = {
        light: {
          background: "#ffffff", foreground: "#111827", cursor: "#18181b", cursorAccent: "#ffffff",
          selectionBackground: "rgba(37, 99, 235, 0.22)",
          black: "#18181b", red: "#dc2626", green: "#059669", yellow: "#b45309",
          blue: "#2563eb", magenta: "#7c3aed", cyan: "#0891b2", white: "#e5e7eb",
          brightBlack: "#6b7280", brightRed: "#ef4444", brightGreen: "#10b981", brightYellow: "#d97706",
          brightBlue: "#3b82f6", brightMagenta: "#8b5cf6", brightCyan: "#06b6d4", brightWhite: "#f9fafb"
        },
        charcoal: {
          background: "#0d0f12", foreground: "#eceef2", cursor: "#8ab4f8", cursorAccent: "#0d0f12",
          selectionBackground: "rgba(138, 180, 248, 0.28)",
          black: "#1c1f26", red: "#f87171", green: "#4ade80", yellow: "#fbbf24",
          blue: "#60a5fa", magenta: "#c084fc", cyan: "#22d3ee", white: "#e5e7eb",
          brightBlack: "#6b7280", brightRed: "#fca5a5", brightGreen: "#86efac", brightYellow: "#fde68a",
          brightBlue: "#93c5fd", brightMagenta: "#d8b4fe", brightCyan: "#67e8f9", brightWhite: "#ffffff"
        },
        sage: {
          background: "#111411", foreground: "#e2e3de", cursor: "#a6d3a0", cursorAccent: "#111411",
          selectionBackground: "rgba(166, 211, 160, 0.28)"
        },
        ocean: {
          background: "#0f131a", foreground: "#e2e4ea", cursor: "#8ab4f8", cursorAccent: "#0f131a",
          selectionBackground: "rgba(138, 180, 248, 0.28)"
        },
        peach: {
          background: "#171210", foreground: "#ede0db", cursor: "#ffb59b", cursorAccent: "#171210",
          selectionBackground: "rgba(255, 181, 155, 0.28)"
        },
        violet: {
          background: "#131117", foreground: "#e6e0e9", cursor: "#d0bcff", cursorAccent: "#131117",
          selectionBackground: "rgba(208, 188, 255, 0.28)"
        }
      };

      let term = null;
      let fitAddon = null;
      let ws = null;
      let fallbackMode = false;
      let modCtrl = false;
      let modAlt = false;
      let curTheme = "light";
      let connState = "connecting";
      let lastInfo = INIT;
      let fitTimer = null;
      const enc = new TextEncoder();
      const dec = new TextDecoder("utf-8", { fatal: false });

      const elApp = document.getElementById("app");
      const elDot = document.getElementById("status-dot");
      const elBadge = document.getElementById("user-badge");
      const elMeta = document.getElementById("meta-label");
      const elOverlay = document.getElementById("overlay");
      const elOverlayMsg = document.getElementById("overlay-msg");
      const elKeybar = document.getElementById("keybar");
      const elBtnKeys = document.getElementById("btn-keys");
      const elVkCtrl = document.getElementById("vk-ctrl");
      const elVkAlt = document.getElementById("vk-alt");
      const elFallback = document.getElementById("fallback");
      const elFallbackOut = document.getElementById("fallback-out");
      const elFallbackIn = document.getElementById("fallback-in");
      const elTerminal = document.getElementById("terminal");

      function notifyParent(payload) {
        if (!isEmbed || window.parent === window) return;
        try { window.parent.postMessage(Object.assign({ source: "agy-terminal" }, payload), location.origin); } catch (e) {}
      }

      function applyTheme(name) {
        const t = (name && THEMES[name]) ? name : "light";
        curTheme = t;
        if (t === "light") document.documentElement.removeAttribute("data-theme");
        else document.documentElement.setAttribute("data-theme", t);
        if (term) {
          const base = t === "light" ? THEMES.light : Object.assign({}, THEMES.charcoal, THEMES[t]);
          term.options.theme = base;
        }
      }

      function readStoredTheme() {
        try { return localStorage.getItem("m3_theme") || "light"; } catch (e) { return "light"; }
      }
      applyTheme(readStoredTheme());
      window.addEventListener("storage", (ev) => {
        if (ev.key === "m3_theme") applyTheme(ev.newValue || "light");
      });

      function setState(state, message) {
        connState = state;
        elDot.className = "dot" + (state === "connected" ? " ok" : (state === "error" || state === "closed" ? " err" : ""));
        if (state === "connected") {
          elOverlay.classList.remove("show");
        } else if (message && (state === "closed" || state === "error")) {
          elOverlayMsg.textContent = message;
          elOverlay.classList.add("show");
        }
        notifyParent({ type: "status", state, message: message || "", info: lastInfo });
      }

      function updateMeta(info) {
        if (!info) return;
        lastInfo = Object.assign({}, lastInfo, info);
        elBadge.textContent = lastInfo.isRoot ? "root" : (lastInfo.user || "user");
        elBadge.className = "badge" + (lastInfo.isRoot ? " root" : "");
        elMeta.textContent = (lastInfo.user || "user") + "@" + (lastInfo.host || "server");
        notifyParent({ type: "status", state: connState, info: lastInfo });
      }

      function setKeybar(open) {
        elKeybar.classList.toggle("show", Boolean(open));
        elBtnKeys.classList.toggle("active", Boolean(open));
        requestFit();
        notifyParent({ type: "keybar", open: Boolean(open) });
      }

      const prefersTouch = (window.matchMedia && window.matchMedia("(pointer: coarse)").matches) || window.innerWidth < 768;
      if (prefersTouch) setKeybar(true);

      function clearMods() {
        modCtrl = false;
        modAlt = false;
        elVkCtrl.classList.remove("active");
        elVkAlt.classList.remove("active");
      }

      function applyMods(str) {
        if (!str || (!modCtrl && !modAlt)) return str;
        const first = str.charCodeAt(0);
        let out = str;
        if (modCtrl && str.length === 1) {
          if (first >= 64 && first <= 127) out = String.fromCharCode(first & 0x1f);
          else if (first === 32) out = "\\x00";
        }
        if (modAlt) out = "\\x1b" + out;
        clearMods();
        return out;
      }

      function sendBytes(u8) {
        if (!ws || ws.readyState !== WebSocket.OPEN || !u8 || !u8.length) return;
        const packet = new Uint8Array(1 + u8.length);
        packet[0] = 0x00;
        packet.set(u8, 1);
        ws.send(packet);
      }

      function sendInput(str) {
        if (!str) return;
        sendBytes(enc.encode(str));
      }

      function sendResize(cols, rows) {
        if (!ws || ws.readyState !== WebSocket.OPEN) return;
        const c = Math.max(10, Math.min(500, cols | 0));
        const r = Math.max(4, Math.min(200, rows | 0));
        const p = new Uint8Array(5);
        p[0] = 0x01;
        p[1] = (c >> 8) & 0xff;
        p[2] = c & 0xff;
        p[3] = (r >> 8) & 0xff;
        p[4] = r & 0xff;
        ws.send(p);
      }

      function stripAnsi(s) {
        return s.replace(/\\x1b\\[[0-9;?]*[ -/]*[@-~]/g, "").replace(/\\x1b\\][^\\x07\\x1b]*(?:\\x07|\\x1b\\\\)/g, "");
      }

      function requestFit() {
        clearTimeout(fitTimer);
        fitTimer = setTimeout(() => {
          if (window.visualViewport) {
            elApp.style.height = Math.round(window.visualViewport.height) + "px";
          } else {
            elApp.style.height = "100%";
          }
          if (fitAddon && term) {
            try {
              fitAddon.fit();
              sendResize(term.cols, term.rows);
            } catch (e) {}
          }
        }, 40);
      }

      function loadScript(src) {
        return new Promise((resolve, reject) => {
          const s = document.createElement("script");
          s.src = src;
          s.async = true;
          s.onload = () => resolve();
          s.onerror = () => reject(new Error("load failed: " + src));
          document.head.appendChild(s);
        });
      }

      async function loadXtermAssets() {
        const cssEl = document.getElementById("xterm-css");
        cssEl.onerror = () => {
          cssEl.onerror = null;
          cssEl.href = "https://unpkg.com/@xterm/xterm@5.5.0/css/xterm.css";
        };
        const sets = [
          [
            "https://cdn.jsdelivr.net/npm/@xterm/xterm@5.5.0/lib/xterm.min.js",
            "https://cdn.jsdelivr.net/npm/@xterm/addon-fit@0.10.0/lib/addon-fit.min.js",
            "https://cdn.jsdelivr.net/npm/@xterm/addon-web-links@0.11.0/lib/addon-web-links.min.js"
          ],
          [
            "https://unpkg.com/@xterm/xterm@5.5.0/lib/xterm.js",
            "https://unpkg.com/@xterm/addon-fit@0.10.0/lib/addon-fit.js",
            "https://unpkg.com/@xterm/addon-web-links@0.11.0/lib/addon-web-links.js"
          ]
        ];
        for (const urls of sets) {
          try {
            await loadScript(urls[0]);
            await loadScript(urls[1]);
            try { await loadScript(urls[2]); } catch (e) {}
            if (window.Terminal && window.FitAddon) return true;
          } catch (e) {}
        }
        return false;
      }

      function connectWs() {
        if (!INIT.supported) {
          setState("error", INIT.reason || "Terminal tidak didukung pada platform ini.");
          return;
        }
        if (ws) {
          try { ws.onclose = null; ws.close(); } catch (e) {}
          ws = null;
        }
        const cols = term ? term.cols : 80;
        const rows = term ? term.rows : 24;
        const proto = location.protocol === "https:" ? "wss:" : "ws:";
        const qs = new URLSearchParams({ cols: String(cols), rows: String(rows) });
        const reqCwd = params.get("cwd");
        if (reqCwd) qs.set("cwd", reqCwd);
        setState("connecting", "Menghubungkan...");

        const sock = new WebSocket(proto + "//" + location.host + "/terminal/ws?" + qs.toString());
        sock.binaryType = "arraybuffer";
        ws = sock;

        sock.onopen = () => {
          setState("connected", "Terhubung");
          if (term) {
            requestFit();
            term.focus();
          } else if (fallbackMode) {
            elFallbackIn.focus();
          }
        };

        sock.onmessage = (ev) => {
          if (typeof ev.data === "string") {
            try {
              const msg = JSON.parse(ev.data);
              if (msg.t === "ready") {
                updateMeta(msg);
                setState("connected", "Terhubung");
                requestFit();
              } else if (msg.t === "exit") {
                setState("closed", "Sesi berakhir (exit " + (msg.code ?? 0) + ").");
              } else if (msg.t === "error") {
                setState("error", msg.message || "Terminal error.");
              }
            } catch (e) {}
            return;
          }
          const bytes = new Uint8Array(ev.data);
          if (term) {
            term.write(bytes);
          } else if (fallbackMode) {
            elFallbackOut.textContent += stripAnsi(dec.decode(bytes, { stream: true }));
            if (elFallbackOut.textContent.length > 60000) {
              elFallbackOut.textContent = elFallbackOut.textContent.slice(-45000);
            }
            elFallbackOut.scrollTop = elFallbackOut.scrollHeight;
          }
        };

        sock.onerror = () => {
          if (ws !== sock) return;
          setState("error", "Koneksi WebSocket gagal.");
        };

        sock.onclose = (ev) => {
          if (ws !== sock) return;
          if (connState !== "closed" && connState !== "error") {
            setState("closed", ev.code === 1000 ? "Sesi ditutup." : "Koneksi terputus (" + (ev.code || "closed") + ").");
          }
        };
      }

      async function pasteFromClipboard() {
        try {
          if (navigator.clipboard && navigator.clipboard.readText) {
            const text = await navigator.clipboard.readText();
            if (text) {
              sendInput(text);
              if (term) term.focus();
              return;
            }
          }
        } catch (e) {}
        const manual = window.prompt("Tempel teks untuk dikirim ke terminal:");
        if (manual) sendInput(manual);
        if (term) term.focus();
      }

      elBtnKeys.addEventListener("click", () => setKeybar(!elKeybar.classList.contains("show")));
      document.getElementById("btn-paste").addEventListener("click", pasteFromClipboard);
      document.getElementById("vk-paste").addEventListener("click", pasteFromClipboard);
      document.getElementById("btn-clear").addEventListener("click", () => { if (term) { term.clear(); term.focus(); } else { elFallbackOut.textContent = ""; } });
      document.getElementById("btn-reconnect").addEventListener("click", () => {
        if (term) term.reset();
        else elFallbackOut.textContent = "";
        connectWs();
      });
      document.getElementById("btn-overlay-retry").addEventListener("click", () => {
        if (term) term.reset();
        else elFallbackOut.textContent = "";
        connectWs();
      });

      elKeybar.addEventListener("click", (ev) => {
        const btn = ev.target.closest(".vk");
        if (!btn) return;
        const mod = btn.getAttribute("data-mod");
        if (mod === "ctrl") {
          modCtrl = !modCtrl;
          elVkCtrl.classList.toggle("active", modCtrl);
          if (term) term.focus();
          return;
        }
        if (mod === "alt") {
          modAlt = !modAlt;
          elVkAlt.classList.toggle("active", modAlt);
          if (term) term.focus();
          return;
        }
        const rawSeq = btn.getAttribute("data-seq");
        if (rawSeq !== null) {
          const decoded = rawSeq.replace(/\\\\x([0-9a-fA-F]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16))).replace(/\\\\t/g, "\\t");
          sendInput(decoded);
          clearMods();
          if (term) term.focus();
        }
      });

      document.getElementById("fallback-form").addEventListener("submit", (ev) => {
        ev.preventDefault();
        sendInput(elFallbackIn.value + "\\r");
        elFallbackIn.value = "";
      });

      window.addEventListener("message", (ev) => {
        if (ev.origin !== location.origin || !ev.data || typeof ev.data !== "object") return;
        const d = ev.data;
        if (d.type === "agy-theme") applyTheme(d.theme);
        else if (d.type === "agy-terminal-reconnect") {
          if (term) term.reset();
          else elFallbackOut.textContent = "";
          connectWs();
        } else if (d.type === "agy-terminal-toggle-keys") {
          setKeybar(!elKeybar.classList.contains("show"));
        } else if (d.type === "agy-terminal-focus") {
          requestFit();
          if (term) term.focus();
        } else if (d.type === "agy-terminal-resize") {
          requestFit();
        }
      });

      window.addEventListener("resize", requestFit);
      if (window.visualViewport) window.visualViewport.addEventListener("resize", requestFit);

      (async function init() {
        const hasXterm = await loadXtermAssets();
        if (hasXterm) {
          const baseTheme = curTheme === "light" ? THEMES.light : Object.assign({}, THEMES.charcoal, THEMES[curTheme]);
          const isMobile = window.innerWidth < 640;
          term = new window.Terminal({
            fontFamily: '"JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, monospace',
            fontSize: isMobile ? 12 : 13,
            lineHeight: 1.25,
            cursorBlink: true,
            scrollback: 5000,
            allowProposedApi: true,
            macOptionIsMeta: true,
            theme: baseTheme
          });
          fitAddon = new window.FitAddon.FitAddon();
          term.loadAddon(fitAddon);
          if (window.WebLinksAddon && window.WebLinksAddon.WebLinksAddon) {
            try { term.loadAddon(new window.WebLinksAddon.WebLinksAddon()); } catch (e) {}
          }
          term.open(elTerminal);
          term.onData((data) => sendInput(applyMods(data)));
          term.onBinary((data) => {
            const u8 = new Uint8Array(data.length);
            for (let i = 0; i < data.length; i++) u8[i] = data.charCodeAt(i) & 0xff;
            sendBytes(u8);
          });
          term.onResize((sz) => sendResize(sz.cols, sz.rows));
          term.attachCustomKeyEventHandler((ev) => {
            if (ev.type === "keydown" && ev.ctrlKey && ev.shiftKey && ev.code === "KeyC") {
              const sel = term.getSelection();
              if (sel && navigator.clipboard) navigator.clipboard.writeText(sel).catch(() => {});
              return false;
            }
            if (ev.type === "keydown" && ev.ctrlKey && ev.shiftKey && ev.code === "KeyV") {
              pasteFromClipboard();
              return false;
            }
            if (ev.type === "keydown" && ev.ctrlKey && ev.shiftKey && ev.code === "KeyK") {
              term.clear();
              return false;
            }
            return true;
          });
          if (window.ResizeObserver) {
            new ResizeObserver(() => requestFit()).observe(elTerminal);
          }
          requestFit();
        } else {
          fallbackMode = true;
          elTerminal.style.display = "none";
          elFallback.style.display = "flex";
          elFallbackOut.textContent = "xterm.js CDN tidak terjangkau — memakai mode darurat teks polos.\\n";
        }
        connectWs();
      })();
    })();
  </script>
</body>
</html>`;
}

function createTerminalManager(cfg) {
  const pythonBin = findPythonWithPty();
  const shell = resolveShell();
  const identity = getIdentityInfo();
  const sessions = new Map();
  let nextId = 1;

  function getStatus() {
    const supported = Boolean(pythonBin);
    return {
      ok: true,
      supported,
      reason: supported ? "" : "Backend PTY membutuhkan Python 3 (modul pty) pada Linux/macOS/Termux.",
      user: identity.user,
      isRoot: identity.isRoot,
      host: identity.host,
      shell,
      cwd: resolveCwd("", cfg),
      activeSessions: sessions.size,
      maxSessions: MAX_SESSIONS
    };
  }

  function handleHttp(req, res, url, isAuthedFn) {
    if (!isAuthedFn(req)) {
      res.writeHead(302, { Location: "/" });
      return res.end();
    }
    if (url.pathname === "/terminal") {
      res.writeHead(302, { Location: "/terminal/" + (url.search || "") });
      return res.end();
    }
    const status = getStatus();
    const html = renderTerminalHtml(status);
    res.writeHead(200, {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store, no-cache, must-revalidate",
      "X-Frame-Options": "SAMEORIGIN",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer"
    });
    return res.end(req.method === "HEAD" ? undefined : html);
  }

  function handleUpgrade(req, socket, head, isAuthedFn) {
    let url;
    try { url = new URL(req.url, "http://localhost"); } catch (e) { return socket.destroy(); }
    if (url.pathname !== "/terminal/ws") {
      socket.write("HTTP/1.1 404 Not Found\r\n\r\n");
      return socket.destroy();
    }
    if (!isAuthedFn(req)) {
      socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
      return socket.destroy();
    }
    if (!isSameOriginUpgrade(req)) {
      socket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
      return socket.destroy();
    }
    if (sessions.size >= MAX_SESSIONS) {
      socket.write("HTTP/1.1 429 Too Many Requests\r\n\r\n");
      return socket.destroy();
    }
    const wsKey = req.headers["sec-websocket-key"];
    if (!wsKey) {
      socket.write("HTTP/1.1 400 Bad Request\r\n\r\n");
      return socket.destroy();
    }

    const cols = clampInt(url.searchParams.get("cols"), 10, 500, 80);
    const rows = clampInt(url.searchParams.get("rows"), 4, 200, 24);
    const cwd = resolveCwd(url.searchParams.get("cwd") || "", cfg);
    const sid = nextId++;

    const accept = crypto.createHash("sha1").update(String(wsKey).trim() + WS_MAGIC).digest("base64");
    socket.setNoDelay(true);
    socket.write([
      "HTTP/1.1 101 Switching Protocols",
      "Upgrade: websocket",
      "Connection: Upgrade",
      `Sec-WebSocket-Accept: ${accept}`
    ].join("\r\n") + "\r\n\r\n");

    const usePythonPty = Boolean(pythonBin);
    const isWin = process.platform === "win32";
    const fallbackShell = isWin ? (process.env.COMSPEC || "powershell.exe") : (shell || "/bin/sh");
    const fallbackBase = path.basename(fallbackShell).toLowerCase();
    const fallbackArgs = isWin
      ? (fallbackBase.includes("powershell") || fallbackBase.includes("pwsh") ? ["-NoLogo"] : [])
      : (["bash", "zsh", "fish", "ksh"].includes(fallbackBase) ? ["-i"] : ["-i"]);
    const childEnv = { ...process.env, TERM: "xterm-256color" };
    delete childEnv.AGY_WEB_PASSWORD;

    const proc = usePythonPty
      ? spawn(pythonBin, ["-u", "-c", PY_PTY_SCRIPT, shell, cwd, String(cols), String(rows)], {
          stdio: ["pipe", "pipe", "pipe"],
          cwd,
          env: process.env
        })
      : spawn(fallbackShell, fallbackArgs, {
          stdio: ["pipe", "pipe", "pipe"],
          cwd,
          env: childEnv
        });

    let closed = false;
    let lastSeen = Date.now();
    let pingTimer = null;
    let killTimer1 = null;
    let killTimer2 = null;

    const sendWs = (opcode, buf) => {
      if (closed || socket.destroyed) return false;
      try {
        return socket.write(encodeWsFrame(opcode, buf));
      } catch (e) {
        cleanup();
        return false;
      }
    };

    const sendJson = (obj) => sendWs(0x1, Buffer.from(JSON.stringify(obj), "utf8"));

    const cleanup = (fromProcExit = false) => {
      if (closed) return;
      closed = true;
      sessions.delete(sid);
      if (pingTimer) { clearInterval(pingTimer); pingTimer = null; }
      try { proc.stdin.end(); } catch (e) {}
      if (!fromProcExit && proc.exitCode === null) {
        killTimer1 = setTimeout(() => {
          if (proc.exitCode === null) { try { proc.kill("SIGTERM"); } catch (e) {} }
        }, 550);
        killTimer2 = setTimeout(() => {
          if (proc.exitCode === null) { try { proc.kill("SIGKILL"); } catch (e) {} }
        }, 1250);
        killTimer1.unref?.();
        killTimer2.unref?.();
      }
      try { socket.end(); } catch (e) {}
      setTimeout(() => { try { socket.destroy(); } catch (e) {} }, 150).unref?.();
    };

    const session = { id: sid, proc, socket, cleanup };
    sessions.set(sid, session);

    sendJson({
      t: "ready",
      user: identity.user,
      isRoot: identity.isRoot,
      host: identity.host,
      cwd,
      shell: usePythonPty ? shell : fallbackShell,
      pid: proc.pid || 0,
      mode: usePythonPty ? "pty" : "pipe"
    });

    if (!usePythonPty) {
      const hint = isWin
        ? "[agy-web] Mode pipe aktif (Windows). Terminal dasar siap dipakai.\r\n"
        : (process.platform === "darwin"
            ? "[agy-web] Mode pipe aktif (Python 3 tidak ditemukan). Untuk full PTY/TUI: brew install python3\r\n"
            : "[agy-web] Mode pipe aktif (Python 3 tidak ditemukan). Untuk full PTY/TUI: pkg install python (Termux) atau sudo apt install python3\r\n");
      sendWs(0x2, Buffer.from(hint, "utf8"));
    }

    pingTimer = setInterval(() => {
      if (closed) return;
      if (Date.now() - lastSeen > HEARTBEAT_TIMEOUT_MS) {
        return cleanup();
      }
      sendWs(0x9, Buffer.alloc(0));
    }, HEARTBEAT_MS);
    pingTimer.unref?.();

    proc.stdout.on("data", (chunk) => {
      if (closed || !chunk.length) return;
      const ok = sendWs(0x2, chunk);
      if (!ok && !closed) {
        proc.stdout.pause();
        socket.once("drain", () => { if (!closed) proc.stdout.resume(); });
      }
    });

    let errTail = "";
    proc.stderr.on("data", (chunk) => {
      errTail = (errTail + chunk.toString("utf8")).slice(-512);
      if (!usePythonPty && !closed && chunk.length) {
        sendWs(0x2, chunk);
      }
    });

    proc.on("error", (err) => {
      sendJson({ t: "error", message: err.message || "Gagal menjalankan PTY shell." });
      cleanup(true);
    });

    proc.on("exit", (code) => {
      if (!closed) {
        if (code === 127 && errTail) {
          sendJson({ t: "error", message: errTail.trim() });
        }
        sendJson({ t: "exit", code: code ?? 0 });
        try { sendWs(0x8, Buffer.alloc(0)); } catch (e) {}
      }
      cleanup(true);
    });

    const writePty = (buf) => {
      if (closed || proc.exitCode !== null || !proc.stdin.writable) return;
      try {
        const ok = proc.stdin.write(buf);
        if (!ok && !closed) {
          socket.pause();
          proc.stdin.once("drain", () => { if (!closed) socket.resume(); });
        }
      } catch (e) {}
    };

    let wsBuf = head && head.length ? Buffer.from(head) : Buffer.alloc(0);
    let fragOpcode = 0;
    let fragParts = [];
    let fragSize = 0;

    const handleCompleteMessage = (opcode, payload) => {
      if (opcode === 0x2) {
        if (!payload.length) return;
        const tag = payload[0];
        if (tag === 0x00 && payload.length > 1) {
          const raw = payload.subarray(1);
          writePty(usePythonPty ? framePtyPacket(0, raw) : raw);
        } else if (tag === 0x01 && payload.length >= 5) {
          if (usePythonPty) writePty(encodeResizePacket(payload.readUInt16BE(1), payload.readUInt16BE(3)));
        }
        return;
      }
      if (opcode === 0x1) {
        try {
          const msg = JSON.parse(payload.toString("utf8"));
          if (msg.t === "i" && typeof msg.d === "string" && msg.d.length) {
            const raw = Buffer.from(msg.d, "utf8");
            writePty(usePythonPty ? framePtyPacket(0, raw) : raw);
          } else if (msg.t === "r") {
            if (usePythonPty) writePty(encodeResizePacket(msg.cols, msg.rows));
          } else if (msg.t === "p") {
            sendJson({ t: "pong" });
          }
        } catch (e) {}
      }
    };

    const failClose = (code) => {
      const b = Buffer.allocUnsafe(2);
      b.writeUInt16BE(code, 0);
      sendWs(0x8, b);
      cleanup();
    };

    const processFrames = () => {
      while (wsBuf.length >= 2 && !closed) {
        const b0 = wsBuf[0];
        const b1 = wsBuf[1];
        const fin = (b0 & 0x80) !== 0;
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
          if (hi !== 0 || lo > MAX_WS_PAYLOAD) return failClose(1009);
          len = lo;
          offset = 10;
        }
        if (len > MAX_WS_PAYLOAD) return failClose(1009);
        const maskLen = masked ? 4 : 0;
        if (wsBuf.length < offset + maskLen + len) return;

        const maskKey = masked ? wsBuf.subarray(offset, offset + 4) : null;
        const payload = Buffer.from(wsBuf.subarray(offset + maskLen, offset + maskLen + len));
        wsBuf = wsBuf.subarray(offset + maskLen + len);
        if (masked) {
          for (let i = 0; i < payload.length; i++) payload[i] ^= maskKey[i & 3];
        }
        lastSeen = Date.now();

        if (opcode === 0x8) {
          sendWs(0x8, Buffer.alloc(0));
          return cleanup();
        }
        if (opcode === 0x9) {
          sendWs(0xA, payload);
          continue;
        }
        if (opcode === 0xA) continue;

        if (opcode === 0x1 || opcode === 0x2) {
          if (fin) {
            handleCompleteMessage(opcode, payload);
          } else {
            fragOpcode = opcode;
            fragParts = [payload];
            fragSize = payload.length;
          }
        } else if (opcode === 0x0 && fragOpcode) {
          fragSize += payload.length;
          if (fragSize > MAX_WS_PAYLOAD) return failClose(1009);
          fragParts.push(payload);
          if (fin) {
            const full = Buffer.concat(fragParts);
            const op = fragOpcode;
            fragOpcode = 0;
            fragParts = [];
            fragSize = 0;
            handleCompleteMessage(op, full);
          }
        }
      }
    };

    if (wsBuf.length) processFrames();
    socket.on("data", (chunk) => {
      if (closed) return;
      wsBuf = wsBuf.length ? Buffer.concat([wsBuf, chunk]) : chunk;
      processFrames();
    });
    socket.on("end", () => cleanup());
    socket.on("error", () => cleanup());
    socket.on("close", () => cleanup());
  }

  function stopAll() {
    for (const s of [...sessions.values()]) {
      try { s.cleanup(); } catch (e) {}
    }
    sessions.clear();
  }

  return {
    getStatus,
    handleHttp,
    handleUpgrade,
    stopAll
  };
}

module.exports = { createTerminalManager };
