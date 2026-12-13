import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import { aggregate } from '../aggregate.js';
import { parseCodexRollout } from '../codex-parse.js';
import { cacheWriteMultiplier } from '../cost.js';
import { parseTranscript } from '../parse.js';
import { renderReport } from '../report.js';
import type { PriceTable, RawUsage, Report, SessionStat } from '../types.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const table = JSON.parse(fs.readFileSync(path.join(root, 'prices.json'), 'utf8')) as PriceTable;

// Everything here is synthetic. No real transcript is read.
//
// A token count is other people's JSON. Whatever arrives, every count that
// leaves a parser is a finite, non-negative number no larger than
// Number.MAX_SAFE_INTEGER, so no total, cost or report can read NaN or Infinity.

/** Values that are not a usable token count. Each must read as 0. */
const NOT_A_COUNT: unknown[] = [-1, -1e308, '12', 'lots', null, true, {}, [], [5]];
/** JSON can spell a number too large to hold: `1e999` parses to Infinity. */
const HUGE_JSON = ['1e999', '1e308', '9007199254740993', '1.7976931348623157e308'];

function report(stats: SessionStat[]): Report {
  return aggregate(stats, { table, ttl: '5m', cacheWriteMult: cacheWriteMultiplier(table, '5m') });
}

function expectBounded(usage: RawUsage): void {
  for (const [field, v] of Object.entries(usage)) {
    expect(Number.isFinite(v), `${field} = ${String(v)}`).toBe(true);
    expect(v, field).toBeGreaterThanOrEqual(0);
    expect(v, field).toBeLessThanOrEqual(Number.MAX_SAFE_INTEGER);
  }
}

function expectFiniteReport(stats: SessionStat[]): void {
  const r = report(stats);
  expectBounded(r.usage);
  expect(Number.isFinite(r.cost.total), `cost.total = ${String(r.cost.total)}`).toBe(true);
  expect(renderReport(r)).not.toMatch(/NaN|Infinity/);
}

describe('Claude transcripts: hostile token counts', () => {
  /** One assistant line; `usage` is spliced in as raw JSON text so 1e999 survives. */
  const line = (id: string, usageJson: string): string =>
    `{"uuid":"u-${id}","timestamp":"2026-12-01T10:00:00Z","message":{"id":"${id}","model":"claude-opus-5","usage":${usageJson}}}`;
  const parse = (lines: string[], id = 's1'): SessionStat => {
    const text = lines.join('\n');
    return parseTranscript(text, { id, project: 'p', isSubagent: false, bytes: text.length });
  };
  const good = line('good', '{"input_tokens":10,"output_tokens":20}');

  it('reads anything that is not a count as 0', () => {
    for (const bad of NOT_A_COUNT) {
      const j = JSON.stringify(bad);
      const stat = parse([
        line('m1', `{"input_tokens":${j},"cache_creation_input_tokens":${j},"cache_read_input_tokens":${j},"output_tokens":${j},"cache_creation":{"ephemeral_5m_input_tokens":${j},"ephemeral_1h_input_tokens":${j}}}`),
        good,
      ]);
      expect(stat.usage, j).toMatchObject({ input: 10, cacheWrite: 0, cacheRead: 0, output: 20 });
      expectBounded(stat.usage);
    }
  });

  it('clamps absurdly large counts and keeps the report finite', () => {
    for (const huge of HUGE_JSON) {
      const hostile = `{"input_tokens":${huge},"cache_creation_input_tokens":${huge},"cache_read_input_tokens":${huge},"output_tokens":${huge},"cache_creation":{"ephemeral_5m_input_tokens":${huge},"ephemeral_1h_input_tokens":${huge}}}`;
      const a = parse([line('m1', hostile), line('m2', hostile), good], 'a');
      const b = parse([line('m3', hostile), good], 'b');
      expectBounded(a.usage);
      expectBounded(b.usage);
      for (const row of a.byModel) expectBounded(row.usage);
      expectFiniteReport([a, b]);
    }
  });
});

describe('Codex rollouts: hostile token counts', () => {
  const at = '2026-12-01T10:00:00Z';
  const context = `{"timestamp":"${at}","type":"turn_context","payload":{"model":"gpt-5.6-sol"}}`;
  /** One `token_count` event; the counter is spliced in as raw JSON text. */
  const count = (counterJson: string): string =>
    `{"timestamp":"${at}","type":"event_msg","payload":{"type":"token_count","info":{"total_token_usage":${counterJson}}}}`;
  const counter = (v: string): string =>
    `{"input_tokens":${v},"cached_input_tokens":${v},"cache_write_input_tokens":${v},"output_tokens":${v},"total_tokens":${v}}`;
  const parse = (lines: string[], id = 'c1'): SessionStat => {
    const text = lines.join('\n');
    return parseCodexRollout(text, { id, bytes: text.length });
  };

  it('reads a well-formed counter exactly', () => {
    const stat = parse([
      context,
      count('{"input_tokens":1000,"cached_input_tokens":400,"output_tokens":50,"total_tokens":1050}'),
    ]);
    expect(stat.usage).toMatchObject({ input: 600, cacheRead: 400, cacheWrite: 0, output: 50 });
  });

  it('reads anything that is not a count as 0', () => {
    for (const bad of NOT_A_COUNT) {
      const stat = parse([context, count(counter(JSON.stringify(bad)))]);
      expect(stat.usage, JSON.stringify(bad)).toMatchObject({ input: 0, cacheWrite: 0, cacheRead: 0, output: 0 });
    }
  });

  it('floors a fractional count to whole tokens', () => {
    const stat = parse([
      context,
      count('{"input_tokens":1000.9,"cached_input_tokens":0,"output_tokens":50.5,"total_tokens":1051.4}'),
    ]);
    expect(stat.usage).toMatchObject({ input: 1000, output: 50 });
  });

  it('clamps absurdly large counts to Number.MAX_SAFE_INTEGER', () => {
    for (const huge of HUGE_JSON) {
      const stat = parse([context, count(counter(huge))]);
      expectBounded(stat.usage);
      for (const row of stat.byModel) expectBounded(row.usage);
    }
  });

  it('keeps every total, cost and rendered report finite across sessions', () => {
    for (const huge of ['1e308', '1.7976931348623157e308']) {
      // Each field is finite on its own; the sums are what overflow.
      const hostile = count(`{"input_tokens":${huge},"cached_input_tokens":0,"output_tokens":${huge},"total_tokens":${huge}}`);
      const a = parse([context, hostile], 'a');
      const b = parse([context, hostile], 'b');
      expectFiniteReport([a, b]);
    }
  });
});
