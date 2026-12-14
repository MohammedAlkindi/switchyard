"use strict";
// End-to-end tests of agent-dashboard.js: the real server runs as a child process with the claude CLI
// replaced by test-fixtures/stub-claude-preload.js, and HOME, the config dir and the state dir in a temp dir.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");
const cp = require("node:child_process");
const crypto = require("node:crypto");

const ROOT = path.join(__dirname, "..");
const DASH = path.join(ROOT, "agent-dashboard.js");
const PRELOAD = path.join(ROOT, "test-fixtures", "stub-claude-preload.js");

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agenthq-test-"));
const PORT = 7801 + Math.floor(Math.random() * 150);
const STUB_SID = crypto.randomUUID();
const LOG_SID = crypto.randomUUID();
const STUB_LOG = path.join(tmp, "stub.log");
let child = null;
let token = "";

function req(urlPath, { method = "GET", headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const r = http.request({ host: "127.0.0.1", port: PORT, path: urlPath, method, headers }, (res) => {
      const parts = [];
      res.on("data", (c) => parts.push(c));
      res.on("end", () => resolve({ status: res.statusCode, body: Buffer.concat(parts).toString("utf8") }));
    });
    r.on("error", reject);
    r.setTimeout(20000, () => r.destroy(new Error("timeout " + urlPath)));
    if (body !== undefined) r.write(body);
    r.end();
  });
}
const post = (urlPath, obj, extra = {}) =>
  req(urlPath, { method: "POST", headers: { "content-type": "application/json", ...extra }, body: JSON.stringify(obj) });
const authed = () => ({ "x-agents-token": token });
const stubCalls = () =>
  fs.existsSync(STUB_LOG) ? fs.readFileSync(STUB_LOG, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [];
const resumes = () => stubCalls().filter((c) => c.args.includes("--resume"));
const bgStarts = () => stubCalls().filter((c) => c.args.includes("--bg") && c.args.includes("-n"));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test.before(async () => {
  const claudeDir = path.join(tmp, ".claude");
  const projDir = path.join(claudeDir, "projects", "proj");
  fs.mkdirSync(projDir, { recursive: true });
  fs.mkdirSync(path.join(tmp, "state"), { recursive: true });
  // Synthetic transcript, invented content, Claude Code format.
  const t0 = Date.now() - 120000;
  const lines = [];
  lines.push({ type: "user", timestamp: new Date(t0).toISOString(), cwd: tmp, message: { role: "user", content: "write a haiku about tests" } });
  for (let i = 0; i < 12; i++) {
    lines.push({ type: "assistant", timestamp: new Date(t0 + 1000 * (i + 1)).toISOString(), cwd: tmp,
      message: { id: `m${i}`, model: "claude-opus-5-5", role: "assistant", content: [{ type: "text", text: `line number ${i}` }], stop_reason: "end_turn", usage: { input_tokens: 5, output_tokens: 7 } } });
  }
  fs.writeFileSync(path.join(projDir, LOG_SID + ".jsonl"), lines.map((l) => JSON.stringify(l)).join("\n") + "\n");

  child = cp.spawn(process.execPath, ["--require", PRELOAD, DASH], {
    cwd: ROOT,
    stdio: "ignore",
    env: {
      ...process.env,
      AGENT_DASH_PORT: String(PORT),
      HOME: tmp,
      USERPROFILE: tmp,
      CLAUDE_CONFIG_DIR: claudeDir,
      AGENT_HQ_STATE_DIR: path.join(tmp, "state"),
      AGENTHQ_CLAUDE_BIN: path.join(tmp, "bin", "claude"),
      STUB_LOG,
      STUB_SID,
    },
  });
  let up = false;
  for (let i = 0; i < 80 && !up; i++) {
    try { up = (await req("/api/ping")).status === 200; } catch { /* not up yet */ }
    if (!up) await sleep(250);
  }
  assert.ok(up, "server did not start");
  const page = await req("/");
  token = (/const TOKEN = "([0-9a-f]{36})";/.exec(page.body) || [])[1] || "";
  assert.match(token, /^[0-9a-f]{36}$/, "page token found in GET /");
});

test.after(() => {
  if (child) { try { child.kill("SIGKILL"); } catch { /* already gone */ } }
  try { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3 }); } catch { /* best effort */ }
});

test("world.html carries the token placeholder the server fills in", () => {
  assert.ok(fs.readFileSync(path.join(ROOT, "agents-ui", "world.html"), "utf8").includes('const TOKEN = "__AGENTS_TOKEN__";'));
});

test("a request with a foreign Host header is refused with 403", async () => {
  const r = await req("/api/state", { headers: { host: "evil.example" } });
  assert.equal(r.status, 403);
  const p = await req("/api/ping", { headers: { host: "evil.example" } });
  assert.equal(p.status, 403);
});

test("API requests started by another site are refused; same-origin and local ones are not", async () => {
  for (const p of ["/api/diff?sid=x", "/api/worktrees", "/api/state", "/api/logs?sid=x"]) {
    const r = await req(p, { headers: { "sec-fetch-site": "cross-site" } });
    assert.equal(r.status, 403, p);
  }
  assert.equal((await req("/api/state", { headers: { "sec-fetch-site": "same-origin" } })).status, 200);
  assert.equal((await req("/api/state")).status, 200);
});

test("POST /api/prompt without the token is 403", async () => {
  const r = await post("/api/prompt", { target: STUB_SID, text: "hi" });
  assert.equal(r.status, 403);
  const bad = await post("/api/prompt", { target: STUB_SID, text: "hi" }, { "x-agents-token": "0".repeat(36) });
  assert.equal(bad.status, 403);
});

test("POST /api/prompt with a foreign Origin is 403", async () => {
  const r = await post("/api/prompt", { target: STUB_SID, text: "hi" }, { ...authed(), origin: "http://evil.example" });
  assert.equal(r.status, 403);
  assert.equal(resumes().length, 0);
});

test('POST /api/prompt target "new" and "all" answer 400 and start nothing', async () => {
  for (const target of ["new", "all"]) {
    const r = await post("/api/prompt", { target, text: "do something" }, authed());
    assert.equal(r.status, 400, `target ${target}`);
    assert.equal(JSON.parse(r.body).ok, false);
  }
  assert.equal(bgStarts().length, 0, "no `--bg -n` start call");
  assert.equal(resumes().length, 0);
});

test("removed routes answer 404 Unknown action", async () => {
  for (const p of ["/api/dispatch/send", "/api/leases/acquire", "/api/worktree/merge"]) {
    const r = await post(p, { sid: STUB_SID, text: "x" }, authed());
    assert.equal(r.status, 404, p);
    assert.equal(JSON.parse(r.body).msg, "Unknown action.");
  }
  for (const p of ["/api/dispatch", "/api/leases/active"]) {
    const r = await req(p);
    assert.equal(r.status, 404, p);
  }
});

test("GET /api/state reports sources with a valid status and counts.needsYou", async () => {
  const r = await req("/api/state");
  assert.equal(r.status, 200);
  const s = JSON.parse(r.body);
  for (const k of ["registry", "roster", "cost", "fleet"]) {
    assert.ok(s.sources && s.sources[k], `sources.${k}`);
    assert.ok(["measured", "estimated", "stale", "unavailable"].includes(s.sources[k].status), `${k}: ${s.sources[k].status}`);
  }
  assert.equal(typeof s.counts.needsYou, "number");
});

test("GET /api/logs returns only the last N lines for tail=N", async () => {
  await req("/api/state"); // snapshot first so the session is known
  const r = await req(`/api/logs?sid=${LOG_SID}&tail=5`);
  assert.equal(r.status, 200, r.body);
  const j = JSON.parse(r.body);
  assert.equal(j.ok, true);
  assert.equal(j.lines.length, 5);
  assert.equal(j.totalLines, 5);
  assert.ok(j.lines[4].includes("line number 11"), "last line is the newest");
  assert.ok(j.lines[0].includes("line number 7"));
  const all = JSON.parse((await req(`/api/logs?sid=${LOG_SID}&tail=500`)).body);
  assert.equal(all.lines.length, 13);
  const missing = await req(`/api/logs?sid=${crypto.randomUUID()}`);
  assert.equal(missing.status, 404);
});

test("delivery is exactly once, and a message to a working agent is queued", async () => {
  const send = (text, idem) => post("/api/prompt", { target: STUB_SID, text, idem }, authed());
  const [a, b] = await Promise.all([send("go with option B", "idem-1"), send("go with option B", "idem-1")]);
  const ja = JSON.parse(a.body), jb = JSON.parse(b.body);
  assert.equal(a.status, 200, a.body);
  assert.equal(b.status, 200, b.body);
  assert.equal(ja.ok, true, a.body);
  assert.equal(jb.ok, true, b.body);
  assert.equal([ja, jb].filter((j) => j.duplicate).length, 1, "exactly one duplicate");
  const third = JSON.parse((await send("go with option B", "idem-1")).body);
  assert.equal(third.ok, true);
  assert.equal(third.duplicate, true);
  assert.equal(resumes().length, 1, "one human action, one --resume");

  // The stub reports the agent as working for 8 s after a resume.
  const q = JSON.parse((await send("a different message", "idem-2")).body);
  assert.equal(q.ok, true, JSON.stringify(q));
  assert.equal(q.queued, true);
  assert.equal(resumes().length, 1, "queued message did not resume the busy agent");
});

test("sanitizeStream redacts secrets (in-process require has no side effects)", () => {
  // agent-dashboard.js only serves under require.main === module, so requiring it starts nothing.
  const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, C: process.env.CLAUDE_CONFIG_DIR, S: process.env.AGENT_HQ_STATE_DIR };
  process.env.HOME = tmp; process.env.USERPROFILE = tmp;
  process.env.CLAUDE_CONFIG_DIR = path.join(tmp, ".claude"); process.env.AGENT_HQ_STATE_DIR = path.join(tmp, "state");
  let mod;
  try { mod = require(DASH); } finally {
    for (const [k, v] of [["HOME", saved.HOME], ["USERPROFILE", saved.USERPROFILE], ["CLAUDE_CONFIG_DIR", saved.C], ["AGENT_HQ_STATE_DIR", saved.S]]) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  }
  assert.equal(typeof mod.sanitizeStream, "function");
  const oai = ["sk", "proj", "1234567890abcdef1234567890"].join("-");
  const ghp = ["ghp", "abcdefghijklmnopqrstuvwxyz123456"].join("_");
  const ggl = ["AIzaSy", "TestKey123456789012345678901234"].join("");
  const aws = ["AKIA", "1234567890ABCDEF"].join("");
  const bear = ["Bearer", "secret_bearer_token_12345"].join(" ");
  const out = mod.sanitizeStream([`OpenAI: ${oai}`, `GitHub: ${ghp}`, `Google: ${ggl}`, `AWS: ${aws}`, `Auth: ${bear}`].join("\n"));
  for (const [raw, tag] of [[oai, "sk-[REDACTED]"], [ghp, "ghp_[REDACTED]"], [ggl, "AIza[REDACTED]"], [aws, "AKIA[REDACTED]"], [bear, "Bearer [REDACTED]"]]) {
    assert.ok(!out.includes(raw), "raw secret gone: " + tag);
    assert.ok(out.includes(tag), "marker present: " + tag);
  }
  assert.equal(mod.sanitizeStream(42), 42);
});
