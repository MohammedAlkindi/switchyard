"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { readRegistry, pidAlive } = require("../lib/registry");

function dir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "agenthq-reg-"));
}

test("an unreadable registry is unavailable, not empty", () => {
  const r = readRegistry({ dir: path.join(os.tmpdir(), "agenthq-does-not-exist-" + process.pid) });
  assert.equal(r.ok, false);
  assert.equal(r.bySession.size, 0);
});

test("records are read defensively and a live record beats a dead one for the same session", () => {
  const d = dir();
  fs.writeFileSync(path.join(d, "10.json"), JSON.stringify({ pid: 10, sessionId: "s1", status: "busy", updatedAt: 5 }));
  fs.writeFileSync(path.join(d, "11.json"), JSON.stringify({ pid: 11, sessionId: "s1", status: "waiting", waitingFor: "permission", updatedAt: 1 }));
  fs.writeFileSync(path.join(d, "12.json"), "{not json");
  fs.writeFileSync(path.join(d, "13.json"), JSON.stringify({ pid: "x", sessionId: "s3" }));
  fs.writeFileSync(path.join(d, "notes.txt"), "ignored");
  const r = readRegistry({ dir: d, alive: (pid) => pid === 11 });
  assert.equal(r.ok, true);
  assert.equal(r.bySession.size, 1);
  const rec = r.bySession.get("s1");
  assert.equal(rec.pid, 11);
  assert.equal(rec.alive, true);
  assert.equal(rec.status, "waiting");
  assert.equal(rec.waitingFor, "permission");
});

test("pidAlive is true for this process and false for nonsense", () => {
  assert.equal(pidAlive(process.pid), true);
  assert.equal(pidAlive(0), false);
  assert.equal(pidAlive(-1), false);
  assert.equal(pidAlive("12"), false);
});
