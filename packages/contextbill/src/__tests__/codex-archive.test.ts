import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { parseArgs } from '../cli.js';
import { readRollout, scanCodexCorpus } from '../scan.js';

/**
 * Where Codex keeps older rollouts. It moves a closed session out of
 * `~/.codex/sessions` into `~/.codex/archived_sessions`, and compresses older files
 * in both to `.jsonl.zst`. Skipping either left most of a real machine's usage out
 * of the total with nothing said: on 2026-12-14, 167 of 252 rollouts were compressed.
 *
 * Synthetic rollouts in a temp directory only.
 */

const counter = (input: number): Record<string, number> => ({
  input_tokens: input,
  cached_input_tokens: 0,
  cache_write_input_tokens: 0,
  output_tokens: 1,
  total_tokens: input + 1,
});

function rollout(input: number): string {
  const at = '2026-12-13T10:00:00Z';
  return [
    { timestamp: at, type: 'turn_context', payload: { model: 'gpt-6.2-sol' } },
    {
      timestamp: at,
      type: 'event_msg',
      payload: { type: 'token_count', info: { total_token_usage: counter(input), last_token_usage: counter(input) } },
    },
  ]
    .map((l) => JSON.stringify(l))
    .join('\n');
}

const canCompress = typeof zlib.zstdCompressSync === 'function';
let dir = '';
let live = '';
let archive = '';

beforeAll(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'contextbill-codex-archive-'));
  live = path.join(dir, 'sessions');
  archive = path.join(dir, 'archived_sessions');
  fs.mkdirSync(path.join(live, '2026', '12', '13'), { recursive: true });
  fs.mkdirSync(archive);
  fs.writeFileSync(path.join(live, '2026', '12', '13', 'rollout-a.jsonl'), rollout(100));
  fs.writeFileSync(path.join(archive, 'rollout-b.jsonl'), rollout(200));
});
afterAll(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

const inputs = (roots: string | readonly string[]): number[] =>
  scanCodexCorpus(roots)
    .stats.map((s) => s.usage.input)
    .sort((a, b) => a - b);

describe('archived and compressed Codex rollouts', () => {
  it('reads every root it is given, and still accepts one', () => {
    expect(inputs(live)).toEqual([100]);
    expect(inputs([live, archive])).toEqual([100, 200]);
  });

  it('reads a rollout once when two roots hold it under one name', () => {
    const twin = path.join(archive, 'rollout-a.jsonl');
    fs.writeFileSync(twin, rollout(100));
    expect(inputs([live, archive])).toEqual([100, 200]);
    fs.rmSync(twin);
  });

  it.skipIf(!canCompress)('reads a compressed rollout, and prefers the plain copy of the same one', () => {
    const packed = path.join(archive, 'rollout-c.jsonl.zst');
    const twin = path.join(archive, 'rollout-b.jsonl.zst');
    fs.writeFileSync(packed, zlib.zstdCompressSync(rollout(300)));
    fs.writeFileSync(twin, zlib.zstdCompressSync(rollout(999)));
    expect(inputs([live, archive])).toEqual([100, 200, 300]);
    const stat = scanCodexCorpus(archive).stats.find((s) => s.usage.input === 300);
    expect(stat?.id).toBe('rollout-c');
    expect(stat?.bytes).toBe(Buffer.byteLength(rollout(300)));
    fs.rmSync(packed);
    fs.rmSync(twin);
  });

  it('reports a compressed file it cannot read instead of counting it as empty', () => {
    const broken = path.join(archive, 'rollout-d.jsonl.zst');
    fs.writeFileSync(broken, 'not zstd');
    const { stats, unreadable } = scanCodexCorpus(archive);
    expect(stats).toHaveLength(1);
    expect(unreadable.map((u) => path.basename(u.path))).toEqual(['rollout-d.jsonl.zst']);
    expect(unreadable[0]?.reason.length).toBeGreaterThan(0);
    fs.rmSync(broken);
  });

  it('names the Node version a compressed file needs when this one cannot read it', () => {
    const file = path.join(dir, 'x.jsonl.zst');
    fs.writeFileSync(file, 'x');
    expect(() => readRollout(file, null)).toThrow(/Node 22\.15/);
  });
});

describe('which Codex folders the CLI reads', () => {
  it('reads the live and the archived folder by default', () => {
    const o = parseArgs([], path.resolve('/h'));
    expect(o.codexRoots).toEqual([
      path.resolve('/h/.codex/sessions'),
      path.resolve('/h/.codex/archived_sessions'),
    ]);
  });

  it('reads only the folder --codex-root names', () => {
    expect(parseArgs(['--codex-root', '/b'], path.resolve('/h')).codexRoots).toEqual([path.resolve('/b')]);
  });
});
