import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import { aggregate } from '../aggregate.js';
import { withoutInherited } from '../codex-merge.js';
import { parseCodexRollout } from '../codex-parse.js';
import { cacheWriteMultiplier, priceModelUsage } from '../cost.js';
import { renderReport } from '../report.js';
import type { CacheTtl, ModelUsage, PriceTable, Report, SessionStat } from '../types.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const table = JSON.parse(fs.readFileSync(path.join(root, 'prices.json'), 'utf8')) as PriceTable;
const M = 1_000_000;

/**
 * OpenAI's published rates, typed from https://developers.openai.com/api/docs/pricing
 * as read on 2026-12-15 and NOT derived from prices.json, so a wrong multiple in the
 * table fails here. Each tuple: input, output, cached input, 30-minute cache write.
 * `null` is a dash on the page.
 */
type Row = [number, number, number, number | null];
const PUBLISHED: Record<string, { std: Row; stdLong: Row; fast: Row; fastLong: Row | null }> = {
  'gpt-6.3-astra': { std: [8, 40, 0.4, 10], stdLong: [16, 60, 0.8, 20], fast: [16, 80, 0.8, 20], fastLong: [32, 120, 1.6, 40] },
  'gpt-6.2-sol': { std: [2, 10, 0.1, 2.5], stdLong: [4, 15, 0.2, 5], fast: [4, 20, 0.2, 5], fastLong: [8, 30, 0.4, 10] },
  'gpt-6-luna': { std: [0.1, 0.5, 0.01, 0.125], stdLong: [0.2, 0.75, 0.02, 0.25], fast: [0.2, 1, 0.02, 0.25], fastLong: [0.4, 1.5, 0.04, 0.5] },
  'gpt-6.2-astra': { std: [8, 40, 0.4, 10], stdLong: [16, 60, 0.8, 20], fast: [16, 80, 0.8, 20], fastLong: [32, 120, 1.6, 40] },
  'gpt-6-astra': { std: [10, 50, 1, 12.5], stdLong: [20, 75, 2, 25], fast: [20, 100, 2, 25], fastLong: [40, 150, 4, 50] },
  'gpt-6.1-sol': { std: [2, 10, 0.1, 2.5], stdLong: [4, 15, 0.2, 5], fast: [4, 20, 0.2, 5], fastLong: [8, 30, 0.4, 10] },
  'gpt-6-sol': { std: [2, 10, 0.2, 2.5], stdLong: [4, 15, 0.4, 5], fast: [4, 20, 0.4, 5], fastLong: [8, 30, 0.8, 10] },
  'gpt-5.6-sol': { std: [5, 30, 0.5, 6.25], stdLong: [10, 45, 1, 12.5], fast: [10, 60, 1, 12.5], fastLong: [20, 90, 2, 25] },
  'gpt-5.6-terra': { std: [2, 12, 0.2, 2.5], stdLong: [4, 18, 0.4, 5], fast: [4, 24, 0.4, 5], fastLong: [8, 36, 0.8, 10] },
  'gpt-5.6-luna': { std: [0.2, 1.2, 0.02, 0.25], stdLong: [0.4, 1.8, 0.04, 0.5], fast: [0.4, 2.4, 0.04, 0.5], fastLong: [0.8, 3.6, 0.08, 1] },
  'gpt-5.5': { std: [5, 30, 0.5, null], stdLong: [10, 45, 1, null], fast: [12.5, 75, 1.25, null], fastLong: null },
};

const usage = (u: Partial<ModelUsage['usage']>): ModelUsage['usage'] => ({
  input: 0, cacheWrite: 0, cacheRead: 0, output: 0, ...u,
});

describe('every published OpenAI rate comes back out of the pricer', () => {
  it('covers every OpenAI model in the table', () => {
    expect(Object.keys(table.models).filter((m) => m.startsWith('gpt-')).sort()).toEqual(
      Object.keys(PUBLISHED).sort(),
    );
  });

  const cases = Object.entries(PUBLISHED).flatMap(([model, p]) =>
    (['std', 'stdLong', 'fast', 'fastLong'] as const).flatMap((k) =>
      p[k] === null ? [] : [{ model, k, row: p[k] }],
    ),
  );
  it.each(cases)('$model $k', ({ model, k, row }) => {
    const rate = (u: Partial<ModelUsage['usage']>, ttl: CacheTtl = '5m'): number =>
      priceModelUsage(
        {
          model,
          speed: k.startsWith('fast') ? 'fast' : 'standard',
          turns: 1,
          usage: usage(u),
          ...(k.endsWith('Long') ? { tier: 'long' as const } : {}),
        },
        table,
        ttl,
      )?.total ?? NaN;
    const [input, output, cached, write] = row;
    expect(rate({ input: M })).toBeCloseTo(input, 10);
    expect(rate({ output: M })).toBeCloseTo(output, 10);
    expect(rate({ cacheRead: M })).toBeCloseTo(cached, 10);
    // A dash means no separate charge: the written tokens bill as ordinary input.
    expect(rate({ cacheWrite: M })).toBeCloseTo(write ?? input, 10);
    // Anthropic's 1-hour tier does not exist at OpenAI, so the flag must not reach it.
    expect(rate({ cacheWrite: M }, '1h')).toBeCloseTo(write ?? input, 10);
  });

  it('still applies --cache-ttl to a Claude model', () => {
    const row: ModelUsage = { model: 'claude-opus-5', speed: 'standard', turns: 1, usage: usage({ cacheWrite: M }) };
    expect(priceModelUsage(row, table, '5m')?.total).toBeCloseTo(6.25, 10);
    expect(priceModelUsage(row, table, '1h')?.total).toBeCloseTo(10, 10);
  });
});

interface Step { input: number; output: number; tier?: string | null | undefined; setTier?: boolean }

const counter = (input: number, output: number): Record<string, number> => ({
  input_tokens: input,
  cached_input_tokens: 0,
  cache_write_input_tokens: 0,
  output_tokens: output,
  total_tokens: input + output,
});

/** A synthetic rollout. A step with `setTier` first applies thread settings. */
function rollout(model: string, steps: readonly Step[], base = 0): SessionStat {
  const at = '2026-12-13T10:00:00Z';
  const lines: unknown[] = [{ timestamp: at, type: 'turn_context', payload: { model } }];
  let input = base;
  let output = 0;
  for (const s of steps) {
    if (s.setTier === true) {
      lines.push({
        timestamp: at,
        type: 'event_msg',
        payload: { type: 'thread_settings_applied', thread_settings: { model, service_tier: s.tier } },
      });
    }
    input += s.input;
    output += s.output;
    const info = { total_token_usage: counter(input, output), last_token_usage: counter(s.input, s.output) };
    lines.push({ timestamp: at, type: 'event_msg', payload: { type: 'token_count', info } });
  }
  return parseCodexRollout(lines.map((l) => JSON.stringify(l)).join('\n'), { id: 's', bytes: 0 });
}

const report = (stats: readonly SessionStat[]): Report =>
  aggregate(stats, { table, ttl: '5m', cacheWriteMult: cacheWriteMultiplier(table, '5m') });

describe('Codex Fast mode', () => {
  const step = { input: 100_000, output: 1_000 };

  it.each(['priority', 'fast'])('prices a session that asked for %s at the Fast rates', (tier) => {
    const r = report([rollout('gpt-6.2-sol', [{ ...step, tier, setTier: true }])]);
    expect(r.cost.total).toBeCloseTo((100_000 * 4 + 1_000 * 20) / M, 12);
    expect(r.byModel.map((m) => m.model)).toEqual(['gpt-6.2-sol (fast)']);
    expect(r.codexFastMode?.turns).toBe(1);
    expect(r.codexFastMode?.premiumUsd).toBeCloseTo((100_000 * 2 + 1_000 * 10) / M, 12);
  });

  it.each([undefined, null, 'default', 'flex'])('leaves %s at the standard rates', (tier) => {
    const r = report([rollout('gpt-6.2-sol', [{ ...step, tier, setTier: true }])]);
    expect(r.cost.total).toBeCloseTo((100_000 * 2 + 1_000 * 10) / M, 12);
    expect(r).not.toHaveProperty('codexFastMode');
  });

  it('follows the tier when a session changes it', () => {
    const stat = rollout('gpt-6.2-sol', [
      step,
      { ...step, tier: 'priority', setTier: true },
      step,
      { ...step, tier: 'default', setTier: true },
    ]);
    expect(stat.byModel.map((r) => [r.speed, r.turns])).toEqual([['standard', 2], ['fast', 2]]);
  });

  it('prices a long Fast request at the Fast long rates', () => {
    const r = report([rollout('gpt-6.1-sol', [{ input: 300_000, output: 1_000, tier: 'priority', setTier: true }])]);
    expect(r.cost.total).toBeCloseTo((300_000 * 8 + 1_000 * 30) / M, 12);
  });

  it('keeps an inherited total at the standard rate, since its tier is unknown', () => {
    const stat = rollout('gpt-6.2-sol', [{ ...step, tier: 'priority', setTier: true }], 1_000_000);
    expect(report([stat]).cost.total).toBeCloseTo((M * 2 + 100_000 * 4 + 1_000 * 20) / M, 12);
    expect(report([withoutInherited(stat)]).cost.total).toBeCloseTo((100_000 * 4 + 1_000 * 20) / M, 12);
  });

  it('is stated in the HTML report, and only when used', () => {
    const phrase = 'Codex Fast mode is priced';
    expect(renderReport(report([rollout('gpt-6.2-sol', [{ ...step, tier: 'fast', setTier: true }])]))).toContain(phrase);
    expect(renderReport(report([rollout('gpt-6.2-sol', [step])]))).not.toContain(phrase);
  });
});

describe('codex-auto-review, which has no published rate', () => {
  it('is named and kept out of the total, not priced at zero or guessed', () => {
    const r = report([rollout('codex-auto-review', [{ input: 1_000, output: 10 }]), rollout('gpt-6-sol', [{ input: M / 10, output: 0 }])]);
    expect(table.models['codex-auto-review']).toBeUndefined();
    expect(r.unpricedModelsSeen).toEqual(['codex-auto-review']);
    expect(r.cost.total).toBeCloseTo(0.2, 12);
    expect(r.usage.input).toBe(101_000);
  });
});
