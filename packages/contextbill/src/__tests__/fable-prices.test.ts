import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import { aggregate } from '../aggregate.js';
import { cacheWriteMultiplier, priceModelUsage } from '../cost.js';
import { parseTranscript } from '../parse.js';
import type { ModelUsage, PriceTable } from '../types.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const table = JSON.parse(fs.readFileSync(path.join(root, 'prices.json'), 'utf8')) as PriceTable;

// Synthetic usage only. The rates below are the published ones from
// https://platform.claude.com/docs/en/about-claude/pricing, read 2026-12-14.

function entry(model: string, usage: Partial<ModelUsage['usage']>, speed: 'standard' | 'fast' = 'standard'): ModelUsage {
  return { model, speed, turns: 1, usage: { input: 0, cacheWrite: 0, cacheRead: 0, output: 0, ...usage } };
}

const ONE_M = 1_000_000;

describe('Fable and Mythos 5.1 and 5.2 are priced, not left out of the total', () => {
  const published = {
    'claude-fable-5-2': { input: 8, w5: 10, w1: 16, read: 0.2, output: 40 },
    'claude-mythos-5-2': { input: 8, w5: 10, w1: 16, read: 0.2, output: 40 },
    'claude-fable-5-1': { input: 10, w5: 12.5, w1: 20, read: 0.25, output: 50 },
    'claude-mythos-5-1': { input: 10, w5: 12.5, w1: 20, read: 0.25, output: 50 },
  } as const;

  for (const [id, rate] of Object.entries(published)) {
    it(`${id} carries every published rate`, () => {
      const one = (u: Partial<ModelUsage['usage']>): number => priceModelUsage(entry(id, u), table, '5m')?.total ?? Number.NaN;
      expect(one({ input: ONE_M })).toBeCloseTo(rate.input, 12);
      expect(one({ output: ONE_M })).toBeCloseTo(rate.output, 12);
      expect(one({ cacheRead: ONE_M })).toBeCloseTo(rate.read, 12);
      expect(one({ cacheWrite: ONE_M, cacheWrite5m: ONE_M, cacheWrite1h: 0 })).toBeCloseTo(rate.w5, 12);
      expect(one({ cacheWrite: ONE_M, cacheWrite5m: 0, cacheWrite1h: ONE_M })).toBeCloseTo(rate.w1, 12);
    });

    it(`${id} names its source and reading date`, () => {
      const note = table.models[id]?.note ?? '';
      expect(note).toContain('https://platform.claude.com/docs/en/about-claude/pricing');
      expect(note).toMatch(/read 2026-12-14/);
    });
  }

  it('bills Fable 5.2 fast mode at $16/$80 with the 0.025x cache-hit multiplier stacked', () => {
    const fast = priceModelUsage(
      entry('claude-fable-5-2', { input: ONE_M, cacheRead: ONE_M, output: ONE_M }, 'fast'),
      table,
      '5m',
    );
    expect(fast?.input).toBeCloseTo(16, 12);
    expect(fast?.output).toBeCloseTo(80, 12);
    expect(fast?.cacheRead).toBeCloseTo(16 * 0.025, 12);
  });

  it('keeps Fable 5 on the global 0.1x cache-hit multiplier, as published ($1/M)', () => {
    expect(priceModelUsage(entry('claude-fable-5', { cacheRead: ONE_M }), table, '5m')?.cacheRead).toBeCloseTo(1, 12);
  });

  it('no longer reports a Fable 5.2 session as unpriced', () => {
    const line = JSON.stringify({
      uuid: 'u1',
      timestamp: '2026-12-13T10:00:00Z',
      message: {
        id: 'm1',
        model: 'claude-fable-5-2',
        usage: {
          input_tokens: 10,
          cache_creation_input_tokens: 1000,
          cache_read_input_tokens: 20_000,
          output_tokens: 500,
          cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 1000 },
        },
      },
    });
    const stat = parseTranscript(line, { id: 's', project: 'p', isSubagent: false, bytes: line.length });
    const report = aggregate([stat], { table, ttl: '5m', cacheWriteMult: cacheWriteMultiplier(table, '5m') });
    expect(report.unpricedModelsSeen).toEqual([]);
    // 10 x $8 + 1,000 x $16 + 20,000 x $0.20 + 500 x $40, per million.
    expect(report.cost.total).toBeCloseTo((10 * 8 + 1000 * 16 + 20_000 * 0.2 + 500 * 40) / ONE_M, 12);
  });
});
