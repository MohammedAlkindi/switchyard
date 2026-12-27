import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { simpleGit } from 'simple-git';
import tmp from 'tmp';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { collectCheck } from '../src/commands/check.js';
import { clean } from '../src/commands/clean.js';
import { diff } from '../src/commands/diff.js';
import { doctor } from '../src/commands/doctor.js';
import { collectListings } from '../src/commands/list.js';
import { merge } from '../src/commands/merge.js';
import { pr } from '../src/commands/pr.js';
import { remove } from '../src/commands/remove.js';
import { spawn } from '../src/commands/spawn.js';
import { collectStatus } from '../src/commands/status.js';
import { sync } from '../src/commands/sync.js';
import { undo } from '../src/commands/undo.js';
import { branchExists, gitAt, revParseOid } from '../src/lib/git.js';
import { readState } from '../src/lib/state.js';
import { commitFile, makeTempRepo, worktreePath } from './helpers.js';
import type { TempRepo } from './helpers.js';

// Git reads a short name as a tag before it reads it as a branch, and tags are
// shared by every worktree. So an agent that can run `git tag` could make any
// of these commands act on a commit of its choosing instead of its branch.
// `git replace` and the graft file do the same one level down: they change
// what a commit ID stands for.

let repo: TempRepo;

const warnings: Array<Error & { code?: string }> = [];
process.on('warning', (warning) => warnings.push(warning));

beforeEach(async () => {
  warnings.length = 0;
  vi.spyOn(console, 'log').mockImplementation(() => {});
  repo = await makeTempRepo();
});

afterEach(() => {
  delete process.env.FLEET_GH;
  vi.restoreAllMocks();
  repo.cleanup();
});

const oid = async (ref: string): Promise<string> => {
  const found = await revParseOid(gitAt(repo.root), ref);
  if (!found) throw new Error(`fixture ref ${ref} unresolved`);
  return found;
};

/** Create a tag with a branch's own name, at `target`. */
const tagLikeBranch = async (branch: string, target: string): Promise<void> => {
  await repo.git.raw(['update-ref', `refs/tags/${branch}`, await oid(target)]);
};

const alice = () => worktreePath(repo.root, 'alice');
const inRepo = (file: string): boolean => existsSync(path.join(repo.root, file));

describe('a tag with the name of an agent branch', () => {
  it('fleet merge lands the branch, not the tagged commit', async () => {
    await spawn('alice', { cwd: repo.root });
    await commitFile(alice(), 'one.txt', '1\n', 'feat: one');
    await tagLikeBranch('fleet/alice', 'refs/heads/fleet/alice');
    await commitFile(alice(), 'two.txt', '2\n', 'feat: two');

    const result = await merge('alice', { cwd: repo.root });

    expect(result.branchDeleted).toBe(true);
    expect(inRepo('one.txt')).toBe(true);
    expect(inRepo('two.txt')).toBe(true);
  });

  it('fleet merge lands the commit that validate passed', async () => {
    writeFileSync(
      path.join(repo.root, '.fleetrc.json'),
      JSON.stringify({
        validate: `node -e "process.exit(require('fs').existsSync('bad.txt') ? 1 : 0)"`,
      }),
    );
    await spawn('alice', { cwd: repo.root });
    await commitFile(alice(), 'bad.txt', 'bad\n', 'feat: a commit validate refuses');
    await tagLikeBranch('fleet/alice', 'refs/heads/fleet/alice');
    const git = gitAt(alice());
    await git.raw(['rm', '-q', 'bad.txt']);
    writeFileSync(path.join(alice(), 'good.txt'), 'good\n');
    await git.add(['good.txt']);
    await git.commit('fix: remove it');

    await merge('alice', { cwd: repo.root });

    expect(inRepo('good.txt')).toBe(true);
    expect(inRepo('bad.txt')).toBe(false);
  });

  it('fleet clean keeps unmerged work', async () => {
    await spawn('alice', { cwd: repo.root });
    await commitFile(alice(), 'work.txt', 'w\n', 'feat: work');
    await tagLikeBranch('fleet/alice', 'refs/heads/main');

    await clean({ cwd: repo.root });

    expect(existsSync(alice())).toBe(true);
    expect(await branchExists(gitAt(repo.root), 'fleet/alice')).toBe(true);
    expect(readState(repo.root).agents['alice']).toBeDefined();
  });

  it('fleet remove --delete-branch refuses to drop unmerged work', async () => {
    await spawn('alice', { cwd: repo.root });
    await commitFile(alice(), 'work.txt', 'w\n', 'feat: work');
    await tagLikeBranch('fleet/alice', 'refs/heads/main');

    await expect(remove('alice', { deleteBranch: true, cwd: repo.root })).rejects.toThrow(/merged/);

    expect(await branchExists(gitAt(repo.root), 'fleet/alice')).toBe(true);
  });

  it('fleet list, status and diff show the branch', async () => {
    await spawn('alice', { cwd: repo.root });
    await commitFile(alice(), 'work.txt', 'w\n', 'feat: work');
    await tagLikeBranch('fleet/alice', 'refs/heads/main');

    const [listing] = await collectListings({ cwd: repo.root });
    expect(listing?.ahead).toBe(1);
    const status = await collectStatus('alice', { cwd: repo.root });
    expect(status.ahead).toBe(1);
    expect(status.diffStat).toContain('work.txt');
    expect((await diff('alice', { cwd: repo.root })).patch).toContain('work.txt');
  });

  it('fleet check still sees the conflict', async () => {
    await spawn('alice', { cwd: repo.root });
    await spawn('bob', { cwd: repo.root });
    await commitFile(alice(), 'src.txt', 'alice\n', 'feat: alice');
    await commitFile(worktreePath(repo.root, 'bob'), 'src.txt', 'bob\n', 'feat: bob');
    await tagLikeBranch('fleet/alice', 'refs/heads/main');

    const { collisions } = await collectCheck({ cwd: repo.root });

    expect(collisions.map((c) => c.file)).toEqual(['src.txt']);
  });

  it('fleet pr pushes the branch', async () => {
    const origin = tmp.dirSync({ unsafeCleanup: true, prefix: 'fleet-origin-' });
    try {
      await simpleGit({ baseDir: origin.name }).init(true);
      await repo.git.addRemote('origin', origin.name);
      const gh = path.join(repo.root, '.git', 'fake-gh.cjs');
      writeFileSync(gh, '');
      process.env.FLEET_GH = `node ${gh}`;
      await spawn('alice', { cwd: repo.root });
      await commitFile(alice(), 'work.txt', 'w\n', 'feat: work');
      await tagLikeBranch('fleet/alice', 'refs/heads/main');

      await pr('alice', { cwd: repo.root });

      expect(await revParseOid(gitAt(origin.name), 'refs/heads/fleet/alice')).toBe(
        await oid('refs/heads/fleet/alice'),
      );
    } finally {
      origin.removeCallback();
    }
  });
});

describe('a tag with the name of the base branch', () => {
  it('fleet spawn starts from the branch, with and without --from', async () => {
    await tagLikeBranch('main', 'refs/heads/main');
    await commitFile(repo.root, 'newer.txt', 'n\n', 'feat: newer');

    await spawn('alice', { cwd: repo.root });
    await spawn('bob', { from: 'main', cwd: repo.root });

    for (const name of ['alice', 'bob']) {
      expect(readState(repo.root).agents[name]?.baseBranch).toBe('main');
      expect(existsSync(path.join(worktreePath(repo.root, name), 'newer.txt'))).toBe(true);
    }
  });

  it('fleet sync brings in the branch', async () => {
    await spawn('alice', { cwd: repo.root });
    await tagLikeBranch('main', 'refs/heads/main');
    await commitFile(repo.root, 'newer.txt', 'n\n', 'feat: newer');

    await sync('alice', { cwd: repo.root });

    expect(existsSync(path.join(alice(), 'newer.txt'))).toBe(true);
  });

  it('fleet merge and undo work on the branch', async () => {
    await spawn('alice', { cwd: repo.root });
    await commitFile(alice(), 'work.txt', 'w\n', 'feat: work');
    await tagLikeBranch('main', 'refs/heads/main');
    const before = await oid('refs/heads/main');

    expect((await merge('alice', { cwd: repo.root })).into).toBe('main');
    expect(inRepo('work.txt')).toBe(true);
    await undo({ cwd: repo.root });

    expect(await oid('refs/heads/main')).toBe(before);
  });
});

describe('a commit given other parents or files under its own ID', () => {
  /** Alice has unmerged work, and main has moved on since she started. */
  const diverge = async (): Promise<void> => {
    await spawn('alice', { cwd: repo.root });
    await commitFile(alice(), 'work.txt', 'real\n', 'feat: work');
    await commitFile(repo.root, 'newer.txt', 'n\n', 'feat: newer');
  };
  const unmergedForGit = async (): Promise<number> =>
    Number(await repo.git.raw(['rev-list', '--count', 'main..fleet/alice']));

  it('fleet clean keeps work that a replace ref makes look merged', async () => {
    await diverge();
    await repo.git.raw(['replace', '--graft', 'main', 'main~1', 'fleet/alice']);
    expect(await unmergedForGit()).toBe(0);

    await clean({ cwd: repo.root });

    expect(existsSync(alice())).toBe(true);
    expect(await branchExists(gitAt(repo.root), 'fleet/alice')).toBe(true);
  });

  it('fleet merge lands the files the agent committed, not those of a replace ref', async () => {
    await diverge();
    const tip = await oid('refs/heads/fleet/alice');
    const git = gitAt(alice());
    writeFileSync(path.join(alice(), 'work.txt'), 'swapped\n');
    await git.raw(['commit', '-q', '-a', '--amend', '--no-edit']);
    await git.raw(['replace', tip, 'HEAD']);
    await git.raw(['reset', '-q', '--hard', tip]);
    expect(await repo.git.raw(['show', `${tip}:work.txt`])).toBe('swapped\n');

    await merge('alice', { cwd: repo.root });

    expect(readFileSync(path.join(repo.root, 'work.txt'), 'utf8')).toContain('real');
  });

  it('fleet stops while the graft file has entries, and fleet doctor names it', async () => {
    await diverge();
    const [main, parent, tip] = [
      await oid('refs/heads/main'),
      await oid('refs/heads/main~1'),
      await oid('refs/heads/fleet/alice'),
    ];
    const grafts = path.join(repo.root, '.git', 'info', 'grafts');
    mkdirSync(path.dirname(grafts), { recursive: true });
    writeFileSync(grafts, `# a comment\n\n${main} ${parent} ${tip}\n`);
    expect(await unmergedForGit()).toBe(0);

    await expect(clean({ cwd: repo.root })).rejects.toThrow(/info.grafts/);

    expect(existsSync(alice())).toBe(true);
    const { checks } = await doctor({ cwd: repo.root, json: true });
    const check = checks.find((c) => c.name === 'git-config');
    expect(check?.ok).toBe(false);
    expect(check?.detail).toMatch(/info.grafts/);
  });
});

describe('merging by commit', () => {
  it('writes the message git merge writes, also with merge.log on', async () => {
    const message = async () => (await repo.git.raw(['log', '-1', '--format=%B'])).trim();
    await repo.git.raw(['config', 'merge.log', 'true']);
    await spawn('alice', { cwd: repo.root });
    writeFileSync(path.join(alice(), 'work.txt'), 'w\n');
    await gitAt(alice()).add(['work.txt']);
    // Git says who else wrote the commits only to the person editing the message.
    await gitAt(alice()).raw(['commit', '-q', '--author=Someone Else <else@example.invalid>', '-m', 'feat: work']);
    await commitFile(repo.root, 'other.txt', 'o\n', 'feat: other');
    await repo.git.merge(['fleet/alice']);
    const byHand = await message();
    await repo.git.raw(['reset', '--hard', 'HEAD~1']);

    await merge('alice', { clean: false, cwd: repo.root });

    expect(byHand).toBe("Merge branch 'fleet/alice'\n\n* fleet/alice:\n  feat: work");
    expect(await message()).toBe(byHand);
  });

  it('gives simple-git no config key it warns about', async () => {
    // Count only the warnings this operation itself produces. The module-level
    // `warnings` array also catches keys the developer's own global git config or
    // a sibling test set (commit.gpgsign, merge.log), which are not ours to fix.
    const unlisted = () => warnings.filter((w) => w.code === 'SIMPLE_GIT_UNLISTED_CONFIG').length;
    const before = unlisted();
    await gitAt(repo.root).raw(['rev-parse', 'HEAD']);
    expect(unlisted() - before).toBe(0);
  });

  it('fleet undo accepts a merge that git recorded by branch name, as 0.7.0 did', async () => {
    await spawn('alice', { cwd: repo.root });
    await commitFile(alice(), 'work.txt', 'w\n', 'feat: work');
    const before = await oid('refs/heads/main');
    await merge('alice', { clean: false, cwd: repo.root });
    // The same fast-forward again, by name: main and its reflog are as 0.7.0 left them.
    await repo.git.raw(['reset', '--hard', before]);
    await repo.git.merge(['fleet/alice']);

    await undo({ cwd: repo.root });

    expect(await oid('refs/heads/main')).toBe(before);
  });
});
