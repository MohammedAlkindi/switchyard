import { existsSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clean } from '../src/commands/clean.js';
import { merge } from '../src/commands/merge.js';
import { remove } from '../src/commands/remove.js';
import { spawn } from '../src/commands/spawn.js';
import { sync } from '../src/commands/sync.js';
import { gitAt, revParseOid } from '../src/lib/git.js';
import { readState } from '../src/lib/state.js';
import { commitFile, makeTempRepo, worktreePath } from './helpers.js';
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

/** Spawn an agent, detach its worktree's HEAD and commit there. Returns that commit. */
async function detachedCommit(name: string): Promise<string> {
  await spawn(name, { cwd: repo.root });
  const wt = worktreePath(repo.root, name);
  await gitAt(wt).raw(['switch', '--detach']);
  await commitFile(wt, 'detached.txt', 'work\n', 'feat: work on a detached HEAD');
  return (await revParseOid(gitAt(wt), 'HEAD')) as string;
}

/** True when some branch still contains the commit. */
async function onABranch(oid: string): Promise<boolean> {
  const out = await repo.git.raw(['branch', '--contains', oid]);
  return out.trim().length > 0;
}

describe('worktree HEAD off the agent branch', () => {
  it('fleet clean keeps an agent whose detached HEAD has commits no branch holds', async () => {
    const oid = await detachedCommit('alice');

    const result = await clean({ cwd: repo.root });

    expect(result.cleaned).toEqual([]);
    expect(result.kept.map((k) => k.name)).toEqual(['alice']);
    expect(result.kept[0]?.reason).toMatch(/detached/);
    expect(existsSync(worktreePath(repo.root, 'alice'))).toBe(true);
    expect(await revParseOid(gitAt(worktreePath(repo.root, 'alice')), 'HEAD')).toBe(oid);
    expect(readState(repo.root).agents['alice']).toBeDefined();
  });

  it('fleet clean still cleans a detached HEAD that holds nothing new', async () => {
    await spawn('alice', { cwd: repo.root });
    await gitAt(worktreePath(repo.root, 'alice')).raw(['switch', '--detach']);

    const result = await clean({ cwd: repo.root });

    expect(result.cleaned.map((c) => c.name)).toEqual(['alice']);
  });

  it('fleet remove refuses to drop detached commits and leaves the agent intact', async () => {
    const oid = await detachedCommit('alice');

    await expect(remove('alice', { cwd: repo.root })).rejects.toThrow(/detached/);

    expect(existsSync(worktreePath(repo.root, 'alice'))).toBe(true);
    expect(await revParseOid(gitAt(worktreePath(repo.root, 'alice')), 'HEAD')).toBe(oid);
    expect(readState(repo.root).agents['alice']).toBeDefined();
  });

  it('fleet remove --force still removes, as documented', async () => {
    await detachedCommit('alice');

    const result = await remove('alice', { cwd: repo.root, force: true });

    expect(result.worktreeRemoved).toBe(true);
  });

  it('fleet merge refuses while the worktree HEAD is detached with new commits', async () => {
    const oid = await detachedCommit('alice');
    const mainBefore = await revParseOid(repo.git, 'main');

    await expect(merge('alice', { cwd: repo.root })).rejects.toThrow(/detached/);

    expect(await revParseOid(repo.git, 'main')).toBe(mainBefore);
    expect(existsSync(worktreePath(repo.root, 'alice'))).toBe(true);
    expect(await onABranch(oid)).toBe(false);
    expect(await revParseOid(gitAt(worktreePath(repo.root, 'alice')), 'HEAD')).toBe(oid);
  });

  it('fleet merge refuses when the worktree switched to another branch', async () => {
    await spawn('alice', { cwd: repo.root });
    const wt = worktreePath(repo.root, 'alice');
    await gitAt(wt).raw(['switch', '-c', 'feature/thing']);
    await commitFile(wt, 'feature.txt', 'f\n', 'feat: on another branch');
    const mainBefore = await revParseOid(repo.git, 'main');

    await expect(merge('alice', { cwd: repo.root })).rejects.toThrow(/feature\/thing/);

    expect(await revParseOid(repo.git, 'main')).toBe(mainBefore);
    expect(existsSync(wt)).toBe(true);
  });

  it('fleet merge does not validate one checkout and merge another', async () => {
    writeFileSync(
      path.join(repo.root, '.fleetrc.json'),
      JSON.stringify({ validate: 'node -e "process.exit(require(\'fs\').existsSync(\'broken\') ? 1 : 0)"' }),
    );
    await repo.git.add(['.fleetrc.json']);
    await repo.git.commit('chore: validate rejects a file named broken');
    await spawn('alice', { cwd: repo.root });
    const wt = worktreePath(repo.root, 'alice');
    await commitFile(wt, 'broken', 'x\n', 'feat: broken');
    await expect(merge('alice', { cwd: repo.root })).rejects.toThrow(/validate failed/);
    await gitAt(wt).raw(['switch', '-c', 'scratch', 'main']);

    await expect(merge('alice', { cwd: repo.root })).rejects.toThrow(/scratch/);

    expect(existsSync(path.join(repo.root, 'broken'))).toBe(false);
  });

  it('fleet clean keeps an agent working on another branch', async () => {
    await spawn('alice', { cwd: repo.root });
    const wt = worktreePath(repo.root, 'alice');
    await gitAt(wt).raw(['switch', '-c', 'feature/thing']);

    const result = await clean({ cwd: repo.root });

    expect(result.cleaned).toEqual([]);
    expect(result.kept[0]?.reason).toMatch(/feature\/thing/);
    expect(existsSync(wt)).toBe(true);
  });

  it('fleet sync refuses rather than merging into another branch', async () => {
    await spawn('alice', { cwd: repo.root });
    const wt = worktreePath(repo.root, 'alice');
    await gitAt(wt).raw(['switch', '-c', 'feature/thing']);
    await commitFile(repo.root, 'upstream.txt', 'u\n', 'feat: move main ahead');
    const before = await revParseOid(gitAt(wt), 'feature/thing');

    await expect(sync('alice', { cwd: repo.root })).rejects.toThrow(/feature\/thing/);

    expect(await revParseOid(gitAt(wt), 'feature/thing')).toBe(before);
  });
});
