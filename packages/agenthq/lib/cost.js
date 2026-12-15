"use strict";
// Prices sessions with ContextBill, the monorepo's cost engine, instead of a private
// price table. Token counts come straight from the transcript's usage records
// (measured). Dollars are list-price estimates from ContextBill's dated prices.json.
//
// What this module adds over the old AgentHQ table:
//   - the 5-minute and 1-hour cache-write split recorded per message is priced as
//     recorded; only tokens with no recorded split fall back to the 5-minute rate,
//     and the total says so;
//   - long-prompt tiers and fast mode follow ContextBill's rules;
//   - a model ContextBill cannot price is reported as unpriced, never as $0.
//
// ContextBill ships as ESM in packages/contextbill/dist. It is loaded with require(),
// which Node supports for ESM from 22.12; when it is missing (not built) every figure
// is reported as unavailable rather than guessed.

const path = require("path");

const CB_DIR = path.resolve(__dirname, "..", "..", "contextbill");
let cb = null;
let cbError = "";
let table = null;
try {
  cb = require(path.join(CB_DIR, "dist", "index.js"));
  table = require(path.join(CB_DIR, "prices.json"));
} catch (e) {
  cbError = `ContextBill not loaded (${(e && e.code) || "error"}); run npm run build -w contextbill`;
  cb = null;
}
let tiers = null;
try {
  tiers = require(path.join(CB_DIR, "dist", "tiers.js"));
} catch {}

const DEFAULT_TTL = "5m";

// One usage record from a transcript message (Claude Code `message.usage`).
function usageFromMessage(u) {
  const cw = Number(u.cache_creation_input_tokens) || 0;
  const split = u.cache_creation && typeof u.cache_creation === "object" ? u.cache_creation : null;
  const usage = {
    input: Number(u.input_tokens) || 0,
    cacheWrite: cw,
    cacheRead: Number(u.cache_read_input_tokens) || 0,
    output: Number(u.output_tokens) || 0,
  };
  if (split) {
    const s5 = Number(split.ephemeral_5m_input_tokens);
    const s1 = Number(split.ephemeral_1h_input_tokens);
    if (Number.isFinite(s5)) usage.cacheWrite5m = s5;
    if (Number.isFinite(s1)) usage.cacheWrite1h = s1;
  }
  return usage;
}

// calls: iterable of { model, speed, usage, at }. Returns
// { usd, unpriced: string[], splitRecorded, splitAssumed, source, available }.
function priceCalls(calls) {
  const res = { usd: 0, unpriced: [], splitRecorded: 0, splitAssumed: 0, available: !!cb, source: cb ? `ContextBill prices.json (Anthropic ${(table && table.datedByProvider && table.datedByProvider.anthropic && table.datedByProvider.anthropic.dated) || "undated"})` : cbError };
  if (!cb) return res;
  const unpriced = new Set();
  for (const c of calls) {
    const u = c.usage;
    const recorded = (u.cacheWrite5m || 0) + (u.cacheWrite1h || 0);
    res.splitRecorded += Math.min(recorded, u.cacheWrite);
    res.splitAssumed += Math.max(0, u.cacheWrite - recorded);
    const model = "claude-" + String(c.model || "").replace(/^claude-/, "");
    const entry = { model, speed: c.speed === "fast" ? "fast" : "standard", usage: u, turns: 1, at: c.at || null };
    const tier = tiers && tiers.promptTier ? tiers.promptTier(model, u) : undefined;
    if (tier) entry.tier = tier;
    const cost = cb.priceModelUsage(entry, table, DEFAULT_TTL);
    if (cost === null) unpriced.add(model);
    else res.usd += cost.total;
  }
  res.unpriced = [...unpriced];
  return res;
}

// How a dollar figure should be labelled in the UI.
function costLabel(p) {
  if (!p.available) return { kind: "unavailable", text: p.source };
  if (p.unpriced.length) return { kind: "partial", text: `floor: no price for ${p.unpriced.join(", ")}` };
  if (p.splitAssumed > 0) return { kind: "estimated", text: "list-price estimate; some cache writes had no recorded TTL and were priced at the 5-minute rate" };
  return { kind: "estimated", text: "list-price estimate from recorded token usage" };
}

// A whole Codex rollout, parsed and priced by ContextBill (cumulative token_count events,
// cached input counted as cache reads). A continued thread's counter starts at its earlier
// rollout's total; that part is left out, so this is what this rollout itself spent.
// Returns null when ContextBill is not loaded.
function priceCodexRollout(text, id) {
  if (!cb || typeof cb.parseCodexRollout !== "function") return null;
  const stat = cb.withoutInherited(cb.parseCodexRollout(text, { id, bytes: Buffer.byteLength(text) }));
  const p = cb.priceAll(stat.byModel, table, DEFAULT_TTL);
  return {
    usage: stat.usage,
    turns: stat.turns,
    models: stat.byModel.map((m) => m.model),
    usd: p.cost.total,
    unpriced: p.unpriced,
    available: true,
    splitAssumed: 0,
    source: res0().source,
  };
}
const res0 = () => ({ source: cb ? `ContextBill prices.json (OpenAI ${(table && table.datedByProvider && table.datedByProvider.openai && table.datedByProvider.openai.dated) || "undated"})` : cbError });

module.exports = { priceCodexRollout, priceCalls, usageFromMessage, costLabel, available: () => !!cb, loadError: () => cbError };
