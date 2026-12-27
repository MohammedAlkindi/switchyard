import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clean } from '../src/commands/clean.js';
import { merge } from '../src/commands/merge.js';
import { remove } from '../src/commands/remove.js';
import { spawn } from '../src/commands/spawn.js';
import { branchExists, gitAt } from '../src/lib/git.js';
import { readState } from '../src/lib/state.js';
import { commitFile, makeTempRepo, worktreePath } from './helpers.js';
import type { TempRepo } from './helpers.js';

// Regression guard for silent data loss: `fleet remove`/`merge`/`clean` used to
// delete a worktree (and every git-ignored file in it) whenever `git status`
// reported it clean — but `git status` and `git worktree remove` both ignore
// ignored files, so a copyOnSpawn `.env` or an `out/` of results vanished with
// no warning. These tests pin that a nowhere-else ignored file is kept.

let repo: TempRepo;

beforeEach(async () => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  repo = await makeTempRepo();
});

afterEach(() => {
  vi.restoreAllMocks();
  repo.cleanup();
});

/** Commit a .gitignore to main so spawned worktrees inherit it. */
async function ignore(patterns: string): Promise<void> {
  await commitFile(repo.root, '.gitignore', patterns, 'chore: add gitignore');
}

function wt(agent: string): string {
  return worktreePath(repo.root, agent);
}

describe('fleet remove — git-ignored files that exist nowhere else', () => {
  it('refuses when the worktree holds a nowhere-else ignored file (no --force)', async () => {
    await ignore('secret.txt\n');
    await spawn('alice', { cwd: repo.root });
    writeFileSync(path.join(wt('alice'), 'secret.txt'), 'precious\n');

    await expect(remove('alice', { cwd: repo.root })).rejects.toThrow(/git-ignored file/);
    // The refusal must leave everything intact.
    expect(existsSync(wt('alice'))).toBe(true);
    expect(existsSync(path.join(wt('alice'), 'secret.txt'))).toBe(true);
    expect(readState(repo.root).agents['alice']).toBeDefined();
  });

  it('removes with --force despite the ignored file', async () => {
    await ignore('secret.txt\n');
    await spawn('alice', { cwd: repo.root });
    writeFileSync(path.join(wt('alice'), 'secret.txt'), 'precious\n');

    const result = await remove('alice', { force: true, cwd: repo.root });
    expect(result.worktreeRemoved).toBe(true);
    expect(existsSync(wt('alice'))).toBe(false);
  });

  it('does not refuse for a regenerable dir (node_modules)', async () => {
    await ignore('node_modules/\n');
    await spawn('alice', { cwd: repo.root });
    mkdirSync(path.join(wt('alice'), 'node_modules', 'left-pad'), { recursive: true });
    writeFileSync(path.join(wt('alice'), 'node_modules', 'left-pad', 'index.js'), 'x\n');

    const result = await remove('alice', { cwd: repo.root });
    expect(result.worktreeRemoved).toBe(true);
    expect(existsSync(wt('alice'))).toBe(false);
  });

  it('does not refuse for OS/tool files, a build dir beside a manifest, or an unchanged copyOnSpawn folder', async () => {
    // What a plain TypeScript monorepo on a Mac leaves behind. Blocking on these
    // only trains people to pass --force; a local .env (tested above) still stops.
    await ignore('.DS_Store\n*.tsbuildinfo\ndist/\ncfg/\n');
    await commitFile(repo.root, 'packages/a/package.json', '{"name":"a"}\n', 'chore: package a');
    mkdirSync(path.join(repo.root, 'cfg'), { recursive: true });
    writeFileSync(path.join(repo.root, 'cfg', 'conf.ini'), 'k=v\n'); // copyOnSpawn source (a folder)
    writeFileSync(path.join(repo.root, '.fleetrc.json'), JSON.stringify({ copyOnSpawn: ['cfg'] }));
    await spawn('alice', { cwd: repo.root });
    // spawn copied cfg/ in, byte-identical to the source. Add the usual droppings:
    writeFileSync(path.join(wt('alice'), '.DS_Store'), 'junk\n');
    writeFileSync(path.join(wt('alice'), 'tsconfig.tsbuildinfo'), 'buildinfo\n');
    mkdirSync(path.join(wt('alice'), 'packages', 'a', 'dist'), { recursive: true });
    writeFileSync(path.join(wt('alice'), 'packages', 'a', 'dist', 'out.js'), 'x\n');

    const result = await remove('alice', { cwd: repo.root });
    expect(result.worktreeRemoved).toBe(true);
    expect(existsSync(wt('alice'))).toBe(false);
  });

  it('refuses to remove a worktree holding a submodule, naming it, unless --force', async () => {
    await spawn('alice', { cwd: repo.root });
    // An embedded repo is a gitlink (mode 160000). Commit it so the parent is
    // clean, then leave uncommitted work INSIDE it — which the parent's status
    // (--ignore-submodules=dirty) cannot see.
    const sub = path.join(wt('alice'), 'sub');
    mkdirSync(sub, { recursive: true });
    const subGit = gitAt(sub);
    await subGit.raw(['init', '-b', 'main']);
    await subGit.raw(['config', 'user.email', 't@e.test']);
    await subGit.raw(['config', 'user.name', 'T']);
    writeFileSync(path.join(sub, 'a.txt'), 'a\n');
    await subGit.raw(['add', 'a.txt']);
    await subGit.raw(['commit', '-m', 'chore: init sub']);
    const wtGit = gitAt(wt('alice'));
    await wtGit.raw(['add', 'sub']);
    await wtGit.raw(['commit', '-m', 'chore: add sub']);
    writeFileSync(path.join(sub, 'new.txt'), 'unsaved work\n');

    await expect(remove('alice', { cwd: repo.root })).rejects.toThrow(
      /Fleet does not look inside submodules/,
    );
    expect(existsSync(path.join(sub, 'new.txt'))).toBe(true);
    expect(existsSync(wt('alice'))).toBe(true);

    // --force removes it (the user was warned the submodule's work goes too).
    const result = await remove('alice', { force: true, cwd: repo.root });
    expect(result.worktreeRemoved).toBe(true);
    expect(existsSync(wt('alice'))).toBe(false);
  });

  it('lets a copyOnSpawn file identical to its source be removed', async () => {
    await ignore('.env\n');
    writeFileSync(path.join(repo.root, '.env'), 'TOKEN=abc\n');
    writeFileSync(path.join(repo.root, '.fleetrc.json'), JSON.stringify({ copyOnSpawn: ['.env'] }));
    await spawn('alice', { cwd: repo.root });
    // spawn copied .env in; it is byte-identical to the source in the main repo.
    expect(readFileSync(path.join(wt('alice'), '.env'), 'utf8')).toBe('TOKEN=abc\n');

    const result = await remove('alice', { cwd: repo.root });
    expect(result.worktreeRemoved).toBe(true);
    expect(existsSync(wt('alice'))).toBe(false);
  });

  it('refuses when a copyOnSpawn file was changed in the worktree', async () => {
    await ignore('.env\n');
    writeFileSync(path.join(repo.root, '.env'), 'TOKEN=abc\n');
    writeFileSync(path.join(repo.root, '.fleetrc.json'), JSON.stringify({ copyOnSpawn: ['.env'] }));
    await spawn('alice', { cwd: repo.root });
    // The agent added a secret to its copy, so it no longer exists anywhere else.
    writeFileSync(path.join(wt('alice'), '.env'), 'TOKEN=abc\nNEW=secret\n');

    await expect(remove('alice', { cwd: repo.root })).rejects.toThrow(/git-ignored file/);
    expect(readFileSync(path.join(wt('alice'), '.env'), 'utf8')).toContain('NEW=secret');
  });

  it('still refuses when status.showUntrackedFiles=no would blind plain git status', async () => {
    // Repo/global `status.showUntrackedFiles=no` makes `git status --ignored`
    // report nothing; the guard must pin the mode so config cannot disable it.
    await ignore('secret.txt\n');
    await spawn('alice', { cwd: repo.root });
    writeFileSync(path.join(wt('alice'), 'secret.txt'), 'precious\n');
    await gitAt(repo.root).raw(['config', 'status.showUntrackedFiles', 'no']);

    await expect(remove('alice', { cwd: repo.root })).rejects.toThrow(/git-ignored file/);
    expect(existsSync(path.join(wt('alice'), 'secret.txt'))).toBe(true);
  });

  it('does not refuse for a regenerable dir nested below the top level', async () => {
    // Monorepos and Python trees nest node_modules/__pycache__; matching only
    // the top path segment refused every such worktree. The regenerable dir
    // sits beside tracked source, so git reports the nested `__pycache__/`
    // itself — a directory holding only ignored files collapses to its parent,
    // and an all-ignored `src/` is a safe over-refusal, not this case.
    await ignore('__pycache__/\n');
    await commitFile(repo.root, 'src/pkg/mod.py', 'x = 1\n', 'chore: base source');
    await spawn('alice', { cwd: repo.root });
    mkdirSync(path.join(wt('alice'), 'src', 'pkg', '__pycache__'), { recursive: true });
    writeFileSync(path.join(wt('alice'), 'src', 'pkg', '__pycache__', 'x.pyc'), 'x\n');

    const result = await remove('alice', { cwd: repo.root });
    expect(result.worktreeRemoved).toBe(true);
    expect(existsSync(wt('alice'))).toBe(false);
  });

  it("does not refuse for Fleet's own .env.fleet", async () => {
    // `spawn --gateway` writes .env.fleet into the worktree; it is Fleet's own
    // file, rewritten each `fleet gateway`, so it must not block removal.
    await ignore('.env.fleet\n');
    await spawn('alice', { cwd: repo.root });
    writeFileSync(path.join(wt('alice'), '.env.fleet'), 'FLEET_AGENT="alice"\n');

    const result = await remove('alice', { cwd: repo.root });
    expect(result.worktreeRemoved).toBe(true);
    expect(existsSync(wt('alice'))).toBe(false);
  });

  it('lets a copyOnSpawn file with a ./ prefix identical to its source be removed', async () => {
    await ignore('.env\n');
    writeFileSync(path.join(repo.root, '.env'), 'TOKEN=abc\n');
    writeFileSync(path.join(repo.root, '.fleetrc.json'), JSON.stringify({ copyOnSpawn: ['./.env'] }));
    await spawn('alice', { cwd: repo.root });
    expect(readFileSync(path.join(wt('alice'), '.env'), 'utf8')).toBe('TOKEN=abc\n');

    const result = await remove('alice', { cwd: repo.root });
    expect(result.worktreeRemoved).toBe(true);
    expect(existsSync(wt('alice'))).toBe(false);
  });

  it('does not follow a symlinked copyOnSpawn path when comparing to source', async () => {
    // A symlink at the worktree copy must never be read through: treat it as
    // at-risk (kept), never silently removed by matching the link target.
    await ignore('.env\n');
    writeFileSync(path.join(repo.root, '.env'), 'TOKEN=abc\n');
    writeFileSync(path.join(repo.root, '.fleetrc.json'), JSON.stringify({ copyOnSpawn: ['.env'] }));
    await spawn('alice', { cwd: repo.root });
    const envInWt = path.join(wt('alice'), '.env');
    rmSync(envInWt, { force: true });
    try {
      symlinkSync(path.join(repo.root, '.env'), envInWt);
    } catch {
      return; // no symlink privilege (e.g. Windows without developer mode)
    }

    await expect(remove('alice', { cwd: repo.root })).rejects.toThrow(/git-ignored file/);
    expect(existsSync(wt('alice'))).toBe(true);
  });

  it.skipIf(process.platform === 'win32')(
    'strips terminal escape sequences from a reported filename',
    async () => {
      await ignore('*.log\n');
      await spawn('alice', { cwd: repo.root });
      const evil = 'a\u001b[31mred\u001b[0m.log';
      writeFileSync(path.join(wt('alice'), evil), 'x\n');

      const err = await remove('alice', { cwd: repo.root }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(Error);
      expect((err as Error).message).toContain('git-ignored file');
      expect((err as Error).message).not.toContain('\u001b[31m');
      expect((err as Error).message).toContain('red');
    },
  );
});

describe('fleet merge — git-ignored files that exist nowhere else', () => {
  it('keeps the worktree and branch after a successful merge', async () => {
    await ignore('out/\n');
    await spawn('bob', { cwd: repo.root });
    await commitFile(wt('bob'), 'feature.txt', 'f\n', 'feat: real work');
    mkdirSync(path.join(wt('bob'), 'out'), { recursive: true });
    writeFileSync(path.join(wt('bob'), 'out', 'model.bin'), 'weights\n');

    const result = await merge('bob', { cwd: repo.root });

    // The merge lands, but cleanup is held back so the artifact survives.
    expect(result.cleaned).toBe(false);
    expect(existsSync(wt('bob'))).toBe(true);
    expect(existsSync(path.join(wt('bob'), 'out', 'model.bin'))).toBe(true);
    expect(await branchExists(gitAt(repo.root), 'fleet/bob')).toBe(true);
    // The tracked work did land on main.
    expect(existsSync(path.join(repo.root, 'feature.txt'))).toBe(true);
  });
});

describe('fleet clean — git-ignored files that exist nowhere else', () => {
  it('keeps a merged agent whose worktree holds a nowhere-else ignored file', async () => {
    await ignore('out/\n');
    await spawn('carol', { cwd: repo.root });
    await commitFile(wt('carol'), 'feature.txt', 'f\n', 'feat: real work');
    await repo.git.merge(['fleet/carol']);
    mkdirSync(path.join(wt('carol'), 'out'), { recursive: true });
    writeFileSync(path.join(wt('carol'), 'out', 'data.bin'), 'x\n');

    const result = await clean({ cwd: repo.root });

    expect(result.cleaned).toEqual([]);
    expect(result.kept[0]?.name).toBe('carol');
    expect(result.kept[0]?.reason).toMatch(/git-ignored file/);
    expect(existsSync(wt('carol'))).toBe(true);
    expect(existsSync(path.join(wt('carol'), 'out', 'data.bin'))).toBe(true);
    expect(await branchExists(gitAt(repo.root), 'fleet/carol')).toBe(true);
  });
});
