import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { simpleGit } from 'simple-git';
import tmp from 'tmp';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clean } from '../src/commands/clean.js';
import { merge } from '../src/commands/merge.js';
import { remove } from '../src/commands/remove.js';
import { spawn } from '../src/commands/spawn.js';
import { commitFile, makeTempRepo, worktreePath } from './helpers.js';
import type { TempRepo } from './helpers.js';

// A directory link inside an agent's worktree, in the shape `npm link` makes:
// node_modules/<pkg> pointing at a project outside the repository. On Windows
// the link is a junction, and `git worktree remove` deletes through a junction
// into its target. Elsewhere the 'junction' type is ignored and a plain
// symlink is made, which git already removes safely; the test runs everywhere.

let repo: TempRepo;
let outside: tmp.DirResult;
let external: string;

beforeEach(async () => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  repo = await makeTempRepo();
  await commitFile(repo.root, '.gitignore', 'node_modules/\n', 'chore: ignore node_modules');
  outside = tmp.dirSync({ unsafeCleanup: true, prefix: 'fleet-external-' });
  external = path.join(outside.name, 'external-lib');
  mkdirSync(external);
  writeFileSync(path.join(external, 'index.js'), 'module.exports = 1;\n');
});

afterEach(() => {
  vi.restoreAllMocks();
  repo.cleanup();
  try {
    outside.removeCallback();
  } catch {
    // graceful cleanup retries at exit
  }
});

async function spawnWithLink(name: string): Promise<string> {
  await spawn(name, { cwd: repo.root });
  const wt = worktreePath(repo.root, name);
  mkdirSync(path.join(wt, 'node_modules'));
  symlinkSync(external, path.join(wt, 'node_modules', 'mylib'), 'junction');
  return wt;
}

/** Commit a symlink as an index entry only: creating a real one needs a privilege on Windows. */
async function trackSymlinkEntry(name: string): Promise<void> {
  const git = simpleGit(repo.root);
  const target = path.join(outside.name, 'link-target');
  writeFileSync(target, 'somewhere');
  const hash = (await git.raw(['hash-object', '-w', target])).trim();
  await git.raw(['update-index', '--add', '--cacheinfo', `120000,${hash},${name}`]);
  await git.raw(['commit', '-m', 'chore: track a symlink']);
  await git.raw(['reset', '--hard']);
}

function expectExternalIntact(): void {
  expect(existsSync(path.join(external, 'index.js'))).toBe(true);
  expect(readFileSync(path.join(external, 'index.js'), 'utf8')).toBe('module.exports = 1;\n');
}

describe('directory links inside a worktree', () => {
  it('fleet remove deletes the link, not the files it points at', async () => {
    const wt = await spawnWithLink('alice');

    await remove('alice', { cwd: repo.root });

    expect(existsSync(wt)).toBe(false);
    expectExternalIntact();
  });

  it('fleet merge cleanup deletes the link, not the files it points at', async () => {
    const wt = await spawnWithLink('alice');
    await commitFile(wt, 'feature.txt', 'f\n', 'feat: feature');

    await merge('alice', { cwd: repo.root });

    expect(existsSync(wt)).toBe(false);
    expectExternalIntact();
  });

  it('fleet clean deletes the link, not the files it points at', async () => {
    const wt = await spawnWithLink('alice');

    const result = await clean({ cwd: repo.root });

    expect(result.cleaned.map((c) => c.name)).toEqual(['alice']);
    expect(existsSync(wt)).toBe(false);
    expectExternalIntact();
  });

  it('remove --force does not follow a junction that replaced a tracked symlink', async () => {
    await trackSymlinkEntry('vendor');
    await spawn('alice', { cwd: repo.root });
    const wt = worktreePath(repo.root, 'alice');
    rmSync(path.join(wt, 'vendor'), { force: true });
    symlinkSync(external, path.join(wt, 'vendor'), 'junction');

    await remove('alice', { cwd: repo.root, force: true });

    expect(existsSync(wt)).toBe(false);
    expectExternalIntact();
  });

  it('leaves the links alone when git refuses to remove a locked worktree', async () => {
    const wt = await spawnWithLink('alice');
    await simpleGit(repo.root).raw(['worktree', 'lock', wt]);

    await expect(remove('alice', { cwd: repo.root })).rejects.toThrow(/locked/);

    expect(existsSync(path.join(wt, 'node_modules', 'mylib', 'index.js'))).toBe(true);
    expectExternalIntact();
  });

  it.each([
    ['remove', () => remove('alice', { cwd: repo.root })],
    ['clean', () => clean({ cwd: repo.root })],
  ])('%s does not follow a junction git was told to ignore', async (_name, run) => {
    // skip-worktree hides the swap and the target holds only ignored files, so
    // the worktree looks clean and no --force is needed.
    await trackSymlinkEntry('vendor');
    const hidden = path.join(external, 'node_modules', 'keep.js');
    mkdirSync(path.dirname(hidden));
    writeFileSync(hidden, 'keep\n');
    rmSync(path.join(external, 'index.js'));
    await spawn('alice', { cwd: repo.root });
    const wt = worktreePath(repo.root, 'alice');
    await simpleGit(wt).raw(['update-index', '--skip-worktree', 'vendor']);
    rmSync(path.join(wt, 'vendor'), { force: true });
    symlinkSync(external, path.join(wt, 'vendor'), 'junction');

    await run();

    expect(existsSync(wt)).toBe(false);
    expect(readFileSync(hidden, 'utf8')).toBe('keep\n');
  });

  // A real symlink needs a privilege on Windows.
  it.skipIf(process.platform === 'win32')('removes a clean worktree that has a tracked symlink', async () => {
    symlinkSync(external, path.join(repo.root, 'vendor'));
    const git = simpleGit(repo.root);
    await git.add('vendor');
    await git.commit('chore: track a symlink');
    await spawn('alice', { cwd: repo.root });
    const wt = worktreePath(repo.root, 'alice');

    await remove('alice', { cwd: repo.root });

    expect(existsSync(wt)).toBe(false);
    expectExternalIntact();
  });
});
