import { spawnSync } from 'node:child_process';
import { existsSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { doctor } from '../src/commands/doctor.js';
import { merge } from '../src/commands/merge.js';
import { spawn } from '../src/commands/spawn.js';
import { undo } from '../src/commands/undo.js';
import { gitAt, revParseOid, updateRef } from '../src/lib/git.js';
import { readState } from '../src/lib/state.js';
import {
  readUndoRecord,
  UNDO_BRANCH_REF,
  UNDO_HEAD_REF,
  writeUndoRecord,
} from '../src/lib/undo.js';
import { commitFile, makeTempRepo, worktreePath } from './helpers.js';
import type { TempRepo } from './helpers.js';

// The real CLI, killed the way a closed terminal or a timeout kills it. The preload
// ends the process at one of its two writes of .fleet/undo.json: just after the first
// (git has not started) or just before the second (git has moved the branch).
const CLI = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
const PRELOAD = `
const fs = require('node:fs');
const rename = fs.renameSync;
let writes = 0;
fs.renameSync = (from, to) => {
  const record = String(to).endsWith('undo.json');
  if (record) writes += 1;
  if (record && process.env.KILL === 'after-git' && writes === 2) process.kill(process.pid, 'SIGKILL');
  rename(from, to);
  if (record && process.env.KILL === 'before-git' && writes === 1) process.kill(process.pid, 'SIGKILL');
};
require('node:module').syncBuiltinESMExports();
`;

let repo: TempRepo;

beforeEach(async () => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  repo = await makeTempRepo();
  await spawn('alice', { cwd: repo.root });
});

afterEach(() => {
  vi.restoreAllMocks();
  repo.cleanup();
});

const oid = async (ref: string): Promise<string> => {
  const found = await revParseOid(gitAt(repo.root), ref);
  if (!found) throw new Error(`fixture ref ${ref} unresolved`);
  return found;
};
const work = (agent = 'alice', file = `${agent}.txt`, text = 'x\n') =>
  commitFile(worktreePath(repo.root, agent), file, text, `feat: from ${agent}`);

/** Run `fleet merge alice` and kill it. Returns where main stood before. */
async function killedMerge(when: 'before-git' | 'after-git'): Promise<string> {
  const before = await oid('main');
  const preload = path.join(repo.root, '.git', 'kill.cjs');
  writeFileSync(preload, PRELOAD);
  const r = spawnSync(process.execPath, ['--require', preload, CLI, 'merge', 'alice'], {
    cwd: repo.root,
    encoding: 'utf8',
    env: { ...process.env, KILL: when },
  });
  expect(r.stdout).not.toMatch(/Merged/);
  expect(readUndoRecord(repo.root)?.headAfter).toBeNull();
  return before;
}

const printed = (): string => vi.mocked(console.log).mock.calls.map((c) => String(c[0])).join('\n');

const undoCheck = async (fix = false) =>
  (await doctor({ cwd: repo.root, fix })).checks.find((c) => c.name === 'undo-record');

describe('a fleet merge that was killed after git moved the branch', () => {
  it('undo rolls back a fast-forward', async () => {
    await work();
    const before = await killedMerge('after-git');
    expect(await oid('main')).not.toBe(before);

    await undo({ cwd: repo.root });

    expect(printed()).toMatch(/They stay on fleet\/alice:\n {2}[0-9a-f]{7,} feat: from alice/);
    expect(await oid('main')).toBe(before);
    expect(existsSync(worktreePath(repo.root, 'alice'))).toBe(true);
    expect(readState(repo.root).agents['alice']).toBeDefined();
  });

  it('undo rolls back a merge commit', async () => {
    await work();
    await commitFile(repo.root, 'other.txt', 'o\n', 'feat: meanwhile on main');
    const before = await killedMerge('after-git');

    await undo({ cwd: repo.root });

    expect(await oid('main')).toBe(before);
  });

  it('undo works without a reflog', async () => {
    await work();
    await commitFile(repo.root, 'other.txt', 'o\n', 'feat: meanwhile on main');
    const before = await killedMerge('after-git');
    await repo.git.raw(['reflog', 'expire', '--expire=now', '--all']);

    await undo({ cwd: repo.root });

    expect(await oid('main')).toBe(before);
  });

  it('re-running the merge finishes it and keeps the original undo point', async () => {
    await work();
    const before = await killedMerge('after-git');

    expect((await merge('alice', { cwd: repo.root })).cleaned).toBe(true);
    await undo({ cwd: repo.root });

    expect(await oid('main')).toBe(before);
  });

  it('doctor reports it, and --fix keeps the merge without losing the undo point', async () => {
    await work();
    const before = await killedMerge('after-git');

    const found = await undoCheck();
    expect(found?.ok).toBe(false);
    expect(found?.detail).toMatch(/interrupted after main moved/);
    expect((await undoCheck(true))?.fixed).toBe(true);
    expect((await undoCheck())?.ok).toBe(true);
    await merge('alice', { cwd: repo.root });
    await undo({ cwd: repo.root });

    expect(await oid('main')).toBe(before);
  });

  it('never touches another branch that merged the same agent', async () => {
    await work();
    const before = await killedMerge('after-git');
    await repo.git.raw(['checkout', '-b', 'dev', before]);
    await repo.git.raw(['merge', 'fleet/alice']);
    const dev = await oid('dev');

    await expect(undo({ cwd: repo.root })).rejects.toThrow(/went into "main"/);
    expect(await oid('dev')).toBe(dev);
  });

  it('refuses another merge until this one is settled', async () => {
    await spawn('bob', { cwd: repo.root });
    await work();
    await work('bob');
    const before = await killedMerge('after-git');

    // It names the commits, so an operator can see whether one of them is theirs.
    await expect(merge('bob', { cwd: repo.root })).rejects.toThrow(
      /interrupted and is not settled[^]*[0-9a-f]{7,} feat: from alice/,
    );
    await undo({ cwd: repo.root });

    expect(await oid('main')).toBe(before);
    await merge('bob', { cwd: repo.root });
  });

  it('refuses to undo once the target has newer commits', async () => {
    await work();
    const before = await killedMerge('after-git');
    await commitFile(repo.root, 'newer.txt', 'n\n', 'feat: newer work');

    await expect(undo({ cwd: repo.root })).rejects.toThrow(before);
    expect(existsSync(path.join(repo.root, 'newer.txt'))).toBe(true);
    expect((await undoCheck(true))?.detail).toContain(before);
    expect(await oid(UNDO_HEAD_REF)).toBe(before);
  });
});

describe('a fleet merge that was killed before git moved the branch', () => {
  it('has nothing to undo, and doctor --fix clears the record', async () => {
    await work();
    const before = await killedMerge('before-git');
    expect(await oid('main')).toBe(before);

    await expect(undo({ cwd: repo.root })).rejects.toThrow(/before main moved/);
    expect((await undoCheck(true))?.fixed).toBe(true);
    expect((await undoCheck())?.detail).toBe('no pending undo record');
    expect((await merge('alice', { cwd: repo.root })).cleaned).toBe(true);
  });

  it('points at git merge --abort when git stopped inside the merge', async () => {
    await work('alice', 'src.txt', 'theirs\n');
    await commitFile(repo.root, 'src.txt', 'ours\n', 'feat: ours');
    await killedMerge('before-git');
    await repo.git.raw(['merge', 'fleet/alice']).catch(() => undefined);
    expect(await revParseOid(gitAt(repo.root), 'MERGE_HEAD')).not.toBeNull();

    await expect(undo({ cwd: repo.root })).rejects.toThrow(/git merge --abort/);
    expect((await undoCheck())?.detail).toMatch(/git merge --abort/);
  });
});

it.each([
  ['pending', 'commit'],
  ['complete', 'commit'],
  ['pending', 'hand-made merge'],
  ['complete', 'hand-made merge'],
])(
  "a forged %s record does not pass the operator's own %s off as a fleet merge",
  async (kind, last) => {
    // Agents can write the record and the refs. Here they claim that fleet made
    // the last change to main, when the operator did.
    await spawn('bob', { cwd: repo.root });
    await work('bob');
    const headBefore = await oid('main');
    if (last === 'commit') {
      await commitFile(repo.root, 'mine.txt', 'm\n', 'feat: the operator');
      await gitAt(worktreePath(repo.root, 'alice')).raw(['reset', '--hard', 'main']);
    } else {
      // The operator merges alice by hand and adds work of their own to the merge.
      await work();
      await repo.git.raw(['merge', '--no-ff', '--no-commit', 'fleet/alice']);
      await commitFile(repo.root, 'mine.txt', 'm\n', 'feat: the operator');
    }
    const mine = await oid('main');
    const branchTip = await oid('fleet/alice');
    const agent = readState(repo.root).agents['alice'];
    if (!agent) throw new Error('fixture unresolved');
    await updateRef(gitAt(repo.root), UNDO_HEAD_REF, headBefore);
    await updateRef(gitAt(repo.root), UNDO_BRANCH_REF, branchTip);
    writeUndoRecord(repo.root, {
      version: 1,
      agent,
      into: 'main',
      headBefore,
      branchTip,
      headAfter: kind === 'pending' ? null : mine,
      cleaned: false,
      branchDeleted: false,
      mergedAt: new Date().toISOString(),
    });

    await expect(undo({ cwd: repo.root })).rejects.toThrow(/refusing/i);
    expect(await oid('main')).toBe(mine);
    // Nor does it hold up another agent's merge.
    await merge('bob', { cwd: repo.root });
  },
);

it('does not claim to undo a merge that changed nothing', async () => {
  await work();
  await merge('alice', { cwd: repo.root, clean: false });
  await commitFile(repo.root, 'newer.txt', 'n\n', 'feat: newer work');
  const tip = await oid('main');
  await merge('alice', { cwd: repo.root, clean: false });
  vi.mocked(console.log).mockClear();

  await undo({ cwd: repo.root });

  expect(printed()).toContain('main is unchanged');
  expect(printed()).not.toContain('Undid');
  expect(await oid('main')).toBe(tip);
});

it('undo lists the commits it takes off and the merge commit, without escape codes', async () => {
  await commitFile(worktreePath(repo.root, 'alice'), 'a.txt', 'x\n', 'feat: \x1b[2Jfrom alice');
  await commitFile(repo.root, 'other.txt', 'o\n', 'feat: meanwhile on main');
  await merge('alice', { cwd: repo.root });
  vi.mocked(console.log).mockClear();

  await undo({ cwd: repo.root });

  expect(printed()).toMatch(
    /All but the merge commit stay on fleet\/alice:\n {2}[0-9a-f]{7,} Merge branch[^\n]*\n {2}[0-9a-f]{7,} feat: from alice/,
  );
  expect(printed()).not.toContain('meanwhile on main');
});

it('does not advise aborting a merge the operator started', async () => {
  await work();
  await killedMerge('before-git');
  await repo.git.raw(['checkout', '-b', 'own', 'main']);
  await commitFile(repo.root, 'src.txt', 'own\n', 'feat: own');
  await repo.git.raw(['checkout', 'main']);
  await repo.git.raw(['merge', '--no-ff', '--no-commit', 'own']);

  await expect(undo({ cwd: repo.root })).rejects.toThrow(/before main moved/);
});

it('re-running a merge kept with --no-clean keeps its undo point', async () => {
  await work();
  const before = await oid('main');
  await merge('alice', { cwd: repo.root, clean: false });
  await merge('alice', { cwd: repo.root });

  await undo({ cwd: repo.root });

  expect(await oid('main')).toBe(before);
});
