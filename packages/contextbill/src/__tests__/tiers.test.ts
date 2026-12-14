import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import { aggregate } from '../aggregate.js';
import { cacheWriteMultiplier, priceAll } from '../cost.js';
import { parseTranscript } from '../parse.js';
import { LONG_PROMPT_ABOVE, promptTier } from '../tiers.js';
import type { PriceTable, SessionStat } from '../types.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const table = JSON.parse(fs.readFileSync(path.join(root, 'prices.json'), 'utf8')) as PriceTable;
const M = 1_000_000;

// Synthetic usage only. Haiku 5.5 rates from the published pricing page:
// up to 100,000 prompt tokens $0.10 in / $0.50 out / $0.01 hits / $0.125 5m / $0.20 1h;
// over 100,000 the whole request bills $0.50 / $2.50 / $0.05 / $0.625 / $1.

interface U { input: number; cacheRead: number; cacheWrite: number; w1?: number; output: number }

function line(id: string, model: string, u: U, rewriteOf?: U): string[] {
  const usage = (x: U): Record<string, unknown> => ({
    input_tokens: x.input,
    cache_read_input_tokens: x.cacheRead,
    cache_creation_input_tokens: x.cacheWrite,
    cache_creation: { ephemeral_5m_input_tokens: x.cacheWrite - (x.w1 ?? 0), ephemeral_1h_input_tokens: x.w1 ?? 0 },
    output_tokens: x.output,
  });
  const at = '2026-12-13T10:00:00Z';
  const out = [];
  if (rewriteOf) out.push(JSON.stringify({ uuid: `u-${id}`, timestamp: at, message: { id, model, usage: usage(rewriteOf) } }));
  out.push(JSON.stringify({ uuid: rewriteOf ? `u-${id}-b` : `u-${id}`, timestamp: at, message: { id, model, usage: usage(u) } }));
  return out;
}

function stat(lines: string[], id = 's'): SessionStat {
  const text = lines.join('\n');
  return parseTranscript(text, { id, project: 'p', isSubagent: false, bytes: text.length });
}

const total = (s: SessionStat[]): number =>
  aggregate(s, { table, ttl: '5m', cacheWriteMult: cacheWriteMultiplier(table, '5m') }).cost.total;

describe('Haiku 5.5 long-prompt tier, decided per request', () => {
  it('keeps the threshold in tiers.ts equal to prices.json for every tiered model', () => {
    const fromTable = Object.fromEntries(
      Object.entries(table.models)
        .filter(([, p]) => p.longPrompt !== undefined)
        .map(([id, p]) => [id, p.longPrompt?.above]),
    );
    expect(fromTable).toEqual({ ...LONG_PROMPT_ABOVE });
    expect(table.models['claude-haiku-5-5']?.longPrompt).toEqual({ above: 100_000, input: 0.5, output: 2.5 });
  });

  it('counts cache reads and writes in the prompt, and the boundary itself is standard', () => {
    expect(promptTier('claude-haiku-5-5', { input: 0, cacheRead: 100_000, cacheWrite: 0, output: 9 })).toBeUndefined();
    expect(promptTier('claude-haiku-5-5', { input: 1, cacheRead: 99_000, cacheWrite: 1_000, output: 0 })).toBe('long');
    expect(promptTier('claude-opus-5-5', { input: 0, cacheRead: 900_000, cacheWrite: 0, output: 0 })).toBeUndefined();
    expect(promptTier(null, { input: 0, cacheRead: 900_000, cacheWrite: 0, output: 0 })).toBeUndefined();
  });

  it('prices a request over 100,000 prompt tokens at the long rates, multipliers stacked', () => {
    const u = { input: 1_000, cacheRead: 120_000, cacheWrite: 10_000, w1: 4_000, output: 2_000 };
    const s = stat(line('m1', 'claude-haiku-5-5', u));
    expect(s.byModel).toHaveLength(1);
    expect(s.byModel[0]?.tier).toBe('long');
    const expected = (1_000 * 0.5 + 120_000 * 0.05 + 6_000 * 0.625 + 4_000 * 1 + 2_000 * 2.5) / M;
    expect(priceAll(s.byModel, table, '5m').cost.total).toBeCloseTo(expected, 12);
    expect(total([s])).toBeCloseTo(expected, 12);
  });

  it('prices a short and a long request on the same day at their own rates', () => {
    const short = { input: 10, cacheRead: 50_000, cacheWrite: 0, output: 100 };
    const long = { input: 10, cacheRead: 150_000, cacheWrite: 0, output: 100 };
    const s = stat([...line('a', 'claude-haiku-5-5', short), ...line('b', 'claude-haiku-5-5', long)]);
    expect(s.byModel).toHaveLength(2);
    const expected = (10 * 0.1 + 50_000 * 0.01 + 100 * 0.5) / M + (10 * 0.5 + 150_000 * 0.05 + 100 * 2.5) / M;
    expect(total([s])).toBeCloseTo(expected, 12);
  });

  it('decides the tier on the collapsed message, not on its first partial line', () => {
    const partial = { input: 10, cacheRead: 99_000, cacheWrite: 0, output: 1 };
    const final = { input: 10, cacheRead: 120_000, cacheWrite: 0, output: 300 };
    const s = stat(line('m1', 'claude-haiku-5-5', final, partial));
    expect(s.turns).toBe(1);
    expect(s.byModel.map((r) => r.tier)).toEqual(['long']);
  });

  it('prices a merged resumed copy of a long request at the long rate too', () => {
    const u = { input: 10, cacheRead: 150_000, cacheWrite: 0, output: 100 };
    const lines = line('m1', 'claude-haiku-5-5', u);
    const a = stat(lines, 'a');
    const b = stat(lines, 'b');
    const report = aggregate([a, b], { table, ttl: '5m', cacheWriteMult: cacheWriteMultiplier(table, '5m') });
    const once = (10 * 0.5 + 150_000 * 0.05 + 100 * 2.5) / M;
    expect(report.cost.total).toBeCloseTo(once, 12);
    expect(report.deduplication.crossFileUsdMerged).toBeCloseTo(once, 12);
  });

  it('leaves a model without a long-prompt tier at its standard rate however large the prompt', () => {
    const u = { input: 0, cacheRead: 900_000, cacheWrite: 0, output: 0 };
    const s = stat(line('m1', 'claude-opus-5-5', u));
    expect(s.byModel[0]?.tier).toBeUndefined();
    expect(total([s])).toBeCloseTo((900_000 * 0.2) / M, 12);
  });
});
