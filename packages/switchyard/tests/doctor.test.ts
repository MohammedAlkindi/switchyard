import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { doctor } from '../src/commands/doctor.js';
import { merge } from '../src/commands/merge.js';
import { spawn } from '../src/commands/spawn.js';
import { branchExists, gitAt } from '../src/lib/git.js';
import { lockPath } from '../src/lib/lock.js';
import { readState, statePath, writeState } from '../src/lib/state.js';
import { commitFile, makeTempRepo, worktreePath } from './helpers.js';
import type { TempRepo } from './helpers.js';

let repo: TempRepo;

beforeEach(async () => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  repo = await makeTempRepo();
});

afterEach(() => {
  vi.restoreAllMocks();
  repo.cleanup();
});

function checkByName(result: Awaited<ReturnType<typeof doctor>>, name: string) {
  const check = result.checks.find((c) => c.name === name);
  expect(check, `expected a "${name}" check`).toBeDefined();
  return check!;
}

describe('fleet doctor', () => {
  it('reports all healthy for a well-formed setup', async () => {
    await spawn('alice', { cwd: repo.root });

    const result = await doctor({ cwd: repo.root });

    expect(result.healthy).toBe(true);
    for (const check of result.checks) {
      expect(check.ok, `${check.name}: ${check.detail}`).toBe(true);
    }
  });

  it('--json prints checks and health as parseable JSON', async () => {
    await spawn('alice', { cwd: repo.root });

    const result = await doctor({ json: true, cwd: repo.root });

    const printed = JSON.parse(
      vi.mocked(console.log).mock.calls.at(-1)?.[0] as string,
    ) as { checks: unknown; healthy: boolean };
    expect(printed).toEqual({ checks: result.checks, healthy: true });
  });

  it('detects a corrupted state file and rebuilds it with --fix', async () => {
    await spawn('alice', { cwd: repo.root });
    writeFileSync(statePath(repo.root), 'not json {{{');

    const broken = await doctor({ cwd: repo.root });
    expect(broken.healthy).toBe(false);
    expect(checkByName(broken, 'state-file').ok).toBe(false);

    const fixed = await doctor({ fix: true, cwd: repo.root });
    expect(checkByName(fixed, 'state-file').fixed).toBe(true);
    expect(fixed.healthy).toBe(true);

    // Rebuilt from `git worktree list`: the live agent was re-adopted.
    const state = readState(repo.root);
    expect(state.agents['alice']).toMatchObject({
      name: 'alice',
      branch: 'fleet/alice',
      worktreePath: '.fleet/worktrees/alice',
    });
  });

  it('treats a lookalike path outside .fleet/worktrees as corrupted state', async () => {
    await spawn('alice', { cwd: repo.root });
    const state = readState(repo.root);
    const record = state.agents['alice'];
    if (!record) throw new Error('alice fixture missing from state');
    record.worktreePath = '.fleet/worktrees-archive/alice';
    writeState(repo.root, state);

    const broken = await doctor({ cwd: repo.root });
    expect(broken.healthy).toBe(false);
    expect(checkByName(broken, 'state-file').ok).toBe(false);

    const fixed = await doctor({ fix: true, cwd: repo.root });
    expect(checkByName(fixed, 'state-file').fixed).toBe(true);
    expect(fixed.healthy).toBe(true);
    expect(readState(repo.root).agents['alice']?.worktreePath).toBe(
      '.fleet/worktrees/alice',
    );
    expect(existsSync(worktreePath(repo.root, 'alice'))).toBe(true);
  });

  it('repairs a state record whose branch does not match its agent name', async () => {
    await spawn('alice', { cwd: repo.root });
    const state = readState(repo.root);
    const record = state.agents['alice'];
    if (!record) throw new Error('alice fixture missing from state');
    record.branch = 'main';
    writeState(repo.root, state);

    const broken = await doctor({ cwd: repo.root });
    expect(broken.healthy).toBe(false);
    expect(checkByName(broken, 'state-file').ok).toBe(false);

    const fixed = await doctor({ fix: true, cwd: repo.root });
    expect(checkByName(fixed, 'state-file').fixed).toBe(true);
    expect(fixed.healthy).toBe(true);
    expect(readState(repo.root).agents['alice']?.branch).toBe('fleet/alice');
  });

  it('does not adopt a worktree whose directory and fleet branch disagree', async () => {
    await spawn('alice', { cwd: repo.root });
    await gitAt(worktreePath(repo.root, 'alice')).raw(['branch', '-m', 'fleet/bob']);
    writeFileSync(statePath(repo.root), 'not json {{{');

    const result = await doctor({ fix: true, cwd: repo.root });

    expect(result.healthy).toBe(false);
    expect(checkByName(result, 'orphaned-worktrees').fixed).toBe(false);
    expect(checkByName(result, 'orphaned-worktrees').detail).toMatch(/alice/);
    expect(readState(repo.root).agents).toEqual({});
    expect(existsSync(worktreePath(repo.root, 'alice'))).toBe(true);
    expect(await branchExists(gitAt(repo.root), 'fleet/bob')).toBe(true);
  });

  it('detects an orphaned worktree and adopts it with --fix', async () => {
    await spawn('alice', { cwd: repo.root });
    // Drop the entry but leave the worktree: an orphan.
    writeState(repo.root, { version: 1, agents: {} });

    const broken = await doctor({ cwd: repo.root });
    expect(broken.healthy).toBe(false);
    expect(checkByName(broken, 'orphaned-worktrees').detail).toContain('alice');

    const fixed = await doctor({ fix: true, cwd: repo.root });
    expect(checkByName(fixed, 'orphaned-worktrees').fixed).toBe(true);
    expect(fixed.healthy).toBe(true);
    expect(readState(repo.root).agents['alice']?.branch).toBe('fleet/alice');
  });

  it('removes a non-worktree leftover directory with --fix', async () => {
    await spawn('alice', { cwd: repo.root });
    const junk = path.join(path.dirname(worktreePath(repo.root, 'alice')), 'junk');
    mkdirSync(junk, { recursive: true });
    writeFileSync(path.join(junk, 'leftover.txt'), 'x\n');

    const broken = await doctor({ cwd: repo.root });
    expect(checkByName(broken, 'orphaned-worktrees').ok).toBe(false);

    const fixed = await doctor({ fix: true, cwd: repo.root });
    expect(fixed.healthy).toBe(true);
    expect(existsSync(junk)).toBe(false);
    // The healthy agent was untouched.
    expect(readState(repo.root).agents['alice']).toBeDefined();
  });

  it('does not delete an agent worktree when the repo folder is renamed', async () => {
    await spawn('alice', { cwd: repo.root });
    const precious = path.join(worktreePath(repo.root, 'alice'), 'precious.txt');
    writeFileSync(precious, 'uncommitted work\n'); // never committed

    // Move the whole repository: each worktree's .git link now points at the old
    // location, so `git worktree list` reports stale paths. doctor --fix must not
    // mistake the real worktree for a leftover directory and delete it.
    const moved = path.join(path.dirname(repo.root), `moved-${path.basename(repo.root)}`);
    renameSync(repo.root, moved);
    try {
      await doctor({ fix: true, cwd: moved });

      const movedPrecious = path.join(moved, '.fleet', 'worktrees', 'alice', 'precious.txt');
      expect(existsSync(movedPrecious), 'uncommitted work survived doctor --fix').toBe(true);
      expect(readFileSync(movedPrecious, 'utf8')).toBe('uncommitted work\n');
      expect(existsSync(path.join(moved, '.fleet', 'worktrees', 'alice'))).toBe(true);
      expect(await branchExists(gitAt(moved), 'fleet/alice')).toBe(true);
    } finally {
      rmSync(moved, { recursive: true, force: true });
    }
  });

  it('after a repo move, --fix changes nothing and prints the git command that reconnects the agents', async () => {
    await gitAt(repo.root).raw(['branch', 'develop']);
    await spawn('alice', { cwd: repo.root, from: 'develop' });
    writeFileSync(path.join(worktreePath(repo.root, 'alice'), 'wip.txt'), 'wip\n');
    expect(readState(repo.root).agents['alice']?.baseBranch).toBe('develop');

    const moved = path.join(path.dirname(repo.root), `moved2-${path.basename(repo.root)}`);
    const stateBefore = readFileSync(statePath(repo.root), 'utf8');
    renameSync(repo.root, moved);
    try {
      const result = await doctor({ fix: true, cwd: moved });

      // --fix repairs nothing itself: it reports the move and prints the exact
      // `git worktree repair` command, naming the agent's worktree folder.
      const check = checkByName(result, 'state-file');
      expect(check.fixed).toBe(false);
      expect(result.healthy).toBe(false);
      expect(check.detail).toContain('git worktree repair');
      expect(check.detail).toContain('.fleet/worktrees/alice');

      // Nothing on disk changed: the state file and the uncommitted work are intact.
      expect(readFileSync(statePath(moved), 'utf8')).toBe(stateBefore);
      expect(existsSync(path.join(moved, '.fleet', 'worktrees', 'alice', 'wip.txt'))).toBe(true);

      // Running exactly that command reconnects the worktree, and the agent then
      // keeps its own base branch (develop, never re-derived) and its work.
      const cmd = /git worktree repair ([^\n]+)/.exec(check.detail);
      if (!cmd) throw new Error('no git worktree repair command printed');
      await gitAt(moved).raw(['worktree', 'repair', ...(cmd[1] as string).trim().split(/\s+/)]);

      const after = await doctor({ cwd: moved });
      expect(after.healthy).toBe(true);
      expect(readState(moved).agents['alice']?.baseBranch).toBe('develop');
      expect(
        readFileSync(path.join(moved, '.fleet', 'worktrees', 'alice', 'wip.txt'), 'utf8'),
      ).toBe('wip\n');
    } finally {
      rmSync(moved, { recursive: true, force: true });
    }
  });

  it('after a move, a hand-deleted agent folder does not block the repair command for the others', async () => {
    await spawn('alice', { cwd: repo.root });
    await spawn('bob', { cwd: repo.root });
    const moved = path.join(path.dirname(repo.root), `moved3-${path.basename(repo.root)}`);
    renameSync(repo.root, moved);
    // Someone deleted bob's worktree folder before running doctor.
    rmSync(path.join(moved, '.fleet', 'worktrees', 'bob'), { recursive: true, force: true });
    try {
      const check = checkByName(await doctor({ fix: true, cwd: moved }), 'state-file');
      // The missing bob is a stale entry, not a foreign link: alice still gets her
      // repair command, and the diagnosis is not turned into a mismatch message.
      expect(check.detail).toContain('git worktree repair');
      expect(check.detail).toContain('.fleet/worktrees/alice');
      expect(check.detail).not.toContain('.fleet/worktrees/bob');
      expect(check.detail).not.toMatch(/does not name a worktree/);
    } finally {
      rmSync(moved, { recursive: true, force: true });
    }
  });

  it('doctor --fix in a copy of the repository does not rewire the original', async () => {
    await spawn('alice', { cwd: repo.root });
    await spawn('bob', { cwd: repo.root });
    // A copy carries the originals' link files, pointing at the original paths.
    const copy = path.join(path.dirname(repo.root), `copy-${path.basename(repo.root)}`);
    cpSync(repo.root, copy, { recursive: true });
    try {
      const result = await doctor({ fix: true, cwd: copy });
      // The copy is diagnosed as a copy: no repair command is printed, and nothing
      // is rewired, because the worktrees belong to the original.
      const check = checkByName(result, 'state-file');
      expect(check.detail).toMatch(/copy of/);
      expect(check.detail).not.toContain('git worktree repair');
      // The ORIGINAL's worktrees must still be linked to the ORIGINAL, not the copy.
      for (const name of ['alice', 'bob']) {
        const origGit = readFileSync(path.join(worktreePath(repo.root, name), '.git'), 'utf8');
        expect(origGit).toContain(path.join(repo.root, '.git').split(path.sep).join('/'));
        expect(origGit).not.toContain(copy.split(path.sep).join('/'));
      }
      // And a commit in an original worktree lands on the original's branch.
      writeFileSync(path.join(worktreePath(repo.root, 'bob'), 'o.txt'), 'orig\n');
      const g = gitAt(worktreePath(repo.root, 'bob'));
      await g.raw(['add', 'o.txt']);
      await g.raw(['commit', '-m', 'chore: in the original']);
      const origTip = (await gitAt(repo.root).raw(['log', '-1', '--format=%s', 'fleet/bob'])).trim();
      expect(origTip).toBe('chore: in the original');
    } finally {
      rmSync(copy, { recursive: true, force: true });
    }
  });

  it('detects a stale state entry and prunes it with --fix, keeping the branch', async () => {
    await spawn('alice', { cwd: repo.root });
    rmSync(worktreePath(repo.root, 'alice'), { recursive: true, force: true });

    const broken = await doctor({ cwd: repo.root });
    expect(broken.healthy).toBe(false);
    expect(checkByName(broken, 'stale-entries').detail).toContain('alice');

    const fixed = await doctor({ fix: true, cwd: repo.root });
    expect(checkByName(fixed, 'stale-entries').fixed).toBe(true);
    expect(fixed.healthy).toBe(true);
    expect(readState(repo.root).agents).toEqual({});
    // Pruning state never deletes branches.
    expect(await branchExists(gitAt(repo.root), 'fleet/alice')).toBe(true);
  });
});

describe('mutation lock check', () => {
  function writeLock(pid: number): void {
    mkdirSync(path.join(repo.root, '.fleet'), { recursive: true });
    writeFileSync(
      lockPath(repo.root),
      JSON.stringify({ pid, command: 'spawn', startedAt: new Date().toISOString() }),
      'utf8',
    );
  }

  /** PID that existed and is now certainly dead: a `node -e ""` that already exited. */
  function deadPid(): number {
    const child = spawnSync(process.execPath, ['-e', '']);
    if (child.pid === undefined) throw new Error('could not spawn a probe process');
    return child.pid;
  }

  it('reports a live lock as healthy information', async () => {
    writeLock(process.pid);
    const result = await doctor({ cwd: repo.root });
    const check = result.checks.find((c) => c.name === 'lock');
    expect(check?.ok).toBe(true);
    expect(check?.detail).toMatch(/held by live pid/);
  });

  it('flags a stale lock and --fix removes it', async () => {
    writeLock(deadPid());
    const before = await doctor({ cwd: repo.root });
    expect(before.checks.find((c) => c.name === 'lock')?.ok).toBe(false);
    expect(before.healthy).toBe(false);

    writeLock(deadPid()); // doctor without --fix must not have removed it
    const fixed = await doctor({ fix: true, cwd: repo.root });
    const check = fixed.checks.find((c) => c.name === 'lock');
    expect(check?.ok).toBe(true); // withLock's takeover already cleaned it
    expect(existsSync(lockPath(repo.root))).toBe(false);
  });

  it('reports no lock when none is held', async () => {
    const result = await doctor({ cwd: repo.root });
    expect(result.checks.find((c) => c.name === 'lock')?.detail).toBe('no mutation lock held');
  });
});

describe('git version check', () => {
  it('says so when git is not on PATH, instead of failing', async () => {
    const empty = path.join(repo.root, 'no-programs');
    mkdirSync(empty);
    vi.stubEnv('PATH', empty);
    try {
      const result = await doctor({ json: true, cwd: repo.root });

      expect(checkByName(result, 'git-version')).toMatchObject({
        ok: false,
        detail: 'git is not installed or not on PATH',
      });
      expect(result.healthy).toBe(false);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe('conflict prediction capability', () => {
  it('reports conflict-prediction capability as information', async () => {
    const result = await doctor({ cwd: repo.root });
    const check = result.checks.find((c) => c.name === 'conflict-prediction');
    expect(check?.ok).toBe(true);
    expect(check?.detail).toMatch(/available|unavailable/);
  });
});

describe('undo record check', () => {
  it('reports no pending undo on a fresh repo', async () => {
    const result = await doctor({ cwd: repo.root });
    expect(result.checks.find((c) => c.name === 'undo-record')?.detail).toBe(
      'no pending undo record',
    );
  });

  it('reports an available undo after a merge', async () => {
    await spawn('alice', { cwd: repo.root });
    await commitFile(worktreePath(repo.root, 'alice'), 'feature.txt', 'f\n', 'feat: feature');
    await merge('alice', { cwd: repo.root });

    const result = await doctor({ cwd: repo.root });
    const check = result.checks.find((c) => c.name === 'undo-record');
    expect(check?.ok).toBe(true);
    expect(check?.detail).toMatch(/fleet undo available: merge of fleet\/alice into main/);
  });
});
