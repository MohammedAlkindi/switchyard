"use strict";

require("./lib/path-only");
const fs = require("fs");
const path = require("path");
const cp = require("child_process");
const os = require("os");
const { NOT_BUILT, fleetModule } = require("./lib/fleet");

const HOME = os.homedir();
// AGENT_HQ_WORKTREES points the whole module at another folder, so tests never touch the real ~/worktrees.
const WORKTREE_DIR = process.env.AGENT_HQ_WORKTREES || path.join(HOME, "worktrees");
const LEGACY_WT_DIR = process.env.AGENT_HQ_WORKTREES ? path.join(WORKTREE_DIR, ".no-legacy-dir") : path.join(HOME, "wt");

function normP(p) {
  return String(p || "").replace(/\\/g, "/");
}

function short(p) {
  const s = normP(p);
  const hn = normP(HOME).toLowerCase();
  return s.toLowerCase().startsWith(hn) ? "~" + s.slice(hn.length) : s;
}

// What each command needs so that neither the repository nor one nested in it can start a program:
// no index write, which would run a hook, no diff drivers, and no look inside submodules.
const OPTIONS = {
  status: ["--ignore-submodules=dirty"],
  diff: ["--ignore-submodules=dirty", "--no-ext-diff", "--no-textconv"],
};

// Read-only git calls against a session's folder, with the settings Fleet gives its own. Content
// filters cannot be switched off this way: ask whyNotRead() before `status` and `diff`.
function gitExec([command, ...rest], cwd, timeout = 30000) {
  const fleetGit = fleetModule("lib/git.js");
  const config = fleetGit ? fleetGit.hardenedGitConfig() : ["core.fsmonitor=false"];
  return new Promise((resolve) => {
    cp.execFile(
      "git",
      ["--no-optional-locks", ...config.flatMap((c) => ["-c", c]), command, ...(OPTIONS[command] || []), ...rest],
      { cwd: cwd || HOME, windowsHide: true, timeout, maxBuffer: 16 * 1024 * 1024 },
      (err, stdout, stderr) => {
        resolve({
          ok: !err,
          code: err ? err.code : 0,
          out: String(stdout || ""),
          err: String(stderr || (err ? err.message : "")),
        });
      }
    );
  });
}

async function gitFolder(dir) {
  const res = await gitExec(["rev-parse", "--absolute-git-dir"], dir);
  return res.ok ? res.out.trim() : null;
}

async function findRepoRoot(targetPath) {
  const res = await gitExec(["rev-parse", "--show-toplevel"], targetPath);
  return res.ok ? res.out.trim() : null;
}

// "HEAD" when no branch is checked out.
async function getBranchName(targetPath) {
  const res = await gitExec(["symbolic-ref", "--quiet", "HEAD"], targetPath);
  if (res.ok) return res.out.trim().replace(/^refs\/heads\//, "");
  return res.code === 1 ? "HEAD" : "";
}

// Why git must not read the files of the repository at `dir`, or null when it may. `git status` and
// `git diff` run the content filters a repository's config names, and whatever works in a session's
// folder can write that config. Fleet refuses such a repository until `fleet trust`; so does this.
async function whyNotRead(dir) {
  const git = fleetModule("lib/git.js");
  const state = fleetModule("lib/state.js");
  if (!git || !state) return `This repository's git config cannot be checked: ${NOT_BUILT}.`;
  try {
    const root = await git.getMainRepoRoot(dir);
    const top = await findRepoRoot(dir);
    // With core.worktree set, git can name one folder here and read another repository's config.
    const here = await gitFolder(dir), there = await gitFolder(top || root);
    if (!here || !there || path.relative(fs.realpathSync.native(here), fs.realpathSync.native(there)) !== "") return dir + " uses other git data than " + (top || root);
    // The config just checked is the one git reads here only if this is that repository's own worktree.
    return !top || path.relative(root, top) === "" ? null : state.linkedWorktreeProblem(root, path.resolve(top));
  } catch (e) {
    return (e && e.message) || String(e);
  }
}

// ---------------------------------------------------------------- safety helpers
// One merge, cleanup or branch change at a time per repository, in this process. Two overlapping merges used to
// race on the same checkout and index.


async function listWorktrees(repoFilter) {
  const results = [];
  const dirsToScan = [WORKTREE_DIR, LEGACY_WT_DIR];

  for (const parent of dirsToScan) {
    if (!fs.existsSync(parent)) continue;
    let entries = [];
    try {
      entries = fs.readdirSync(parent, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const ent of entries) {
      if (!ent.isDirectory() || ent.name.startsWith(".")) continue;
      const fullPath = path.join(parent, ent.name);
      const gitFile = path.join(fullPath, ".git");
      const isWorktree = fs.existsSync(gitFile);

      let branch = "";
      let repoRoot = "";
      let modified = 0;
      let problem = null;
      let age = 0;

      try {
        const st = fs.statSync(fullPath);
        age = Date.now() - st.mtimeMs;
      } catch {}

      if (isWorktree) {
        try {
          const content = fs.readFileSync(gitFile, "utf8").trim();
          const m = /^gitdir:\s*(.+)$/m.exec(content);
          if (m) {
            const gitDir = m[1].trim();
            // Gitdir is usually in <repoRoot>/.git/worktrees/<name>
            const wtMatch = /^(.*?)[\\/]\.git[\\/]worktrees/i.exec(gitDir);
            if (wtMatch) repoRoot = wtMatch[1];
          }
        } catch {}

        const bRes = await getBranchName(fullPath);
        branch = bRes || "";

        problem = await whyNotRead(fullPath);
        const sRes = problem ? { ok: false } : await gitExec(["status", "--porcelain"], fullPath, 5000);
        if (problem) modified = null;
        if (sRes.ok && sRes.out.trim()) {
          modified = sRes.out.trim().split("\n").filter(Boolean).length;
        }
      }

      if (repoFilter && repoRoot && normP(repoRoot).toLowerCase() !== normP(repoFilter).toLowerCase()) {
        continue;
      }

      results.push({
        name: ent.name,
        path: fullPath,
        displayPath: short(fullPath),
        isWorktree,
        repo: repoRoot,
        displayRepo: repoRoot ? short(repoRoot) : "",
        branch,
        modified,
        problem,
        age,
      });
    }
  }

  return results.sort((a, b) => a.age - b.age);
}






async function getDiffForSession(session, allStates) {
  if (!session) return { ok: false, msg: "Session not found." };

  let candidateDirs = [session.cwd, session.room].filter(Boolean);
  if (allStates) {
    const st = allStates.get(session.id);
    if (st && st.cwd) candidateDirs.unshift(st.cwd);
  }

  // Also check if ~/worktrees/<sid> exists
  if (session.id) {
    const candidateWorktree = path.join(WORKTREE_DIR, String(session.id));
    if (fs.existsSync(candidateWorktree)) {
      candidateDirs.unshift(candidateWorktree);
    }
  }

  let validRoot = null;
  let workDir = null;

  for (const d of candidateDirs) {
    if (!d || !fs.existsSync(d)) continue;
    const r = await findRepoRoot(d);
    if (r) {
      validRoot = r;
      workDir = d;
      break;
    }
  }

  if (!workDir || !validRoot) {
    return {
      ok: true,
      sid: session.id,
      diff: "",
      files: [],
      msg: "No git repository found for this session.",
    };
  }

  const problem = await whyNotRead(workDir);
  if (problem) {
    return { ok: true, sid: session.id, repo: short(validRoot), worktree: short(workDir), diff: "", files: [], msg: problem };
  }

  const branch = await getBranchName(workDir);

  // Status for untracked / modified files
  const statusRes = await gitExec(["status", "--porcelain"], workDir);
  const statusFiles = [];
  if (statusRes.ok) {
    for (const line of statusRes.out.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const code = trimmed.slice(0, 2).trim();
      const file = trimmed.slice(2).trim();
      statusFiles.push({ file, status: code, add: 0, del: 0 });
    }
  }

  // Full diff of unstaged and staged changes
  const diffRes = await gitExec(["diff", "HEAD"], workDir);
  let diffText = diffRes.ok ? diffRes.out : "";

  // If working tree is clean but session is on an agent branch, diff against main
  if (!diffText.trim() && branch && branch !== "main" && branch !== "master" && branch !== "HEAD") {
    const branchDiff = await gitExec(["diff", "refs/heads/main...HEAD"], workDir);
    if (branchDiff.ok && branchDiff.out.trim()) {
      diffText = branchDiff.out;
    }
  }

  // Parse diff stats per file
  let totalAdd = 0;
  let totalDel = 0;
  const numstatRes = await gitExec(["diff", "--numstat", "HEAD"], workDir);
  if (numstatRes.ok && numstatRes.out.trim()) {
    for (const line of numstatRes.out.split("\n")) {
      const parts = line.split("\t");
      if (parts.length >= 3) {
        const a = parseInt(parts[0], 10) || 0;
        const d = parseInt(parts[1], 10) || 0;
        const f = parts[2].trim();
        totalAdd += a;
        totalDel += d;
        const existing = statusFiles.find((x) => x.file === f);
        if (existing) {
          existing.add = a;
          existing.del = d;
        } else {
          statusFiles.push({ file: f, status: "M", add: a, del: d });
        }
      }
    }
  }

  return {
    ok: true,
    sid: session.id,
    repo: short(validRoot),
    worktree: short(workDir),
    branch,
    diff: diffText,
    files: statusFiles,
    stats: {
      filesChanged: statusFiles.length,
      additions: totalAdd,
      deletions: totalDel,
    },
    msg: diffText ? "Diff loaded." : "Working tree clean.",
  };
}


module.exports = {
  WORKTREE_DIR,
  LEGACY_WT_DIR,
  short,
  gitExec,
  findRepoRoot,
  listWorktrees,
  getDiffForSession,
};
