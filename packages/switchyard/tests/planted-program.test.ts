import { copyFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { collectCheck } from '../src/commands/check.js';
import { collectListings } from '../src/commands/list.js';
import { spawn } from '../src/commands/spawn.js';
import { programPath, runFile } from '../src/lib/proc.js';
import { commitFile, makeTempRepo, worktreePath } from './helpers.js';
import type { TempRepo } from './helpers.js';

let repo: TempRepo;

beforeEach(async () => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  repo = await makeTempRepo();
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  repo.cleanup();
});

/** A small, harmless program that ships with Windows, under another name. */
function plant(dir: string, name: string): void {
  const hostname = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'HOSTNAME.EXE');
  copyFileSync(hostname, path.join(dir, name));
}

// Other systems look for a program only on PATH.
describe.runIf(process.platform === 'win32')('a program planted in the folder fleet works in', () => {
  // Some shells set this, Claude Code's among them. With it Windows skips that
  // folder on Node 22 and later, and the tests would pass without the fix.
  beforeEach(() => vi.stubEnv('NoDefaultCurrentDirectoryInExePath', undefined));

  it("does not run instead of git in an agent's worktree", async () => {
    await spawn('alice', { cwd: repo.root });
    plant(worktreePath(repo.root, 'alice'), 'git.exe');

    const [listing] = await collectListings({ cwd: repo.root });

    // Real git reports the planted file itself; the planted one reports nothing.
    expect(listing?.uncommitted).toBe(1);
  });

  it('does not run instead of git in the repository, for the checks that read files too', async () => {
    await commitFile(repo.root, 'calc.py', 'def compute(a):\n    return a\n', 'chore: base');
    await spawn('alice', { cwd: repo.root });
    await spawn('bob', { cwd: repo.root });
    await commitFile(
      worktreePath(repo.root, 'alice'),
      'calc.py',
      'def compute(a, b):\n    return a * b\n',
      'feat: alice',
    );
    await commitFile(
      worktreePath(repo.root, 'bob'),
      'app.py',
      'from calc import compute\n\n\ndef run():\n    return compute(5)\n',
      'feat: bob',
    );
    plant(repo.root, 'git.exe');

    const { semanticHazards = [] } = await collectCheck({ cwd: repo.root, semantic: true });

    expect(semanticHazards.map((h) => h.symbol)).toEqual(['compute']);
  });

  it('does not run instead of a program that is not installed', async () => {
    plant(repo.root, 'fleet-test-program.exe');

    expect(await runFile('fleet-test-program', [], repo.root, { quiet: true })).toBe(-1);
  });
});

// The platform is passed in, so these run on any host.
describe('programPath', () => {
  // A file that is there for certain, found with its own ending.
  const folder = process.cwd();
  const file = 'package.json';

  it('gives the full path of a program on PATH', () => {
    expect(programPath(file, { PATH: folder }, 'win32')).toBe(path.join(folder, file));
    expect(programPath(file, { PATH: `"${folder}"` }, 'win32')).toBe(path.join(folder, file));
  });

  it('skips empty and relative PATH entries', () => {
    const PATH = ['', '.', path.join('.', 'tests', '..')].join(path.delimiter);
    expect(programPath(file, { PATH }, 'win32')).toBeNull();
  });

  it('tries the endings Windows tries', () => {
    if (process.platform !== 'win32') return;
    expect(programPath('node', { PATH: path.dirname(process.execPath) }, 'win32')).toBe(
      path.join(path.dirname(process.execPath), 'node.exe'),
    );
  });

  it('leaves a path, and every name on other systems, as it is', () => {
    expect(programPath('tools/gh', { PATH: folder }, 'win32')).toBe('tools/gh');
    expect(programPath('git', { PATH: folder }, 'linux')).toBe('git');
  });
});
