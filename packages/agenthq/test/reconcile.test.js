"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { reconcile } = require("../lib/reconcile");

const live = (status, extra = {}) => ({ ok: true, rec: { pid: 100, alive: true, status, waitingFor: "", kind: "interactive", ...extra } });
const dead = { ok: true, rec: { pid: 100, alive: false, status: "busy" } };
const none = { ok: true, rec: null };
const noCheck = { ok: false, rec: null };

test("a live busy process is working, measured", () => {
  const v = reconcile({ transcriptState: "quiet", registry: live("busy") });
  assert.equal(v.state, "working");
  assert.equal(v.confidence, "measured");
  assert.equal(v.attention, null);
});

test("a live process the runtime reports as waiting needs the owner, with its reason", () => {
  const v = reconcile({ transcriptState: "working", registry: live("waiting", { waitingFor: "permission prompt" }) });
  assert.equal(v.state, "waiting");
  assert.deepEqual(v.attention, { reason: "permission prompt", source: "runtime registry", verified: true });
});

test("a live idle process is the owner's move but not a request", () => {
  const v = reconcile({ transcriptState: "waiting", asked: true, registry: live("idle") });
  assert.equal(v.state, "waiting");
  assert.equal(v.attention, null);
  assert.match(v.note, /question/);
});

test("an idle process with an open AskUserQuestion is a verified request", () => {
  const v = reconcile({ transcriptState: "working", askPending: true, registry: live("idle") });
  assert.equal(v.attention.verified, true);
});

test("a registry record whose process is gone is closed, not working", () => {
  const v = reconcile({ transcriptState: "working", subagentsRunning: 2, registry: dead });
  assert.equal(v.state, "closed");
  assert.equal(v.confidence, "measured");
  assert.equal(v.attention, null);
});

test("no process anywhere, with the registry readable, is closed even if the transcript looks active", () => {
  for (const t of ["working", "quiet", "waiting", "stopped", "idle"]) {
    const v = reconcile({ transcriptState: t, subagentsRunning: 1, askPending: true, registry: none, roster: { ok: true, row: null } });
    assert.equal(v.state, "closed", t);
    assert.equal(v.attention, null, t);
  }
});

test("a scheduled run that finished stays finished", () => {
  assert.equal(reconcile({ transcriptState: "finished", registry: none }).state, "finished");
});

test("a roster row marked blocked with no process is history, not a request", () => {
  const v = reconcile({ transcriptState: "waiting", registry: none, roster: { ok: true, row: { state: "blocked" } } });
  assert.equal(v.state, "closed");
  assert.equal(v.attention, null);
  assert.match(v.note, /History/);
});

test("a roster row marked blocked with a live process is a verified request", () => {
  const v = reconcile({ transcriptState: "working", registry: noCheck, roster: { ok: true, row: { pid: 9, state: "blocked" } } });
  assert.equal(v.state, "waiting");
  assert.equal(v.attention.source, "claude agents");
  assert.equal(v.attention.verified, true);
});

test("the registry wins over the roster when both speak", () => {
  const v = reconcile({ transcriptState: "waiting", registry: live("busy"), roster: { ok: true, row: { pid: 9, state: "blocked" } } });
  assert.equal(v.state, "working");
  assert.equal(v.attention, null);
});

test("with no process check the transcript decides, labelled inferred, and a question is unverified", () => {
  const v = reconcile({ transcriptState: "waiting", askPending: true, registry: noCheck });
  assert.equal(v.confidence, "inferred");
  assert.equal(v.attention.verified, false);
});

test("a reply ending in a question mark is never a request", () => {
  for (const registry of [live("idle"), none, noCheck]) {
    const v = reconcile({ transcriptState: "waiting", asked: true, registry });
    assert.equal(v.attention, null);
  }
});

test("every verdict names its evidence", () => {
  for (const registry of [live("busy"), dead, none, noCheck]) assert.ok(reconcile({ registry }).evidence.length > 0);
});
