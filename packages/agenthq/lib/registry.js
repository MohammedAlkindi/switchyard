"use strict";
// Runtime evidence for Claude Code sessions, read from files the runtime itself writes.
//
// Claude Code keeps one record per live process in `<config>/sessions/<pid>.json`
// (pid, sessionId, kind, status, waitingFor, updatedAt, statusUpdatedAt). The format is
// internal to Claude Code, not a documented API, so every field is read defensively and
// a record we cannot parse counts as "no evidence", never as a state.
//
// A record alone proves nothing: the file outlives a crashed process. The pid is checked
// with signal 0, which tests for existence and delivers nothing.

const fs = require("fs");
const os = require("os");
const path = require("path");

function configDir(env = process.env) {
  return env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude");
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    // EPERM: the process exists but belongs to someone else.
    return e && e.code === "EPERM";
  }
}

// Returns { ok, at, dir, bySession: Map<sessionId, record> }. `ok` is false when the
// directory cannot be read at all, which callers must report as "unavailable", not as
// "no sessions running".
function readRegistry({ dir = path.join(configDir(), "sessions"), now = Date.now(), alive = pidAlive } = {}) {
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch {
    return { ok: false, at: now, dir, bySession: new Map() };
  }
  const bySession = new Map();
  for (const f of names) {
    if (!/^\d+\.json$/.test(f)) continue;
    let j;
    try {
      j = JSON.parse(fs.readFileSync(path.join(dir, f), "utf8"));
    } catch {
      continue;
    }
    if (!j || typeof j.sessionId !== "string" || !Number.isInteger(j.pid)) continue;
    const rec = {
      pid: j.pid,
      sessionId: j.sessionId,
      kind: typeof j.kind === "string" ? j.kind : "",
      status: typeof j.status === "string" ? j.status : "",
      waitingFor: typeof j.waitingFor === "string" ? j.waitingFor : "",
      name: typeof j.name === "string" ? j.name : "",
      cwd: typeof j.cwd === "string" ? j.cwd : "",
      hostSessionId: typeof j.hostSessionId === "string" ? j.hostSessionId : "",
      updatedAt: Number(j.updatedAt) || 0,
      statusUpdatedAt: Number(j.statusUpdatedAt) || 0,
      alive: alive(j.pid),
    };
    // Two records for one session (a resumed process): the live one wins, then the newest.
    const prev = bySession.get(rec.sessionId);
    if (!prev || (rec.alive && !prev.alive) || (rec.alive === prev.alive && rec.updatedAt > prev.updatedAt))
      bySession.set(rec.sessionId, rec);
  }
  return { ok: true, at: now, dir, bySession };
}

module.exports = { readRegistry, pidAlive, configDir };
