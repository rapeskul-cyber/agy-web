"use strict";

const fs = require("fs");
const path = require("path");
const https = require("https");
const { execFileSync, execFile } = require("child_process");

const DEFAULT_REPO = "rapeskul-cyber/agy-web";
const DEFAULT_BRANCH = "main";
const CHECK_CACHE_MS = 30 * 60 * 1000;

function readPackageVersion(projectRoot) {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(projectRoot, "package.json"), "utf8"));
    return pkg.version || "1.0.0";
  } catch (e) {
    return "1.0.0";
  }
}

function parseRepoSlug(remoteUrl) {
  if (!remoteUrl) return DEFAULT_REPO;
  const s = String(remoteUrl).trim();
  const m = s.match(/github\.com[:/]([^/\s]+\/[^/\s]+?)(?:\.git)?\/?$/i);
  return m ? m[1] : DEFAULT_REPO;
}

function gitRun(projectRoot, args, timeout = 8000) {
  return execFileSync("git", args, {
    cwd: projectRoot,
    encoding: "utf8",
    timeout,
    stdio: ["ignore", "pipe", "pipe"]
  }).trim();
}

function gitExecAsync(projectRoot, args, timeout = 30000) {
  return new Promise((resolve) => {
    execFile("git", args, {
      cwd: projectRoot,
      encoding: "utf8",
      timeout,
      maxBuffer: 2 * 1024 * 1024
    }, (err, stdout, stderr) => {
      resolve({
        ok: !err,
        stdout: String(stdout || "").trim(),
        stderr: String(stderr || "").trim(),
        error: err ? (String(stderr || stdout || err.message).trim()) : ""
      });
    });
  });
}

function fetchGithubCommit(repoSlug, branch) {
  return new Promise((resolve, reject) => {
    const req = https.request({
      hostname: "api.github.com",
      path: `/repos/${repoSlug}/commits/${encodeURIComponent(branch)}`,
      method: "GET",
      timeout: 6000,
      headers: {
        "Accept": "application/vnd.github+json",
        "User-Agent": "agy-web-updater"
      }
    }, (res) => {
      let body = "";
      res.on("data", (c) => { body += c; if (body.length > 262144) res.destroy(); });
      res.on("end", () => {
        if (res.statusCode !== 200) return reject(new Error(`GitHub API HTTP ${res.statusCode}`));
        try {
          const j = JSON.parse(body);
          const fullSha = String(j.sha || "");
          resolve({
            sha: fullSha.slice(0, 7),
            fullSha,
            message: String(j.commit?.message || "").split(/\r?\n/)[0].slice(0, 140),
            date: j.commit?.committer?.date || j.commit?.author?.date || ""
          });
        } catch (e) {
          reject(e);
        }
      });
    });
    req.on("timeout", () => { req.destroy(); reject(new Error("timeout")); });
    req.on("error", reject);
    req.end();
  });
}

function createUpdater(cfg) {
  const projectRoot = cfg.projectRoot;
  let cache = null;
  let cacheAt = 0;

  function getLocalInfo() {
    const version = readPackageVersion(projectRoot);
    const isGit = fs.existsSync(path.join(projectRoot, ".git"));
    if (!isGit) {
      return {
        isGit: false,
        version,
        repo: DEFAULT_REPO,
        repoUrl: `https://github.com/${DEFAULT_REPO}`,
        branch: DEFAULT_BRANCH,
        localSha: "",
        localFullSha: ""
      };
    }
    let remoteUrl = "";
    let branch = DEFAULT_BRANCH;
    let localSha = "";
    let localFullSha = "";
    try { remoteUrl = gitRun(projectRoot, ["config", "--get", "remote.origin.url"]); } catch (e) {}
    try { branch = gitRun(projectRoot, ["rev-parse", "--abbrev-ref", "HEAD"]) || DEFAULT_BRANCH; } catch (e) {}
    if (branch === "HEAD") branch = DEFAULT_BRANCH;
    try { localFullSha = gitRun(projectRoot, ["rev-parse", "HEAD"]); localSha = localFullSha.slice(0, 7); } catch (e) {}
    const repo = parseRepoSlug(remoteUrl);
    return {
      isGit: true,
      version,
      repo,
      repoUrl: `https://github.com/${repo}`,
      branch,
      localSha,
      localFullSha
    };
  }

  async function check(force = false) {
    if (!force && cache && Date.now() - cacheAt < CHECK_CACHE_MS) {
      return cache;
    }
    const local = getLocalInfo();
    const out = {
      ok: true,
      ...local,
      remoteSha: "",
      remoteMessage: "",
      remoteDate: "",
      updateAvailable: false,
      checkedAt: Date.now(),
      error: ""
    };

    try {
      const remote = await fetchGithubCommit(local.repo, local.branch);
      out.remoteSha = remote.sha;
      out.remoteMessage = remote.message;
      out.remoteDate = remote.date;
      if (local.localFullSha && remote.fullSha) {
        out.updateAvailable = local.localFullSha !== remote.fullSha;
      } else if (local.localSha && remote.sha) {
        out.updateAvailable = local.localSha !== remote.sha;
      }
    } catch (apiErr) {
      if (local.isGit) {
        const ls = await gitExecAsync(projectRoot, ["ls-remote", "origin", `refs/heads/${local.branch}`], 8000);
        if (ls.ok && ls.stdout) {
          const fullSha = ls.stdout.split(/\s+/)[0] || "";
          out.remoteSha = fullSha.slice(0, 7);
          if (local.localFullSha && fullSha) {
            out.updateAvailable = local.localFullSha !== fullSha;
          }
        } else {
          out.error = apiErr.message || "Gagal memeriksa update.";
        }
      } else {
        out.error = apiErr.message || "Gagal memeriksa update.";
      }
    }

    cache = out;
    cacheAt = Date.now();
    return out;
  }

  async function apply() {
    const local = getLocalInfo();
    if (!local.isGit) {
      return {
        ok: false,
        error: "Folder instalasi bukan repository git. Unduh pembaruan secara manual dari GitHub."
      };
    }
    const beforeSha = local.localSha;
    const pull = await gitExecAsync(projectRoot, ["pull", "--ff-only", "origin", local.branch], 45000);
    if (!pull.ok) {
      return {
        ok: false,
        beforeSha,
        error: pull.error || "Gagal menjalankan git pull --ff-only."
      };
    }
    const after = getLocalInfo();
    cache = null;
    cacheAt = 0;
    const updated = Boolean(beforeSha && after.localSha && beforeSha !== after.localSha);
    return {
      ok: true,
      updated,
      beforeSha,
      afterSha: after.localSha,
      repo: after.repo,
      repoUrl: after.repoUrl,
      needsRestart: updated,
      output: pull.stdout.slice(0, 600)
    };
  }

  return { getLocalInfo, check, apply };
}

module.exports = { createUpdater };
