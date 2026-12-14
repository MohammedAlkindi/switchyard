"use strict";
// One pure function that decides what a session is doing from every piece of evidence
// we hold, and says which evidence decided it.
//
// Evidence, strongest first:
//   1. the runtime's own process registry (lib/registry.js): a live pid plus the status
//      the runtime reports (busy | idle | waiting, with waitingFor);
//   2. the `claude agents --json` roster, for background sessions;
//   3. the transcript (last event and file age), which can only suggest.
//
// Rules this module enforces, because each one was a bug in the transcript-only version:
//   - nothing is "working" when a process check is available and finds no process;
//   - nothing asks for the owner ("attention") unless a live process says it is waiting,
//     or, with no process check at all, a question tool call is still open; the second
//     case is marked unverified;
//   - a roster entry that says "blocked" but has no process is history, not a request;
//   - a reply that merely ends in "?" is a note, never a request.

const STATES = ["working", "waiting", "quiet", "stopped", "finished", "idle", "closed"];

function reconcile(input) {
  const {
    transcriptState = "stopped",
    subagentsRunning = 0,
    sched = false,
    asked = false,
    askPending = false,
    registry = { ok: false, rec: null },
    roster = { ok: false, row: null },
  } = input || {};

  const evidence = [];
  const out = { state: transcriptState, attention: null, note: "", evidence, confidence: "inferred" };
  const rec = registry.ok ? registry.rec : null;
  const row = roster.ok ? roster.row : null;

  if (rec && rec.alive) {
    out.confidence = "measured";
    evidence.push(`process ${rec.pid} is running (runtime registry, status "${rec.status || "unknown"}")`);
    if (rec.status === "waiting") {
      out.state = "waiting";
      out.attention = { reason: rec.waitingFor || "waiting for you", source: "runtime registry", verified: true };
    } else if (rec.status === "busy") {
      out.state = "working";
    } else if (rec.status === "idle") {
      out.state = subagentsRunning > 0 ? "working" : sched ? "finished" : "waiting";
      if (askPending) out.attention = { reason: "question", source: "transcript, process idle", verified: true };
    } else {
      out.confidence = "inferred";
      evidence.push("registry status not recognised; state taken from the transcript");
    }
  } else if (row && row.pid) {
    out.confidence = "measured";
    evidence.push(`background process listed by "claude agents" (state "${row.state || row.status || "unknown"}")`);
    if (row.state === "blocked") {
      out.state = "waiting";
      out.attention = { reason: row.waitingFor || "blocked: needs your answer", source: "claude agents", verified: true };
    } else if (row.state === "working" || row.status === "busy") out.state = "working";
    else out.state = "waiting";
  } else if (row && !row.pid) {
    out.confidence = "measured";
    out.state = transcriptState === "finished" ? "finished" : "closed";
    evidence.push(`listed by "claude agents" with no running process (last state "${row.state || "unknown"}")`);
    if (row.state === "blocked") out.note = "Ended while waiting for an answer. History, not a pending request.";
  } else if (rec && !rec.alive) {
    out.confidence = "measured";
    out.state = transcriptState === "finished" ? "finished" : "closed";
    evidence.push(`process ${rec.pid} is no longer running`);
  } else if (registry.ok) {
    // The registry is readable and has no record: no process holds this session.
    out.confidence = "measured";
    out.state = transcriptState === "finished" ? "finished" : "closed";
    evidence.push("no running process for this session (runtime registry)");
  } else {
    out.confidence = "inferred";
    evidence.push("no process check available; state inferred from the transcript");
    if (subagentsRunning > 0 && transcriptState !== "finished") out.state = "working";
    if (askPending && (out.state === "waiting" || out.state === "working" || out.state === "quiet"))
      out.attention = { reason: "question (unverified)", source: "transcript", verified: false };
  }

  if (!out.attention && asked && out.state !== "working")
    out.note = out.note || "Last reply ended with a question.";
  if (!STATES.includes(out.state)) out.state = "stopped";
  return out;
}

module.exports = { reconcile, STATES };
