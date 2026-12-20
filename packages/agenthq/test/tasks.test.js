"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { taskTime } = require("../agent-dashboard.js");

test("a scheduled task that never ran has no last run, not one in 1999", () => {
  assert.equal(taskTime("1999-11-30T00:00:00.0000000"), 0);
  assert.equal(taskTime(""), 0);
  assert.equal(taskTime("2026-12-16T08:00:00Z"), Date.UTC(2026, 11, 16, 8));
});
