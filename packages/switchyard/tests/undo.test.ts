import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { merge } from '../src/commands/merge.js';
import { spawn } from '../src/commands/spawn.js';
import { sync } from '../src/commands/sync.js';
import { undo } from '../src/commands/undo.js';
import { branchExists, gitAt, revParseOid } from '../src/lib/git.js';
import { readState, statePath } from '../src/lib/state.js';
import { readUndoRecord, writeUndoRecord } from '../src/lib/undo.js';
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

/** spawn → commit → merge, returning the pre-merge oids for assertions. */
async function mergedAgent(): Promise<{ headBefore: string; branchTip: string }> {
  await spawn('alice', { cwd: repo.root });
  const headBefore = await revParseOid(gitAt(repo.root), 'HEAD');
  await commitFile(worktreePath(repo.root, 'alice'), 'feature.txt', 'f\n', 'feat: feature');
  const branchTip = await revParseOid(gitAt(repo.root), 'fleet/alice');
  await merge('alice', { cwd: repo.root });
  if (!headBefore || !branchTip) throw new Error('fixture oids unresolved');
  return { headBefore, branchTip };
}

describe('fleet undo', () => {
  it('restores branch pointer, agent branch, worktree, and state', async () => {
    const { headBefore, branchTip } = await mergedAgent();

    const result = await undo({ cwd: repo.root });

    expect(result).toEqual({
      agent: 'alice',
      into: 'main',
      restoredBranch: true,
      restoredWorktree: true,
    });
    expect(await revParseOid(gitAt(repo.root), 'HEAD')).toBe(headBefore);
    expect(existsSync(path.join(repo.root, 'feature.txt'))).toBe(false);
    expect(await revParseOid(gitAt(repo.root), 'fleet/alice')).toBe(branchTip);
    expect(existsSync(worktreePath(repo.root, 'alice'))).toBe(true);
    expect(readState(repo.root).agents['alice']).toBeDefined();
    expect(readUndoRecord(repo.root)).toBeNull();
  });

  it('recovers when cleanup fails after the merge has already succeeded', async () => {
    await spawn('alice', { cwd: repo.root });
    const headBefore = await revParseOid(gitAt(repo.root), 'HEAD');
    await commitFile(worktreePath(repo.root, 'alice'), 'feature.txt', 'f\n', 'feat: feature');

    // Make the state write fail only after Git has merged and cleanup has
    // removed the worktree and branch: a preMerge command, which runs after
    // merge has read the state, swaps state.json for a directory. The state
    // write refuses to replace a directory.
    const stateFile = statePath(repo.root);
    const keptState = `${stateFile}.keep`;
    const swap =
      "const fs=require('fs');fs.renameSync('../../state.json','../../state.json.keep');fs.mkdirSync('../../state.json')";
    writeFileSync(
      path.join(repo.root, '.fleetrc.json'),
      `${JSON.stringify({ preMerge: `node -e "${swap}"` })}\n`,
    );

    await expect(merge('alice', { cwd: repo.root })).rejects.toThrow(/Refusing to replace/);
    expect(await revParseOid(gitAt(repo.root), 'HEAD')).not.toBe(headBefore);
    expect(await branchExists(gitAt(repo.root), 'fleet/alice')).toBe(false);
    expect(existsSync(worktreePath(repo.root, 'alice'))).toBe(false);
    expect(readUndoRecord(repo.root)).not.toBeNull();

    rmSync(stateFile, { recursive: true });
    renameSync(keptState, stateFile);
    const result = await undo({ cwd: repo.root });

    expect(result).toMatchObject({ restoredBranch: true, restoredWorktree: true });
    expect(await revParseOid(gitAt(repo.root), 'HEAD')).toBe(headBefore);
    expect(await branchExists(gitAt(repo.root), 'fleet/alice')).toBe(true);
    expect(existsSync(worktreePath(repo.root, 'alice'))).toBe(true);
    expect(readState(repo.root).agents['alice']).toBeDefined();
  });

  it('is single-level: a second undo refuses', async () => {
    await mergedAgent();
    await undo({ cwd: repo.root });
    await expect(undo({ cwd: repo.root })).rejects.toThrow(/Nothing to undo/);
  });

  it('handles --no-clean merges (nothing to restore but the branch pointer)', async () => {
    await spawn('alice', { cwd: repo.root });
    const headBefore = await revParseOid(gitAt(repo.root), 'HEAD');
    await commitFile(worktreePath(repo.root, 'alice'), 'feature.txt', 'f\n', 'feat: feature');
    await merge('alice', { clean: false, cwd: repo.root });

    const result = await undo({ cwd: repo.root });

    expect(result).toMatchObject({ restoredBranch: false, restoredWorktree: false });
    expect(await revParseOid(gitAt(repo.root), 'HEAD')).toBe(headBefore);
    expect(await branchExists(gitAt(repo.root), 'fleet/alice')).toBe(true);
    expect(readState(repo.root).agents['alice']).toBeDefined();
  });

  it('undoes a merge that came right after fleet sync', async () => {
    // The branch tip is then a merge commit itself, and the merge fast-forwards to it.
    await spawn('alice', { cwd: repo.root });
    await commitFile(worktreePath(repo.root, 'alice'), 'feature.txt', 'f\n', 'feat: feature');
    await commitFile(repo.root, 'other.txt', 'o\n', 'feat: meanwhile on main');
    await sync('alice', { cwd: repo.root });
    const headBefore = await revParseOid(gitAt(repo.root), 'HEAD');
    await merge('alice', { cwd: repo.root });

    await undo({ cwd: repo.root });

    expect(await revParseOid(gitAt(repo.root), 'HEAD')).toBe(headBefore);
  });

  it('validates the recorded worktree path before resetting the target branch', async () => {
    await mergedAgent();
    const headAfter = await revParseOid(gitAt(repo.root), 'HEAD');
    const record = readUndoRecord(repo.root);
    if (!headAfter || !record) throw new Error('undo fixture was not recorded');
    record.agent.worktreePath = '.fleet/worktrees-archive/alice';
    writeUndoRecord(repo.root, record);

    await expect(undo({ cwd: repo.root })).rejects.toThrow(/worktree path/i);
    expect(await revParseOid(gitAt(repo.root), 'HEAD')).toBe(headAfter);
    expect(existsSync(path.join(repo.root, '.fleet', 'worktrees-archive', 'alice'))).toBe(false);
  });

  it('validates the recorded agent branch before resetting the target branch', async () => {
    await mergedAgent();
    const headAfter = await revParseOid(gitAt(repo.root), 'HEAD');
    const record = readUndoRecord(repo.root);
    if (!headAfter || !record) throw new Error('undo fixture was not recorded');
    record.agent.branch = 'victim';
    writeUndoRecord(repo.root, record);

    await expect(undo({ cwd: repo.root })).rejects.toThrow(/agent branch/i);
    expect(await revParseOid(gitAt(repo.root), 'HEAD')).toBe(headAfter);
    expect(await branchExists(gitAt(repo.root), 'victim')).toBe(false);
  });

  it('refuses when history moved past the merge', async () => {
    await mergedAgent();
    await commitFile(repo.root, 'after.txt', 'x\n', 'feat: newer work');
    await expect(undo({ cwd: repo.root })).rejects.toThrow(/History moved since the merge/);
  });

  it('refuses on a different branch than the merge target', async () => {
    await mergedAgent();
    await gitAt(repo.root).raw(['checkout', '-b', 'other']);
    await expect(undo({ cwd: repo.root })).rejects.toThrow(/current branch is other/);
  });

  it('refuses with uncommitted tracked changes, advising a new branch not a stash, and that advice works', async () => {
    const { headBefore } = await mergedAgent();
    writeFileSync(path.join(repo.root, 'README.md'), '# modified\n');
    // Worktrees share one stash list, so advising "stash" can lose the work. And a
    // plain commit on this branch moves HEAD, after which undo refuses for good — so
    // the advice must be to commit on a new branch and switch back.
    let message = '';
    try {
      await undo({ cwd: repo.root });
    } catch (e) {
      message = e instanceof Error ? e.message : String(e);
    }
    expect(message, 'undo should reject when the main worktree is dirty').toMatch(/uncommitted change/);
    expect(message).toMatch(/new branch/);
    expect(message).not.toMatch(/stash them/);
    expect(message).not.toMatch(/Commit them first/);

    // Follow the advice literally: commit on a new branch, switch back, undo.
    const git = gitAt(repo.root);
    await git.raw(['switch', '-c', 'wip']);
    await git.raw(['commit', '-am', 'chore: wip']);
    await git.raw(['switch', '-']);
    const result = await undo({ cwd: repo.root });
    expect(result).toMatchObject({ restoredBranch: true, restoredWorktree: true });
    expect(await revParseOid(gitAt(repo.root), 'HEAD')).toBe(headBefore);
  });

  it('refuses cleanly when there is nothing to undo', async () => {
    await expect(undo({ cwd: repo.root })).rejects.toThrow(/Nothing to undo/);
  });
});

describe('fleet undo never loses work it was not asked about', () => {
  it('refuses when the reset would overwrite a file now untracked in the main worktree', async () => {
    await commitFile(repo.root, 'settings.env', 'old=1\n', 'chore: settings');
    await spawn('alice', { cwd: repo.root });
    await gitAt(worktreePath(repo.root, 'alice')).raw(['rm', '-q', 'settings.env']);
    await gitAt(worktreePath(repo.root, 'alice')).raw(['commit', '-q', '-m', 'chore: drop settings']);
    await merge('alice', { cwd: repo.root });
    const headAfter = await revParseOid(repo.git, 'HEAD');
    writeFileSync(path.join(repo.root, 'settings.env'), 'new=2\n');

    await expect(undo({ cwd: repo.root })).rejects.toThrow(/settings\.env/);

    expect(readFileSync(path.join(repo.root, 'settings.env'), 'utf8')).toBe('new=2\n');
    expect(await revParseOid(repo.git, 'HEAD')).toBe(headAfter);
  });

  it('refuses when the agent name was spawned again, instead of orphaning the merged commits', async () => {
    await repo.git.raw(['branch', 'old-base']);
    const { branchTip } = await mergedAgent();
    await spawn('alice', { cwd: repo.root, from: 'old-base' });
    const headAfter = await revParseOid(repo.git, 'HEAD');

    await expect(undo({ cwd: repo.root })).rejects.toThrow(/alice/);

    expect(await revParseOid(repo.git, 'HEAD')).toBe(headAfter);
    const holders = await repo.git.raw(['branch', '--contains', branchTip]);
    expect(holders.trim()).not.toBe('');
    expect(readUndoRecord(repo.root)).not.toBeNull();
  });

  it('restores a kept worktree that was deleted by hand', async () => {
    await spawn('alice', { cwd: repo.root });
    await commitFile(worktreePath(repo.root, 'alice'), 'feature.txt', 'f\n', 'feat: feature');
    await merge('alice', { clean: false, cwd: repo.root });
    rmSync(worktreePath(repo.root, 'alice'), { recursive: true, force: true });

    const result = await undo({ cwd: repo.root });

    expect(result.restoredWorktree).toBe(true);
    expect(existsSync(path.join(worktreePath(repo.root, 'alice'), 'feature.txt'))).toBe(true);
    expect(readUndoRecord(repo.root)).toBeNull();
  });
});
