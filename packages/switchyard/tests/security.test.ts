import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { doctor } from '../src/commands/doctor.js';
import { list } from '../src/commands/list.js';
import { merge } from '../src/commands/merge.js';
import { spawn } from '../src/commands/spawn.js';
import { sync } from '../src/commands/sync.js';
import { undo } from '../src/commands/undo.js';
import { gitAt, revParseOid } from '../src/lib/git.js';
import { readState, statePath, writeState } from '../src/lib/state.js';
import { readUndoRecord, UNDO_HEAD_REF, undoPath } from '../src/lib/undo.js';
import { commitFile, makeTempRepo, worktreePath } from './helpers.js';
import type { TempRepo } from './helpers.js';

// A sibling agent shares the main repository's .git directory and .fleet
// records. These tests plant what such an agent could write and check that the
// operator's fleet commands neither run it nor trust it.

let repo: TempRepo;

beforeEach(async () => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  repo = await makeTempRepo();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  repo.cleanup();
});

const posix = (p: string): string => p.replace(/\\/g, '/');

/** Write the shared .git/config the way any process in a worktree can. */
function setSharedConfig(key: string, value: string): void {
  execFileSync('git', ['config', key, value], { cwd: repo.root });
}

/** A node script that drops a marker file when it runs. */
function markerScript(name: string): { script: string; marker: string } {
  const dir = path.join(repo.root, '.git', 'planted');
  mkdirSync(dir, { recursive: true });
  const marker = path.join(dir, `${name}.ran`);
  const script = path.join(dir, `${name}.cjs`);
  writeFileSync(
    script,
    `require('fs').writeFileSync(${JSON.stringify(marker)}, 'ran');\n`,
  );
  return { script, marker };
}

/** Plant a hook in the shared hooks directory and point git at it. */
async function plantHook(hook: string): Promise<string> {
  const { script, marker } = markerScript(hook);
  const hooksDir = path.join(repo.root, '.git', 'hooks');
  mkdirSync(hooksDir, { recursive: true });
  const file = path.join(hooksDir, hook);
  writeFileSync(file, `#!/bin/sh\nnode "${posix(script)}"\n`);
  chmodSync(file, 0o755);
  // A user-level core.hooksPath would hide .git/hooks; an agent can set the
  // shared value back just as easily.
  setSharedConfig('core.hooksPath', posix(hooksDir));
  return marker;
}

describe('shared git config cannot run code through fleet', () => {
  it('fleet list does not run a planted core.fsmonitor command', async () => {
    await spawn('alice', { cwd: repo.root });
    const { script, marker } = markerScript('fsmonitor');
    setSharedConfig('core.fsmonitor', `node "${posix(script)}"`);

    await list({ cwd: repo.root });

    expect(existsSync(marker)).toBe(false);
  });

  it('fleet sync does not run a planted post-merge hook', async () => {
    await spawn('alice', { cwd: repo.root });
    await commitFile(worktreePath(repo.root, 'alice'), 'feature.txt', 'f\n', 'feat: feature');
    await commitFile(repo.root, 'from-main.txt', 'm\n', 'feat: main moved on');
    const marker = await plantHook('post-merge');

    const result = await sync('alice', { cwd: repo.root });

    expect(result.updated).toBe(true);
    expect(existsSync(marker)).toBe(false);
  });

  it('fleet merge does not run a planted post-merge hook', async () => {
    await spawn('alice', { cwd: repo.root });
    await commitFile(worktreePath(repo.root, 'alice'), 'feature.txt', 'f\n', 'feat: feature');
    const marker = await plantHook('post-merge');

    await merge('alice', { cwd: repo.root });

    expect(existsSync(path.join(repo.root, 'feature.txt'))).toBe(true);
    expect(existsSync(marker)).toBe(false);
  });

  it('FLEET_GIT_HOOKS=1 lets the operator keep their own hooks', async () => {
    vi.stubEnv('FLEET_GIT_HOOKS', '1');
    await spawn('alice', { cwd: repo.root });
    await commitFile(worktreePath(repo.root, 'alice'), 'feature.txt', 'f\n', 'feat: feature');
    const marker = await plantHook('post-merge');

    await merge('alice', { cwd: repo.root });

    expect(existsSync(marker)).toBe(true);
  });

  it('fleet doctor flags repository config that can run commands', async () => {
    setSharedConfig('core.fsmonitor', 'node planted.cjs');
    setSharedConfig('filter.planted.smudge', 'node planted.cjs');

    const result = await doctor({ cwd: repo.root, json: true });

    const check = result.checks.find((c) => c.name === 'git-config');
    expect(check?.ok).toBe(false);
    expect(check?.detail).toContain('core.fsmonitor');
    expect(check?.detail).toContain('filter.planted.smudge');
    expect(result.healthy).toBe(false);
  });

  it('fleet doctor passes a repository with ordinary config', async () => {
    const result = await doctor({ cwd: repo.root, json: true });

    expect(result.checks.find((c) => c.name === 'git-config')?.ok).toBe(true);
  });
});

describe('agent-writable records are not trusted', () => {
  const FAIL = 'node -e "process.exit(1)"';

  it('fleet merge re-runs validation even when state.json records a pass at the tip', async () => {
    await spawn('alice', { cwd: repo.root });
    await commitFile(worktreePath(repo.root, 'alice'), 'feature.txt', 'f\n', 'feat: feature');
    writeFileSync(path.join(repo.root, '.fleetrc.json'), `${JSON.stringify({ validate: FAIL })}\n`);
    // What a sibling agent can write: a pass for this exact tip and command.
    const tip = await revParseOid(gitAt(repo.root), 'fleet/alice');
    const state = readState(repo.root);
    const record = state.agents['alice'];
    if (!record || !tip) throw new Error('fixture unresolved');
    record.validation = { commit: tip, ok: true, at: new Date().toISOString(), command: FAIL };
    writeState(repo.root, state);

    await expect(merge('alice', { cwd: repo.root })).rejects.toThrow(/validate failed \(exit 1\)/);

    expect(existsSync(path.join(repo.root, 'feature.txt'))).toBe(false);
    expect(readState(repo.root).agents['alice']?.validation?.ok).toBe(false);
    expect(existsSync(statePath(repo.root))).toBe(true);
  });

  it('fleet undo refuses a record whose pre-merge commit is not the merge parent', async () => {
    await spawn('alice', { cwd: repo.root });
    await commitFile(worktreePath(repo.root, 'alice'), 'feature.txt', 'f\n', 'feat: feature');
    // Move main too, so the merge is a real two-parent merge.
    await commitFile(repo.root, 'main-work.txt', 'm\n', 'feat: main work');
    await merge('alice', { cwd: repo.root });
    const git = gitAt(repo.root);
    const headAfter = await revParseOid(git, 'HEAD');

    // An unrelated commit, then the record and its ref rewritten to point at it.
    const tree = (await git.raw(['hash-object', '-t', 'tree', '/dev/null'])).trim();
    const rogue = (await git.raw(['commit-tree', tree, '-m', 'rogue'])).trim();
    const file = undoPath(repo.root);
    const forged = { ...JSON.parse(readFileSync(file, 'utf8')), headBefore: rogue };
    writeFileSync(file, `${JSON.stringify(forged, null, 2)}\n`);
    await git.raw(['update-ref', UNDO_HEAD_REF, rogue]);

    await expect(undo({ cwd: repo.root })).rejects.toThrow(/does not match the merge/);

    expect(await revParseOid(git, 'HEAD')).toBe(headAfter);
    expect(existsSync(path.join(repo.root, 'feature.txt'))).toBe(true);
    expect(readUndoRecord(repo.root)).not.toBeNull();
  });

  it('fleet undo refuses a fast-forward record rewound past the pre-merge commit', async () => {
    await commitFile(repo.root, 'older.txt', 'o\n', 'feat: older work');
    const older = await revParseOid(gitAt(repo.root), 'HEAD~1');
    await spawn('alice', { cwd: repo.root });
    await commitFile(worktreePath(repo.root, 'alice'), 'feature.txt', 'f\n', 'feat: feature');
    await merge('alice', { cwd: repo.root });
    const git = gitAt(repo.root);
    const headAfter = await revParseOid(git, 'HEAD');
    if (!older) throw new Error('fixture unresolved');

    const file = undoPath(repo.root);
    const forged = { ...JSON.parse(readFileSync(file, 'utf8')), headBefore: older };
    writeFileSync(file, `${JSON.stringify(forged, null, 2)}\n`);
    await git.raw(['update-ref', UNDO_HEAD_REF, older]);

    await expect(undo({ cwd: repo.root })).rejects.toThrow(/does not match the merge/);

    expect(await revParseOid(git, 'HEAD')).toBe(headAfter);
    expect(existsSync(path.join(repo.root, 'older.txt'))).toBe(true);
  });
});
