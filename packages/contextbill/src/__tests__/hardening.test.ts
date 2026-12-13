import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import { aggregate } from '../aggregate.js';
import { cacheWriteMultiplier, priceAll, priceModelUsage } from '../cost.js';
import { parseTranscript } from '../parse.js';
import { renderReport } from '../report.js';
import type { CacheTtl, ModelUsage, PriceTable, Report, SessionStat } from '../types.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const table = JSON.parse(fs.readFileSync(path.join(root, 'prices.json'), 'utf8')) as PriceTable;

// Everything here is synthetic. No real transcript is read.

interface UsageSpec {
  input_tokens?: unknown;
  cache_creation_input_tokens?: unknown;
  cache_read_input_tokens?: unknown;
  output_tokens?: unknown;
  cache_creation?: unknown;
  speed?: string;
}

function assistant(
  id: string,
  model: string,
  usage: UsageSpec,
  opts: { uuid?: string; at?: string } = {},
): string {
  return JSON.stringify({
    uuid: opts.uuid ?? `u-${id}`,
    timestamp: opts.at ?? '2026-12-01T10:00:00Z',
    message: { id, model, usage },
  });
}

function parse(lines: string[], id = 's1'): SessionStat {
  const text = lines.join('\n');
  return parseTranscript(text, { id, project: 'p', isSubagent: false, bytes: text.length });
}

function run(stats: SessionStat[], ttl: CacheTtl = '5m'): Report {
  return aggregate(stats, { table, ttl, cacheWriteMult: cacheWriteMultiplier(table, ttl) });
}

function entry(model: string, usage: Partial<ModelUsage['usage']>, speed: 'standard' | 'fast' = 'standard'): ModelUsage {
  return {
    model,
    speed,
    turns: 1,
    usage: { input: 0, cacheWrite: 0, cacheRead: 0, output: 0, ...usage },
  };
}

describe('item 1: the 5m/1h cache-write split', () => {
  const split = (m5: number, h1: number, total = m5 + h1): UsageSpec => ({
    input_tokens: 0,
    cache_creation_input_tokens: total,
    output_tokens: 0,
    cache_creation: { ephemeral_5m_input_tokens: m5, ephemeral_1h_input_tokens: h1 },
  });

  it('parses the split per message and keeps the total', () => {
    const stat = parse([assistant('m1', 'claude-opus-5', split(200, 800))]);
    expect(stat.usage.cacheWrite).toBe(1000);
    expect(stat.usage.cacheWrite5m).toBe(200);
    expect(stat.usage.cacheWrite1h).toBe(800);
    expect(stat.byModel[0]?.usage.cacheWrite1h).toBe(800);
  });

  it('prices each part at its own rate, whatever --cache-ttl says', () => {
    const u = entry('claude-opus-5', { cacheWrite: 1000, cacheWrite5m: 200, cacheWrite1h: 800 });
    // $5/M input: 200 at 1.25x, 800 at 2x.
    const expected = (5 / 1e6) * (200 * 1.25 + 800 * 2);
    expect(priceModelUsage(u, table, '5m')?.cacheWrite).toBeCloseTo(expected, 12);
    expect(priceModelUsage(u, table, '1h')?.cacheWrite).toBeCloseTo(expected, 12);
  });

  it('falls back to the --cache-ttl rate when a message carries only the total', () => {
    const stat = parse([
      assistant('m1', 'claude-opus-5', {
        input_tokens: 0,
        cache_creation_input_tokens: 1000,
        output_tokens: 0,
      }),
    ]);
    expect(stat.usage.cacheWrite).toBe(1000);
    expect(stat.usage.cacheWrite5m).toBeUndefined();
    expect(stat.usage.cacheWrite1h).toBeUndefined();
    const row = stat.byModel[0] as ModelUsage;
    expect(priceModelUsage(row, table, '5m')?.cacheWrite).toBeCloseTo((5 / 1e6) * 1000 * 1.25, 12);
    expect(priceModelUsage(row, table, '1h')?.cacheWrite).toBeCloseTo((5 / 1e6) * 1000 * 2, 12);
  });

  it('prices a partial split: the recorded parts exactly, the remainder at the fallback', () => {
    const u = entry('claude-opus-5', { cacheWrite: 1000, cacheWrite5m: 200, cacheWrite1h: 300 });
    const at5 = (5 / 1e6) * (200 * 1.25 + 300 * 2 + 500 * 1.25);
    const at1 = (5 / 1e6) * (200 * 1.25 + 300 * 2 + 500 * 2);
    expect(priceModelUsage(u, table, '5m')?.cacheWrite).toBeCloseTo(at5, 12);
    expect(priceModelUsage(u, table, '1h')?.cacheWrite).toBeCloseTo(at1, 12);
  });

  it('takes the per-field maximum across rewrites of one message, split included', () => {
    const stat = parse([
      assistant('m1', 'claude-opus-5', split(100, 0)),
      assistant('m1', 'claude-opus-5', split(100, 900)),
      assistant('m1', 'claude-opus-5', split(100, 400)),
    ]);
    expect(stat.usageRewrites).toBe(2);
    expect(stat.usage.cacheWrite).toBe(1000);
    expect(stat.usage.cacheWrite5m).toBe(100);
    expect(stat.usage.cacheWrite1h).toBe(900);
  });

  it('never lets the split exceed the total', () => {
    const stat = parse([assistant('m1', 'claude-opus-5', split(500, 700, 600))]);
    expect(stat.usage.cacheWrite).toBe(1200);
  });

  it('reaches the report totals and prices the whole corpus with the split', () => {
    const a = parse([assistant('m1', 'claude-opus-5', split(200, 800))], 'a');
    const b = parse(
      [
        assistant('m2', 'claude-opus-5', {
          input_tokens: 0,
          cache_creation_input_tokens: 1000,
          output_tokens: 0,
        }),
      ],
      'b',
    );
    const r = run([a, b], '5m');
    expect(r.usage.cacheWrite).toBe(2000);
    expect(r.usage.cacheWrite1h).toBe(800);
    const expected = (5 / 1e6) * (200 * 1.25 + 800 * 2 + 1000 * 1.25);
    expect(r.cost.cacheWrite).toBeCloseTo(expected, 12);
  });

  it('keeps the split through the cross-file merge of a resumed copy', () => {
    const line = assistant('m1', 'claude-opus-5', split(200, 800), { uuid: 'shared' });
    const a = parse([line], 'a');
    const b = parse([line], 'b');
    const r = run([a, b], '5m');
    expect(r.usage.cacheWrite).toBe(1000);
    expect(r.usage.cacheWrite1h).toBe(800);
    expect(r.cost.cacheWrite).toBeCloseTo((5 / 1e6) * (200 * 1.25 + 800 * 2), 12);
    // The removed copy is priced with its own split too.
    expect(r.deduplication.crossFileUsdMerged).toBeCloseTo(
      (5 / 1e6) * (200 * 1.25 + 800 * 2),
      12,
    );
  });
});

describe('item 2: the 5.5 models, priced from the official page', () => {
  it('carries the published rates', () => {
    expect(table.models['claude-opus-5-5']).toMatchObject({
      input: 4,
      output: 20,
      fastInput: 8,
      fastOutput: 40,
    });
    expect(table.models['claude-sonnet-5-5']).toMatchObject({ input: 2, output: 10 });
    expect(table.models['claude-haiku-5-5']).toMatchObject({ input: 0.1, output: 0.5 });
  });

  it('applies the model-specific 0.05x cache-read multiplier to Opus 5.5 and Sonnet 5.5', () => {
    const opus = priceModelUsage(entry('claude-opus-5-5', { cacheRead: 1_000_000 }), table, '5m');
    const sonnet = priceModelUsage(entry('claude-sonnet-5-5', { cacheRead: 1_000_000 }), table, '5m');
    expect(opus?.cacheRead).toBeCloseTo(0.2, 12);
    expect(sonnet?.cacheRead).toBeCloseTo(0.1, 12);
  });

  it('keeps the global 0.1x for models without an override', () => {
    const haiku = priceModelUsage(entry('claude-haiku-5-5', { cacheRead: 1_000_000 }), table, '5m');
    expect(haiku?.cacheRead).toBeCloseTo(0.01, 12);
    const opus5 = priceModelUsage(entry('claude-opus-5', { cacheRead: 1_000_000 }), table, '5m');
    expect(opus5?.cacheRead).toBeCloseTo(0.5, 12);
  });

  it('prices 5.5 cache writes at 1.25x and 2x of that model input rate', () => {
    const u = entry('claude-opus-5-5', { cacheWrite: 1_000_000, cacheWrite5m: 400_000, cacheWrite1h: 600_000 });
    // $5 and $8 per MTok published for 5m and 1h.
    expect(priceModelUsage(u, table, '5m')?.cacheWrite).toBeCloseTo(0.4 * 5 + 0.6 * 8, 12);
  });

  it('prices fast mode on Opus 5.5 at the premium rate with the cache multipliers stacked', () => {
    const fast = priceModelUsage(
      entry('claude-opus-5-5', { input: 1_000_000, cacheRead: 1_000_000, output: 1_000_000 }, 'fast'),
      table,
      '5m',
    );
    expect(fast?.input).toBeCloseTo(8, 12);
    expect(fast?.output).toBeCloseTo(40, 12);
    expect(fast?.cacheRead).toBeCloseTo(8 * 0.05, 12);
  });

  it('names its source URL and reading date on every 5.5 entry', () => {
    for (const id of ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5']) {
      const note = table.models[id]?.note ?? '';
      expect(note, `${id} note`).toContain('https://platform.claude.com/docs/en/about-claude/pricing');
      expect(note, `${id} note`).toMatch(/read 2026-12-12/);
    }
  });
});

describe('item 3: the stale "transcripts record no TTL" rule is gone', () => {
  const raw = (file: string): string => fs.readFileSync(path.join(root, file), 'utf8');

  it('prices.json no longer says the transcript has no TTL field', () => {
    const text = raw('prices.json');
    expect(text).not.toMatch(/TRANSCRIPTS DO NOT RECORD WHICH TTL/);
    expect(text).not.toMatch(/with no TTL field/);
  });

  it('the docs do not claim the transcript has no TTL field', () => {
    for (const file of ['METHODOLOGY.md', 'README.md', 'CLAUDE.md']) {
      expect(raw(file), file).not.toMatch(/single number with no TTL field/);
      expect(raw(file), file).not.toMatch(/no TTL field/i);
    }
  });

  it('the report footer states the recorded split instead of calling the TTL unknowable', () => {
    const split = parse([
      assistant('m1', 'claude-opus-5', {
        input_tokens: 1,
        cache_creation_input_tokens: 1000,
        output_tokens: 1,
        cache_creation: { ephemeral_5m_input_tokens: 200, ephemeral_1h_input_tokens: 800 },
      }),
    ]);
    const html = renderReport(run([split]));
    expect(html).not.toMatch(/Transcripts do not\s+record which TTL/);
    expect(html).toMatch(/recorded in the transcript/);
  });

  it('the footer still names the assumption when a corpus has no split', () => {
    const legacy = parse([
      assistant('m1', 'claude-opus-5', {
        input_tokens: 1,
        cache_creation_input_tokens: 1000,
        output_tokens: 1,
      }),
    ]);
    const html = renderReport(run([legacy]));
    expect(html).toMatch(/carried no 5m\/1h split/);
    expect(html).toContain('--cache-ttl=1h');
  });
});

describe('item 4: an unpriced model is marked, never a silent $0.00', () => {
  const stat = parse(
    [
      assistant('m1', 'claude-future-9', {
        input_tokens: 5000,
        cache_creation_input_tokens: 40_000,
        cache_read_input_tokens: 900_000,
        output_tokens: 7000,
      }),
    ],
    'ghost',
  );
  const r = run([stat]);

  it('prices nothing but names the model on the session', () => {
    expect(r.cost.total).toBe(0);
    expect(r.topSessions[0]?.unpricedModels).toEqual(['claude-future-9']);
  });

  it('marks the per-model row as unpriced', () => {
    expect(r.byModel.find((m) => m.model === 'claude-future-9')?.priced).toBe(false);
  });

  it('shows the marker in the rendered report next to the zero', () => {
    const html = renderReport(r);
    expect(html).toMatch(/unpriced/i);
    expect(html).toContain('claude-future-9');
    expect(html).toMatch(/not priced/);
  });

  it('does not mark a priced session, or a session with no tokens', () => {
    const ok = run([parse([assistant('m1', 'claude-opus-5', { input_tokens: 10, output_tokens: 10 })])]);
    expect(ok.topSessions[0]?.unpricedModels).toBeUndefined();
    expect(ok.byModel[0]?.priced).not.toBe(false);
  });

  it('priceAll still lists the model as unpriced', () => {
    expect(priceAll(stat.byModel, table, '5m').unpriced).toEqual(['claude-future-9']);
  });
});

describe('item 5: hostile numeric fields never print NaN', () => {
  const hostile = (u: UsageSpec): SessionStat =>
    parse([assistant('m1', 'claude-opus-5', u), assistant('m2', 'claude-opus-5', { input_tokens: 10, output_tokens: 10 })]);

  it('treats negative, non-numeric, null and huge counts as bounded numbers', () => {
    const stat = hostile({
      input_tokens: -500,
      cache_creation_input_tokens: 'lots',
      cache_read_input_tokens: null,
      output_tokens: 1e999,
      cache_creation: { ephemeral_5m_input_tokens: 'x', ephemeral_1h_input_tokens: -7 },
    });
    for (const v of Object.values(stat.usage)) {
      expect(Number.isFinite(v)).toBe(true);
      expect(v).toBeGreaterThanOrEqual(0);
    }
    expect(stat.usage.input).toBe(10);
    expect(stat.usage.output).toBeLessThanOrEqual(1e9 + 10);
  });

  it('keeps every total, cost and rendered report finite', () => {
    const stat = hostile({
      input_tokens: -1,
      cache_creation_input_tokens: { nested: true },
      cache_read_input_tokens: '12',
      output_tokens: 1e999,
    });
    const r = run([stat]);
    expect(Number.isFinite(r.cost.total)).toBe(true);
    expect(Number.isFinite(r.usage.output)).toBe(true);
    expect(renderReport(r)).not.toMatch(/NaN|Infinity/);
  });

  it('clamps a huge but finite count', () => {
    const stat = hostile({ output_tokens: 1e300 });
    expect(stat.usage.output).toBeLessThanOrEqual(1e9 + 10);
  });
});
