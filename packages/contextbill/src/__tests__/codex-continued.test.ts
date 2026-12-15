import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import { aggregate, correctCorpus } from '../aggregate.js';
import { summariseSources } from '../cli.js';
import { mergeContinuedThreads, withoutInherited } from '../codex-merge.js';
import { parseCodexRollout } from '../codex-parse.js';
import { cacheWriteMultiplier } from '../cost.js';
import type { PriceTable, Report, SessionStat } from '../types.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const table = JSON.parse(fs.readFileSync(path.join(root, 'prices.json'), 'utf8')) as PriceTable;
const M = 1_000_000;

// Synthetic rollouts only. A continued Codex thread writes a new rollout whose
// counter starts at the parent's running total, so the parent's tokens sit in both
// files. gpt-6.2-sol: $2 in, $0.10 cached, $10 out; over 272,000 $4 / $0.20 / $15.

interface Req { input: number; cached: number; output: number }
const ZERO: Req = { input: 0, cached: 0, output: 0 };
const plus = (a: Req, b: Req): Req => ({
  input: a.input + b.input,
  cached: a.cached + b.cached,
  output: a.output + b.output,
});
const sum = (rs: readonly Req[]): Req => rs.reduce(plus, ZERO);
const counter = (r: Req): Record<string, number> => ({
  input_tokens: r.input,
  cached_input_tokens: r.cached,
  cache_write_input_tokens: 0,
  output_tokens: r.output,
  total_tokens: r.input + r.output,
});

function rollout(
  id: string,
  requests: readonly Req[],
  opts: { base?: Req; session?: string | null; at?: string } = {},
): SessionStat {
  const at = opts.at ?? '2026-12-13T10:00:00Z';
  const session = opts.session === undefined ? 'thread-1' : opts.session;
  let running = opts.base ?? ZERO;
  const lines: unknown[] = [];
  if (session !== null) {
    lines.push({ timestamp: at, type: 'session_meta', payload: { session_id: session, cwd: '/home/demo/proj' } });
  }
  lines.push({ timestamp: at, type: 'turn_context', payload: { model: 'gpt-6.2-sol' } });
  for (const r of requests) {
    running = plus(running, r);
    const info = { total_token_usage: counter(running), last_token_usage: counter(r) };
    lines.push({ timestamp: at, type: 'event_msg', payload: { type: 'token_count', info } });
  }
  return parseCodexRollout(lines.map((l) => JSON.stringify(l)).join('\n'), { id, bytes: 0 });
}

const report = (stats: readonly SessionStat[]): Report =>
  aggregate(stats, { table, ttl: '5m', cacheWriteMult: cacheWriteMultiplier(table, '5m') });
const price = (r: Req): number => ((r.input - r.cached) * 2 + r.cached * 0.1 + r.output * 10) / M;

const A: Req = { input: 50_000, cached: 0, output: 100 };
const B: Req = { input: 60_000, cached: 50_000, output: 200 };
const C: Req = { input: 70_000, cached: 60_000, output: 300 };
const D: Req = { input: 80_000, cached: 70_000, output: 400 };

describe('a continued Codex thread', () => {
  it('is billed once when its parent rollout is in the corpus', () => {
    const r = report([rollout('p', [A, B]), rollout('c', [C], { base: sum([A, B]) })]);
    expect(r.cost.total).toBeCloseTo(price(sum([A, B, C])), 12);
    expect(r.turns).toBe(3);
    expect(r.usage.input + r.usage.cacheRead).toBe(180_000);
    expect(r.deduplication.continuedThreadsMerged).toBe(1);
    expect(r.deduplication.continuedUsdMerged).toBeCloseTo(price(sum([A, B])), 12);
  });

  it('does not depend on the order the files are read in', () => {
    const files = [
      rollout('p', [A, B]),
      rollout('c', [C], { base: sum([A, B]) }),
      rollout('g', [D], { base: sum([A, B, C]) }),
    ];
    const expected = price(sum([A, B, C, D]));
    expect(report(files).cost.total).toBeCloseTo(expected, 12);
    expect(report([...files].reverse()).cost.total).toBeCloseTo(expected, 12);
  });

  it('matches a parent that kept running after the thread was continued', () => {
    // The child starts from the parent's reading after A. B is the parent's own.
    const r = report([rollout('p', [A, B]), rollout('c', [C], { base: A })]);
    expect(r.cost.total).toBeCloseTo(price(sum([A, B, C])), 12);
  });

  it('matches a rollout that opens by restating its parent\'s final counter', () => {
    // Seen in a real rollout: the first event repeats the parent's counter, and its
    // own record reads 0 in and 0 out against a non-zero total. Trusting that total
    // moved the baseline, so nothing matched and $18.41 was counted twice.
    const base = sum([A, B]);
    const at = '2026-12-13T10:00:00Z';
    const info = (total: Req, last: Record<string, number>): string =>
      JSON.stringify({
        timestamp: at,
        type: 'event_msg',
        payload: { type: 'token_count', info: { total_token_usage: counter(total), last_token_usage: last } },
      });
    const child = parseCodexRollout(
      [
        JSON.stringify({ timestamp: at, type: 'session_meta', payload: { session_id: 'thread-1' } }),
        JSON.stringify({ timestamp: at, type: 'turn_context', payload: { model: 'gpt-6.2-sol' } }),
        info(base, { ...counter(ZERO), total_tokens: 47_732 }),
        info(plus(base, C), counter(C)),
      ].join('\n'),
      { id: 'c', bytes: 0 },
    );
    expect(child.turns).toBe(1);
    const r = report([rollout('p', [A, B]), child]);
    expect(r.cost.total).toBeCloseTo(price(sum([A, B, C])), 12);
    expect(r.turns).toBe(3);
    expect(r.deduplication.inheritedUnmatched).toBeUndefined();
  });

  it('does not call an empty rollout a continued one', () => {
    // 15 real rollouts hold one event: 0 in and 0 out against a non-zero total.
    const empty = { ...counter(ZERO), total_tokens: 6_807 };
    const stat = parseCodexRollout(
      JSON.stringify({
        timestamp: '2026-05-23T10:00:00Z',
        type: 'event_msg',
        payload: { type: 'token_count', info: { total_token_usage: empty, last_token_usage: empty } },
      }),
      { id: 'e', bytes: 0 },
    );
    expect(stat.turns).toBe(1);
    expect(stat.codexThread?.inherited).toBeUndefined();
    expect(report([stat]).deduplication).not.toHaveProperty('inheritedUnmatched');
  });

  it('keeps an inherited total whose parent is missing, and says so', () => {
    // The tokens were spent and no other file holds them. Dropping them loses real spend.
    const r = report([rollout('c', [C], { base: sum([A, B]) })]);
    expect(r.cost.total).toBeCloseTo(price(sum([A, B, C])), 12);
    expect(r.deduplication.continuedThreadsMerged).toBeUndefined();
    expect(r.deduplication.inheritedUnmatched).toBe(1);
    expect(r.deduplication.inheritedUnmatchedUsd).toBeCloseTo(price(sum([A, B])), 12);
  });

  it('counts a missing parent once when two threads continue from it', () => {
    const base = sum([A, B]);
    const r = report([rollout('c1', [C], { base }), rollout('c2', [D], { base })]);
    expect(r.cost.total).toBeCloseTo(price(sum([A, B, C, D])), 12);
    expect(r.deduplication.inheritedUnmatched).toBe(1);
    expect(r.deduplication.continuedThreadsMerged).toBe(1);
  });

  it('never matches a counter from a different session, or one with no session id', () => {
    const base = sum([A, B]);
    const expected = price(sum([A, B])) + price(sum([A, B, C]));
    expect(
      report([rollout('p', [A, B]), rollout('c', [C], { base, session: 'thread-2' })]).cost.total,
    ).toBeCloseTo(expected, 12);
    expect(
      report([rollout('p', [A, B], { session: null }), rollout('c', [C], { base, session: null })]).cost.total,
    ).toBeCloseTo(expected, 12);
  });

  it('needs every counter field to match, not the total alone', () => {
    const base = sum([A, B]);
    const r = report([rollout('p', [A, B]), rollout('c', [C], { base: { ...base, cached: base.cached - 1 } })]);
    expect(r.deduplication.inheritedUnmatched).toBe(1);
    expect(r.deduplication.continuedThreadsMerged).toBeUndefined();
  });

  it('prices its own first request at that request\'s tier', () => {
    const long: Req = { input: 300_000, cached: 250_000, output: 1_000 };
    const r = report([rollout('p', [A]), rollout('c', [long], { base: A })]);
    const own = (50_000 * 4 + 250_000 * 0.2 + 1_000 * 15) / M;
    expect(r.cost.total).toBeCloseTo(price(A) + own, 12);
  });

  it('claims no startup prefix, because its first request carries the conversation', () => {
    expect(rollout('p', [A]).startupPrefix).toBe(50_000);
    expect(rollout('c', [C], { base: sum([A, B]) }).startupPrefix).toBe(0);
  });

  it('leaves source rows summing to the total', () => {
    const stats = [rollout('p', [A, B]), rollout('c', [C], { base: sum([A, B]) })];
    const rows = summariseSources(correctCorpus(stats).stats, table, '5m');
    expect(rows[0]?.usd).toBeCloseTo(report(stats).cost.total, 12);
  });

  it('can be read alone as just what that rollout spent', () => {
    const own = withoutInherited(rollout('c', [C], { base: sum([A, B]) }));
    expect(own.usage).toEqual({ input: 10_000, cacheWrite: 0, cacheRead: 60_000, output: 300 });
    expect(report([own]).cost.total).toBeCloseTo(price(C), 12);
  });

  it('changes nothing on a corpus with no continued thread, and never edits its input', () => {
    const plain = [rollout('p', [A, B])];
    expect(mergeContinuedThreads(plain).stats).toEqual(plain);
    expect(report(plain).deduplication).not.toHaveProperty('inheritedUnmatched');
    const stats = [rollout('p', [A, B]), rollout('c', [C], { base: sum([A, B]) })];
    const before = JSON.stringify(stats);
    const first = report(stats).cost.total;
    expect(report(stats).cost.total).toBe(first);
    expect(JSON.stringify(stats)).toBe(before);
  });
});
