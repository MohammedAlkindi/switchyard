import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { init, initCheck } from '../src/commands/init.js';
import { readConfig } from '../src/lib/config.js';
import { lockPath } from '../src/lib/lock.js';
import {
  AGENTS_BLOCK,
  BLOCK_BEGIN,
  BLOCK_END,
  SKILL_INSTALL_PATH,
  readPackagedSkill,
  upsertMarkedBlock,
} from '../src/lib/protocol.js';
import { makeTempRepo } from './helpers.js';
import type { TempRepo } from './helpers.js';

let repo: TempRepo;

beforeEach(async () => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  repo = await makeTempRepo();
});

afterEach(() => {
  vi.restoreAllMocks();
  repo.cleanup();
});

function read(relative: string): string {
  return readFileSync(path.join(repo.root, ...relative.split('/')), 'utf8');
}

function write(relative: string, content: string): void {
  writeFileSync(path.join(repo.root, ...relative.split('/')), content, 'utf8');
}

function actionFor(steps: { path: string; action: string }[], file: string): string | undefined {
  return steps.find((s) => s.path === file)?.action;
}

describe('fleet init', () => {
  it('creates the config, the skill, and the AGENTS.md block', async () => {
    const result = await init({ cwd: repo.root });

    expect(actionFor(result.steps, '.fleetrc.json')).toBe('created');
    expect(actionFor(result.steps, SKILL_INSTALL_PATH)).toBe('created');
    expect(actionFor(result.steps, 'AGENTS.md')).toBe('created');

    // The config must survive its own validator, not merely be valid JSON.
    expect(readConfig(repo.root)).toEqual({});
    expect(read(SKILL_INSTALL_PATH)).toBe(readPackagedSkill());
    expect(read('AGENTS.md')).toContain(BLOCK_BEGIN);
    expect(read('AGENTS.md')).toContain('fleet check');
  });

  it('names the files to commit, and only when it wrote some', async () => {
    const printed = () => vi.mocked(console.log).mock.calls.map((c) => String(c[0])).join('\n');
    await init({ cwd: repo.root });
    expect(printed()).toContain(`git add .fleetrc.json ${SKILL_INSTALL_PATH} AGENTS.md`);

    vi.mocked(console.log).mockClear();
    await init({ cwd: repo.root });
    expect(printed()).toContain('fleet spawn');
    expect(printed()).not.toContain('git add');
  });

  it('adds .fleet/ to .git/info/exclude without a spawn', async () => {
    const first = await init({ cwd: repo.root });
    expect(read('.git/info/exclude')).toContain('.fleet/');
    // Reports what it actually did: added on the first run, not on the second.
    expect(actionFor(first.steps, '.git/info/exclude')).toBe('updated');

    const second = await init({ cwd: repo.root });
    expect(actionFor(second.steps, '.git/info/exclude')).toBe('unchanged');
  });

  it('is idempotent: a second run changes nothing', async () => {
    await init({ cwd: repo.root });
    const before = read('AGENTS.md');

    const second = await init({ cwd: repo.root });

    expect(read('AGENTS.md')).toBe(before);
    expect(actionFor(second.steps, SKILL_INSTALL_PATH)).toBe('unchanged');
    expect(actionFor(second.steps, 'AGENTS.md')).toBe('unchanged');
    // One block, not two — the marker replacement is what prevents duplication.
    expect(before.split(BLOCK_BEGIN)).toHaveLength(2);
  });

  it('keeps an existing .fleetrc.json unless --force is passed', async () => {
    write('.fleetrc.json', '{ "defaultBase": "dev" }');

    const kept = await init({ cwd: repo.root });
    expect(actionFor(kept.steps, '.fleetrc.json')).toBe('kept');
    expect(readConfig(repo.root)).toEqual({ defaultBase: 'dev' });

    const forced = await init({ cwd: repo.root, force: true });
    expect(actionFor(forced.steps, '.fleetrc.json')).toBe('updated');
    expect(readConfig(repo.root)).toEqual({});
  });

  it('appends to an existing AGENTS.md, preserving the user content', async () => {
    write('AGENTS.md', '# Our agents\n\nDo not touch the vendored directory.\n');

    await init({ cwd: repo.root });

    const content = read('AGENTS.md');
    expect(content).toContain('# Our agents');
    expect(content).toContain('Do not touch the vendored directory.');
    expect(content).toContain(BLOCK_BEGIN);
    expect(content.indexOf('# Our agents')).toBeLessThan(content.indexOf(BLOCK_BEGIN));
  });

  it('replaces a stale block in place, leaving surrounding content alone', async () => {
    write(
      'AGENTS.md',
      `# Our agents\n\n${BLOCK_BEGIN}\nold and wrong\n${BLOCK_END}\n\n## House rules\n\nRun the linter.\n`,
    );

    const result = await init({ cwd: repo.root });

    const content = read('AGENTS.md');
    expect(actionFor(result.steps, 'AGENTS.md')).toBe('updated');
    expect(content).not.toContain('old and wrong');
    expect(content).toContain('# Our agents');
    expect(content).toContain('## House rules');
    expect(content).toContain('Run the linter.');
    expect(content.split(BLOCK_BEGIN)).toHaveLength(2);
  });

  it('refuses to guess when the markers are broken', async () => {
    write('AGENTS.md', `# Our agents\n\n${BLOCK_BEGIN}\nhalf a block, no end marker\n`);

    await expect(init({ cwd: repo.root })).rejects.toThrow(/broken markers/);
    // The user's file is left exactly as it was.
    expect(read('AGENTS.md')).toContain('half a block, no end marker');
  });

  it('refreshes the installed skill after a package upgrade', async () => {
    await init({ cwd: repo.root });
    write(SKILL_INSTALL_PATH, '# stale copy from an older version\n');

    const result = await init({ cwd: repo.root });

    expect(actionFor(result.steps, SKILL_INSTALL_PATH)).toBe('updated');
    expect(read(SKILL_INSTALL_PATH)).toBe(readPackagedSkill());
  });

  it('--json prints the result as parseable JSON and writes nothing else', async () => {
    const logged: string[] = [];
    vi.mocked(console.log).mockImplementation((...args: unknown[]) => {
      logged.push(args.map(String).join(' '));
    });

    const result = await init({ cwd: repo.root, json: true });

    expect(logged).toHaveLength(1);
    expect(JSON.parse(logged[0] as string)).toEqual(JSON.parse(JSON.stringify(result)));
  });

  it('--json keeps stale-lock recovery diagnostics off stdout', async () => {
    const child = spawnSync(process.execPath, ['-e', '']);
    if (child.pid === undefined) throw new Error('could not spawn a dead-pid probe');
    mkdirSync(path.join(repo.root, '.fleet'), { recursive: true });
    writeFileSync(
      lockPath(repo.root),
      JSON.stringify({ pid: child.pid, command: 'crashed', startedAt: new Date().toISOString() }),
    );
    const logged: string[] = [];
    const errors: string[] = [];
    vi.mocked(console.log).mockImplementation((...args: unknown[]) => {
      logged.push(args.map(String).join(' '));
    });
    vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
      errors.push(args.map(String).join(' '));
    });

    const result = await init({ cwd: repo.root, json: true });

    expect(logged).toHaveLength(1);
    expect(JSON.parse(logged[0] as string)).toEqual(JSON.parse(JSON.stringify(result)));
    expect(errors.join('\n')).toMatch(/removed stale fleet lock/);
  });

  it('never acquires the mutation lock beyond its own run', async () => {
    await init({ cwd: repo.root });
    expect(existsSync(path.join(repo.root, '.fleet', 'lock'))).toBe(false);
  });
});

describe('fleet init --check', () => {
  function statusFor(
    checks: { path: string; status: string }[],
    file: string,
  ): string | undefined {
    return checks.find((c) => c.path === file)?.status;
  }

  it('reports a fresh repo as drifted without writing anything', async () => {
    const result = await initCheck({ cwd: repo.root });

    expect(result.ok).toBe(false);
    expect(result.checks.every((c) => c.status === 'missing')).toBe(true);
    // Read-only: no artifact, no lock, no .fleet/ directory came into being.
    expect(existsSync(path.join(repo.root, '.fleetrc.json'))).toBe(false);
    expect(existsSync(path.join(repo.root, '.fleet'))).toBe(false);
  });

  it('reports ok for every artifact right after init', async () => {
    await init({ cwd: repo.root });

    const result = await initCheck({ cwd: repo.root });

    expect(result.ok).toBe(true);
    expect(result.checks).toHaveLength(4);
    expect(result.checks.every((c) => c.status === 'ok')).toBe(true);
  });

  it('flags a hand-edited skill as stale and leaves it untouched', async () => {
    await init({ cwd: repo.root });
    write(SKILL_INSTALL_PATH, '# stale copy from an older version\n');

    const result = await initCheck({ cwd: repo.root });

    expect(result.ok).toBe(false);
    expect(statusFor(result.checks, SKILL_INSTALL_PATH)).toBe('stale');
    // --check never repairs; that is init's job.
    expect(read(SKILL_INSTALL_PATH)).toBe('# stale copy from an older version\n');
  });

  it('flags a stale AGENTS.md block without rewriting it', async () => {
    await init({ cwd: repo.root });
    write('AGENTS.md', `${BLOCK_BEGIN}\nold and wrong\n${BLOCK_END}\n`);

    const result = await initCheck({ cwd: repo.root });

    expect(result.ok).toBe(false);
    expect(statusFor(result.checks, 'AGENTS.md')).toBe('stale');
    expect(read('AGENTS.md')).toContain('old and wrong');
  });

  it('reports broken markers instead of throwing', async () => {
    await init({ cwd: repo.root });
    write('AGENTS.md', `${BLOCK_BEGIN}\nhalf a block, no end marker\n`);

    const result = await initCheck({ cwd: repo.root });

    expect(result.ok).toBe(false);
    expect(statusFor(result.checks, 'AGENTS.md')).toBe('broken');
  });

  it('--json prints the result as exactly one parseable payload', async () => {
    await init({ cwd: repo.root });
    const logged: string[] = [];
    vi.mocked(console.log).mockImplementation((...args: unknown[]) => {
      logged.push(args.map(String).join(' '));
    });

    const result = await initCheck({ cwd: repo.root, json: true });

    expect(logged).toHaveLength(1);
    expect(JSON.parse(logged[0] as string)).toEqual(JSON.parse(JSON.stringify(result)));
  });
});

describe('upsertMarkedBlock', () => {
  const block = `${BLOCK_BEGIN}\nnew\n${BLOCK_END}`;

  it('returns just the block for an empty file', () => {
    expect(upsertMarkedBlock('', block)).toBe(`${block}\n`);
    expect(upsertMarkedBlock('   \n\n', block)).toBe(`${block}\n`);
  });

  it('separates appended content with exactly one blank line', () => {
    expect(upsertMarkedBlock('# Title\n', block)).toBe(`# Title\n\n${block}\n`);
    expect(upsertMarkedBlock('# Title\n\n', block)).toBe(`# Title\n\n${block}\n`);
    expect(upsertMarkedBlock('# Title', block)).toBe(`# Title\n\n${block}\n`);
  });

  it('replaces only the marked region', () => {
    const existing = `before\n\n${BLOCK_BEGIN}\nold\n${BLOCK_END}\n\nafter\n`;
    expect(upsertMarkedBlock(existing, block)).toBe(`before\n\n${block}\n\nafter\n`);
  });

  it('throws on a half-present or inverted marker pair', () => {
    expect(() => upsertMarkedBlock(`${BLOCK_BEGIN}\nx\n`, block)).toThrow(/broken markers/);
    expect(() => upsertMarkedBlock(`${BLOCK_END}\nx\n`, block)).toThrow(/broken markers/);
    expect(() => upsertMarkedBlock(`${BLOCK_END}\n${BLOCK_BEGIN}\n`, block)).toThrow(
      /broken markers/,
    );
  });

  it('round-trips: applying the real block twice is a fixed point', () => {
    const once = upsertMarkedBlock('# Title\n', AGENTS_BLOCK);
    expect(upsertMarkedBlock(once, AGENTS_BLOCK)).toBe(once);
  });
});
