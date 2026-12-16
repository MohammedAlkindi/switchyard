"use strict";
// Worktree and execution lifecycle from Fleet (packages/switchyard), read-only.
//
// AgentHQ no longer creates, merges or deletes worktrees itself: `fleet spawn`,
// `fleet merge`, `fleet remove` and `fleet clean` own that, with their lock, collision
// gate and trust checks. This module only reads:
//   - `.fleet/state.json` directly (cheap, no subprocess), to map a session's cwd to a
//     Fleet agent and list the agents of a repository;
//   - Fleet's own `collectListings` (ahead/behind, uncommitted files, last activity,
//     validation) when packages/switchyard is built. That runs read-only git commands,
//     so results are cached and refreshed at most once a minute per repository.

const fs = require("fs");
const path = require("path");

// In the repository Fleet is packages/switchyard; in the published package it is the
// package's own dist, two folders up from lib/.
const SY_LIST = [
  path.resolve(__dirname, "..", "..", "switchyard", "dist", "commands", "list.js"),
  path.resolve(__dirname, "..", "..", "dist", "commands", "list.js"),
].find((p) => fs.existsSync(p)) || path.resolve(__dirname, "..", "..", "switchyard", "dist", "commands", "list.js");
const LISTING_TTL = 60e3;

let listMod;
function listModule() {
  if (listMod !== undefined) return listMod;
  try {
    listMod = require(SY_LIST);
  } catch {
    listMod = null;
  }
  return listMod;
}

const norm = (p) => String(p || "").replace(/\\/g, "/").replace(/\/+$/, "");

// Repository root and Fleet agent name for a working directory, or null.
function locate(cwd) {
  const n = norm(cwd);
  if (!n) return null;
  const m = /^(.*)\/\.fleet\/worktrees\/([^/]+)(?:\/|$)/.exec(n);
  if (m) return { root: m[1], agent: m[2] };
  let dir = n;
  for (let i = 0; i < 40 && dir; i++) {
    if (fs.existsSync(path.join(dir, ".fleet", "state.json"))) return { root: dir, agent: "" };
    const up = path.dirname(dir);
    if (norm(up) === dir) break;
    dir = norm(up);
  }
  return null;
}

function readState(root) {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(root, ".fleet", "state.json"), "utf8"));
    if (!j || typeof j.agents !== "object") return { ok: false, error: "unrecognised state.json" };
    return { ok: true, agents: j.agents };
  } catch (e) {
    return { ok: false, error: e && e.code === "ENOENT" ? "no .fleet/state.json" : "state.json unreadable" };
  }
}

const cache = new Map(); // root -> { at, listings, error, pending }

// Returns { root, source, measuredAt, agents: [...], error }. Never throws.
// refresh=false reads state.json only: used for repositories with no live session, so an
// idle repository costs no git subprocesses.
function repoLifecycle(root, now = Date.now(), { refresh: doRefresh = true } = {}) {
  const st = readState(root);
  const base = { root, source: "fleet .fleet/state.json", measuredAt: now, agents: [], error: st.ok ? "" : st.error };
  if (!st.ok) return base;
  const c = cache.get(root);
  const listing = c && c.listings ? new Map(c.listings.map((l) => [l.name, l])) : new Map();
  base.agents = Object.values(st.agents).map((a) => {
    const l = listing.get(a.name);
    return {
      name: a.name,
      branch: a.branch,
      baseBranch: a.baseBranch,
      createdAt: a.createdAt || null,
      worktreeMissing: l ? l.worktreeMissing : !fs.existsSync(path.resolve(root, a.worktreePath || "")),
      ahead: l ? l.ahead : null,
      behind: l ? l.behind : null,
      uncommitted: l ? l.uncommitted : null,
      lastActivity: l ? l.lastActivity : null,
      validation: l ? l.validation : a.validation ? "recorded" : "none",
      detail: l ? { measuredAt: c.at, source: "fleet collectListings" } : { measuredAt: null, source: c && c.error ? c.error : "not measured yet" },
    };
  });
  if (doRefresh) refresh(root, now);
  return base;
}

function refresh(root, now) {
  const c = cache.get(root) || {};
  if (c.pending || (c.at && now - c.at < LISTING_TTL)) return;
  const mod = listModule();
  if (!mod || typeof mod.collectListings !== "function") {
    cache.set(root, { ...c, at: now, error: "Fleet not built (npm run build -w @switchyardhq/switchyard)" });
    return;
  }
  c.pending = true;
  cache.set(root, c);
  Promise.resolve()
    .then(() => mod.collectListings({ cwd: root }))
    .then((listings) => cache.set(root, { at: Date.now(), listings, error: "" }))
    .catch((e) => cache.set(root, { at: Date.now(), listings: c.listings, error: `fleet list failed: ${(e && e.message) || e}`.slice(0, 200) }));
}

module.exports = { locate, readState, repoLifecycle, _cache: cache };
