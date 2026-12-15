import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import { aggregate } from '../aggregate.js';
import { parseCodexRollout } from '../codex-parse.js';
import { cacheWriteMultiplier, priceAll } from '../cost.js';
import { LONG_PROMPT_ABOVE } from '../tiers.js';
import type { PriceTable, SessionStat } from '../types.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const table = JSON.parse(fs.readFileSync(path.join(root, 'prices.json'), 'utf8')) as PriceTable;
const M = 1_000_000;

// Synthetic rollouts only. OpenAI bills a request over 272,000 prompt tokens, cached
// input included, at 2x input and 1.5x output for the whole request
// (https://developers.openai.com/api/docs/pricing, read 2026-12-14).

interface Req { input: number; cached: number; output: number }

const counter = (r: Req): Record<string, number> => ({
  input_tokens: r.input,
  cached_input_tokens: r.cached,
  cache_write_input_tokens: 0,
  output_tokens: r.output,
  total_tokens: r.input + r.output,
});

/**
 * A rollout whose counter starts at `inherited`, the parent session's total when a
 * thread is continued. `withLast: false` leaves out the per-request record.
 */
function rollout(
  model: string,
  requests: readonly Req[],
  opts: { at?: string; inherited?: Req; withLast?: boolean } = {},
): SessionStat {
  const at = opts.at ?? '2026-12-13T10:00:00Z';
  const sum = { ...(opts.inherited ?? { input: 0, cached: 0, output: 0 }) };
  const lines = [JSON.stringify({ timestamp: at, type: 'turn_context', payload: { model } })];
  for (const r of requests) {
    sum.input += r.input;
    sum.cached += r.cached;
    sum.output += r.output;
    const info = {
      total_token_usage: counter(sum),
      ...(opts.withLast === false ? {} : { last_token_usage: counter(r) }),
    };
    lines.push(JSON.stringify({ timestamp: at, type: 'event_msg', payload: { type: 'token_count', info } }));
  }
  return parseCodexRollout(lines.join('\n'), { id: 's', bytes: 0 });
}

const usd = (s: SessionStat): number => priceAll(s.byModel, table, '5m').cost.total;

describe('the OpenAI long-context tier, decided per Codex request', () => {
  it('has a threshold for every OpenAI model in the table', () => {
    for (const id of Object.keys(table.models).filter((m) => m.startsWith('gpt-'))) {
      expect(LONG_PROMPT_ABOVE[id], id).toBe(272_000);
    }
  });

  it('prices a request over the threshold whole at the long rates', () => {
    const s = rollout('gpt-6.2-sol', [{ input: 350_000, cached: 300_000, output: 1_000 }]);
    expect(s.byModel.map((r) => r.tier)).toEqual(['long']);
    // $4 in, $0.20 cached, $15 out.
    expect(usd(s)).toBeCloseTo((50_000 * 4 + 300_000 * 0.2 + 1_000 * 15) / M, 12);
  });

  it('keeps a request of exactly 272,000 tokens at the standard rates', () => {
    expect(rollout('gpt-6.2-sol', [{ input: 272_000, cached: 0, output: 1 }]).byModel[0]?.tier).toBeUndefined();
    expect(rollout('gpt-6.2-sol', [{ input: 272_001, cached: 0, output: 1 }]).byModel[0]?.tier).toBe('long');
  });

  it('never reads the running total as a prompt size', () => {
    // Four 100,000-token requests take the counter to 400,000. None was long.
    const s = rollout('gpt-6.2-sol', Array(4).fill({ input: 100_000, cached: 90_000, output: 10 }) as Req[]);
    expect(s.turns).toBe(4);
    expect(s.byModel.map((r) => r.tier)).toEqual([undefined]);
  });

  it('prices short and long requests on one day separately, and moves no tokens', () => {
    const s = rollout('gpt-6.2-sol', [
      { input: 100_000, cached: 0, output: 10 },
      { input: 300_000, cached: 0, output: 10 },
    ]);
    expect(s.byModel).toHaveLength(2);
    expect(s.byModel.reduce((n, r) => n + r.usage.input, 0)).toBe(s.usage.input);
    expect(s.byModel.reduce((n, r) => n + r.turns, 0)).toBe(2);
    const expected = (100_000 * 2 + 10 * 10 + 300_000 * 4 + 10 * 15) / M;
    expect(usd(s)).toBeCloseTo(expected, 12);
    const report = aggregate([s], { table, ttl: '5m', cacheWriteMult: cacheWriteMultiplier(table, '5m') });
    expect(report.cost.total).toBeCloseTo(expected, 12);
  });

  it('does not bill an inherited running total as one long prompt', () => {
    // A continued thread's first event carries its parent's whole counter, up to 56
    // million tokens in a real rollout. That is many requests of unknown size.
    const s = rollout('gpt-6.2-sol', [{ input: 50_000, cached: 0, output: 10 }], {
      inherited: { input: 30_000_000, cached: 29_000_000, output: 40_000 },
    });
    expect(s.byModel.map((r) => r.tier)).toEqual([undefined]);
  });

  it('leaves a request with no per-request record at the standard rates', () => {
    const s = rollout('gpt-6.2-sol', [{ input: 350_000, cached: 0, output: 10 }], { withLast: false });
    expect(s.byModel[0]?.tier).toBeUndefined();
  });

  it.each([
    ['gpt-5.6-sol', '2026-08-01T10:00:00Z', 10, 45],
    ['gpt-5.6-sol', '2026-10-01T10:00:00Z', 8, 30],
    ['gpt-5.6-sol', '2026-12-05T10:00:00Z', 10, 45],
    ['gpt-5.6-terra', '2026-07-15T10:00:00Z', 5, 22.5],
    ['gpt-5.6-terra', '2026-12-05T10:00:00Z', 4, 18],
    ['gpt-5.6-luna', '2026-07-15T10:00:00Z', 2, 9],
    ['gpt-5.6-luna', '2026-12-05T10:00:00Z', 0.4, 1.8],
    ['gpt-6.3-astra', '2026-12-13T10:00:00Z', 16, 60],
  ])('prices a long %s request on %s at $%s/$%s', (model, at, input, output) => {
    const s = rollout(model, [{ input: 300_000, cached: 0, output: 1_000 }], { at });
    expect(usd(s)).toBeCloseTo((300_000 * input + 1_000 * output) / M, 12);
  });

  it('sets every OpenAI long rate, dated ones included, to 2x input and 1.5x output', () => {
    for (const [id, price] of Object.entries(table.models)) {
      if (!id.startsWith('gpt-')) continue;
      for (const rate of [price, ...(price.periods ?? [])]) {
        expect(rate.longPrompt?.input, id).toBeCloseTo(rate.input * 2, 10);
        expect(rate.longPrompt?.output, id).toBeCloseTo(rate.output * 1.5, 10);
      }
    }
  });
});
