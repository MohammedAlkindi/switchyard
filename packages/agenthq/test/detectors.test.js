"use strict";
// Loop and repeat-failure detectors (detectors.js): pure functions, no I/O.
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const detectors = require(path.join(__dirname, "..", "detectors.js"));

const ev = (name, input, ok = true, err = "", out = "o") => ({
  name,
  hash: detectors.hashOf(JSON.stringify(input)),
  ok,
  err: ok ? "" : detectors.hashOf(err),
  out: ok ? detectors.hashOf(out) : "",
  poll: detectors.isPoll(name, input),
});

test("detect() returns null for no events", () => {
  assert.equal(detectors.detect([]), null);
  assert.equal(detectors.detect(null), null);
});

test("three failed calls to different tools are not a loop", () => {
  const r = detectors.detect([
    ev("Bash", { command: "a" }, false, "x"),
    ev("Read", { p: 1 }, false, "y"),
    ev("Grep", { q: 1 }, false, "z"),
  ]);
  assert.equal(r, null);
});

test("three identical calls give a watch-level possible_loop", () => {
  const r = detectors.detect([1, 2, 3].map((i) => ev("Read", { file: "a" }, true, "", "out" + i)));
  assert.ok(r);
  assert.equal(r.id, "possible_loop");
  assert.equal(r.severity, "watch");
});

test("four identical call-and-result pairs give an alarm-level hard_loop", () => {
  const r = detectors.detect([1, 2, 3, 4].map(() => ev("Read", { file: "a" })));
  assert.ok(r);
  assert.equal(r.id, "hard_loop");
  assert.equal(r.severity, "alarm");
});

test("five identical calls give hard_loop even when results differ", () => {
  const r = detectors.detect([1, 2, 3, 4, 5].map((i) => ev("Read", { file: "a" }, true, "", "out" + i)));
  assert.ok(r);
  assert.equal(r.id, "hard_loop");
});

test("the same failure three times gives an alarm-level repeat_error", () => {
  const r = detectors.detect([1, 2, 3].map(() => ev("Bash", { command: "make" }, false, "error: missing file")));
  assert.ok(r);
  assert.equal(r.id, "repeat_error");
  assert.equal(r.severity, "alarm");
});

test("a success in between resets the run of failures", () => {
  const r = detectors.detect([
    ev("Bash", { command: "make" }, false, "e"),
    ev("Bash", { command: "make" }, false, "e"),
    ev("Bash", { command: "make" }, true),
    ev("Bash", { command: "make" }, false, "e"),
  ]);
  assert.ok(!r || r.id !== "repeat_error");
});

test("repeated polling commands (git status) are not a loop", () => {
  assert.equal(detectors.detect([1, 2, 3, 4, 5, 6].map(() => ev("Bash", { command: "git status" }))), null);
});

test("A,B,A,B,A,B,A,B gives watch-level alternating", () => {
  const r = detectors.detect(["a", "b", "a", "b", "a", "b", "a", "b"].map((f) => ev("Read", { file: f })));
  assert.ok(r);
  assert.equal(r.id, "alternating");
  assert.equal(r.severity, "watch");
});

test("distinct calls are not flagged", () => {
  assert.equal(detectors.detect(["a", "b", "c", "d"].map((f) => ev("Read", { file: f }))), null);
});

test("isPoll only applies to shell tools", () => {
  assert.equal(detectors.isPoll("Bash", { command: "sleep 5" }), true);
  assert.equal(detectors.isPoll("Read", { command: "sleep 5" }), false);
  assert.equal(detectors.isPoll("Bash", { command: "npm test" }), false);
});
