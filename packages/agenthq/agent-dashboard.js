#!/usr/bin/env node
// agent-dashboard.js - one local window onto every Claude session on this machine.
//
//   node agent-dashboard.js           serve http://127.0.0.1:7787 (exits after 20 min unwatched,
//                                     unless a prompt-box message still waits for its agent)
//   node agent-dashboard.js --open    start the server if needed, open it as a Chrome app window
//   node agent-dashboard.js --json    print one snapshot and exit
//
// PAGES:
//   /         Agent HQ (agents-ui/world.html): each session is a cartoon character in a room per
//             repo, reporting to you; helpers (subagents) stand beside their parent; scheduled jobs
//             work the night shift; closed sessions sit on the bench. Mission control holds the
//             fleet metrics (after the SigNoz Claude Agent SDK dashboard). The prompt box at the
//             bottom starts and messages background agents; see "roster + control" below.
//             Characters hold a prop for the tool they run (terminal, magnifier, globe, page,
//             megaphone, checklist), wear a model tag, sweat and show an hourglass when a tool
//             call has run 8+ min, and celebrate when a turn ends. Hover for a peek card.
//   /#perf    Performance (agents-ui/perf.js, data from /api/perf?range=1h|6h|24h&sid=): the
//             SigNoz Claude Agent SDK panels from transcripts, plus API-equivalent cost at list
//             prices, approximate response time, and commits / PRs / lines like Claude Code's
//             OpenTelemetry metrics.
//   /#timeline  one swimlane per agent: a bar per turn, failed tool calls, commits, PRs.
//   alerts.js   optional desktop notifications and chimes on finish, question, stuck, PR.
//   tray.js     "Needs you" bottom sheet: questions, stuck tools, finished turns, with Reply,
//               Details and Seen (seen is per turn and leaves the counts until new activity).
//   hq-menu.js  the "?" legend (opens once on first visit) and the ⋯ menu.
//   Updates are pushed over /api/stream (server-sent events, fs.watch on the transcripts,
//   at most one push per 600ms); the page polls only when the stream is quiet.
//   Test switches: ?nolive (poll only, lets headless screenshots finish), ?tray (open tray).
//   /details  the plain card view.
//
// SOURCES (all local, read-only):
//   ~/.claude/projects/*/<id>.jsonl   every session's transcript: title, prompts, tool calls,
//                                     turn state, model, context size. Ground truth for status.
//   ~/.claude/projects/*/<id>/subagents/*.jsonl   subagents still writing = running
//   ~/.claude/state/board/*.json      session-board.js: files each session edited, overlaps
//   ~/.claude/scheduled-tasks/        app scheduler task definitions; runs found in transcripts
//   Windows Task Scheduler            tasks whose action mentions claude/node/Github (10 min cache)
//   ~/.claude/sessions/<pid>.json     Claude Code's process registry: live pid, busy/idle/waiting
//   claude agents --json --all        background sessions (every 15 s)
//   <repo>/.fleet/state.json          Fleet worktrees, plus `fleet list` data when built
// NOT AVAILABLE LOCALLY, so not shown: cloud routines, plan quota.
//
// STATUS is reconciled in lib/reconcile.js: a live process and the status the runtime reports
// decide it; the transcript's last event only fills in when no process check is possible, and
// such states are labelled "inferred". Only a runtime-confirmed wait is shown as needing you.
// Bound to 127.0.0.1 with a Host check, because the page shows transcript text.

require("./lib/path-only");
const fs = require("fs");
const os = require("os");
const path = require("path");
const http = require("http");
const cp = require("child_process");
const crypto = require("crypto");
const adapters = require("./adapters");
const worktrees = require("./worktrees");
const fleet = require("./lib/fleet");

const HOME = os.homedir();
const CLAUDE = require("./lib/registry").configDir();
const PROJ = path.join(CLAUDE, "projects");
const BOARD = path.join(CLAUDE, "state", "board");
const TASKS = path.join(CLAUDE, "scheduled-tasks");
const PORT = Number(process.env.AGENT_DASH_PORT || 7787);
const URL_ = `http://127.0.0.1:${PORT}/`;

const MIN = 60e3, HOUR = 60 * MIN, DAY = 24 * HOUR;
const LIVE = 15 * MIN;            // board liveness, same as session-board.js
const IDLE_EXIT = 20 * MIN;

// ---------------------------------------------------------------- helpers
const normP = (p) => String(p || "").replace(/\\/g, "/");
const HOMEN = normP(HOME).toLowerCase();
function short(p) {
  const s = normP(p);
  return s.toLowerCase().startsWith(HOMEN) ? "~" + s.slice(HOMEN.length) : s;
}
function one(s, n) {
  const t = String(s || "").replace(/\s+/g, " ").trim();
  return t.length > n ? t.slice(0, n - 1) + "…" : t;
}
// Replies are markdown; the cards show plain text.
function stripLead(s) {
  return String(s || "").trim().replace(/^(<!--[\s\S]*?-->\s*)+/, "").trim();
}

// In-Flight Secret Redaction Proxy
function sanitizeStream(text) {
  if (typeof text !== "string") return text;
  return text
    // OpenAI, Anthropic, and generic API keys (e.g. sk-...)
    .replace(/\bsk-[a-zA-Z0-9_\-]{20,}\b/g, "sk-[REDACTED]")
    // GitHub Personal Access Tokens and OAuth tokens
    .replace(/\b(ghp|gho|ghu|ghs|ghr)_[a-zA-Z0-9]{20,}\b/g, "$1_[REDACTED]")
    // Google API Keys (AIza...)
    .replace(/\bAIza[a-zA-Z0-9_\-]{20,}\b/g, "AIza[REDACTED]")
    // AWS Access Key IDs
    .replace(/\b(AKIA|ASIA|AROA)[0-9A-Z]{16}\b/g, "$1[REDACTED]")
    // Bearer authorization tokens
    .replace(/\bBearer\s+[a-zA-Z0-9_\-\.]{20,}\b/gi, "Bearer [REDACTED]")
    // Key/secret field patterns
    .replace(/(["']?(?:api[_-]?key|secret|access[_-]?token|bearer)["']?\s*[:=]\s*["'])([^"'\s]{8,})(["'])/gi, "$1[REDACTED]$3");
}

// Secrets live in files under .state/ (ignored by git), created on first use with a random value. There is no
// built-in default: the old default string was public in this repository, so anyone could forge an approval.
const STATE_DIR = process.env.AGENT_HQ_STATE_DIR || path.join(__dirname, ".state");
function persistedSecret(name) {
  const file = path.join(STATE_DIR, name);
  try { const s = fs.readFileSync(file, "utf8").trim(); if (s) return s; } catch {}
  const fresh = crypto.randomBytes(32).toString("hex");
  try {
    fs.mkdirSync(STATE_DIR, { recursive: true });
    fs.writeFileSync(file, fresh, { flag: "wx", mode: 0o600 });
    return fresh;
  } catch {
    try { const s = fs.readFileSync(file, "utf8").trim(); if (s) return s; } catch {} // another process created it first
    return fresh; // read-only folder: valid for this process only
  }
}
// A token for scripts and hooks on this machine that call the control API. Browsers cannot read the file, and
// a cross-site page cannot send the header without a preflight that this server never answers.
const localApiToken = () => persistedSecret("local-api-token");

// What a user-role transcript entry is. Peer messages, notices and app events are not tasks.
function classify(raw) {
  const s = stripLead(raw);
  let m = /^<scheduled-task\s+name="([^"]+)"/.exec(s);
  if (m) return { kind: "scheduled", name: m[1], text: `scheduled task: ${m[1]}` };
  if (s.startsWith("<cross-session-message")) return { kind: "peer" };
  if (s.startsWith("<command-")) {
    m = /<command-name>\/?([^<]+)<\/command-name>/.exec(s);
    const args = /<command-args>([\s\S]*?)<\/command-args>/.exec(s);
    return m ? { kind: "human", text: "/" + m[1].trim() + (args && args[1].trim() ? " " + args[1].trim() : "") } : { kind: "event" };
  }
  if (s.startsWith("<")) return { kind: "notice" };
  if (s.startsWith("[Request interrupted")) return { kind: "interrupt" };
  if (/^\[[^\]]{0,80}(notice|session|comment|event)[^\]]*\]/i.test(s)) return { kind: "notice" };
  return { kind: "human", text: s };
}

// ---------------------------------------------------------------- transcripts
// Transcript parsing lives in adapters/; this file only lists files for the scheduled-task view.

function pruneMetrics(st, now) {
  const cut = now - DAY;
  for (const [id, c] of st.calls) if (c.at < cut) st.calls.delete(id);
  if (st.pending) for (const [id, p] of st.pending) if (p.at < cut) st.pending.delete(id);
  for (const t of st.tools.values()) {
    while (t.uses.length && t.uses[0] < cut) t.uses.shift();
    while (t.done.length && t.done[0][0] < cut) t.done.shift();
  }
  while (st.turns.length && st.turns[0].e && st.turns[0].e < cut) st.turns.shift();
  while (st.errLog.length && st.errLog[0].at < cut) st.errLog.shift();
  while (st.outs.length && st.outs[0].at < cut) st.outs.shift();
}

// Claude prices come from ContextBill through the Claude adapter (the 5-minute and 1-hour
// cache-write split is priced as recorded). An unpriced call counts as 0 here and its model
// row is flagged unpriced, so totals read as a floor.
function costOf(c) {
  if (c.model && /gemini/i.test(c.model)) return adapters.geminiCostOf(c);
  if (c.model && /(gpt|codex|o1|o3)/i.test(c.model)) return adapters.codexCostOf(c);
  return adapters.claudeCostOf(c) || 0;
}
const price = (model) => adapters.claudePriced(model);

let listing = [];   // [{file, id, project}]
let listedAt = 0;
let relistUntil = 0; // after a start, list every poll for a minute so the newcomer appears fast
function relist(now) {
  if (now - listedAt < 20e3 && listing.length && now > relistUntil) return;
  listedAt = now;
  const out = [];
  let dirs = [];
  try { dirs = fs.readdirSync(PROJ, { withFileTypes: true }).filter((d) => d.isDirectory()); } catch {}
  for (const d of dirs) {
    const dir = path.join(PROJ, d.name);
    let names = [];
    try { names = fs.readdirSync(dir); } catch { continue; }
    for (const n of names) {
      if (!n.endsWith(".jsonl")) continue;
      const file = path.join(dir, n);
      let st;
      try { st = fs.statSync(file); } catch { continue; }
      if (now - st.mtimeMs > 7 * DAY) continue;
      out.push({ file, id: n.slice(0, -6), project: d.name, mtime: st.mtimeMs });
    }
  }
  listing = out;
}

// Subagents still running, from <id>/subagents/agent-*.meta.json ("finished": true once done).
// Measured 2026-11-13: a session whose turn ended but whose background Agent is still running
// shows "busy" in ListAgents, so these count as working. The 30-min write check drops a
// subagent whose parent died before marking it finished.
// Every subagent touched in the last 2h: running ones are helpers at work, finished ones are
// shown faded beside their parent so the hierarchy stays visible after they are done.
// ---------------------------------------------------------------- scheduled-task history
// Runs older than the 24h window: read only the head of each 7-day transcript for its name.
const schedHead = new Map(); // file -> {name, mtime}
function schedFromHead(file, mtime) {
  const c = schedHead.get(file);
  if (c && c.mtime === mtime) return c.name;
  let name = "";
  try {
    const fd = fs.openSync(file, "r");
    const buf = Buffer.alloc(64 * 1024);
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    fs.closeSync(fd);
    const m = /<scheduled-task name=\\?"([^"\\]+)/.exec(buf.subarray(0, n).toString("utf8"));
    if (m) name = m[1];
  } catch {}
  schedHead.set(file, { name, mtime });
  return name;
}

function appTasks(now) {
  const runs = new Map(); // name -> {last, n24, lastState}
  for (const f of listing) {
    const name = schedFromHead(f.file, f.mtime);
    if (!name) continue;
    const r = runs.get(name) || { last: 0, n24: 0 };
    if (f.mtime > r.last) r.last = f.mtime;
    if (now - f.mtime < DAY) r.n24++;
    runs.set(name, r);
  }
  const out = [];
  let dirs = [];
  try { dirs = fs.readdirSync(TASKS, { withFileTypes: true }).filter((d) => d.isDirectory()); } catch {}
  for (const d of dirs) {
    let desc = "";
    try {
      const md = fs.readFileSync(path.join(TASKS, d.name, "SKILL.md"), "utf8");
      const m = /^description:\s*(.+)$/m.exec(md);
      if (m) desc = m[1].replace(/^["']|["']$/g, "");
    } catch {}
    const r = runs.get(d.name) || { last: 0, n24: 0 };
    out.push({ name: d.name, desc: one(desc, 160), retired: /^RETIRED/i.test(desc), last: r.last, n24: r.n24 });
  }
  return out.sort((a, b) => (a.retired - b.retired) || (b.last - a.last));
}

// Windows Task Scheduler, refreshed in the background every 10 minutes.
let winTasks = { at: 0, rows: [], err: "" };
let winBusy = false;
function refreshWin(now) {
  if (winBusy || now - winTasks.at < 10 * MIN) return;
  winBusy = true;
  const ps = "$ErrorActionPreference='SilentlyContinue'; Get-ScheduledTask | Where-Object { $_.TaskPath -notlike '\\Microsoft\\*' } | " +
    "ForEach-Object { $i = $_ | Get-ScheduledTaskInfo; [pscustomobject]@{ n=$_.TaskName; s=[string]$_.State; " +
    "last=if($i.LastRunTime){$i.LastRunTime.ToString('o')}else{''}; next=if($i.NextRunTime){$i.NextRunTime.ToString('o')}else{''}; " +
    "res=$i.LastTaskResult; a=(($_.Actions | ForEach-Object { [string]$_.Execute + ' ' + [string]$_.Arguments }) -join ' ; ') } } | ConvertTo-Json -Compress";
  cp.execFile("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", ps],
    { windowsHide: true, timeout: 60e3, maxBuffer: 8 * 1024 * 1024 }, (err, stdout) => {
      winBusy = false;
      winTasks.at = Date.now();
      if (err && !stdout) { winTasks.err = "could not query Task Scheduler"; return; }
      try {
        let rows = JSON.parse(stdout || "[]");
        if (!Array.isArray(rows)) rows = [rows];
        winTasks.rows = rows
          .filter((r) => /claude|antigravity|codex|node(\.exe)?\b|github|\\wt\\|agent|python/i.test(r.a || "") || /claude|agent/i.test(r.n || ""))
          .map((r) => ({ name: r.n, state: r.s, last: taskTime(r.last), next: taskTime(r.next),
            res: r.res, resText: resultText(r.res), action: one(r.a, 160) }));
        winTasks.err = "";
      } catch { winTasks.err = "could not read Task Scheduler output"; }
    });
}
// Task Scheduler reports a task that never ran as last run on 1999-11-30.
function taskTime(iso) {
  const t = Date.parse(iso) || 0;
  return t < Date.UTC(2000, 0, 1) ? 0 : t;
}
function resultText(code) {
  const c = Number(code) >>> 0;
  if (c === 0) return "ok";
  if (c === 0x41301) return "running";
  if (c === 0x41303) return "never run";
  if (c === 0xC000013A) return "killed (0xC000013A)";
  return "0x" + c.toString(16).toUpperCase();
}

// ---------------------------------------------------------------- roster + control
// `claude agents --json --all` is Claude Code's own list of live sessions (interactive and
// background) with busy/idle and working/done/blocked. It overrides the transcript guess, and
// a session missing from it has no process: it went home.
//
// The prompt box can drive BACKGROUND agents only, because those are the ones Claude Code lets
// another program start and continue (measured 2026-11-13):
//   new agent       claude --bg -n <name> [--model m] -- <prompt>
//   follow-up       claude stop <short> (if its process is up), then claude --bg --resume <id> -- <msg>
//                   with no other flags; flags would start a copy instead
//   stop            claude stop <short>
// Desktop app sessions have no documented way in; the page copies the message for pasting.

const CLAUDE_EXE = process.env.AGENTHQ_CLAUDE_BIN || [path.join(HOME, ".local", "bin", "claude.exe"), path.join(HOME, ".local", "bin", "claude")]
  .find((p) => fs.existsSync(p)) || "claude";
const QUEUE_FILE = path.join(CLAUDE, "state", "agents-queue.json");

function claudeRun(args, opts = {}) {
  return new Promise((resolve) => {
    cp.execFile(CLAUDE_EXE, args, { windowsHide: true, timeout: opts.timeout || 60e3, cwd: opts.cwd || HOME, maxBuffer: 4 * 1024 * 1024 },
      // timedOut: the child was killed by our timeout, so we do not know whether it did its work
      (err, stdout, stderr) => resolve({ ok: !err, timedOut: !!(err && err.killed), out: String(stdout || "") + String(stderr || ""), err: err ? err.message : "" }));
  });
}
const firstLine = (s) => one(String(s || "").split(/\r?\n/).find((l) => l.trim() && !/^Starting background/.test(l)) || "", 200);

// One roster poller for the whole process: the Claude adapter's. It used to run twice.
const claudeAdapter = adapters.getAdapter("claude");
const roster = { get rows() { return claudeAdapter.roster.rows; }, get at() { return claudeAdapter.roster.at; } };
function refreshRoster(now, force) { return Promise.resolve(claudeAdapter.refreshRoster(now, force)); }
const rosterFresh = () => claudeAdapter.rosterFresh();

let queue = [];   // follow-ups waiting for a busy background agent to finish its turn
let radio = [];   // recent prompt-box actions, newest first
try { queue = JSON.parse(fs.readFileSync(QUEUE_FILE, "utf8")).filter((q) => q && q.sid && q.text); } catch {}
// An entry still marked "sending" was cut off mid-delivery by a crash or exit: whether it went out is unknown.
for (const q of queue) {
  if (!q.id) q.id = crypto.randomUUID();
  q.status = q.status === "sending" || q.status === "unknown" ? "unknown" : "queued";
}
function saveQueue() {
  try {
    fs.mkdirSync(path.dirname(QUEUE_FILE), { recursive: true });
    const tmp = QUEUE_FILE + ".tmp";
    fs.writeFileSync(tmp, JSON.stringify(queue));
    fs.renameSync(tmp, QUEUE_FILE);
  } catch {}
}
function say(text, ok = true) { radio.unshift({ at: Date.now(), text, ok }); radio = radio.slice(0, 30); }

// Result of a delivery attempt:
//   { ok: true }                      the CLI confirmed it started the session with the message
//   { ok: false, retry: true }        nothing was sent and trying again later is safe (agent busy, stop failed)
//   { ok: false, unknown: true }      the CLI may have acted but did not confirm; NEVER retried automatically,
//                                     because a retry could deliver the message twice
//   { ok: false }                     definitive failure, nothing was sent
async function deliver(sid, text) {
  const adapter = adapters.findAdapterForSession(sid);
  if (adapter && adapter.name !== "claude") {
    return await adapter.deliver(sid, text);
  }
  // Decide from a roster read taken now: a row up to 4 s old can say "idle" about an agent that has
  // just started a turn, and `claude stop` would then kill that turn.
  await refreshRoster(Date.now(), true);
  const r = roster.rows.get(sid);
  if (!r || r.kind !== "background") return { ok: false, msg: "That agent is not a background agent." };
  const label = r.name || r.id;
  if (r.state === "working") return { ok: false, retry: true, busy: true, msg: `"${label}" is working on a turn; the message waits until it ends` };
  if (r.pid) {
    const stopped = await claudeRun(["stop", r.id], { timeout: 30e3 });
    if (!stopped.ok) return { ok: false, retry: !stopped.timedOut, unknown: stopped.timedOut, msg: `Could not stop "${label}" before resuming it: ${firstLine(stopped.out) || stopped.err}` };
  }
  const cwd = r.cwd && fs.existsSync(r.cwd) ? r.cwd : HOME;
  const res = await claudeRun(["--bg", "--resume", sid, "--", text], { cwd });
  refreshRoster(Date.now(), true);
  if (res.ok && /backgrounded/.test(res.out)) return { ok: true, msg: `Sent to "${label}"` };
  // The command ran (exit 0) without the confirmation line, or it was killed by the timeout: the session
  // may have been resumed with the message. Report that honestly instead of calling it a failure.
  if (res.ok || res.timedOut) return { ok: false, unknown: true, msg: `Not confirmed: "${label}" may or may not have received the message. Check the session before sending it again.` };
  return { ok: false, msg: `Could not reach "${label}": ${firstLine(res.out) || res.err}` };
}

// A session with no process (it went home) can be woken: `claude --bg --resume <id> -- msg`
// continues the same conversation as a background agent (measured 2026-11-14).
async function messageOnce(sid, text) {
  const adapter = adapters.findAdapterForSession(sid);
  if (adapter && adapter.name !== "claude") {
    const res = await adapter.deliver(sid, text);
    say(res.msg, res.ok);
    return res;
  }
  const r = roster.rows.get(sid);
  // A session with no process is not restarted from here: that would launch an agent on the
  // owner's behalf. The page offers the resume command instead.
  if (!r && rosterFresh()) return { ok: false, msg: "That session is not running. Copy its resume command to continue it in your runtime." };
  if (!r || r.kind !== "background") return { ok: false, msg: "Desktop sessions take messages only inside the Claude app." };
  const enqueue = () => {
    queue.push({ id: crypto.randomUUID(), sid, name: r.name || r.id, text, at: Date.now(), status: "queued", attempts: 0 });
    saveQueue();
    const msg = `"${r.name || r.id}" is busy; your message goes in when its turn ends`;
    say(msg);
    return { ok: true, msg, queued: true };
  };
  if (r.state === "working") return enqueue();
  const res = await deliver(sid, text);
  // deliver() re-reads the roster just before acting; if the agent started a turn in the meantime, wait for it
  if (res.busy) return enqueue();
  say(res.msg, res.ok);
  return res;
}

// A send is identified by an idempotency key. A second request with the same key (a double click, or a client
// retry after an error response) gets the first result back and sends nothing. Only a definite failure frees
// the key, because a failure that may have delivered ("unknown") must not be repeated blindly.
const sendLog = new Map(); // idem -> { at, p }
function message(sid, text, idem) {
  if (!idem) return messageOnce(sid, text);
  const now = Date.now();
  for (const [k, v] of sendLog) if (now - v.at > 10 * MIN) sendLog.delete(k);
  const prev = sendLog.get(idem);
  if (prev) return prev.p.then((res) => ({ ...res, duplicate: true }));
  const p = messageOnce(sid, text);
  sendLog.set(idem, { at: now, p });
  p.then((res) => { if (!res.ok && !res.unknown) sendLog.delete(idem); }, () => sendLog.delete(idem));
  return p;
}

// Queue entries move queued -> sending -> removed (delivered). An entry is persisted as "sending" before the
// CLI is called, so a crash in between leaves "unknown" on disk: it is shown, never re-sent automatically.
const QUEUE_TRIES = 3;
let draining = false;
async function drainQueue() {
  if (draining || !queue.length) return;
  draining = true;
  const drop = (q) => { queue = queue.filter((x) => x !== q); saveQueue(); };
  try {
    await refreshRoster(Date.now(), true);
    for (const q of [...queue]) {
      const now = Date.now();
      if (q.status === "unknown") { if (now - q.at > DAY) drop(q); continue; }
      if (q.notBefore && now < q.notBefore) continue;
      const r = roster.rows.get(q.sid);
      const stale = now - q.at > 6 * HOUR;
      if (!stale && r && r.state === "working") continue;
      if (stale || !r) { drop(q); say(`Dropped a waiting message for "${q.name}": ${stale ? "it waited 6 hours" : "the agent is gone"}`, false); continue; }
      q.status = "sending"; q.attempts = (q.attempts || 0) + 1; saveQueue();
      const res = await deliver(q.sid, q.text);
      if (res.ok) { drop(q); say(`Delivered your waiting message to "${q.name}"`, true); continue; }
      if (res.unknown) { q.status = "unknown"; saveQueue(); say(res.msg, false); continue; }
      if (res.busy) q.attempts--; // the agent started a turn meanwhile; waiting is not a failed try
      if (q.attempts >= QUEUE_TRIES) { drop(q); say(`Gave up on a waiting message for "${q.name}" after ${QUEUE_TRIES} tries: ${res.msg}`, false); continue; }
      q.status = "queued"; q.notBefore = Date.now() + 10e3 * Math.max(1, q.attempts); saveQueue();
    }
  } finally { draining = false; }
}

async function stopAgent(sid) {
  const adapter = adapters.findAdapterForSession(sid);
  if (adapter && adapter.name !== "claude") {
    const res = await adapter.stop(sid);
    say(res.msg, res.ok);
    return res;
  }
  const r = roster.rows.get(sid);
  if (!r || r.kind !== "background") return { ok: false, msg: "Only background agents can be stopped from here." };
  const res = await claudeRun(["stop", r.id], { timeout: 30e3 });
  refreshRoster(Date.now(), true);
  const msg = res.ok ? `Stopped "${r.name || r.id}" (conversation kept)` : `Could not stop "${r.name || r.id}": ${firstLine(res.out) || res.err}`;
  say(msg, res.ok);
  return { ok: res.ok, msg };
}

// Opens a terminal window attached to a background agent, where you can talk to it directly.
function attachAgent(sid) {
  const adapter = adapters.findAdapterForSession(sid);
  if (adapter && adapter.name !== "claude") {
    const res = adapter.attach(sid);
    say(res.msg, res.ok);
    return res;
  }
  const r = roster.rows.get(sid);
  if (!r || r.kind !== "background" || !/^[0-9a-f]{8}$/.test(r.id || "")) return { ok: false, msg: "Only background agents can be opened in a terminal." };
  // There is no cmd.exe elsewhere, and a failed spawn with no listener would stop the server.
  if (process.platform !== "win32") return { ok: false, msg: `Run this in a terminal: claude attach ${r.id}` };
  cp.spawn("cmd.exe", ["/c", `start "${(r.name || r.id).replace(/["%^&|<>]/g, "")}" "${CLAUDE_EXE}" attach ${r.id}`],
    { detached: true, stdio: "ignore", windowsVerbatimArguments: true }).unref();
  const msg = `Opened "${r.name || r.id}" in a terminal`;
  say(msg);
  return { ok: true, msg };
}

// ---------------------------------------------------------------- board + worktrees
function readBoard() {
  const out = new Map();
  let names = [];
  try { names = fs.readdirSync(BOARD); } catch { return out; }
  for (const f of names) {
    if (!f.endsWith(".json")) continue;
    try { const e = JSON.parse(fs.readFileSync(path.join(BOARD, f), "utf8")); if (e.id) out.set(e.id, e); } catch {}
  }
  return out;
}


// ---------------------------------------------------------------- snapshot
function snapshot() {
  const now = Date.now();
  relist(now);
  refreshWin(now);
  refreshRoster(now);
  const board = readBoard();
  const sessions = adapters.scanAll(now, board);
  const allCalls = [];
  const allTools = new Map();
  const byId = new Map();

  const allStates = adapters.getAllStates();
  for (const st of allStates.values()) {
    pruneMetrics(st, now);
    byId.set(st.id, st);
    for (const c of st.calls.values()) allCalls.push(c);
    for (const [name, t] of st.tools) {
      const g = allTools.get(name) || { name, n: 0, err: 0, msSum: 0, msN: 0 };
      g.n += t.uses.length;
      g.err += t.done.reduce((a, d) => a + d[2], 0);
      if (t.done.length) {
        const msAvg = Math.round(t.done.reduce((a, d) => a + d[1], 0) / t.done.length);
        g.msSum += msAvg * t.uses.length;
        g.msN += t.uses.length;
      }
      allTools.set(name, g);
    }
  }

  // Overlaps among live sessions, from the board.
  const live = [...board.values()].filter((e) => {
    const s = sessions.find((x) => x.id === e.id);
    return s && now - s.lastActive <= LIVE;
  });
  const byFile = new Map();
  for (const e of live) for (const f of e.files || []) {
    if (now - f.at > 90 * MIN) continue;
    if (!byFile.has(f.p)) byFile.set(f.p, []);
    byFile.get(f.p).push({ id: e.id, at: f.at });
  }
  const titleOf = (id) => (sessions.find((s) => s.id === id) || {}).title || id.slice(0, 8);
  const conflicts = [...byFile.entries()].filter(([, v]) => v.length > 1)
    .map(([p, v]) => ({ file: short(p), who: v.sort((a, b) => b.at - a.at).map((x) => ({ title: titleOf(x.id), at: x.at })) }));
  const byRepo = new Map();
  for (const e of live) if (e.repo) {
    if (!byRepo.has(e.repo)) byRepo.set(e.repo, []);
    byRepo.get(e.repo).push(titleOf(e.id));
  }
  const repos = [...byRepo.entries()].filter(([, v]) => v.length > 1).map(([r, v]) => ({ repo: short(r), who: v }));

  // Worktree and execution lifecycle from Fleet, for repositories that have sessions.
  const fleetRepos = new Map(), fleetLive = new Set(), fleetOf = new Map();
  for (const s of sessions) {
    const loc = fleet.locate(s.cwd);
    if (!loc) continue;
    fleetOf.set(s, loc);
    if (s.state !== "closed" && s.state !== "finished" && s.state !== "idle") fleetLive.add(loc.root);
  }
  for (const [s, loc] of fleetOf) {
    if (!fleetRepos.has(loc.root)) fleetRepos.set(loc.root, fleet.repoLifecycle(loc.root, now, { refresh: fleetLive.has(loc.root) }));
    s.fleet = { repo: short(loc.root), agent: loc.agent };
  }

  const order = { working: 0, waiting: 1, quiet: 2, stopped: 3, finished: 4, idle: 5, closed: 6 };
  sessions.sort((a, b) => (order[a.state] - order[b.state]) ||
    (a.state === "waiting" ? a.since - b.since : b.lastActive - a.lastActive));

  // Fleet metrics over the last 24h, after the SigNoz Claude Agent SDK dashboard: requests over
  // time, tokens and calls by model, tool call distribution with average duration and errors.
  const BUCKET = 10 * MIN, NB = 18;
  const start = Math.floor(now / BUCKET) * BUCKET - (NB - 1) * BUCKET;
  const buckets = Array.from({ length: NB }, (_, i) => ({ t: start + i * BUCKET, n: 0, o: 0 }));
  const byModel = new Map();
  let reqs = 0, tin = 0, tout = 0, tcache = 0;
  for (const c of allCalls) {
    reqs++; tin += c.i; tout += c.o; tcache += c.c;
    const bi = Math.floor((c.at - start) / BUCKET);
    if (bi >= 0 && bi < NB) { buckets[bi].n++; buckets[bi].o += c.o; }
    const m = byModel.get(c.model) || { model: c.model, n: 0, i: 0, o: 0 };
    m.n++; m.i += c.i; m.o += c.o;
    byModel.set(c.model, m);
  }
  const toolRows = [...allTools.values()].map((g) => ({ name: g.name, n: g.n, err: g.err, ms: g.msN ? Math.round(g.msSum / g.msN) : 0 }))
    .sort((a, b) => b.n - a.n);
  const toolN = toolRows.reduce((a, t) => a + t.n, 0), toolErr = toolRows.reduce((a, t) => a + t.err, 0);

  // Folders a new agent can start in: home first, then where today's sessions worked.
  const folders = [HOME];
  for (const s of sessions) for (const p of [s.cwd]) {
    if (p && !/[\\/](Temp|scheduled-tasks)([\\/]|$)/i.test(p) &&!folders.some((f) => f.toLowerCase() === p.toLowerCase()) && folders.length < 14) {
      try { if (fs.statSync(p).isDirectory()) folders.push(p); } catch {}
    }
  }

  const tasks = appTasks(now);
  const fleetList = [...fleetRepos.values()];
  const reg = claudeAdapter.registry || { ok: false, at: 0 };
  const count = (s) => sessions.filter((x) => x.state === s).length;
  return {
    now,
    harnesses: ["claude", "antigravity", "codex"],
    roster: { ok: rosterFresh(), at: roster.at },
    // Where each kind of figure comes from and how fresh it is. "measured" is read from the
    // runtime or the transcript now; "estimated" is derived (list-price dollars); "stale" is a
    // measurement older than its refresh period; "unavailable" means the source could not be read.
    sources: {
      registry: { status: reg.ok ? "measured" : "unavailable", at: reg.at || 0, what: "Claude Code process registry (live pid and status)" },
      roster: { status: rosterFresh() ? "measured" : claudeAdapter.roster.ok ? "stale" : "unavailable", at: roster.at, what: "claude agents --json (background sessions)" },
      cost: { status: adapters.costAvailable() ? "estimated" : "unavailable", what: adapters.costAvailable() ? "ContextBill list prices applied to recorded token usage" : adapters.costLoadError() },
      fleet: { status: fleetList.length ? "measured" : "unavailable", what: fleetList.length ? "Fleet .fleet/state.json plus fleet list" : "no session is inside a Fleet-managed repository" },
    },
    counts: {
      working: count("working"),
      waiting: count("waiting"),
      questions: sessions.filter((x) => x.question).length,
      quiet: count("quiet") + count("stopped"),
      closed: count("closed"),
      conflicts: conflicts.length,
      schedRuns: tasks.reduce((n, t) => n + t.n24, 0),
      worktrees: fleetList.reduce((n, r) => n + r.agents.length, 0),
      needsYou: sessions.filter((x) => x.attention && x.attention.verified).length,
      subagents: sessions.reduce((n, s) => n + (s.subagents || 0), 0),
      background: sessions.filter((x) => x.kind === "background" && x.state !== "closed").length,
      byHarness: {
        claude: sessions.filter((x) => x.harness === "claude").length,
        antigravity: sessions.filter((x) => x.harness === "antigravity").length,
        codex: sessions.filter((x) => x.harness === "codex").length,
      },
    },
    metrics: {
      reqs, in: tin, out: tout, cache: tcache, toolN, toolErr,
      cost: allCalls.reduce((a, c) => a + costOf(c), 0),
      commits: sessions.reduce((a, s) => a + s.metrics.commits, 0), prs: sessions.reduce((a, s) => a + s.metrics.prs, 0),
      add: sessions.reduce((a, s) => a + s.metrics.add, 0), del: sessions.reduce((a, s) => a + s.metrics.del, 0),
      stuck: sessions.filter((s) => s.stuck).length,
      // Non-empty when some sessions' dollars are missing, so the total is a lower bound.
      costFloor: (() => {
        const n = sessions.filter((s) => s.metrics.costKind === "partial" || s.metrics.costKind === "unavailable").length;
        return n ? `${n} session${n === 1 ? "" : "s"} with unpriced models` : "";
      })(),
      buckets, bucketMin: BUCKET / MIN,
      models: [...byModel.values()].sort((a, b) => b.n - a.n),
      tools: toolRows.slice(0, 10),
    },
    sessions, conflicts, repos,
    tasks: { app: tasks, win: winTasks.rows, winAt: winTasks.at, winErr: winTasks.err },
    fleet: fleetList.map((r) => ({ ...r, root: short(r.root) })),
    folders: folders.map((p) => ({ path: p, label: short(p) })),
    queue: queue.map((q) => ({ name: q.name, sid: q.sid, at: q.at, text: one(q.text, 120), status: q.status || "queued" })),
    radio: radio.slice(0, 8),
  };
}

// ---------------------------------------------------------------- performance view
// The SigNoz Claude Agent SDK dashboard's panels, computed from transcripts: KPIs, requests,
// cost, output tokens and p95 latency over time; calls and cost by model and by agent; per-tool
// count, average and p95 duration, error rate; recent error records. Optional one-agent filter.
function pct(arr, p) {
  if (!arr.length) return 0;
  const s = [...arr].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.max(0, Math.ceil(p * s.length) - 1))];
}
const titleOfSt = (st) => st.title || st.agent || one(st.first, 70) || st.id.slice(0, 8);
function perf(range, sid) {
  const now = Date.now();
  if (!adapters.getAllStates().size) adapters.scanAll(now);
  const [span, step] = { "1h": [HOUR, 5 * MIN], "6h": [6 * HOUR, 15 * MIN], "24h": [DAY, HOUR] }[range] || [6 * HOUR, 15 * MIN];
  const n = Math.round(span / step);
  const start = Math.floor(now / step) * step - (n - 1) * step;
  const B = Array.from({ length: n }, (_, i) => ({ t: start + i * step, calls: 0, cost: 0, out: 0, inTot: 0, toolN: 0, toolErr: 0, lats: [] }));
  const bAt = (t) => B[Math.floor((t - start) / step)];
  const K = { calls: 0, cost: 0, inp: 0, cw: 0, cr: 0, out: 0, toolN: 0, toolErr: 0, commits: 0, prs: 0, add: 0, del: 0, lats: [], sessions: 0 };
  const models = new Map(), tools = new Map(), agents = [], errors = [];
  for (const st of adapters.getAllStates().values()) {
    if (sid && st.id !== sid) continue;
    if (now - st.mtime > span + HOUR) continue;
    pruneMetrics(st, now);
    const a = { id: st.id, title: titleOfSt(st), calls: 0, cost: 0, out: 0, toolN: 0, toolErr: 0, commits: 0, prs: 0, add: 0, del: 0 };
    for (const c of st.calls.values()) {
      if (c.at < start) continue;
      const cost = costOf(c);
      K.calls++; K.cost += cost; K.inp += c.inp || 0; K.cw += c.cw || 0; K.cr += c.c || 0; K.out += c.o || 0;
      if (c.lat) K.lats.push(c.lat);
      a.calls++; a.cost += cost; a.out += c.o || 0;
      const b = bAt(c.at);
      if (b) { b.calls++; b.cost += cost; b.out += c.o || 0; b.inTot += (c.inp || 0) + (c.cw || 0) + (c.c || 0); if (c.lat) b.lats.push(c.lat); }
      const md = models.get(c.model) || { model: c.model, calls: 0, cost: 0, inTot: 0, out: 0, priced: !!price(c.model) };
      md.calls++; md.cost += cost; md.inTot += (c.inp || 0) + (c.cw || 0) + (c.c || 0); md.out += c.o || 0;
      models.set(c.model, md);
    }
    for (const [name, t] of st.tools) {
      const g = tools.get(name) || { name, n: 0, err: 0, durs: [] };
      for (const u of t.uses) if (u >= start) { g.n++; a.toolN++; K.toolN++; const b = bAt(u); if (b) b.toolN++; }
      for (const d of t.done) if (d[0] >= start) {
        g.durs.push(d[1]);
        if (d[2]) { g.err++; a.toolErr++; K.toolErr++; const b = bAt(d[0]); if (b) b.toolErr++; }
      }
      if (g.n || g.durs.length) tools.set(name, g);
    }
    for (const e of st.errLog) if (e.at >= start) errors.push({ at: e.at, id: st.id, title: a.title, tool: e.tool, text: e.text });
    for (const o of st.outs) if (o.at >= start) {
      if (o.k === "commit") { a.commits++; K.commits++; } else if (o.k === "pr") { a.prs++; K.prs++; }
      else { a.add += o.add || 0; a.del += o.del || 0; K.add += o.add || 0; K.del += o.del || 0; }
    }
    if (a.calls || a.toolN) { agents.push(a); K.sessions++; }
  }
  const inAll = K.inp + K.cw + K.cr;
  return {
    range: range in { "1h": 1, "6h": 1, "24h": 1 } ? range : "6h", sid: sid || "", from: start, to: now, step,
    kpi: { calls: K.calls, cost: K.cost, inp: K.inp, cw: K.cw, cr: K.cr, out: K.out, cacheHit: inAll ? K.cr / inAll : 0,
      toolN: K.toolN, toolErr: K.toolErr, latP50: pct(K.lats, 0.5), latP95: pct(K.lats, 0.95),
      commits: K.commits, prs: K.prs, add: K.add, del: K.del, sessions: K.sessions },
    buckets: B.map((b) => ({ t: b.t, calls: b.calls, cost: b.cost, out: b.out, inTot: b.inTot, toolN: b.toolN, toolErr: b.toolErr, p95: pct(b.lats, 0.95) })),
    models: [...models.values()].sort((a, b) => b.cost - a.cost || b.calls - a.calls),
    agents: agents.sort((a, b) => b.cost - a.cost || b.calls - a.calls).slice(0, 12),
    tools: [...tools.values()].map((g) => ({ name: g.name, n: g.n, err: g.err,
      avg: g.durs.length ? Math.round(g.durs.reduce((x, y) => x + y, 0) / g.durs.length) : 0, p95: pct(g.durs, 0.95) }))
      .sort((a, b) => b.n - a.n).slice(0, 15),
    errors: errors.sort((a, b) => b.at - a.at).slice(0, 40),
  };
}

// ---------------------------------------------------------------- page
const PAGE = String.raw`<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>AgentHQ: cards</title>
<link rel="icon" href="data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 16 16'><circle cx='8' cy='8' r='6' fill='%2316150f'/></svg>">
<style>
:root{
  --page:#fafaf9;--surface:#ffffff;--ink:#16150f;--ink2:#5a574e;--muted:#6e6a61;--grid:#e6e4e0;--base:#8f8a81;
  --accent:#16150f;--track:#e6e4e0;--good:#2f6b3f;--warn:#c58a1f;--serious:#b5622f;--crit:#9f2f2d;--okText:#2f6b3f;
  --chip:#f4f3f1;--shadow:0 1px 2px rgba(22,21,15,.04);
}
:root[data-theme=dark]{
  --page:#121210;--surface:#1b1a18;--ink:#f2f0eb;--ink2:#c9c5bb;--muted:#98948b;--grid:#2e2c28;--base:#5b574f;
  --accent:#f2f0eb;--track:#2e2c28;--good:#6fb382;--warn:#d6ab5c;--serious:#dc8f62;--crit:#e08a85;--okText:#6fb382;--chip:#262522;--shadow:none;
}
*{box-sizing:border-box}
body{margin:0;background:var(--page);color:var(--ink);font:14px/1.45 "Segoe UI Variable Text","Segoe UI",system-ui,sans-serif}
header{position:sticky;top:0;z-index:2;display:flex;align-items:center;gap:16px;padding:14px 28px;background:var(--page);border-bottom:1px solid var(--grid)}
h1{font-size:18px;margin:0;font-weight:600}
a{color:var(--ink);text-underline-offset:3px}
:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
.upd{color:var(--muted);font-size:12px}
.sp{flex:1}
button{font:inherit;color:var(--ink2);background:var(--surface);border:1px solid var(--grid);border-radius:8px;padding:5px 10px;cursor:pointer}
button:hover{border-color:var(--base);color:var(--ink)}
main{max-width:1240px;margin:0 auto;padding:20px 28px 60px}
.tiles{display:grid;grid-template-columns:repeat(6,minmax(0,1fr));gap:12px;margin-bottom:26px}
.tile{background:var(--surface);border:1px solid var(--grid);border-radius:12px;padding:12px 14px;box-shadow:var(--shadow);cursor:pointer;text-align:left}
.tile .lab{color:var(--ink2);font-size:12.5px;display:flex;align-items:center;gap:6px}
.tile .val{font-size:28px;font-weight:600;line-height:1.15;margin-top:4px;font-variant-numeric:tabular-nums}
.tile .sub{color:var(--muted);font-size:12px;min-height:16px}
section{margin-top:26px}
h2{font-size:13px;font-weight:600;color:var(--ink2);text-transform:none;margin:0 0 10px;display:flex;gap:8px;align-items:baseline}
h2 .n{color:var(--muted);font-weight:400}
.cards{display:grid;grid-template-columns:repeat(auto-fill,minmax(360px,1fr));gap:12px}
.card{background:var(--surface);border:1px solid var(--grid);border-radius:12px;padding:12px 14px;box-shadow:var(--shadow);min-width:0}
.card.q{border-color:var(--warn)}
.row{display:flex;align-items:center;gap:8px;min-width:0}
.title{font-weight:600;font-size:14.5px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0;flex:1}
.meta{color:var(--muted);font-size:12px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.pill{display:inline-flex;align-items:center;gap:5px;font-size:12px;font-weight:600;color:var(--ink2);white-space:nowrap}
.dot{width:9px;height:9px;border-radius:50%;flex:none}
.working .dot{background:var(--accent);animation:pulse 1.6s ease-in-out infinite}
.waiting .dot{background:var(--warn)} .quiet .dot{background:var(--serious)} .stopped .dot{background:var(--crit)}
.idle .dot,.closed .dot{background:transparent;border:1.5px solid var(--muted)} .finished .dot{background:var(--good)}
@keyframes pulse{0%,100%{box-shadow:0 0 0 0 color-mix(in oklab,var(--accent) 45%,transparent)}50%{box-shadow:0 0 0 5px transparent}}
@media (prefers-reduced-motion:reduce){.working .dot{animation:none}}
.act{margin-top:8px;font-size:13px;color:var(--ink);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.act b{font-weight:600}
.said{margin-top:8px;font-size:13px;color:var(--ink2);display:-webkit-box;-webkit-line-clamp:3;-webkit-box-orient:vertical;overflow:hidden;white-space:pre-line}
.ask{color:var(--ink);font-weight:600;font-size:12px;margin-top:8px;display:flex;gap:6px;align-items:center}
.ask .ic{display:inline-grid;place-items:center;width:16px;height:16px;border-radius:50%;background:var(--warn);color:#0b0b0b;font-size:11px;font-weight:700}
.foot{display:flex;gap:10px;align-items:center;margin-top:10px;flex-wrap:wrap}
.meter{flex:1;min-width:120px;display:flex;align-items:center;gap:8px}
.bar{flex:1;height:6px;border-radius:3px;background:var(--track);overflow:hidden}
.bar i{display:block;height:100%;border-radius:3px;background:var(--accent)}
.bar.warn i{background:var(--warn)} .bar.crit i{background:var(--crit)}
.mt{font-size:12px;color:var(--ink2);white-space:nowrap;font-variant-numeric:tabular-nums}
.chip{font-size:11.5px;color:var(--ink2);background:var(--chip);border-radius:6px;padding:2px 7px;white-space:nowrap}
.chip.err{color:var(--ink);box-shadow:inset 3px 0 0 var(--crit)}
details{margin-top:8px}
summary{cursor:pointer;color:var(--muted);font-size:12px;list-style:none}
summary::-webkit-details-marker{display:none}
summary:hover{color:var(--ink2)}
.kv{display:grid;grid-template-columns:90px 1fr;gap:3px 10px;font-size:12px;margin-top:6px}
.kv dt{color:var(--muted)} .kv dd{margin:0;color:var(--ink2);overflow-wrap:anywhere}
table{width:100%;border-collapse:collapse;background:var(--surface);border:1px solid var(--grid);border-radius:12px;overflow:hidden;font-size:13px}
th{text-align:left;font-weight:600;color:var(--ink2);font-size:12px;padding:8px 12px;border-bottom:1px solid var(--grid)}
td{padding:7px 12px;border-bottom:1px solid var(--grid);vertical-align:top}
tr:last-child td{border-bottom:none}
td.m{color:var(--muted);white-space:nowrap} td.t{max-width:420px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.alert{background:var(--surface);border:1px solid var(--grid);border-left:4px solid var(--crit);border-radius:10px;padding:10px 14px;margin-bottom:8px;font-size:13px}
.alert.repo{border-left-color:var(--serious)}
.empty{color:var(--muted);font-size:13px;padding:6px 2px}
.note{color:var(--muted);font-size:12px;margin-top:30px;line-height:1.6}
.off{position:fixed;inset:auto 16px 16px auto;background:var(--crit);color:#fff;padding:8px 12px;border-radius:8px;font-size:13px;display:none}
@media (max-width:980px){.tiles{grid-template-columns:repeat(3,minmax(0,1fr))}}
@media (max-width:620px){header,main{padding-left:14px;padding-right:14px}.tiles{grid-template-columns:repeat(2,minmax(0,1fr))}.cards{grid-template-columns:minmax(0,1fr)}table{display:block;overflow-x:auto}}
</style></head>
<body>
<header><h1>AgentHQ</h1><a href="/">Office view</a><span class="upd" id="upd">loading…</span><span class="sp"></span>
<button id="theme" title="Switch light or dark">Theme</button></header>
<main>
  <div class="tiles" id="tiles"></div>
  <div id="alerts"></div>
  <section id="s-waiting"></section>
  <section id="s-working"></section>
  <section id="s-quiet"></section>
  <section id="s-earlier"></section>
  <section id="s-sched"></section>
  <section id="s-wt"></section>
  <p class="note"><b>Working</b>: in the middle of a turn. <b>Your move</b>: it finished its turn. <b>Quiet</b>: in the middle of a turn but silent for 10 minutes to 2 hours.
  <b>Stopped</b>: silent for longer, so it was probably closed or crashed. <b>Finished</b>: a scheduled run that completed.
  For Claude Code this comes from the process record it keeps; for Codex and Antigravity it is worked out from their logs, so it can lag.
  Cloud sessions and plan limits are not shown, because nothing on this computer records them.</p>
</main>
<div class="off" id="off">AgentHQ has stopped, so this page is out of date. To start it again, run: node packages/agenthq/agent-dashboard.js --open</div>
<script>
const $=(s)=>document.querySelector(s);
function h(tag,attrs,...kids){const e=document.createElement(tag);
  for(const [k,v] of Object.entries(attrs||{})){if(v==null||v===false)continue;if(k==="class")e.className=v;else if(k==="text")e.textContent=v;else if(k.startsWith("on"))e.addEventListener(k.slice(2),v);else e.setAttribute(k,v===true?"":v)}
  for(const k of kids.flat()){if(k==null||k===false)continue;e.append(k.nodeType?k:document.createTextNode(String(k)))}return e}
function ago(ms){ms=Math.max(0,ms);const s=Math.round(ms/1000);if(s<60)return s+"s";const m=Math.round(s/60);if(m<60)return m+"m";const hh=Math.floor(m/60),mm=m%60;if(hh<24)return hh+"h"+(mm&&hh<10?" "+mm+"m":"");return Math.floor(hh/24)+"d"}
function k(n){return n>=1e6?(n/1e6).toFixed(1)+"M":n>=1e3?Math.round(n/1e3)+"k":String(n)}
function when(t,now){if(!t)return"never";return ago(now-t)+" ago"}
function until(t,now){if(!t)return"";const d=t-now;return d>0?"in "+ago(d):ago(-d)+" ago"}
const LABEL={working:"Working",waiting:"Your move",quiet:"Quiet",stopped:"Stopped",idle:"Idle",finished:"Finished",closed:"Closed"};
function pill(st){return h("span",{class:"pill "+st},h("span",{class:"dot","aria-hidden":"true"}),LABEL[st])}

function card(s,now){
  const top=h("div",{class:"row"},pill(s.state),h("span",{class:"title",title:s.title,text:s.title}),
    h("span",{class:"meta",text:(s.state==="waiting"?"waiting "+ago(now-s.since):s.state==="working"||s.state==="quiet"?"turn "+ago(now-s.since):when(s.lastActive,now))}));
  const where=[s.harness ? "["+s.harness+"]" : "", s.where+(s.branch?" @ "+s.branch:""),s.model,s.sched?"scheduled":"",s.entry&&s.entry!=="claude-desktop"?s.entry:""].filter(Boolean).join(" · ");
  const parts=[top,h("div",{class:"meta",style:"margin-top:2px",title:where,text:where})];
  if(s.activity)parts.push(h("div",{class:"act",title:s.activity.what},h("b",{text:s.activity.name}),s.activity.what?" "+s.activity.what:""," ",h("span",{class:"meta",text:"· "+ago(now-s.activity.at)})));
  if(s.question)parts.push(h("div",{class:"ask"},h("span",{class:"ic","aria-hidden":"true",text:"?"}),s.attention?(s.attention.verified?"Waiting for you: "+s.attention.reason:"Possibly waiting (unverified)"):"It asked you something"));
  if(s.said&&(s.state==="waiting"||s.state==="finished"||s.state==="stopped"||s.state==="quiet"))parts.push(h("div",{class:"said",text:s.said}));
  const v=s.verdict,pct=Math.min(100,s.turns/800*100);
  const foot=h("div",{class:"foot"},
    h("div",{class:"meter",title:"Turns in this session; cost per turn grows with history"},
      h("div",{class:"bar "+v.level,role:"meter","aria-valuemin":"0","aria-valuemax":"800","aria-valuenow":String(s.turns),"aria-label":"turns"},h("i",{style:"width:"+pct.toFixed(1)+"%"})),
      h("span",{class:"mt",text:(s.partial?"≥":"")+s.turns+" turns · "+v.text})),
    h("span",{class:"chip",style:"font-weight:600;text-transform:capitalize",text:s.harness||"claude"}),
    s.ctx?h("span",{class:"chip",title:"Tokens in context on the last call",text:"ctx "+k(s.ctx)}):null,
    s.subagents?h("span",{class:"chip",text:s.subagents+" subagent"+(s.subagents>1?"s":"")+" running"}):null,
    s.errors10m?h("span",{class:"chip err",text:s.errors10m+" tool error"+(s.errors10m>1?"s":"")+" (10m)"}):null,
    s.files.length?h("span",{class:"chip",text:s.files.length+" file"+(s.files.length>1?"s":"")+" edited"}):null);
  parts.push(foot);
  const dl=h("dl",{class:"kv"});
  const add=(a,b)=>{if(b){dl.append(h("dt",{text:a}),h("dd",{text:b}))}};
  add("Last prompt",s.prompt);if(s.first!==s.prompt)add("First prompt",s.first);
  if(s.state==="working")add("Last said",s.said);
  add("Files",s.files.map(f=>f.p+" ("+ago(now-f.at)+")").join("\n"));
  add("Peer msgs",s.peer?String(s.peer):"");add("Session",s.id);add("Transcript",s.transcript);
  parts.push(h("details",{},h("summary",{text:"Details"}),dl));
  return h("div",{class:"card "+(s.question?"q":"")},parts);
}

function sectionCards(id,title,list,now,emptyText){
  const el=$(id);el.replaceChildren();
  if(!list.length&&!emptyText){return}
  el.append(h("h2",{},title,h("span",{class:"n",text:String(list.length)})));
  if(!list.length){el.append(h("div",{class:"empty",text:emptyText}));return}
  el.append(h("div",{class:"cards"},list.map(s=>card(s,now))));
}

function tile(label,val,sub,target,status){
  return h("button",{class:"tile",onclick:()=>{const t=$(target);if(t)t.scrollIntoView({behavior:"smooth",block:"start"})}},
    h("div",{class:"lab"},status?h("span",{class:"pill "+status},h("span",{class:"dot","aria-hidden":"true"})):null,label),
    h("div",{class:"val",text:String(val)}),h("div",{class:"sub",text:sub||""}));
}

function render(d){
  const now=d.now,c=d.counts,S=d.sessions;
  $("#upd").textContent="updated "+new Date(now).toLocaleTimeString();
  $("#tiles").replaceChildren(
    tile("Working now",c.working,c.subagents?c.subagents+" subagents running":"","#s-working","working"),
    tile("Your move",c.waiting,c.questions?c.questions+" asked you something":"finished their turn","#s-waiting","waiting"),
    tile("Quiet or stopped",c.quiet,"mid-turn, silent 10 min+","#s-quiet","quiet"),
    tile("File conflicts",c.conflicts,d.repos.length?d.repos.length+" shared repo"+(d.repos.length>1?"s":""):"none right now","#alerts"),
    tile("Scheduled runs",c.schedRuns,"last 24 h","#s-sched"),
    tile("Fleet worktrees",c.worktrees,"from fleet state","#s-wt"));
  const al=$("#alerts");al.replaceChildren();
  for(const x of d.conflicts)al.append(h("div",{class:"alert"},h("b",{text:"Same file, two sessions: "}),x.file+" — ",x.who.map(w=>w.title+" ("+ago(now-w.at)+" ago)").join(", ")));
  for(const x of d.repos)al.append(h("div",{class:"alert repo"},h("b",{text:"Shared repo: "}),x.repo+" — "+x.who.join(", ")));
  sectionCards("#s-waiting","Your move",S.filter(s=>s.state==="waiting"),now,"Nobody is waiting on you.");
  sectionCards("#s-working","Working now",S.filter(s=>s.state==="working"),now,"No session is mid-turn.");
  sectionCards("#s-quiet","Quiet or stopped mid-turn",S.filter(s=>s.state==="quiet"||s.state==="stopped"),now,"");
  // earlier today: compact table
  const er=S.filter(s=>s.state==="idle"||s.state==="finished"||s.state==="closed");const el=$("#s-earlier");el.replaceChildren();
  if(er.length){el.append(h("h2",{},"Earlier today",h("span",{class:"n",text:String(er.length)})),
    h("table",{},h("thead",{},h("tr",{},["Session","Status","Last active","Turns","Where"].map(x=>h("th",{text:x})))),
      h("tbody",{},er.map(s=>h("tr",{},h("td",{class:"t",title:s.prompt||s.title,text:s.title}),h("td",{},pill(s.state)),
        h("td",{class:"m",text:when(s.lastActive,now)}),h("td",{class:"m",text:String(s.turns)}),h("td",{class:"m t",text:s.where+(s.branch?" @ "+s.branch:"")})))))) }
  // scheduled
  const sc=$("#s-sched");sc.replaceChildren(h("h2",{},"Scheduled tasks (app)",h("span",{class:"n",text:"runs found in the last 7 days"})));
  const act=d.tasks.app.filter(t=>!t.retired&&t.last);
  if(act.length)sc.append(h("table",{},h("thead",{},h("tr",{},["Task","Last run","Runs 24 h","What it does"].map(x=>h("th",{text:x})))),
    h("tbody",{},act.map(t=>h("tr",{},h("td",{text:t.name}),h("td",{class:"m",text:when(t.last,now)}),h("td",{class:"m",text:String(t.n24)}),h("td",{class:"t",title:t.desc,text:t.desc}))))));
  else sc.append(h("div",{class:"empty",text:"No app scheduled task ran in the last 7 days."}));
  const dormant=d.tasks.app.filter(t=>!t.last||t.retired);
  if(dormant.length)sc.append(h("div",{class:"empty",text:dormant.length+" task folder(s) with no run in 7 days (most are not scheduled; the app's Scheduled list is the source of truth): "+dormant.map(t=>t.name+(t.retired?" (retired)":"")).join(", ")}));
  if(d.tasks.win.length){sc.append(h("h2",{style:"margin-top:16px"},"Windows Task Scheduler",h("span",{class:"n",text:d.tasks.winAt?"checked "+when(d.tasks.winAt,now):""})),
    h("table",{},h("thead",{},h("tr",{},["Task","State","Last run","Result","Next run"].map(x=>h("th",{text:x})))),
      h("tbody",{},d.tasks.win.map(t=>h("tr",{},h("td",{title:t.action,text:t.name}),h("td",{class:"m",text:t.state}),h("td",{class:"m",text:when(t.last,now)}),
        h("td",{},t.resText==="ok"||t.resText==="running"||t.resText==="never run"?h("span",{class:"meta",text:t.resText}):h("span",{class:"chip err",text:t.resText})),
        h("td",{class:"m",text:until(t.next,now)}))))))}
  else sc.append(h("div",{class:"empty",text:d.tasks.winErr||(d.tasks.winAt?"No Windows tasks run Claude, node or Github scripts.":"Checking Windows Task Scheduler…")}));
  // worktrees
  const fl=(d.fleet||[]).flatMap(r=>r.agents.map(a=>({...a,repo:r.root})));
  const w=$("#s-wt");w.replaceChildren(h("h2",{},"Fleet worktrees",h("span",{class:"n",text:String(fl.length)})));
  if(!fl.length)w.append(h("div",{class:"empty",text:"No session is in a Fleet-managed repository."}));
  else w.append(h("table",{},h("thead",{},h("tr",{},["Repo","Agent","Ahead/behind","Uncommitted","Validation"].map(x=>h("th",{text:x})))),
    h("tbody",{},fl.map(x=>h("tr",{},h("td",{text:x.repo}),h("td",{text:x.name}),h("td",{class:"m",text:x.ahead==null?"not measured":"+"+x.ahead+"/-"+x.behind}),h("td",{class:"m",text:x.uncommitted==null?"not measured":String(x.uncommitted)}),h("td",{class:"m",text:x.validation}))))));
}

let fails=0;
async function tick(){
  try{const r=await fetch("/api/state",{cache:"no-store"});if(!r.ok)throw 0;render(await r.json());fails=0;$("#off").style.display="none"}
  catch{if(++fails>=2)$("#off").style.display="block"}
}
function applyTheme(t){document.documentElement.dataset.theme=t;localStorage.setItem("theme",t)}
applyTheme(localStorage.getItem("theme")||(matchMedia("(prefers-color-scheme: dark)").matches?"dark":"light"));
$("#theme").onclick=()=>applyTheme(document.documentElement.dataset.theme==="dark"?"light":"dark");
tick();setInterval(tick,3000);
</script></body></html>`;

// ---------------------------------------------------------------- server / launcher
function ping() {
  return new Promise((res) => {
    const r = http.get(URL_ + "api/ping", { timeout: 800 }, (x) => { x.resume(); res(x.statusCode === 200); });
    r.on("error", () => res(false));
    r.on("timeout", () => { r.destroy(); res(false); });
  });
}

// The world page lives in agents-ui/world.html, read per request so edits show on reload.
const WORLD = path.join(__dirname, "agents-ui", "world.html");
const CSP = "default-src 'self'; style-src 'unsafe-inline'; script-src 'self' 'unsafe-inline'; img-src data:; connect-src 'self'";

function readBody(req, max) {
  return new Promise((resolve, reject) => {
    let n = 0; const parts = [];
    req.on("data", (c) => { n += c.length; if (n > max) { reject(new Error("too large")); req.destroy(); } else parts.push(c); });
    req.on("end", () => resolve(Buffer.concat(parts).toString("utf8")));
    req.on("error", reject);
  });
}

let broadcastLogLine = () => {};

function serve(options = {}) {
  let lastHit = Date.now();
  // Control endpoints need the per-run token from the page and a same-origin request. A custom
  // header forces a CORS preflight that this server never answers, so no other site can post.
  const TOKEN = require("crypto").randomBytes(18).toString("hex");
  const okHost = new RegExp(`^(127\\.0\\.0\\.1|localhost)(:${PORT})?$`, "i");
  const okOrigin = new RegExp(`^http://(127\\.0\\.0\\.1|localhost):${PORT}$`, "i");
  const json = (res, code, obj) => { res.writeHead(code, { "content-type": "application/json", "cache-control": "no-store" }); res.end(JSON.stringify(obj)); };

  const streams = new Set();
  const sessionLogPositions = new Map();

  broadcastLogLine = function(sid, rawLine) {
    if (!rawLine || !streams.size) return;
    const line = sanitizeStream(rawLine);
    const lineData = `event: log_line\ndata: ${JSON.stringify({ type: "log_line", sid, line })}\n\n`;
    const chunkData = `event: term_chunk\ndata: ${JSON.stringify({ type: "term_chunk", sid, text: line + "\n" })}\n\n`;
    for (const r of streams) {
      // Raw transcript lines go only to a stream opened for that session.
      if (r._filterSid !== sid) continue;
      try {
        r.write(lineData);
        r.write(chunkData);
      } catch {
        streams.delete(r);
      }
    }
  };

  function checkTranscriptUpdates() {
    if (!streams.size) return;
    const allStates = adapters.getAllStates();
    for (const [id, st] of allStates) {
      if (!st.file) continue;
      try {
        if (!fs.existsSync(st.file)) continue;
        const stat = fs.statSync(st.file);
        const curSize = stat.size;
        const prevSize = sessionLogPositions.get(id);
        if (prevSize === undefined) {
          sessionLogPositions.set(id, curSize);
          continue;
        }
        if (curSize > prevSize) {
          const len = curSize - prevSize;
          const fd = fs.openSync(st.file, "r");
          const buf = Buffer.alloc(len);
          fs.readSync(fd, buf, 0, len, prevSize);
          fs.closeSync(fd);
          sessionLogPositions.set(id, curSize);
          const chunk = buf.toString("utf8");
          const lines = chunk.split("\n").filter(Boolean);
          for (const line of lines) {
            broadcastLogLine(id, line);
          }
        } else if (curSize < prevSize) {
          sessionLogPositions.set(id, curSize);
        }
      } catch {}
    }
  }

  let pushTimer = null, lastPush = 0;
  function push() {
    lastPush = Date.now();
    if (!streams.size) return;
    checkTranscriptUpdates();
    let body;
    try { body = "event: state\ndata: " + JSON.stringify(snapshot()) + "\n\n"; } catch { return; }
    for (const r of streams) {
      if (r._filterSid) continue;
      try { r.write(body); } catch { streams.delete(r); }
    }
  }
  // At most one push per 600ms however many files change at once.
  function schedulePush(delay) {
    if (pushTimer || !streams.size) return;
    pushTimer = setTimeout(() => { pushTimer = null; push(); }, Math.max(delay, 600 - (Date.now() - lastPush), 0));
  }
  const BRAIN = path.join(HOME, ".gemini", "antigravity", "brain");
  for (const dir of [PROJ, BOARD, BRAIN]) {
    try {
      fs.watch(dir, { recursive: true }, (ev, name) => { if (name && /\.jsonl?$/.test(String(name))) schedulePush(250); });
    } catch {} // no watcher: the 4s tick below still keeps the page current
  }
  setInterval(() => schedulePush(0), 4e3).unref();
  setInterval(() => { for (const r of streams) { try { r.write(": ping\n\n"); } catch { streams.delete(r); } } }, 20e3).unref();

  const srv = http.createServer(async (req, res) => {
    if (!okHost.test(req.headers.host || "")) { res.writeHead(403); res.end(); return; }
    const u = (req.url || "/").split("?")[0];
    if (u === "/api/ping") { res.writeHead(200, { "content-type": "text/plain" }); res.end("ok"); return; }
    // A cross-site page cannot read these responses, but it could still make the server read
    // transcripts or run git. Browsers label every request with Sec-Fetch-Site; refuse any API
    // request another site starts. Local tools (curl, scripts) send no such header.
    const site = req.headers["sec-fetch-site"];
    if (u.startsWith("/api/") && site && site !== "same-origin" && site !== "none") { res.writeHead(403); res.end(); return; }
    lastHit = Date.now();

    if (req.method === "POST" && u.startsWith("/api/")) {
      // Lease and intent routes used to skip this check, so any web page could reach them. The only extra
      // accepted token is the local one in .state/local-api-token, for hooks and scripts on this machine.
      const sent = req.headers["x-agents-token"];
      if (!(sent === TOKEN || (sent && sent === localApiToken())) || (req.headers.origin && !okOrigin.test(req.headers.origin))) {
        json(res, 403, { ok: false, msg: "Refused: reload the page." }); return;
      }
      let body;
      try { body = JSON.parse(await readBody(req, 64 * 1024) || "{}"); } catch { json(res, 400, { ok: false, msg: "Bad request." }); return; }
      try {
        await refreshRoster(Date.now(), !rosterFresh());
        const text = String(body.text || "").trim();
        if (u === "/api/prompt") {
          if (!text) { json(res, 400, { ok: false, msg: "Type something first." }); return; }
          if (body.target === "new" || body.target === "all") {
            json(res, 400, { ok: false, msg: "AgentHQ does not start or broadcast to agents. Start one in its runtime, or create an isolated worktree with `fleet spawn <name>`." }); return;
          }
          json(res, 200, await message(String(body.target || ""), text, String(body.idem || "").trim())); return;
        }
        if (u === "/api/stop") { json(res, 200, await stopAgent(String(body.target || ""))); return; }
        if (u === "/api/attach") { json(res, 200, attachAgent(String(body.target || ""))); return; }
      } catch (e) { json(res, 500, { ok: false, msg: String(e && e.message || e) }); return; }
      finally { schedulePush(0); }
      json(res, 404, { ok: false, msg: "Unknown action." }); return;
    }

    // Live updates: one server-sent-events stream per open page; a snapshot is pushed when a
    // transcript or board file changes (debounced) and every 4s for roster and clock changes.
    // Also supports streaming log_line and term_chunk for active sessions.
    if (u === "/api/stream" || u === "/api/logs/stream") {
      const q = new URLSearchParams((req.url || "").split("?")[1] || "");
      const filterSid = String(q.get("sid") || "").trim();
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store", connection: "keep-alive" });
      res.write("retry: 2000\n\n");
      if (filterSid) res._filterSid = filterSid;
      streams.add(res);
      req.on("close", () => streams.delete(res));
      if (u === "/api/stream" && !filterSid) {
        try { res.write("event: state\ndata: " + JSON.stringify(snapshot()) + "\n\n"); } catch {}
      }
      if (filterSid) {
        const allStates = adapters.getAllStates();
        const st = allStates.get(filterSid) || [...allStates.values()].find((x) => x.id === filterSid);
        if (st && st.file && fs.existsSync(st.file)) {
          try {
            const lines = fs.readFileSync(st.file, "utf8").split("\n").filter(Boolean).slice(-30).map(sanitizeStream);
            for (const line of lines) {
              res.write(`event: log_line\ndata: ${JSON.stringify({ type: "log_line", sid: filterSid, line })}\n\n`);
              res.write(`event: term_chunk\ndata: ${JSON.stringify({ type: "term_chunk", sid: filterSid, text: line + "\n" })}\n\n`);
            }
          } catch {}
        }
      }
      return;
    }
    if (u === "/api/diff") {
      const q = new URLSearchParams((req.url || "").split("?")[1] || "");
      const sid = String(q.get("sid") || "").trim();
      if (!sid) { json(res, 400, { ok: false, msg: "sid parameter is required" }); return; }
      const snap = snapshot();
      const s = snap.sessions.find((x) => x.id === sid || (x.short && x.short === sid));
      const diffResult = await worktrees.getDiffForSession(s, adapters.getAllStates());
      json(res, diffResult.ok ? 200 : 404, diffResult);
      return;
    }
    if (u === "/api/worktrees") {
      const q = new URLSearchParams((req.url || "").split("?")[1] || "");
      const list = await worktrees.listWorktrees(q.get("repo") || "");
      json(res, 200, { ok: true, worktrees: list });
      return;
    }
    if (u === "/api/logs") {
      const q = new URLSearchParams((req.url || "").split("?")[1] || "");
      const sid = String(q.get("sid") || "").trim();
      const tailCount = Math.min(Math.max(parseInt(q.get("tail") || "100", 10), 1), 500);
      const allStates = adapters.getAllStates();
      const st = allStates.get(sid) || [...allStates.values()].find((x) => x.id === sid);
      if (!st || !st.file || !fs.existsSync(st.file)) {
        json(res, 404, { ok: false, msg: "Session transcript not found" });
        return;
      }
      try {
        // Read only the end of the file: transcripts reach hundreds of MB.
        const size = fs.statSync(st.file).size, n = Math.min(size, 2 * 1024 * 1024), buf = Buffer.alloc(n);
        const fd = fs.openSync(st.file, "r"); fs.readSync(fd, buf, 0, n, size - n); fs.closeSync(fd);
        const lines = buf.toString("utf8").split("\n").slice(n < size ? 1 : 0).filter(Boolean).slice(-tailCount).map(sanitizeStream);
        json(res, 200, { ok: true, sid, totalLines: lines.length, lines });
      } catch (err) {
        json(res, 500, { ok: false, msg: err.message });
      }
      return;
    }
    if (u === "/api/perf") {
      const q = new URLSearchParams((req.url || "").split("?")[1] || "");
      let body;
      try { if (!adapters.getAllStates().size) snapshot(); body = JSON.stringify(perf(q.get("range") || "6h", q.get("sid") || "")); } catch (e) { res.writeHead(500); res.end(String(e && e.message)); return; }
      res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
      res.end(body);
      return;
    }
    // The page's scripts, from agents-ui/ by exact name only.
    const ui = /^\/ui\/([a-z0-9-]+\.js)$/.exec(u);
    if (ui) {
      let js;
      try { js = fs.readFileSync(path.join(__dirname, "agents-ui", ui[1]), "utf8"); } catch { res.writeHead(404); res.end(); return; }
      res.writeHead(200, { "content-type": "text/javascript; charset=utf-8", "cache-control": "no-store" });
      res.end(js);
      return;
    }
    if (u === "/api/state") {
      let body;
      try { body = JSON.stringify(snapshot()); } catch (e) { res.writeHead(500); res.end(String(e && e.message)); return; }
      res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
      res.end(body);
      return;
    }
    if (u === "/" || u === "/details") {
      let html = PAGE;
      if (u === "/") {
        try { html = fs.readFileSync(WORLD, "utf8").replace("__AGENTS_TOKEN__", TOKEN); } catch { html = PAGE; }
      }
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "content-security-policy": CSP });
      res.end(html);
      return;
    }
    res.writeHead(404); res.end();
  });
  srv.on("error", (e) => { console.error(e.code === "EADDRINUSE" ? `port ${PORT} is in use` : e.message); process.exit(1); });
  srv.listen(PORT, "127.0.0.1", () => {
    console.log(`agent dashboard on ${URL_}`);
    if (options && options.open) launchBrowser();
  });
  setInterval(() => { if (queue.length) drainQueue(); }, 5e3).unref();
  // Stay up while a message waits for its agent, even with the page closed.
  setInterval(() => {
    if (streams.size) lastHit = Date.now(); // an open page counts as watching
    if (Date.now() - lastHit > IDLE_EXIT && !queue.some((q) => q.status !== "unknown")) process.exit(0);
  }, 60e3).unref();
  return srv;
}

function launchBrowser() {
  const chrome = ["ProgramFiles", "ProgramFiles(x86)", "LOCALAPPDATA"]
    .map((v) => process.env[v] && path.join(process.env[v], "Google", "Chrome", "Application", "chrome.exe"))
    .find((p) => p && fs.existsSync(p));
  if (chrome) cp.spawn(chrome, [`--app=${URL_}`, "--window-size=1320,920"], { detached: true, stdio: "ignore" }).unref();
  else {
    const cmd = process.platform === "win32" ? `start "" "${URL_}"` : process.platform === "darwin" ? `open "${URL_}"` : `xdg-open "${URL_}"`;
    cp.exec(cmd);
  }
}

async function open() {
  if (!(await ping())) {
    cp.spawn(process.execPath, [__filename, "--serve"], { detached: true, stdio: "ignore", windowsHide: true }).unref();
    for (let i = 0; i < 25 && !(await ping()); i++) await new Promise((r) => setTimeout(r, 200));
  }
  launchBrowser();
}

function printHelp() {
  console.log(`Agent HQ - Visual control plane & animated office simulator for AI agents

Usage:
  ${process.env.AGENT_HQ_COMMAND || "node agent-dashboard.js"} [options]

Options:
  --open        Start background server if needed and open dashboard in Chrome/browser
  --serve       Run server in foreground without launching browser
  --no-open     Do not automatically open browser on startup
  --json        Print full system state snapshot (sessions, metrics, worktrees) and exit
  --port <p>    Specify port (default: 7787, or AGENT_DASH_PORT env var)
  -h, --help    Show this help message

Endpoints:
  /                  Visual Office Simulator (world.html)
  /#perf             Agent Fleet Performance & Cost metrics
  /details           Compact text card overview
  /api/state         Real-time JSON state snapshot
  /api/diff?sid=<id> Git diff & changed files for session
  /api/worktrees     Git worktree isolation engine status
  /api/logs?sid=<id> Live session log reader
  /api/stream        Server-Sent Events real-time event & terminal stream
  /api/logs/stream   Dedicated SSE terminal stream for active sessions
`);
}

if (require.main === module) {
  if (process.argv.includes("-h") || process.argv.includes("--help")) {
    printHelp();
    process.exit(0);
  } else if (process.argv.includes("--json")) {
    winTasks.at = Date.now(); // skip the slow Task Scheduler query for a one-shot print
    // Wait for the background-session roster so a one-shot print is not missing it.
    refreshRoster(Date.now(), true).then(() => {
      console.log(JSON.stringify(snapshot(), null, 2));
      process.exit(0);
    });
  } else if (process.argv.includes("--open")) {
    open();
  } else if (process.argv.includes("--serve") || process.argv.includes("--no-open")) {
    serve({ open: false });
  } else {
    // Default invocation without arguments:
    // Starts dashboard server and opens dashboard in browser (suppressed in automated test runners)
    const shouldOpen = !process.env.AGENT_DASH_PORT && process.stdout.isTTY;
    serve({ open: shouldOpen });
  }
}

module.exports = {
  snapshot,
  classify,
  perf,
  serve,
  open,
  launchBrowser,
  printHelp,
  broadcastLogLine,
  sanitizeStream,
  taskTime,
};
