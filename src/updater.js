"use strict";

const fs = require("fs");
const path = require("path");
const https = require("https");
const { execFileSync, execFile } = require("child_process");

const DEFAULT_REPO = "raxixi/agy-web";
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

function fetchJson(urlStr, timeout = 6000, redirectsLeft = 3) {
  return new Promise((resolve, reject) => {
    const u = new URL(urlStr);
    if (u.protocol !== "https:") return reject(new Error("Invalid redirect protocol"));
    const req = https.request({
      hostname: u.hostname,
      port: u.port || 443,
      path: u.pathname + u.search,
      method: "GET",
      timeout,
      headers: {
        "Accept": "application/vnd.github+json, application/json",
        "User-Agent": "agy-web-updater"
      }
    }, (res) => {
      const code = Number(res.statusCode || 0);
      if ([301, 302, 303, 307, 308].includes(code) && res.headers.location) {
        res.resume();
        if (redirectsLeft <= 0) return reject(new Error(`HTTP ${code} (too many redirects)`));
        try {
          const nextUrl = new URL(res.headers.location, u).toString();
          return resolve(fetchJson(nextUrl, timeout, redirectsLeft - 1));
        } catch (e) {
          return reject(e);
        }
      }
      let body = "";
      res.on("data", (c) => { body += c; if (body.length > 1048576) res.destroy(); });
      res.on("end", () => {
        if (code !== 200) return reject(new Error(`HTTP ${code}`));
        try {
          resolve(JSON.parse(body));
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

function classifyCommitMessage(rawMsg) {
  const full = String(rawMsg || "").trim();
  const lines = full.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  const subject = (lines[0] || "Update").slice(0, 180);
  const body = lines.slice(1).join("\n").slice(0, 400);
  const m = subject.match(/^([a-zA-Z]+)(?:\(([^)]+)\))?(!)?:\s*(.+)$/);
  if (!m) {
    return {
      type: "other",
      label: "Lainnya",
      scope: "",
      breaking: false,
      title: subject,
      subject,
      body
    };
  }
  const rawType = m[1].toLowerCase();
  const scope = (m[2] || "").trim().slice(0, 24);
  const breaking = Boolean(m[3]);
  const title = m[4].trim();
  let type = "other";
  let label = "Lainnya";
  if (rawType === "feat" || rawType === "feature") {
    type = "feat"; label = "Fitur";
  } else if (rawType === "fix" || rawType === "bugfix" || rawType === "hotfix") {
    type = "fix"; label = "Fix";
  } else if (rawType === "perf") {
    type = "perf"; label = "Performa";
  } else if (rawType === "refactor" || rawType === "style" || rawType === "ui") {
    type = "improve"; label = "Peningkatan";
  } else if (rawType === "docs" || rawType === "doc") {
    type = "docs"; label = "Docs";
  }
  return { type, label, scope, breaking, title, subject, body };
}

function summarizeCommits(items) {
  const s = { total: items.length, feat: 0, fix: 0, perf: 0, improve: 0, docs: 0, other: 0 };
  for (const it of items) {
    if (it && s[it.type] !== undefined) s[it.type] += 1;
    else s.other += 1;
  }
  return s;
}

function readLocalRecentCommits(projectRoot, limit = 30) {
  try {
    const out = gitRun(projectRoot, ["log", `-n`, String(limit), "--format=%H%x1f%h%x1f%cI%x1f%an%x1f%s"]);
    if (!out) return [];
    return out.split(/\r?\n/).filter(Boolean).map((line) => {
      const [fullSha, sha, date, author, msg] = line.split("\x1f");
      return {
        fullSha: fullSha || "",
        sha: sha || "",
        date: date || "",
        author: author || "",
        ...classifyCommitMessage(msg || "")
      };
    });
  } catch (e) {
    return [];
  }
}

async function fetchGithubHistory(repoSlug, branch, limit = 40) {
  const safeLimit = Math.max(5, Math.min(100, Number(limit) || 40));
  const j = await fetchJson(
    `https://api.github.com/repos/${repoSlug}/commits?sha=${encodeURIComponent(branch)}&per_page=${safeLimit}`,
    7000
  );
  if (!Array.isArray(j)) return [];
  return j.map((c) => {
    const fullSha = String(c.sha || "");
    return {
      fullSha,
      sha: fullSha.slice(0, 7),
      date: c.commit?.committer?.date || c.commit?.author?.date || "",
      author: c.commit?.author?.name || c.author?.login || "",
      url: c.html_url || `https://github.com/${repoSlug}/commit/${fullSha}`,
      ...classifyCommitMessage(c.commit?.message || "")
    };
  });
}

async function fetchGithubCommit(repoSlug, branch) {
  const j = await fetchJson(`https://api.github.com/repos/${repoSlug}/commits/${encodeURIComponent(branch)}`, 6000);
  const fullSha = String(j.sha || "");
  return {
    sha: fullSha.slice(0, 7),
    fullSha,
    message: String(j.commit?.message || "").split(/\r?\n/)[0].slice(0, 180),
    rawMessage: String(j.commit?.message || ""),
    date: j.commit?.committer?.date || j.commit?.author?.date || "",
    url: j.html_url || ""
  };
}

async function fetchGithubCompare(repoSlug, baseSha, headSha) {
  const j = await fetchJson(`https://api.github.com/repos/${repoSlug}/compare/${encodeURIComponent(baseSha)}...${encodeURIComponent(headSha)}`, 7000);
  const rawCommits = Array.isArray(j.commits) ? j.commits : [];
  const commits = rawCommits.slice(-30).reverse().map((c) => {
    const fullSha = String(c.sha || "");
    return {
      fullSha,
      sha: fullSha.slice(0, 7),
      date: c.commit?.committer?.date || c.commit?.author?.date || "",
      url: c.html_url || `https://github.com/${repoSlug}/commit/${fullSha}`,
      ...classifyCommitMessage(c.commit?.message || "")
    };
  });
  return {
    aheadBy: Number(j.ahead_by || commits.length || 0),
    behindBy: Number(j.behind_by || 0),
    compareUrl: j.html_url || `https://github.com/${repoSlug}/compare/${baseSha.slice(0, 7)}...${headSha.slice(0, 7)}`,
    commits
  };
}

async function fetchRemoteVersion(repoSlug, branch) {
  try {
    const pkg = await fetchJson(`https://raw.githubusercontent.com/${repoSlug}/${encodeURIComponent(branch)}/package.json`, 4500);
    return pkg && pkg.version ? String(pkg.version) : "";
  } catch (e) {
    return "";
  }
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
    const local = getLocalInfo();
    if (!force && cache && Date.now() - cacheAt < CHECK_CACHE_MS && cache.localFullSha === local.localFullSha) {
      return cache;
    }
    const out = {
      ok: true,
      ...local,
      remoteVersion: local.version,
      remoteSha: "",
      remoteFullSha: "",
      remoteMessage: "",
      remoteDate: "",
      aheadBy: 0,
      compareUrl: "",
      changelog: [],
      summary: { total: 0, feat: 0, fix: 0, perf: 0, improve: 0, docs: 0, other: 0 },
      localChangelog: local.isGit ? readLocalRecentCommits(projectRoot, 10) : [],
      updateAvailable: false,
      checkedAt: Date.now(),
      error: ""
    };

    try {
      const remote = await fetchGithubCommit(local.repo, local.branch);
      out.remoteSha = remote.sha;
      out.remoteFullSha = remote.fullSha;
      out.remoteMessage = remote.message;
      out.remoteDate = remote.date;
      if (local.localFullSha && remote.fullSha) {
        out.updateAvailable = local.localFullSha !== remote.fullSha;
      } else if (local.localSha && remote.sha) {
        out.updateAvailable = local.localSha !== remote.sha;
      }

      if (out.updateAvailable) {
        const [rv, cmp] = await Promise.all([
          fetchRemoteVersion(local.repo, local.branch),
          (local.localFullSha && remote.fullSha)
            ? fetchGithubCompare(local.repo, local.localFullSha, remote.fullSha).catch(() => null)
            : Promise.resolve(null)
        ]);
        if (rv) out.remoteVersion = rv;
        if (cmp && cmp.commits.length) {
          out.aheadBy = cmp.aheadBy || cmp.commits.length;
          out.compareUrl = cmp.compareUrl;
          out.changelog = cmp.commits;
        } else {
          out.aheadBy = 1;
          out.compareUrl = remote.url || `${local.repoUrl}/commits/${local.branch}`;
          out.changelog = [{
            fullSha: remote.fullSha,
            sha: remote.sha,
            date: remote.date,
            url: remote.url || `${local.repoUrl}/commit/${remote.fullSha}`,
            ...classifyCommitMessage(remote.rawMessage || remote.message)
          }];
        }
        out.summary = summarizeCommits(out.changelog);
      } else {
        out.summary = summarizeCommits(out.localChangelog);
      }
    } catch (apiErr) {
      if (local.isGit) {
        const ls = await gitExecAsync(projectRoot, ["ls-remote", "origin", `refs/heads/${local.branch}`], 8000);
        if (ls.ok && ls.stdout) {
          const fullSha = ls.stdout.split(/\s+/)[0] || "";
          out.remoteFullSha = fullSha;
          out.remoteSha = fullSha.slice(0, 7);
          if (local.localFullSha && fullSha) {
            out.updateAvailable = local.localFullSha !== fullSha;
          }
          if (out.updateAvailable) {
            let localDiff = [];
            if (local.localFullSha && fullSha) {
              try {
                const raw = gitRun(projectRoot, ["log", `${local.localFullSha}..${fullSha}`, "-n", "30", "--format=%H%x1f%h%x1f%cI%x1f%s"]);
                if (raw) {
                  localDiff = raw.split(/\r?\n/).filter(Boolean).map((line) => {
                    const [cFull, cSha, cDate, cMsg] = line.split("\x1f");
                    return {
                      fullSha: cFull || "",
                      sha: cSha || "",
                      date: cDate || "",
                      url: `${local.repoUrl}/commit/${cFull}`,
                      ...classifyCommitMessage(cMsg || "")
                    };
                  });
                }
              } catch (e) {}
            }
            out.compareUrl = `${local.repoUrl}/compare/${local.localSha || local.branch}...${out.remoteSha}`;
            if (localDiff.length) {
              out.aheadBy = localDiff.length;
              out.changelog = localDiff;
              out.remoteMessage = localDiff[0].subject || "";
              out.remoteDate = localDiff[0].date || "";
              out.summary = summarizeCommits(localDiff);
            } else {
              out.aheadBy = 1;
              out.remoteMessage = `Commit baru ${out.remoteSha} tersedia di GitHub (detail API sedang dibatasi: ${apiErr.message || "limit"}).`;
              out.summary = summarizeCommits([]);
            }
          }
        } else {
          out.error = apiErr.message || "Gagal memeriksa update.";
        }
      } else {
        out.error = apiErr.message || "Gagal memeriksa update.";
      }
    }

    if (!out.summary.total && !out.updateAvailable && out.localChangelog.length) {
      out.summary = summarizeCommits(out.localChangelog);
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

  async function getHistory(limit = 40) {
    const safeLimit = Math.max(5, Math.min(100, Number(limit) || 40));
    const local = getLocalInfo();
    let commits = [];
    let source = "local";
    if (local.isGit) {
      commits = readLocalRecentCommits(projectRoot, safeLimit).map((c) => ({
        ...c,
        url: c.fullSha ? `${local.repoUrl}/commit/${c.fullSha}` : local.repoUrl
      }));
    }
    if (!commits.length) {
      try {
        commits = await fetchGithubHistory(local.repo, local.branch, safeLimit);
        source = "github";
      } catch (e) {
        return {
          ok: false,
          ...local,
          source: "none",
          commits: [],
          summary: summarizeCommits([]),
          error: e.message || "Gagal memuat riwayat update."
        };
      }
    }
    return {
      ok: true,
      ...local,
      source,
      commits,
      summary: summarizeCommits(commits)
    };
  }

  return { getLocalInfo, check, apply, getHistory };
}

module.exports = { createUpdater };
