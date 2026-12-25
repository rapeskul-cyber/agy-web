"use strict";

const { spawn } = require("child_process");
const fs = require("fs");

const TRY_CF_RE = /https:\/\/[a-z0-9-]+\.trycloudflare\.com/i;
const CANDIDATE_BINS = [
  "/usr/local/bin/cloudflared",
  "/usr/bin/cloudflared",
  "cloudflared",
];

function findCloudflaredBin() {
  for (const bin of CANDIDATE_BINS) {
    if (bin === "cloudflared") return bin;
    try {
      if (fs.existsSync(bin)) return bin;
    } catch (_) {}
  }
  return "";
}

function createQuickTunnelManager({ port = 8096, host = "127.0.0.1", bin = "" } = {}) {
  const targetPort = Number(port) || 8096;
  const rawHost = String(host || "127.0.0.1").trim();
  const targetHost = rawHost === "0.0.0.0" || !rawHost ? "127.0.0.1" : rawHost;
  const targetUrl = `http://${targetHost}:${targetPort}`;
  const binary = bin || findCloudflaredBin();

  let child = null;
  let starting = false;
  let url = "";
  let startedAt = null;
  let error = "";
  let tailLog = "";

  function getStatus() {
    return {
      ok: true,
      available: Boolean(binary),
      binary: binary || null,
      running: Boolean(child && !child.killed && url),
      starting: Boolean(starting),
      url: url || "",
      targetUrl,
      startedAt,
      error: error || "",
    };
  }

  function stop() {
    const proc = child;
    child = null;
    starting = false;
    url = "";
    startedAt = null;
    error = "";
    if (proc && !proc.killed) {
      try { proc.kill("SIGTERM"); } catch (_) {}
      const killTimer = setTimeout(() => {
        try { if (!proc.killed) proc.kill("SIGKILL"); } catch (_) {}
      }, 2500);
      if (typeof killTimer.unref === "function") killTimer.unref();
    }
    return getStatus();
  }

  function start({ timeoutMs = 25000 } = {}) {
    if (child && !child.killed && url) {
      return Promise.resolve(getStatus());
    }
    if (starting) {
      return new Promise((resolve) => {
        const wait = setInterval(() => {
          if (!starting) {
            clearInterval(wait);
            resolve(getStatus());
          }
        }, 200);
        setTimeout(() => {
          clearInterval(wait);
          resolve(getStatus());
        }, Math.max(2000, timeoutMs));
      });
    }
    if (!binary) {
      error = "Binary cloudflared tidak ditemukan di server.";
      return Promise.resolve({ ...getStatus(), ok: false });
    }

    stop();
    starting = true;
    error = "";
    tailLog = "";

    return new Promise((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        starting = false;
        clearTimeout(timer);
        resolve(getStatus());
      };

      let proc;
      try {
        proc = spawn(
          binary,
          ["tunnel", "--no-autoupdate", "--url", targetUrl],
          { stdio: ["ignore", "pipe", "pipe"] },
        );
      } catch (err) {
        error = `Gagal menjalankan cloudflared: ${err.message}`;
        done();
        return;
      }

      child = proc;

      const timer = setTimeout(() => {
        if (!url) {
          error = "Timeout menunggu URL trycloudflare.com.";
        }
        done();
      }, timeoutMs);

      const onChunk = (buf) => {
        const chunk = buf.toString("utf8");
        tailLog = (tailLog + chunk).slice(-3000);
        if (!url) {
          const m = tailLog.match(TRY_CF_RE);
          if (m) {
            url = m[0];
            startedAt = new Date().toISOString();
            error = "";
            done();
          }
        }
      };

      proc.stdout.on("data", onChunk);
      proc.stderr.on("data", onChunk);
      proc.on("error", (err) => {
        error = `Error cloudflared: ${err.message}`;
        if (child === proc) child = null;
        done();
      });
      proc.on("close", (code, sig) => {
        if (child === proc) child = null;
        if (!url && !error) {
          error = `cloudflared berhenti (code ${code ?? sig ?? "?"}).`;
        }
        url = "";
        startedAt = null;
        done();
      });
    });
  }

  return { getStatus, start, stop };
}

module.exports = { createQuickTunnelManager };
