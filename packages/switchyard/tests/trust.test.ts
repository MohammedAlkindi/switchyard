import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import tmp from 'tmp';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { merge } from '../src/commands/merge.js';
import { spawn } from '../src/commands/spawn.js';
import { trust } from '../src/commands/trust.js';
import { validate } from '../src/commands/validate.js';
import { readConfig } from '../src/lib/config.js';
import { hooksFingerprint } from '../src/lib/trust.js';
import { commitFile, makeTempRepo, worktreePath } from './helpers.js';
import type { TempRepo } from './helpers.js';

let repo: TempRepo;
let trustDir: tmp.DirResult;

const PASS = 'node -e "process.exit(0)"';
const MARK = `node -e "require('fs').writeFileSync('hook-ran.txt','1')"`;

function configure(config: Record<string, unknown>): void {
  writeFileSync(path.join(repo.root, '.fleetrc.json'), `${JSON.stringify(config)}\n`);
}

beforeEach(async () => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  repo = await makeTempRepo();
  // Approval is on for this suite, and recorded in a throwaway file, never in
  // the developer's home directory.
  trustDir = tmp.dirSync({ unsafeCleanup: true, prefix: 'fleet-trust-' });
  vi.stubEnv('FLEET_TRUST_HOOKS', '');
  vi.stubEnv('FLEET_TRUST_FILE', path.join(trustDir.name, 'trusted-hooks.json'));
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  repo.cleanup();
  trustDir.removeCallback();
});

describe('fleet trust', () => {
  it('spawn refuses an unapproved postSpawn and creates nothing', async () => {
    configure({ postSpawn: MARK });

    await expect(spawn('alice', { cwd: repo.root })).rejects.toThrow(/not approved for this repository/);

    expect(existsSync(worktreePath(repo.root, 'alice'))).toBe(false);
  });

  it('spawn runs postSpawn once the commands are approved', async () => {
    configure({ postSpawn: MARK });

    const result = await trust({ cwd: repo.root });
    await spawn('alice', { cwd: repo.root });

    expect(result).toMatchObject({ trusted: true, hooks: [{ name: 'postSpawn', command: MARK }] });
    expect(existsSync(path.join(worktreePath(repo.root, 'alice'), 'hook-ran.txt'))).toBe(true);
  });

  it('a changed command needs a new approval', async () => {
    configure({ validate: PASS });
    await trust({ cwd: repo.root });
    await spawn('alice', { cwd: repo.root });
    await commitFile(worktreePath(repo.root, 'alice'), 'feature.txt', 'f\n', 'feat: feature');
    expect((await validate('alice', { cwd: repo.root })).ok).toBe(true);

    // What a sibling agent could do: swap the gate for one that always passes.
    configure({ validate: 'node -e "process.exit(0)" --rewritten' });

    await expect(validate('alice', { cwd: repo.root })).rejects.toThrow(/not approved/);
    await expect(merge('alice', { cwd: repo.root })).rejects.toThrow(/not approved/);
    expect(existsSync(path.join(repo.root, 'feature.txt'))).toBe(false);
  });

  it('merge refuses an unapproved preMerge before touching the target branch', async () => {
    await spawn('alice', { cwd: repo.root });
    await commitFile(worktreePath(repo.root, 'alice'), 'feature.txt', 'f\n', 'feat: feature');
    configure({ preMerge: MARK });

    await expect(merge('alice', { cwd: repo.root })).rejects.toThrow(/not approved/);

    expect(existsSync(path.join(repo.root, 'feature.txt'))).toBe(false);
    expect(existsSync(path.join(worktreePath(repo.root, 'alice'), 'hook-ran.txt'))).toBe(false);
  });

  it('--check reports without approving', async () => {
    configure({ validate: PASS });

    expect((await trust({ cwd: repo.root, check: true })).trusted).toBe(false);
    expect(existsSync(process.env['FLEET_TRUST_FILE'] ?? '')).toBe(false);

    await trust({ cwd: repo.root });
    expect((await trust({ cwd: repo.root, check: true })).trusted).toBe(true);
  });

  it('approval is per repository and stores a hash, not the commands', async () => {
    configure({ validate: PASS });
    await trust({ cwd: repo.root });

    const stored = readFileSync(process.env['FLEET_TRUST_FILE'] ?? '', 'utf8');
    expect(stored).not.toContain('process.exit');

    const other = await makeTempRepo();
    try {
      writeFileSync(path.join(other.root, '.fleetrc.json'), `${JSON.stringify({ validate: PASS })}\n`);
      expect((await trust({ cwd: other.root, check: true })).trusted).toBe(false);
    } finally {
      other.cleanup();
    }
  });

  it('a repository with no commands needs no approval', async () => {
    const result = await trust({ cwd: repo.root });

    expect(result).toEqual({ hooks: [], gitConfig: [], gitHooks: [], trusted: true });
    await spawn('alice', { cwd: repo.root });
    expect(existsSync(worktreePath(repo.root, 'alice'))).toBe(true);
  });

  it('FLEET_TRUST_HOOKS=1 in the operator environment waives approval, and says so', async () => {
    vi.stubEnv('FLEET_TRUST_HOOKS', '1');
    const stderr = vi.spyOn(console, 'error').mockImplementation(() => {});
    configure({ postSpawn: MARK });

    await spawn('alice', { cwd: repo.root });

    expect(existsSync(path.join(worktreePath(repo.root, 'alice'), 'hook-ran.txt'))).toBe(true);
    expect(stderr.mock.calls.flat().join('\n')).toContain('FLEET_TRUST_HOOKS=1');
  });

  it('FLEET_TRUST_HOOKS set to the fingerprint approves those commands and no others', async () => {
    configure({ postSpawn: MARK });
    vi.stubEnv('FLEET_TRUST_HOOKS', hooksFingerprint(readConfig(repo.root)));
    const stderr = vi.spyOn(console, 'error').mockImplementation(() => {});

    await spawn('alice', { cwd: repo.root });
    expect(existsSync(path.join(worktreePath(repo.root, 'alice'), 'hook-ran.txt'))).toBe(true);
    expect(stderr).not.toHaveBeenCalled();

    configure({ postSpawn: `${MARK} && node -e "process.exit(0)"` });
    await expect(spawn('bob', { cwd: repo.root })).rejects.toThrow(/not approved/);
    expect(existsSync(worktreePath(repo.root, 'bob'))).toBe(false);
  });

  it('an approval written in the first store format still counts', async () => {
    configure({ validate: PASS });
    await trust({ cwd: repo.root });
    const file = process.env['FLEET_TRUST_FILE'] ?? '';
    const store = JSON.parse(readFileSync(file, 'utf8')) as Record<string, { hooks: string }>;
    const legacy = Object.fromEntries(Object.entries(store).map(([key, entry]) => [key, entry.hooks]));
    writeFileSync(file, `${JSON.stringify(legacy)}\n`);

    expect((await trust({ cwd: repo.root, check: true })).trusted).toBe(true);
  });
});
