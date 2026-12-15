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
    // Index entry only: creating a real symlink needs a privilege on Windows.
    const git = simpleGit(repo.root);
    const blob = path.join(outside.name, 'link-target');
    writeFileSync(blob, 'somewhere');
    const hash = (await git.raw(['hash-object', '-w', blob])).trim();
    await git.raw(['update-index', '--add', '--cacheinfo', `120000,${hash},vendor`]);
    await git.raw(['commit', '-m', 'chore: track a symlink']);
    await git.raw(['reset', '--hard']);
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
});
