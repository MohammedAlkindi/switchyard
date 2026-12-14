"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const cost = require("../lib/cost");

const table = require(path.resolve(__dirname, "..", "..", "contextbill", "prices.json"));

test("ContextBill is loaded (build it first: npm run build -w contextbill)", () => {
  assert.equal(cost.available(), true, cost.loadError());
});

test("recorded 5-minute and 1-hour cache writes are priced at their own rates", () => {
  const model = "claude-opus-5-5";
  const p = table.models[model];
  assert.ok(p, "price table has " + model);
  const m5 = table.cacheWriteMultiplier["5m"], m1 = table.cacheWriteMultiplier["1h"];
  const five = cost.priceCalls([{ model, usage: { input: 0, cacheWrite: 1e6, cacheWrite5m: 1e6, cacheRead: 0, output: 0 } }]);
  const hour = cost.priceCalls([{ model, usage: { input: 0, cacheWrite: 1e6, cacheWrite1h: 1e6, cacheRead: 0, output: 0 } }]);
  assert.ok(Math.abs(five.usd - p.input * m5) < 1e-9, `5m: ${five.usd} vs ${p.input * m5}`);
  assert.ok(Math.abs(hour.usd - p.input * m1) < 1e-9, `1h: ${hour.usd} vs ${p.input * m1}`);
  assert.equal(five.splitAssumed, 0);
  assert.equal(cost.costLabel(five).kind, "estimated");
});

test("cache writes with no recorded split are counted and labelled as an assumption", () => {
  const p = cost.priceCalls([{ model: "opus-5-5", usage: { input: 0, cacheWrite: 1000, cacheRead: 0, output: 0 } }]);
  assert.equal(p.splitAssumed, 1000);
  assert.match(cost.costLabel(p).text, /no recorded TTL/);
});

test("an unknown model is unpriced, never $0 that looks real", () => {
  const p = cost.priceCalls([{ model: "nonesuch-9", usage: { input: 1e6, cacheWrite: 0, cacheRead: 0, output: 0 } }]);
  assert.deepEqual(p.unpriced, ["claude-nonesuch-9"]);
  assert.equal(cost.costLabel(p).kind, "partial");
});

test("usageFromMessage keeps the per-TTL split from a Claude Code usage record", () => {
  const u = cost.usageFromMessage({ input_tokens: 3, output_tokens: 4, cache_read_input_tokens: 5, cache_creation_input_tokens: 9, cache_creation: { ephemeral_5m_input_tokens: 2, ephemeral_1h_input_tokens: 7 } });
  assert.deepEqual(u, { input: 3, cacheWrite: 9, cacheRead: 5, output: 4, cacheWrite5m: 2, cacheWrite1h: 7 });
});
