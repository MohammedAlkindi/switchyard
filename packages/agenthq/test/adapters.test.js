"use strict";
// End-to-end checks of the Claude and Codex adapters against invented fixtures in a temp
// folder. The Claude CLI path points nowhere, so no real `claude` process is ever started.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "agenthq-adapters-"));
const CFG = path.join(TMP, ".claude");
process.env.CLAUDE_CONFIG_DIR = CFG;
process.env.AGENTHQ_CLAUDE_BIN = path.join(TMP, "no-such-bin", "claude");
process.env.CODEX_SESSIONS_DIR = path.join(TMP, "codex-sessions");

const { ClaudeAdapter } = require("../adapters/claude");
const { CodexAdapter } = require("../adapters/codex");

test.after(() => fs.rmSync(TMP, { recursive: true, force: true }));

const now = Date.now();
const iso = (ms) => new Date(ms).toISOString();
const usage = { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 0, cache_creation_input_tokens: 100, cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 100 } };
const userLine = (t, text) => ({ type: "user", cwd: TMP, timestamp: iso(t), message: { role: "user", content: text } });
const toolLine = (t, id) => ({ type: "assistant", cwd: TMP, timestamp: iso(t), message: { id, model: "claude-opus-5-5", role: "assistant", stop_reason: "tool_use", usage, content: [{ type: "tool_use", id: "tu-" + id, name: "Bash", input: { command: "ls" } }] } });
const doneLine = (t, id, text) => ({ type: "assistant", cwd: TMP, timestamp: iso(t), message: { id, model: "claude-opus-5-5", role: "assistant", stop_reason: "end_turn", usage, content: [{ type: "text", text }] } });

function transcript(sid, lines) {
  const dir = path.join(CFG, "projects", "proj");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, sid + ".jsonl"), lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
}
function registry(pid, sid, status, waitingFor = "") {
  const dir = path.join(CFG, "sessions");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, pid + ".json"), JSON.stringify({ pid, sessionId: sid, kind: "interactive", status, waitingFor, updatedAt: now }));
}

const SID = {
  waiting: "aaaaaaaa-0000-4000-8000-000000000001",
  dead: "aaaaaaaa-0000-4000-8000-000000000002",
  gone: "aaaaaaaa-0000-4000-8000-000000000003",
  asked: "aaaaaaaa-0000-4000-8000-000000000004",
};
// A pid that cannot belong to a running process on any platform we test on.
const DEAD_PID = 2147483000;

transcript(SID.waiting, [userLine(now - 60e3, "Run the migration"), toolLine(now - 50e3, "m1")]);
registry(process.pid, SID.waiting, "waiting", "permission prompt");
transcript(SID.dead, [userLine(now - 60e3, "Build it"), toolLine(now - 50e3, "m2")]);
registry(DEAD_PID, SID.dead, "busy");
transcript(SID.gone, [userLine(now - 60e3, "Check the logs"), toolLine(now - 50e3, "m3")]);
transcript(SID.asked, [userLine(now - 60e3, "Pick a name"), doneLine(now - 50e3, "m4", "Should I use A or B?")]);
// A second live record for another session id, so this process's pid stays live in the registry.
fs.copyFileSync(path.join(CFG, "sessions", process.pid + ".json"), path.join(CFG, "sessions", "1.json.bak"));

test("Claude: a live process waiting on a permission prompt is the only request", () => {
  const a = new ClaudeAdapter();
  const out = new Map(a.scan(Date.now()).map((s) => [s.id, s]));
  const w = out.get(SID.waiting);
  assert.equal(w.state, "waiting");
  assert.equal(w.question, true);
  assert.equal(w.attention.reason, "permission prompt");
  assert.equal(w.attention.verified, true);
  assert.equal(w.confidence, "measured");
  assert.equal(w.pid, process.pid);

  const d = out.get(SID.dead);
  assert.equal(d.state, "closed", "a dead pid is not working");
  assert.equal(d.question, false);

  const g = out.get(SID.gone);
  assert.equal(g.state, "closed", "a fresh transcript with no process is not working");

  const q = out.get(SID.asked);
  assert.equal(q.question, false, "a reply ending in ? is not a request");
  assert.match(q.note, /question/);

  assert.equal([...out.values()].filter((s) => s.question).length, 1);
});

test("Claude: cost comes from ContextBill with the recorded 1-hour split", () => {
  const a = new ClaudeAdapter();
  const s = a.scan(Date.now()).find((x) => x.id === SID.waiting);
  // opus-5-5: 10 input + 100 one-hour cache-write tokens + 5 output, at ContextBill's table.
  const t = require(path.resolve(__dirname, "..", "..", "contextbill", "prices.json"));
  const p = t.models["claude-opus-5-5"];
  const expected = (10 * p.input + 100 * p.input * t.cacheWriteMultiplier["1h"] + 5 * p.output) / 1e6;
  assert.ok(Math.abs(s.metrics.cost - expected) < 1e-12, `${s.metrics.cost} vs ${expected}`);
  assert.equal(s.metrics.costKind, "estimated");
});

test("Claude: with no readable registry, states are labelled inferred", () => {
  fs.renameSync(path.join(CFG, "sessions"), path.join(CFG, "sessions-off"));
  try {
    const a = new ClaudeAdapter();
    for (const s of a.scan(Date.now())) {
      assert.equal(s.confidence, "inferred", s.id);
      assert.ok(!s.attention || s.attention.verified === false, "no verified request without a process check");
    }
  } finally {
    fs.renameSync(path.join(CFG, "sessions-off"), path.join(CFG, "sessions"));
  }
});

test("Codex: rollouts in dated folders are found, titled from the request and priced by ContextBill", () => {
  const d = new Date();
  const dir = path.join(process.env.CODEX_SESSIONS_DIR, String(d.getFullYear()), String(d.getMonth() + 1).padStart(2, "0"), String(d.getDate()).padStart(2, "0"));
  fs.mkdirSync(dir, { recursive: true });
  const id = "01a2765d-e3d8-7c21-962f-2f3becde67dd";
  const t0 = Date.now() - 30e3;
  const lines = [
    { timestamp: iso(t0), type: "session_meta", payload: { id, cwd: TMP, originator: "codex_cli" } },
    { timestamp: iso(t0 + 1), type: "turn_context", payload: { cwd: TMP, model: "gpt-5" } },
    { timestamp: iso(t0 + 2), type: "event_msg", payload: { type: "task_started", turn_attribution: { turn_trigger: "composer" } } },
    { timestamp: iso(t0 + 3), type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "# AGENTS.md instructions <INSTRUCTIONS>x</INSTRUCTIONS>" }] } },
    { timestamp: iso(t0 + 4), type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "# Files mentioned by the user: a.txt ## My request for Codex: rename the helper" }] } },
    { timestamp: iso(t0 + 5), type: "event_msg", payload: { type: "token_count", info: { total_token_usage: { input_tokens: 2000, cached_input_tokens: 500, output_tokens: 100, reasoning_output_tokens: 20, total_tokens: 2100 } } } },
    { timestamp: iso(t0 + 6), type: "event_msg", payload: { type: "task_complete", last_agent_message: "Renamed it." } },
  ];
  fs.writeFileSync(path.join(dir, `rollout-2026-12-14T00-00-00-${id}.jsonl`), lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
  const s = new CodexAdapter().scan(Date.now()).find((x) => x.id === id);
  assert.ok(s, "the rollout was discovered");
  assert.equal(s.title, "rename the helper");
  assert.equal(s.state, "waiting");
  assert.equal(s.confidence, "inferred");
  assert.equal(s.question, false);
  assert.ok(s.metrics.out > 0, "tokens were read");
  assert.ok(["estimated", "partial"].includes(s.metrics.costKind), s.metrics.costKind);
});
